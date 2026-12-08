//! Fail-closed OS isolation for autonomous workspace commands. A working
//! executable alone is insufficient: namespace, filesystem and environment
//! isolation are qualified before any model-selected command is admitted.

use std::io::Read;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::time::{Duration, Instant, SystemTime};

use parking_lot::Mutex;
use serde::Serialize;

const PRIVATE_HOME: &str = "/home/zoc-sandbox";
const SYSTEM_TOOLCHAINS: &[&str] = &[
    "/usr",
    "/bin",
    "/sbin",
    "/lib",
    "/lib64",
    "/etc/alternatives",
];
const PROBE_TIMEOUT: Duration = Duration::from_secs(5);
const QUALIFICATION_TTL: Duration = Duration::from_secs(30);

#[derive(Clone, Debug, Serialize)]
pub struct SandboxStatus {
    pub supported: bool,
    pub backend: Option<&'static str>,
    pub reason: Option<String>,
    pub filesystem_isolated: bool,
    pub network_isolated: bool,
}

impl SandboxStatus {
    fn unavailable(reason: impl Into<String>) -> Self {
        Self {
            supported: false,
            backend: None,
            reason: Some(reason.into()),
            filesystem_isolated: false,
            network_isolated: false,
        }
    }
    fn qualified() -> Self {
        Self {
            supported: true,
            backend: Some("bubblewrap"),
            reason: None,
            filesystem_isolated: true,
            network_isolated: true,
        }
    }
}

struct Qualification {
    binary: PathBuf,
    size: u64,
    modified: SystemTime,
    verified: Instant,
}
static QUALIFIED: Mutex<Option<Qualification>> = Mutex::new(None);

#[derive(Default)]
struct Toolchains {
    node: Option<PathBuf>,
    cargo_bin: Option<PathBuf>,
    rustup_toolchains: Option<PathBuf>,
    rustup_default: Option<String>,
}

fn discover_toolchains(home: Option<&Path>, path: Option<&std::ffi::OsStr>) -> Toolchains {
    let Some(home) = home else {
        return Toolchains::default();
    };
    // Only conventional toolchain locations are eligible. Never accept arbitrary
    // PATH directories, credential stores or a symlink escaping the user's home.
    let safe = |candidate: &Path| {
        crate::workspace::ensure_within_root(home, candidate)
            .ok()
            .filter(|path| path.is_dir())
    };
    let node_base = home.join(".nvm/versions/node");
    let node = path.and_then(|paths| {
        std::env::split_paths(paths).find_map(|entry| {
            let relative = entry.strip_prefix(&node_base).ok()?;
            let parts: Vec<_> = relative.components().collect();
            if parts.len() != 2 || parts[1].as_os_str() != "bin" {
                return None;
            }
            let prefix = entry.parent()?;
            safe(prefix).filter(|prefix| prefix.join("bin/node").is_file())
        })
    });
    let cargo_bin = safe(&home.join(".cargo/bin"));
    let rustup_toolchains = safe(&home.join(".rustup/toolchains"));
    let settings =
        crate::workspace::ensure_within_root(home, &home.join(".rustup/settings.toml")).ok();
    let rustup_default = settings
        .and_then(|settings| std::fs::File::open(settings).ok())
        .and_then(|file| {
            let mut text = String::new();
            file.take(64 * 1024 + 1)
                .read_to_string(&mut text)
                .ok()
                .map(|_| text)
        })
        .filter(|text| text.len() <= 64 * 1024)
        .and_then(|text| {
            text.lines().find_map(|line| {
                let (key, value) = line.split_once('=')?;
                if key.trim() != "default_toolchain" {
                    return None;
                }
                let name = value.trim().strip_prefix('"')?.split('"').next()?;
                if name.is_empty()
                    || matches!(name, "." | "..")
                    || !name.chars().all(|character| {
                        character.is_ascii_alphanumeric() || matches!(character, '-' | '_' | '.')
                    })
                {
                    return None;
                }
                rustup_toolchains
                    .as_ref()
                    .filter(|root| root.join(name).is_dir())
                    .map(|_| name.to_owned())
            })
        });
    Toolchains {
        node,
        cargo_bin,
        rustup_toolchains,
        rustup_default,
    }
}

