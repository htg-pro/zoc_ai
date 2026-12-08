//! Git commands owned by the run manager. Supervised Git actions use SystemGitRunner.
use std::collections::BTreeSet;
use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;

use crate::git::{captured_git, GitError, GitRunner, GIT_COMMAND_TIMEOUT};
use zoc_studio_hotpath::process::OUTPUT_LIMIT_BYTES;

pub(crate) struct WorktreeGit;

fn failure(message: impl Into<String>) -> GitError {
    GitError::CommandFailed {
        subcommand: "worktree".into(),
        output: message.into(),
    }
}

fn git_command(root: &Path) -> Result<Command, GitError> {
    let mut command = Command::new("/usr/bin/git");
    command.current_dir(root).env_clear().envs([
        ("PATH", "/usr/bin:/bin"),
        ("LC_ALL", "C"),
        ("GIT_CONFIG_NOSYSTEM", "1"),
        ("GIT_CONFIG_GLOBAL", "/dev/null"),
        ("GIT_ATTR_NOSYSTEM", "1"),
        ("GIT_LITERAL_PATHSPECS", "1"),
        ("GIT_ALLOW_PROTOCOL", ""),
        ("GIT_NO_LAZY_FETCH", "1"),
        ("GIT_TERMINAL_PROMPT", "0"),
    ]);
    command.args(["--no-pager", "--no-optional-locks", "--no-replace-objects"]);
    for setting in [
        "core.hooksPath=/dev/null",
        "core.fsmonitor=false",
        "core.attributesFile=/dev/null",
        "hook.post-checkout.enabled=false",
        "hook.post-index-change.enabled=false",
        "hook.reference-transaction.enabled=false",
        "submodule.recurse=false",
        "index.threads=1",
        "core.splitIndex=false",
        "checkout.workers=1",
        "maintenance.auto=false",
        "gc.auto=0",
        "protocol.allow=never",
        "diff.ignoreSubmodules=all",
    ] {
        command.args(["-c", setting]);
    }
    restrict_process(&mut command).map_err(|detail| GitError::GitUnavailable { detail })?;
    Ok(command)
}

fn registration_target(directory: &Path, name: &str, prefix: &str) -> Result<PathBuf, GitError> {
    let bytes = super::review::snapshot(directory, name)?
        .ok_or_else(|| failure(format!("Missing Git registration file {name}.")))?;
    let text =
        std::str::from_utf8(&bytes).map_err(|_| failure("Invalid Git registration path."))?;
    let text = text.strip_suffix('\n').unwrap_or(text);
    let target = text
        .strip_prefix(prefix)
        .filter(|path| !path.is_empty())
        .ok_or_else(|| failure(format!("Invalid Git registration file {name}.")))?;
    directory
        .join(target)
        .canonicalize()
        .map_err(|error| failure(error.to_string()))
}

/// Verify both ends. Different linked worktrees share the same object database and
/// can even resolve identical commits; only this private gitdir owns this index.
pub(super) fn registered_git_dir(tree: &Path, common: &Path) -> Result<PathBuf, GitError> {
    let registry = common.join("worktrees");
    let private = registration_target(tree, ".git", "gitdir: ")?;
    if private.parent() != Some(registry.as_path())
        || registration_target(&private, "gitdir", "")? != tree.join(".git")
        || registration_target(&private, "commondir", "")? != common
    {
        return Err(failure("The linked worktree's Git registration no longer matches its directory and repository."));
    }
    Ok(private)
}

impl WorktreeGit {
    pub(super) fn bytes(
        &self,
        root: &Path,
        args: &[&str],
        accepted: &[i32],
        limit: usize,
    ) -> Result<Vec<u8>, GitError> {
        self.checked_bytes(root, args, accepted, limit, None)
    }