fn require_qualified(status: &SandboxStatus) -> Result<(), String> {
    if status.supported
        && status.backend == Some("bubblewrap")
        && status.filesystem_isolated
        && status.network_isolated
    {
        return Ok(());
    }
    Err(status
        .reason
        .clone()
        .unwrap_or_else(|| "Workspace command isolation is unavailable.".into()))
}

#[cfg(target_os = "linux")]
fn trusted_binary() -> Result<(PathBuf, u64, SystemTime), String> {
    use std::os::unix::fs::MetadataExt;
    for candidate in ["/usr/bin/bwrap", "/bin/bwrap"] {
        let path = PathBuf::from(candidate);
        let Ok(metadata) = std::fs::metadata(&path) else {
            continue;
        };
        if !metadata.is_file() || metadata.uid() != 0 || metadata.mode() & 0o022 != 0 {
            continue;
        }
        let modified = metadata.modified().map_err(|error| error.to_string())?;
        return Ok((path, metadata.len(), modified));
    }
    Err("A trusted system bubblewrap executable is unavailable. Install bubblewrap to enable isolated workspace commands.".into())
}

/// Build the complete argv with no model-controlled sandbox options or mounts.
fn build_command(
    binary: &Path,
    root: &Path,
    cwd: &Path,
    program: &str,
    arguments: &[String],
    toolchains: &Toolchains,
) -> Result<Command, String> {
    build_scoped_command(binary, root, cwd, program, arguments, toolchains, None)
}

fn build_scoped_command(
    binary: &Path,
    root: &Path,
    cwd: &Path,
    program: &str,
    arguments: &[String],
    toolchains: &Toolchains,
    read_only_fd: Option<i32>,
) -> Result<Command, String> {
    let root = std::fs::canonicalize(root)
        .map_err(|error| format!("Workspace root is unavailable: {error}"))?;
    let cwd = crate::workspace::ensure_within_root(&root, cwd)?;
    if [
        PRIVATE_HOME,
        "/tmp",
        "/proc",
        "/dev",
        "/run",
        "/opt/zoc-toolchains",
    ]
    .iter()
    .chain(SYSTEM_TOOLCHAINS.iter())
    .any(|protected| Path::new(protected).starts_with(&root))
    {
        return Err(
            "Choose a project directory that does not replace a private sandbox or system mount."
                .into(),
        );
    }
    if read_only_fd.is_some()
        && SYSTEM_TOOLCHAINS
            .iter()
            .any(|location| root.starts_with(location))
    {
        return Err("Choose a project outside the system toolchain directories.".into());
    }
    if !cwd.is_dir() {
        return Err("The command working directory is not a workspace directory.".into());
    }
    if program.is_empty() {
        return Err("Choose a command to execute.".into());
    }
    let mut command = Command::new(binary);
    // The wrapper itself also receives no loader overrides, API keys or inherited credentials.
    command.env_clear();
    command.args([
        "--unshare-all",
        // --unshare-all can omit the user namespace when already privileged. Require it explicitly:
        // disabling nested user namespaces depends on this namespace being created in every launch.
        "--unshare-user",
        "--disable-userns",
        "--assert-userns-disabled",
        "--die-with-parent",
        "--new-session",
        "--cap-drop",
        "ALL",
        "--clearenv",
    ]);
    for location in SYSTEM_TOOLCHAINS {
        let path = Path::new(location);
        if path.is_dir() {
            command.arg("--ro-bind").arg(path).arg(path);
        }
    }
    command.args([
        "--proc",
        "/proc",
        "--dev",
        "/dev",
        "--tmpfs",
        "/tmp",
        "--dir",
        "/home",
        "--tmpfs",
        PRIVATE_HOME,
        "--dir",
        "/run",
    ]);
    let mut search_path = vec!["/usr/local/bin", "/usr/bin", "/bin", "/usr/sbin", "/sbin"];
    if let Some(node) = &toolchains.node {
        command
            .arg("--ro-bind")
            .arg(node)
            .arg("/opt/zoc-toolchains/node");
        search_path.insert(0, "/opt/zoc-toolchains/node/bin");
    }
    if let (Some(cargo), Some(rustup), Some(default)) = (
        &toolchains.cargo_bin,
        &toolchains.rustup_toolchains,
        &toolchains.rustup_default,
    ) {
        command
            .arg("--ro-bind")
            .arg(cargo)
            .arg("/home/zoc-sandbox/.cargo/bin");
        command
            .arg("--ro-bind")
            .arg(rustup)
            .arg("/home/zoc-sandbox/.rustup/toolchains");
        command.args([
            "--setenv",
            "CARGO_HOME",
            "/home/zoc-sandbox/.cargo",
            "--setenv",
            "RUSTUP_HOME",
            "/home/zoc-sandbox/.rustup",
            "--setenv",
            "RUSTUP_TOOLCHAIN",
            default,
        ]);
        search_path.insert(0, "/home/zoc-sandbox/.cargo/bin");
    }
    command.args(["--setenv", "PATH", &search_path.join(":")]);
    for (name, value) in [
        ("HOME", PRIVATE_HOME),
        ("TMPDIR", "/tmp"),
        ("XDG_CACHE_HOME", "/home/zoc-sandbox/.cache"),
        ("LANG", "C.UTF-8"),
        ("LC_ALL", "C.UTF-8"),
        ("TERM", "dumb"),
    ] {
        command.args(["--setenv", name, value]);
    }
    // Keep workspace absolute paths usable, while exposing only the selected
    // main checkout or run worktree and none of the host user's surrounding home.
    if let Some(fd) = read_only_fd {
        command
            .arg("--ro-bind-fd")
            .arg(fd.to_string())
            .arg(&root)
            .current_dir("/");
    } else {
        command
            .arg("--bind")
            .arg(&root)
            .arg(&root)
            .current_dir(&root);
    }
    command
        .arg("--chdir")
        .arg(&cwd)
        .arg("--")
        .arg(program)
        .args(arguments);
    Ok(command)
}

#[cfg(target_os = "linux")]
fn probe(binary: &Path, mut cancelled: impl FnMut() -> bool) -> SandboxStatus {
    if cancelled() {
        return SandboxStatus::unavailable("Sandbox qualification was cancelled.");
    }
    let fixture = match tempfile::Builder::new()
        .prefix("zoc-sandbox-probe-")
        .tempdir()
    {
        Ok(directory) => directory,
        Err(error) => {
            return SandboxStatus::unavailable(format!(
                "Sandbox qualification could not create a private fixture: {error}"
            ))
        }
    };
    let root = fixture.path().join("workspace");
    let outside = fixture.path().join("outside-workspace");
    if let Err(error) = std::fs::create_dir(&root)
        .and_then(|_| std::fs::write(root.join("inside"), "inside"))
        .and_then(|_| std::fs::write(&outside, "outside"))
    {
        return SandboxStatus::unavailable(format!(
            "Sandbox qualification fixture failed: {error}"
        ));
    }
    let host_network = match std::fs::read_link("/proc/self/ns/net") {
        Ok(namespace) => namespace.to_string_lossy().into_owned(),
        Err(error) => {
            return SandboxStatus::unavailable(format!(
                "The host network namespace could not be verified: {error}"
            ))
        }
    };
    // Fixed program and positional arguments only. Verify writable workspace,
    // invisible host files, private HOME and a distinct network namespace.
    let script = "set -eu; test -f inside; test ! -e \"$1\"; test \"$HOME\" = /home/zoc-sandbox; test -z \"${ZOC_AGENT_RUNTIME_TOKEN-}\"; test -z \"${OPENAI_API_KEY-}\"; test \"$(readlink /proc/self/ns/net)\" != \"$2\"; readonly_usr=false; while read -r source target fstype options rest; do case \"$target:$options\" in /usr:ro|/usr:ro,*) readonly_usr=true;; esac; done < /proc/mounts; test \"$readonly_usr\" = true; printf private > \"$HOME/qualification\"; printf verified > qualified; printf ZOC_SANDBOX_QUALIFIED";
    let arguments = vec![
        "-c".into(),
        script.into(),
        "sandbox-probe".into(),
        outside.to_string_lossy().into_owned(),
        host_network,
    ];
    let toolchains = discover_toolchains(
        dirs::home_dir().as_deref(),
        std::env::var_os("PATH").as_deref(),
    );
    let mut command = match build_command(binary, &root, &root, "/bin/sh", &arguments, &toolchains)
    {
        Ok(command) => command,
        Err(reason) => return SandboxStatus::unavailable(reason),
    };
    match zoc_studio_hotpath::process::run_with_cancel(&mut command, PROBE_TIMEOUT, cancelled) {
        Ok(output)
            if !output.cancelled
                && !output.timed_out
                && output.status_code == Some(0)
                && output.stdout == "ZOC_SANDBOX_QUALIFIED"
                && root.join("qualified").is_file() =>
        {
            SandboxStatus::qualified()
        }
        Ok(output) if output.cancelled => {
            SandboxStatus::unavailable("Sandbox qualification was cancelled.")
        }
        Ok(output) if output.timed_out => SandboxStatus::unavailable(
            "Sandbox qualification timed out. Workspace commands remain disabled.",
        ),
        Ok(output) => SandboxStatus::unavailable(format!(
            "Bubblewrap could not enforce the required isolation. {}",
            output.stderr.trim().chars().take(600).collect::<String>()
        )),
        Err(error) => {
            SandboxStatus::unavailable(format!("Bubblewrap qualification failed: {error}"))
        }
    }
}