    fn checked_bytes(
        &self,
        root: &Path,
        args: &[&str],
        accepted: &[i32],
        limit: usize,
        storage: Option<(&Path, &Path)>,
    ) -> Result<Vec<u8>, GitError> {
        let mut command = git_command(root)?;
        if let Some((private, common)) = storage {
            command
                .env("GIT_DIR", private)
                .env("GIT_COMMON_DIR", common)
                .env("GIT_INDEX_FILE", private.join("index"));
        }
        if matches!(args.first(), Some(&"read-tree" | &"diff" | &"switch"))
            && !args.contains(&"--no-index")
        {
            // Driver names can be conditional on the worktree path or current branch.
            // Keep Git's built-in attribute conversions and expose the committed bytes of
            // files which normally require an external filter (for example LFS pointers).
            let mut config = git_command(root)?;
            config.args(["config", "--null", "--name-only", "--list"]);
            let raw = captured_git(
                &mut config,
                "config",
                GIT_COMMAND_TIMEOUT,
                OUTPUT_LIMIT_BYTES,
                &[0],
            )?;
            let mut drivers = BTreeSet::new();
            for key in raw
                .split(|&byte| byte == 0)
                .filter_map(|key| key.strip_prefix(b"filter."))
            {
                let key = std::str::from_utf8(key)
                    .map_err(|_| failure("A Git filter name is not valid UTF-8."))?;
                if let Some((driver, "process" | "clean" | "smudge" | "required")) =
                    key.rsplit_once('.')
                {
                    drivers.insert(driver);
                }
            }
            for driver in drivers {
                for value in ["clean=", "smudge=", "process=", "required=false"] {
                    command.arg("-c").arg(format!("filter.{driver}.{value}"));
                }
            }
        }
        // Worktree-local config must not redirect writes performed by these builtins.
        if matches!(
            args,
            ["read-tree" | "switch", ..]
                | ["worktree", "add" | "remove", ..]
                | ["branch", "-D", ..]
        ) {
            command.env("GIT_WORK_TREE", root);
        }
        command.args(args);
        captured_git(
            &mut command,
            args.first().copied().unwrap_or("git"),
            GIT_COMMAND_TIMEOUT,
            limit,
            accepted,
        )
    }
}

impl GitRunner for WorktreeGit {
    fn run(&self, root: &Path, args: &[&str]) -> Result<String, GitError> {
        let bytes = self.bytes(root, args, &[0], OUTPUT_LIMIT_BYTES)?;
        String::from_utf8(bytes)
            .map_err(|_| failure("Git returned paths or metadata that are not valid UTF-8."))
    }

    fn add_worktree(
        &self,
        root: &Path,
        branch: &str,
        path: &str,
        base: &str,
    ) -> Result<(), GitError> {
        // Each operation is a single Git builtin. The familiar "worktree add -b"
        // would spawn two Git children before running the checkout hooks.
        if !self
            .run(root, &["branch", "--list", branch])?
            .trim()
            .is_empty()
        {
            return Err(failure(format!(
                "The branch {branch} already exists. Choose a new task."
            )));
        }
        let directory = Path::new(path);
        let common =
            super::absolute_git_path(root, &self.run(root, &["rev-parse", "--git-common-dir"])?)?;
        let registry = common.join("worktrees");
        match fs::symlink_metadata(&registry) {
            Ok(metadata) if metadata.is_dir() => {}
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
            _ => {
                return Err(failure(
                    "Git's worktree registry must be a directory inside the repository.",
                ))
            }
        }
        fs::create_dir_all(
            directory
                .parent()
                .ok_or_else(|| failure("The worktree has no parent directory."))?,
        )
        .map_err(|error| failure(error.to_string()))?;
        fs::create_dir(directory)
            .map_err(|error| failure(format!("Could not reserve {path}: {error}")))?;
        let expected = super::directory_identity(
            &fs::symlink_metadata(directory).map_err(|error| failure(error.to_string()))?,
        )?;
        if let Err(error) = self.run(
            root,
            &[
                "worktree",
                "add",
                "--detach",
                "--no-checkout",
                "--",
                path,
                base,
            ],
        ) {
            // Remove only our empty reservation. Git owns any partial registration.
            if fs::symlink_metadata(directory)
                .ok()
                .and_then(|meta| super::directory_identity(&meta).ok())
                == Some(expected)
            {
                let _ = fs::remove_dir(directory);
            }
            return Err(error);
        }

        // A retained checkout can only be captured once it is on its run branch.
        // An interrupted setup therefore remains visibly detached, even after restart.
        let private = registered_git_dir(directory, &common)?;
        let run_builtin = |args: &[&str]| {
            if registered_git_dir(directory, &common)? != private
                || super::directory_identity(
                    &fs::symlink_metadata(directory).map_err(|error| failure(error.to_string()))?,
                )? != expected
            {
                return Err(failure("The worktree changed during checkout."));
            }
            self.checked_bytes(
                directory,
                args,
                &[0],
                OUTPUT_LIMIT_BYTES,
                Some((&private, &common)),
            )
        };
        let result = run_builtin(&["read-tree", "-m", "-u", "HEAD"])
            .and_then(|_| run_builtin(&["switch", "--no-guess", "--no-track", "-c", branch]));
        if let Err(error) = result {
            return Err(failure(format!("Could not finish the checkout at {path}. Inspect the retained worktree before retrying. {error:?}")));
        }
        Ok(())
    }
}