fn qualification(refresh: bool, mut cancelled: impl FnMut() -> bool) -> SandboxStatus {
    #[cfg(not(target_os = "linux"))]
    {
        let _ = refresh;
        let _ = &mut cancelled;
        SandboxStatus::unavailable(
            "Isolated autonomous workspace commands are not supported on this platform.",
        )
    }
    #[cfg(target_os = "linux")]
    {
        let (binary, size, modified) = match trusted_binary() {
            Ok(binary) => binary,
            Err(reason) => return SandboxStatus::unavailable(reason),
        };
        let mut cache = loop {
            if cancelled() {
                return SandboxStatus::unavailable("Sandbox qualification was cancelled.");
            }
            if let Some(cache) = QUALIFIED.try_lock() {
                break cache;
            }
            std::thread::sleep(Duration::from_millis(10));
        };
        if !refresh
            && cache.as_ref().is_some_and(|prior| {
                prior.binary == binary
                    && prior.size == size
                    && prior.modified == modified
                    && prior.verified.elapsed() < QUALIFICATION_TTL
            })
        {
            return SandboxStatus::qualified();
        }
        *cache = None;
        let status = probe(&binary, cancelled);
        if status.supported {
            *cache = Some(Qualification {
                binary,
                size,
                modified,
                verified: Instant::now(),
            });
        }
        status
    }
}

pub fn status(refresh: bool) -> SandboxStatus {
    qualification(refresh, || false)
}

/// No approved/unsandboxed bypass is accepted from the agent's request body.
pub fn prepare(
    root: &Path,
    cwd: &Path,
    program: &str,
    arguments: &[String],
    cancelled: impl FnMut() -> bool,
) -> Result<Command, String> {
    let status = qualification(false, cancelled);
    require_qualified(&status)?;
    #[cfg(target_os = "linux")]
    {
        let (binary, _, _) = trusted_binary()?;
        let toolchains = discover_toolchains(
            dirs::home_dir().as_deref(),
            std::env::var_os("PATH").as_deref(),
        );
        build_command(&binary, root, cwd, program, arguments, &toolchains)
    }
    #[cfg(not(target_os = "linux"))]
    {
        let _ = (root, cwd, program, arguments);
        Err("Workspace command isolation is unavailable.".into())
    }
}

/// Expose only the already-open, approved project tree to the editor server.
#[cfg(target_os = "linux")]
pub(crate) fn prepare_language_server(
    root: &Path,
    directory: std::fs::File,
    program: &str,
    arguments: &[String],
    mut cancelled: impl FnMut() -> bool,
) -> Result<Command, String> {
    require_qualified(&qualification(false, &mut cancelled))?;
    let (binary, _, _) = trusted_binary()?;
    let mut help = Command::new(&binary);
    help.env_clear().arg("--help");
    let result = zoc_studio_hotpath::process::run_with_cancel(&mut help, PROBE_TIMEOUT, cancelled)
        .map_err(|error| format!("Could not check the installed bubblewrap: {error}"))?;
    if result.cancelled {
        return Err("Language-server launch was cancelled.".into());
    }
    if result.timed_out || result.status_code != Some(0) || result.stdout_truncated {
        return Err("Could not check pinned workspace mount support in bubblewrap.".into());
    }
    if !result
        .stdout
        .split_whitespace()
        .any(|value| value == "--ro-bind-fd")
    {
        return Err(
            "Install a version of bubblewrap with --ro-bind-fd support to use language services."
                .into(),
        );
    }
    build_language_server_command(&binary, root, directory, program, arguments)
}

#[cfg(target_os = "linux")]
fn build_language_server_command(
    binary: &Path,
    root: &Path,
    directory: std::fs::File,
    program: &str,
    arguments: &[String],
) -> Result<Command, String> {
    use std::os::fd::{AsRawFd, FromRawFd, OwnedFd};
    use std::os::unix::process::CommandExt;

    // Do not use descriptors 0-2, which the supervisor replaces with stdio.
    let fd = unsafe { libc::fcntl(directory.as_raw_fd(), libc::F_DUPFD_CLOEXEC, 3) };
    if fd < 0 {
        return Err(std::io::Error::last_os_error().to_string());
    }
    let mount = unsafe { OwnedFd::from_raw_fd(fd) };
    let mut command = build_scoped_command(
        binary,
        root,
        root,
        program,
        arguments,
        &Toolchains::default(),
        Some(fd),
    )?;
    // Clear close-on-exec in the child only. Bubblewrap consumes the directory
    // descriptor during mount setup, and sibling launches cannot inherit it.
    unsafe {
        command.pre_exec(move || {
            if libc::fcntl(mount.as_raw_fd(), libc::F_SETFD, 0) == -1 {
                return Err(std::io::Error::last_os_error());
            }
            Ok(())
        });
    }
    Ok(command)
}