#[cfg(all(
    target_os = "linux",
    any(target_arch = "x86_64", target_arch = "aarch64")
))]
fn restrict_process(command: &mut Command) -> Result<(), String> {
    use libc::{BPF_ABS, BPF_JEQ, BPF_JMP, BPF_K, BPF_LD, BPF_RET, BPF_W};
    use std::os::unix::process::CommandExt;
    let instruction = |code: u32, k: u32, jt: u8, jf: u8| libc::sock_filter {
        code: code as u16,
        jt,
        jf,
        k,
    };
    #[cfg(target_arch = "x86_64")]
    let audit_arch = 0xc000003e; // AUDIT_ARCH_X86_64
    #[cfg(target_arch = "aarch64")]
    let audit_arch = 0xc00000b7; // AUDIT_ARCH_AARCH64
    let deny = libc::SECCOMP_RET_ERRNO | libc::EPERM as u32;
    let mut filter = vec![
        instruction(
            BPF_LD | BPF_W | BPF_ABS,
            std::mem::offset_of!(libc::seccomp_data, arch) as u32,
            0,
            0,
        ),
        instruction(BPF_JMP | BPF_JEQ | BPF_K, audit_arch, 1, 0),
        instruction(BPF_RET | BPF_K, deny, 0, 0),
        instruction(
            BPF_LD | BPF_W | BPF_ABS,
            std::mem::offset_of!(libc::seccomp_data, nr) as u32,
            0,
            0,
        ),
    ];
    #[cfg(target_arch = "x86_64")]
    {
        // The x32 ABI shares the architecture ID and marks syscall numbers with bit 30.
        filter.push(instruction(
            BPF_JMP | libc::BPF_JSET | BPF_K,
            0x40000000,
            0,
            1,
        ));
        filter.push(instruction(BPF_RET | BPF_K, deny, 0, 0));
    }
    for syscall in [
        libc::SYS_clone,
        libc::SYS_clone3,
        #[cfg(target_arch = "x86_64")]
        libc::SYS_fork,
        #[cfg(target_arch = "x86_64")]
        libc::SYS_vfork,
        libc::SYS_socket,
        libc::SYS_socketpair,
        libc::SYS_connect,
        libc::SYS_io_uring_setup,
    ] {
        filter.push(instruction(BPF_JMP | BPF_JEQ | BPF_K, syscall as u32, 0, 1));
        filter.push(instruction(BPF_RET | BPF_K, deny, 0, 0));
    }
    filter.push(instruction(BPF_RET | BPF_K, libc::SECCOMP_RET_ALLOW, 0, 0));
    // SAFETY: all allocation happens in the parent. The pre-exec hook only makes
    // prctl syscalls; the kernel copies the live filter before the child execs Git.
    unsafe {
        command.pre_exec(move || {
            let rules = libc::sock_fprog {
                len: filter.len() as u16,
                filter: filter.as_ptr().cast_mut(),
            };
            if libc::prctl(libc::PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0) != 0
                || libc::prctl(libc::PR_SET_SECCOMP, libc::SECCOMP_MODE_FILTER, &rules) != 0
            {
                return Err(std::io::Error::last_os_error());
            }
            Ok(())
        });
    }
    Ok(())
}

#[cfg(not(all(
    target_os = "linux",
    any(target_arch = "x86_64", target_arch = "aarch64")
)))]
fn restrict_process(_: &mut Command) -> Result<(), String> {
    Err("Automatic Git worktrees require Linux x86-64 or ARM64 process isolation.".into())
}

#[cfg(all(
    test,
    target_os = "linux",
    any(target_arch = "x86_64", target_arch = "aarch64")
))]
mod tests {
    use super::*;
    use crate::git::SystemGitRunner;
    use crate::worktree::{capture_with, create_with, tests::temp_repo, RunRoots};

    // An unavailable filter proves the checkout uses its stored bytes. The other
    // file checks that native Git attribute conversion remains in effect.
    #[test]
    fn automatic_checkout_preserves_pointer_bytes_native_attributes_and_review_reads() {
        let repo = temp_repo();
        let root = repo.path();
        let pointer = b"version https://git-lfs.github.com/spec/v1\noid sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\nsize 16\n";
        fs::write(
            root.join(".gitattributes"),
            "*.pointer filter=fixture\n*.txt text eol=crlf\n",
        )
        .unwrap();
        fs::write(root.join("example.pointer"), pointer).unwrap();
        SystemGitRunner
            .run(root, &["add", ".gitattributes", "example.pointer"])
            .unwrap();
        SystemGitRunner
            .run(root, &["commit", "-qm", "attributes"])
            .unwrap();
        for (key, value) in [
            ("filter.fixture.required", "true"),
            ("filter.fixture.process", "/zoc-unavailable-fixture-filter"),
            ("core.fsmonitor", "/zoc-unavailable-fixture-monitor"),
            ("core.hooksPath", "/zoc-unavailable-fixture-hooks"),
        ] {
            SystemGitRunner.run(root, &["config", key, value]).unwrap();
        }
        let checkout = create_with(&WorktreeGit, root, "filters").unwrap();
        let retained = Path::new(&checkout.root);
        assert_eq!(fs::read(retained.join("example.pointer")).unwrap(), pointer);
        assert_eq!(fs::read(retained.join("a.txt")).unwrap(), b"one\r\ntwo\r\n");
        fs::write(retained.join("a.txt"), b"updated\r\n").unwrap();
        assert_eq!(
            WorktreeGit
                .run(
                    retained,
                    &[
                        "diff",
                        "--no-ext-diff",
                        "--no-textconv",
                        "--name-only",
                        "HEAD",
                        "--"
                    ]
                )
                .unwrap(),
            "a.txt\n"
        );
        let saved =
            capture_with(&WorktreeGit, root, &RunRoots::default(), "filters", None).unwrap();
        assert_eq!(saved.branch, "zoc/run/filters");
        assert_eq!(
            WorktreeGit
                .run(root, &["config", "--get", "core.hooksPath"])
                .unwrap()
                .trim(),
            "/dev/null"
        );
        assert_eq!(
            WorktreeGit
                .run(root, &["config", "--get", "hook.post-checkout.enabled"])
                .unwrap()
                .trim(),
            "false"
        );
        assert_eq!(
            SystemGitRunner
                .run(root, &["config", "--get", "core.hooksPath"])
                .unwrap()
                .trim(),
            "/zoc-unavailable-fixture-hooks"
        );
    }

    #[test]
    fn incomplete_detached_checkout_and_preexisting_branches_cannot_be_adopted() {
        let repo = temp_repo();
        let root = repo.path();
        SystemGitRunner
            .run(root, &["branch", "zoc/run/existing"])
            .unwrap();
        assert!(create_with(&WorktreeGit, root, "existing").is_err());
        assert!(!root.join(".zoc/worktrees/existing").exists());
        let owner = "interrupted";
        let path = root.join(".zoc/worktrees").join(owner);
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        WorktreeGit
            .run(
                root,
                &[
                    "worktree",
                    "add",
                    "--detach",
                    "--no-checkout",
                    "--",
                    path.to_str().unwrap(),
                    "HEAD",
                ],
            )
            .unwrap();
        fs::write(path.join("progress"), b"retained").unwrap();
        assert!(create_with(&WorktreeGit, root, owner).is_err());
        assert_eq!(fs::read(path.join("progress")).unwrap(), b"retained");
        assert_eq!(
            SystemGitRunner
                .run(root, &["branch", "--list", "zoc/run/interrupted"])
                .unwrap(),
            ""
        );
    }

    #[test]
    fn separated_git_storage_can_use_relative_registration_and_keeps_one_private_index() {
        let repo = temp_repo();
        let main = repo.path();
        for (key, value) in [
            ("worktree.useRelativePaths", "true"),
            ("core.splitIndex", "true"),
        ] {
            SystemGitRunner.run(main, &["config", key, value]).unwrap();
        }
        let checkout = create_with(&WorktreeGit, main, "relative").unwrap();
        let tree = Path::new(&checkout.root);
        let common = main.join(".git").canonicalize().unwrap();
        let git_dir = registered_git_dir(tree, &common).unwrap();
        assert!(git_dir.join("index").is_file());
        assert!(fs::read_dir(&git_dir).unwrap().all(|entry| {
            !entry
                .unwrap()
                .file_name()
                .to_string_lossy()
                .starts_with("sharedindex.")
        }));
        assert!(!tree.join("index").exists());
        assert!(SystemGitRunner
            .run(tree, &["status", "--porcelain"])
            .unwrap()
            .is_empty());
    }

    #[test]
    fn guarded_git_refuses_a_builtin_operation_that_requires_child_processes() {
        let repo = temp_repo();
        let path = repo.path().join("unpublished");
        assert!(WorktreeGit
            .run(
                repo.path(),
                &[
                    "worktree",
                    "add",
                    "-b",
                    "requires-child",
                    path.to_str().unwrap(),
                    "HEAD"
                ]
            )
            .is_err());
        assert_eq!(
            SystemGitRunner
                .run(repo.path(), &["branch", "--list", "requires-child"])
                .unwrap(),
            ""
        );
        assert!(!path.exists());
    }
}