#[tauri::command]
pub async fn execution_sandbox_status(refresh: Option<bool>) -> Result<SandboxStatus, String> {
    tokio::task::spawn_blocking(move || status(refresh.unwrap_or(false)))
        .await
        .map_err(|error| error.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn argv(command: &Command) -> Vec<String> {
        command
            .get_args()
            .map(|arg| arg.to_string_lossy().into_owned())
            .collect()
    }

    #[test]
    fn command_plan_isolates_network_home_and_system_toolchains() {
        let root = tempfile::tempdir().unwrap();
        let command = build_command(
            Path::new("/usr/bin/bwrap"),
            root.path(),
            root.path(),
            "sh",
            &["-c".into(), "echo hi".into()],
            &Toolchains::default(),
        )
        .unwrap();
        let arguments = argv(&command);
        for required in [
            "--unshare-all",
            "--unshare-user",
            "--disable-userns",
            "--assert-userns-disabled",
            "--cap-drop",
            "--clearenv",
            "--die-with-parent",
            "--new-session",
        ] {
            assert!(arguments.iter().any(|arg| arg == required));
        }
        assert!(!arguments.iter().any(|arg| arg == "--share-net"
            || arg == "--dev-bind"
            || arg == "--not-a-security-boundary"));
        let writable: Vec<_> = arguments
            .windows(3)
            .filter(|args| args[0] == "--bind")
            .collect();
        assert_eq!(writable.len(), 1);
        assert_eq!(writable[0][1], root.path().to_string_lossy());
        assert_eq!(writable[0][2], root.path().to_string_lossy());
        assert!(arguments
            .windows(3)
            .any(|args| args == ["--setenv", "HOME", PRIVATE_HOME]));
        let allowed_environment = [
            "HOME",
            "TMPDIR",
            "XDG_CACHE_HOME",
            "PATH",
            "LANG",
            "LC_ALL",
            "TERM",
        ];
        for args in arguments.windows(3).filter(|args| args[0] == "--setenv") {
            assert!(allowed_environment.contains(&args[1].as_str()));
        }
        assert_eq!(command.get_envs().count(), 0);
        for args in arguments.windows(3).filter(|args| args[0] == "--ro-bind") {
            assert!(SYSTEM_TOOLCHAINS.contains(&args[1].as_str()));
            assert_eq!(args[1], args[2]);
        }
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn language_server_uses_a_pinned_read_only_directory_and_system_tools() {
        let root = tempfile::tempdir().unwrap();
        let file = std::fs::File::open(root.path()).unwrap();
        let command = build_language_server_command(
            Path::new("/usr/bin/bwrap"),
            root.path(),
            file,
            "/usr/bin/pyright-langserver",
            &["--stdio".into()],
        )
        .unwrap();
        let arguments = argv(&command);
        let mount = arguments
            .windows(3)
            .find(|args| args[0] == "--ro-bind-fd")
            .unwrap();
        assert!(mount[1].parse::<i32>().unwrap() >= 3);
        assert_eq!(mount[2], root.path().to_string_lossy());
        assert!(!arguments
            .iter()
            .any(|arg| arg == "--bind" || arg == "--share-net"));
        assert!(arguments.iter().any(|arg| arg == "--clearenv"));
        assert!(arguments.ends_with(&[
            "--".into(),
            "/usr/bin/pyright-langserver".into(),
            "--stdio".into()
        ]));
        assert_eq!(command.get_envs().count(), 0);
    }

    #[test]
    fn model_arguments_cannot_become_bubblewrap_options() {
        let root = tempfile::tempdir().unwrap();
        let input = vec![
            "--share-net".into(),
            "--bind".into(),
            "/".into(),
            "/".into(),
        ];
        let command = build_command(
            Path::new("/usr/bin/bwrap"),
            root.path(),
            root.path(),
            "--help",
            &input,
            &Toolchains::default(),
        )
        .unwrap();
        let arguments = argv(&command);
        let boundary = arguments.iter().position(|arg| arg == "--").unwrap();
        assert_eq!(
            &arguments[boundary + 1..],
            ["--help", "--share-net", "--bind", "/", "/"]
        );
    }

    #[test]
    fn isolated_worktree_is_the_only_writable_host_mount() {
        let main = tempfile::tempdir().unwrap();
        let worktree = tempfile::tempdir().unwrap();
        let nested = worktree.path().join("src");
        std::fs::create_dir(&nested).unwrap();
        let command = build_command(
            Path::new("/usr/bin/bwrap"),
            worktree.path(),
            &nested,
            "pwd",
            &[],
            &Toolchains::default(),
        )
        .unwrap();
        let arguments = argv(&command);
        assert!(!arguments.iter().any(|arg| Path::new(arg) == main.path()));
        assert!(arguments
            .windows(2)
            .any(|args| args[0] == "--chdir" && Path::new(&args[1]) == nested));
    }

    #[test]
    fn command_plan_refuses_a_working_directory_outside_the_workspace() {
        let root = tempfile::tempdir().unwrap();
        let outside = tempfile::tempdir().unwrap();
        assert!(build_command(
            Path::new("/usr/bin/bwrap"),
            root.path(),
            outside.path(),
            "pwd",
            &[],
            &Toolchains::default(),
        )
        .is_err());
    }

    #[test]
    fn cancelled_qualification_cannot_admit_a_command() {
        let root = tempfile::tempdir().unwrap();
        assert!(prepare(
            root.path(),
            root.path(),
            "touch",
            &["marker".into()],
            || true
        )
        .is_err());
        assert!(!root.path().join("marker").exists());
    }

    #[test]
    fn unavailable_status_never_claims_any_isolation() {
        let status = SandboxStatus::unavailable("namespace denied");
        assert!(!status.supported && !status.network_isolated && !status.filesystem_isolated);
        assert_eq!(status.backend, None);
        assert!(status.reason.unwrap().contains("denied"));
    }

    #[test]
    fn admission_requires_complete_native_isolation_evidence() {
        let mut status = SandboxStatus::qualified();
        assert!(require_qualified(&status).is_ok());
        status.network_isolated = false;
        assert!(require_qualified(&status).is_err());
        status.network_isolated = true;
        status.filesystem_isolated = false;
        assert!(require_qualified(&status).is_err());
        status.filesystem_isolated = true;
        status.backend = None;
        assert!(require_qualified(&status).is_err());
    }

    #[test]
    fn broad_workspace_roots_cannot_replace_private_or_system_mounts() {
        assert!(build_command(
            Path::new("/usr/bin/bwrap"),
            Path::new("/tmp"),
            Path::new("/tmp"),
            "true",
            &[],
            &Toolchains::default()
        )
        .is_err());
    }

    #[test]
    fn explicit_user_toolchains_exclude_home_credentials_and_dependency_caches() {
        let home = tempfile::tempdir().unwrap();
        let node = home.path().join(".nvm/versions/node/v25");
        std::fs::create_dir_all(node.join("bin")).unwrap();
        std::fs::write(node.join("bin/node"), "node").unwrap();
        std::fs::create_dir_all(home.path().join(".cargo/bin")).unwrap();
        std::fs::create_dir_all(home.path().join(".rustup/toolchains/stable")).unwrap();
        std::fs::write(
            home.path().join(".rustup/settings.toml"),
            "default_toolchain = \"stable\"\n",
        )
        .unwrap();
        std::fs::write(
            home.path().join(".cargo/credentials.toml"),
            "token = secret",
        )
        .unwrap();
        let path = std::env::join_paths([node.join("bin"), home.path().join(".ssh")]).unwrap();
        let toolchains = discover_toolchains(Some(home.path()), Some(&path));
        assert_eq!(toolchains.node.as_ref(), Some(&node));
        let root = tempfile::tempdir().unwrap();
        let arguments = argv(
            &build_command(
                Path::new("/usr/bin/bwrap"),
                root.path(),
                root.path(),
                "pnpm",
                &[],
                &toolchains,
            )
            .unwrap(),
        );
        let optional: Vec<_> = arguments
            .windows(3)
            .filter(|args| args[0] == "--ro-bind" && args[2].contains("zoc-"))
            .collect();
        assert_eq!(optional.len(), 3);
        assert!(arguments
            .windows(3)
            .any(|args| args == ["--setenv", "CARGO_HOME", "/home/zoc-sandbox/.cargo"]));
        assert!(!arguments
            .iter()
            .any(|arg| arg == home.path().to_str().unwrap()
                || arg.contains("credentials")
                || arg.contains(".cargo/registry")
                || arg.contains(".ssh")));
    }

    #[cfg(unix)]
    #[test]
    fn user_toolchain_symlinks_cannot_mount_an_outside_directory() {
        let home = tempfile::tempdir().unwrap();
        let outside = tempfile::tempdir().unwrap();
        std::fs::create_dir(home.path().join(".cargo")).unwrap();
        std::os::unix::fs::symlink(outside.path(), home.path().join(".cargo/bin")).unwrap();
        assert!(discover_toolchains(Some(home.path()), None)
            .cargo_bin
            .is_none());
    }

    #[cfg(target_os = "linux")]
    #[test]
    #[ignore = "integration: requires unrestricted Linux user/mount/network namespaces and system bubblewrap"]
    fn integration_linux_bubblewrap_enforces_required_isolation() {
        let (binary, _, _) = trusted_binary().expect("system bubblewrap");
        let status = probe(&binary, || false);
        assert!(status.supported, "{:?}", status.reason);
        assert!(status.filesystem_isolated && status.network_isolated);
    }

    #[cfg(target_os = "linux")]
    #[test]
    #[ignore = "integration: requires unrestricted Linux namespaces and bubblewrap with --ro-bind-fd"]
    fn integration_linux_language_server_pinned_read_only_mount() {
        let fixture = tempfile::tempdir().unwrap();
        let root = fixture.path().canonicalize().unwrap().join("workspace");
        std::fs::create_dir(&root).unwrap();
        std::fs::write(root.join("approved"), "approved bytes").unwrap();
        let mounted = std::fs::File::open(&root).unwrap();
        let network = std::fs::read_link("/proc/self/ns/net").unwrap();
        let arguments = vec![
            "-c".into(),
            concat!(
                "set -eu; ",
                "test \"$(cat approved)\" = \"approved bytes\"; ",
                "test ! -e replacement; ",
                "test \"$HOME\" = /home/zoc-sandbox; ",
                "test -z \"${ZOC_AGENT_RUNTIME_TOKEN-}\"; ",
                "test \"$(readlink /proc/self/ns/net)\" != \"$1\"; ",
                "for entry in /proc/self/fd/*; do ",
                "case \"$(readlink \"$entry\" 2>/dev/null || :)\" in ",
                "*/previous-workspace) exit 1;; esac; done; ",
                "if touch write-attempt 2>/dev/null; then exit 1; fi; ",
                "printf ZOC_LSP_MOUNT_QUALIFIED"
            )
            .into(),
            "language-service-probe".into(),
            network.to_string_lossy().into_owned(),
        ];
        let mut command = prepare_language_server(&root, mounted, "/bin/sh", &arguments, || false)
            .expect("qualified language-service sandbox");
        let old = root.with_file_name("previous-workspace");
        std::fs::rename(&root, &old).unwrap();
        std::fs::create_dir(&root).unwrap();
        std::fs::write(root.join("replacement"), "other bytes").unwrap();
        let output =
            zoc_studio_hotpath::process::run_with_cancel(&mut command, PROBE_TIMEOUT, || false)
                .unwrap();
        assert!(!output.timed_out && !output.cancelled);
        assert_eq!(output.status_code, Some(0), "{}", output.stderr);
        assert_eq!(output.stdout, "ZOC_LSP_MOUNT_QUALIFIED");
        assert!(!old.join("write-attempt").exists());
        assert!(!root.join("write-attempt").exists());
    }
}
