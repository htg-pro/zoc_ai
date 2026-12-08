//! Kernel-enforced limits for one bounded task's isolated command tree.

use serde::{Deserialize, Serialize};

#[derive(Clone, Copy, Debug, Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub(crate) struct Limits {
    cpu_percent: u32,
    #[serde(rename = "memoryMiB")]
    memory_mib: u32,
    max_processes: u32,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub(crate) struct Budget {
    task_id: String,
    limits: Limits,
}

impl Budget {
    fn validate(&self) -> Result<(), String> {
        if self.task_id.is_empty()
            || self.task_id.len() > 128
            || !self
                .task_id
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-'))
        {
            return Err("The command resource budget has an invalid task identity.".into());
        }
        let Limits {
            cpu_percent,
            memory_mib,
            max_processes,
        } = self.limits;
        if !(1..=800).contains(&cpu_percent)
            || !(64..=65_536).contains(&memory_mib)
            || !(8..=512).contains(&max_processes)
        {
            return Err(
                "The task command resource limits are outside their supported ranges.".into(),
            );
        }
        Ok(())
    }
}

#[derive(Serialize)]
pub(crate) struct Status {
    supported: bool,
    reason: Option<String>,
}

pub(crate) fn status() -> Status {
    let reason = platform::root().err();
    Status {
        supported: reason.is_none(),
        reason,
    }
}

pub(crate) use platform::CommandGroup;

#[cfg(target_os = "linux")]
mod platform {
    use super::{Budget, Limits};
    use parking_lot::Mutex;
    use std::collections::HashSet;
    use std::ffi::CString;
    use std::fs::{self, File, OpenOptions};
    use std::io::{self, Write};
    use std::os::fd::AsRawFd;
    use std::os::unix::ffi::OsStrExt;
    use std::os::unix::fs::MetadataExt;
    use std::os::unix::process::CommandExt;
    use std::path::{Path, PathBuf};
    use std::process::Command;
    use std::sync::atomic::{AtomicU64, Ordering};
    use std::sync::OnceLock;
    use std::time::{Duration, Instant};

    const DELEGATE: &str = "ZOC_TASK_CGROUP_ROOT";
    const MOUNT: &str = "/sys/fs/cgroup";
    const PERIOD_US: u32 = 100_000;
    static NEXT: AtomicU64 = AtomicU64::new(0);
    static ACTIVE: OnceLock<Mutex<HashSet<String>>> = OnceLock::new();

    fn active_groups() -> &'static Mutex<HashSet<String>> {
        ACTIVE.get_or_init(Mutex::default)
    }

    pub(super) fn root() -> Result<PathBuf, String> {
        let config = std::env::var_os(DELEGATE).ok_or_else(|| {
            "Task command limits require a delegated Linux cgroup v2 and ZOC_TASK_CGROUP_ROOT."
                .to_string()
        })?;
        let root = fs::canonicalize(config)
            .map_err(|_| "The configured task cgroup delegation does not exist.".to_string())?;
        let relative = root
            .strip_prefix(MOUNT)
            .ok()
            .filter(|relative| !relative.as_os_str().is_empty())
            .ok_or_else(|| {
                "Choose a dedicated task delegation below /sys/fs/cgroup.".to_string()
            })?;
        let path = CString::new(root.as_os_str().as_bytes()).map_err(|error| error.to_string())?;
        let mut fs_info = std::mem::MaybeUninit::<libc::statfs>::uninit();
        // SAFETY: statfs writes to the provided struct on success; the C path is terminated.
        if unsafe { libc::statfs(path.as_ptr(), fs_info.as_mut_ptr()) } != 0
            || unsafe { fs_info.assume_init() }.f_type != libc::CGROUP2_SUPER_MAGIC
        {
            return Err("The configured task delegation is not on a cgroup v2 filesystem.".into());
        }
        let metadata = fs::metadata(&root).map_err(|error| error.to_string())?;
        if !metadata.is_dir() || metadata.uid() != unsafe { libc::geteuid() } {
            return Err("The task cgroup delegation must belong to the desktop user.".into());
        }
        let expected = Path::new("/").join(relative);
        let current = fs::read_to_string("/proc/self/cgroup").map_err(|error| error.to_string())?;
        if !current.lines().any(|line| {
            line.strip_prefix("0::")
                .map(Path::new)
                .is_some_and(|path| path.starts_with(&expected) && path != expected)
        }) {
            return Err("Start the desktop in a child of its delegated task cgroup.".into());
        }
        let controllers = fs::read_to_string(root.join("cgroup.subtree_control"))
            .map_err(|error| error.to_string())?;
        if !["cpu", "memory", "pids"]
            .iter()
            .all(|need| controllers.split_whitespace().any(|part| part == *need))
            || OpenOptions::new()
                .write(true)
                .open(root.join("cgroup.procs"))
                .is_err()
        {
            return Err(
                "Delegate the CPU, memory and pids controllers to the desktop user.".into(),
            );
        }
        if !root.join("cgroup.kill").is_file() {
            return Err("Task command limits require a kernel with cgroup.kill support.".into());
        }
        Ok(root)
    }

    fn control(path: &Path, key: &str, value: &str) -> io::Result<()> {
        OpenOptions::new()
            .write(true)
            .open(path.join(key))?
            .write_all(value.as_bytes())
    }

    fn configure(path: &Path, limits: Limits) -> io::Result<()> {
        control(
            path,
            "cpu.max",
            &format!("{} {PERIOD_US}", limits.cpu_percent * (PERIOD_US / 100)),
        )?;
        control(
            path,
            "memory.max",
            &(u64::from(limits.memory_mib) << 20).to_string(),
        )?;
        control(path, "memory.oom.group", "1")?;
        if path.join("memory.swap.max").exists() {
            control(path, "memory.swap.max", "0")?;
        }
        control(path, "pids.max", &limits.max_processes.to_string())?;
        // No command has started. Opening the control proves cleanup is supported.
        OpenOptions::new()
            .write(true)
            .open(path.join("cgroup.kill"))?;
        Ok(())
    }

    fn event(path: &Path, file: &str, key: &str) -> io::Result<bool> {
        fs::read_to_string(path.join(file))?
            .lines()
            .find_map(|line| {
                let (name, count) = line.split_once(' ')?;
                (name == key).then(|| count.parse::<u64>())
            })
            .and_then(Result::ok)
            .map(|count| count > 0)
            .ok_or_else(|| io::Error::new(io::ErrorKind::InvalidData, "missing cgroup event"))
    }

    pub(crate) struct CommandGroup {
        task_id: String,
        path: PathBuf,
        cleaned: bool,
    }

    impl CommandGroup {
        pub(crate) fn create(budget: &Budget) -> Result<Self, String> {
            budget.validate()?;
            let root = root()?;
            if !active_groups().lock().insert(budget.task_id.clone()) {
                return Err("Wait for this task's resource-limited command to finish.".into());
            }
            let group = Self::create_in(&root, budget);
            if group.is_err() {
                active_groups().lock().remove(&budget.task_id);
            }
            group.map_err(|error| {
                format!("Could not apply the task command resource limits: {error}")
            })
        }

        fn create_in(root: &Path, budget: &Budget) -> io::Result<Self> {
            let path = (0..16)
                .find_map(|_| {
                    let number = NEXT.fetch_add(1, Ordering::Relaxed);
                    let path = root.join(format!("zoc-command-{}-{number}", std::process::id()));
                    match fs::create_dir(&path) {
                        Ok(()) => Some(Ok(path)),
                        Err(error) if error.kind() == io::ErrorKind::AlreadyExists => None,
                        Err(error) => Some(Err(error)),
                    }
                })
                .ok_or_else(|| {
                    io::Error::new(io::ErrorKind::AlreadyExists, "cgroup names exhausted")
                })??;
            if let Err(error) = configure(&path, budget.limits) {
                let _ = fs::remove_dir(&path);
                return Err(error);
            }
            Ok(Self {
                task_id: budget.task_id.clone(),
                path,
                cleaned: false,
            })
        }

        pub(crate) fn attach(&self, command: &mut Command) -> io::Result<()> {
            let file: File = OpenOptions::new()
                .write(true)
                .open(self.path.join("cgroup.procs"))?;
            // SAFETY: the only child-side operation is an async-signal-safe write to an
            // inherited, close-on-exec descriptor. A failed move prevents exec entirely.
            unsafe {
                command.pre_exec(move || {
                    let written = libc::write(file.as_raw_fd(), b"0".as_ptr().cast(), 1);
                    if written != 1 {
                        return Err(io::Error::last_os_error());
                    }
                    Ok(())
                });
            }
            Ok(())
        }

        pub(crate) fn finish(mut self) -> Result<Option<&'static str>, String> {
            self.stop()
                .map_err(|error| format!("Could not stop the task command cgroup: {error}"))?;
            let outcome = (|| -> io::Result<_> {
                if event(&self.path, "memory.events", "oom")?
                    || event(&self.path, "memory.events", "oom_kill")?
                {
                    return Ok(Some("The command reached the task's memory limit."));
                }
                if event(&self.path, "pids.events", "max")? {
                    return Ok(Some(
                        "The command reached the task's process and thread limit.",
                    ));
                }
                Ok(None)
            })();
            self.cleanup()
                .map_err(|error| format!("Could not clean up the task command cgroup: {error}"))?;
            outcome
                .map_err(|error| format!("Could not read task command resource evidence: {error}"))
        }

        fn stop(&self) -> io::Result<()> {
            control(&self.path, "cgroup.kill", "1")?;
            let deadline = Instant::now() + Duration::from_millis(300);
            while event(&self.path, "cgroup.events", "populated")? {
                if Instant::now() >= deadline {
                    return Err(io::Error::new(
                        io::ErrorKind::TimedOut,
                        "cgroup remained active",
                    ));
                }
                std::thread::sleep(Duration::from_millis(10));
            }
            Ok(())
        }

        fn cleanup(&mut self) -> io::Result<()> {
            if self.cleaned {
                return Ok(());
            }
            control(&self.path, "cgroup.kill", "1")?;
            let deadline = Instant::now() + Duration::from_millis(300);
            loop {
                match fs::remove_dir(&self.path) {
                    Ok(()) => break,
                    Err(error) if error.kind() == io::ErrorKind::NotFound => break,
                    Err(error)
                        if error.raw_os_error() == Some(libc::EBUSY)
                            && Instant::now() < deadline =>
                    {
                        std::thread::sleep(Duration::from_millis(10));
                    }
                    Err(error) => return Err(error),
                }
            }
            self.cleaned = true;
            active_groups().lock().remove(&self.task_id);
            Ok(())
        }
    }

    impl Drop for CommandGroup {
        fn drop(&mut self) {
            if let Err(error) = self.cleanup() {
                tracing::error!(%error, "Task command cgroup cleanup failed");
            }
        }
    }

    #[cfg(test)]
    mod tests {
        use super::*;

        fn budget() -> Budget {
            serde_json::from_value(serde_json::json!({
                "taskId": "test-task",
                "limits": { "cpuPercent": 75, "memoryMiB": 128, "maxProcesses": 12 }
            }))
            .unwrap()
        }

        #[test]
        fn limits_configure_all_controllers_and_read_kernel_events() {
            let temp = tempfile::tempdir().unwrap();
            let path = temp.path();
            for entry in [
                "cpu.max",
                "memory.max",
                "memory.oom.group",
                "memory.swap.max",
                "pids.max",
                "cgroup.kill",
            ] {
                File::create(path.join(entry)).unwrap();
            }
            configure(path, budget().limits).unwrap();
            assert_eq!(
                fs::read_to_string(path.join("cpu.max")).unwrap(),
                "75000 100000"
            );
            assert_eq!(
                fs::read_to_string(path.join("memory.max")).unwrap(),
                "134217728"
            );
            assert_eq!(
                fs::read_to_string(path.join("memory.oom.group")).unwrap(),
                "1"
            );
            assert_eq!(
                fs::read_to_string(path.join("memory.swap.max")).unwrap(),
                "0"
            );
            assert_eq!(fs::read_to_string(path.join("pids.max")).unwrap(), "12");
            fs::write(path.join("memory.events"), "max 9\noom 0\noom_kill 1\n").unwrap();
            assert!(!event(path, "memory.events", "oom").unwrap());
            assert!(event(path, "memory.events", "oom_kill").unwrap());
            assert!(event(path, "pids.events", "max").is_err());
            fs::remove_file(path.join("cgroup.kill")).unwrap();
            assert!(configure(path, budget().limits).is_err());
        }

        #[test]
        fn native_budget_validation_rejects_invalid_limits_and_identity() {
            let mut budget = budget();
            assert!(budget.validate().is_ok());
            budget.limits.max_processes = 0;
            assert!(budget.validate().is_err());
            budget.limits.max_processes = 12;
            budget.task_id = "../other".into();
            assert!(budget.validate().is_err());
        }

        #[test]
        #[ignore = "requires a writable delegated cgroup v2 and a child desktop process group"]
        fn integration_linux_task_command_resources() {
            let project = tempfile::tempdir().unwrap();
            let root = project.path().canonicalize().unwrap();
            let mut budget = budget();
            budget.limits.max_processes = 8;
            let group = CommandGroup::create(&budget).unwrap();
            let path = group.path.clone();
            let mut command = crate::command_sandbox::prepare(
                &root,
                &root,
                "/bin/sh",
                &[
                    "-c".into(),
                    "for i in 1 2 3 4 5 6 7 8 9 10; do sleep 10 & done; wait".into(),
                ],
                || false,
            )
            .unwrap();
            group.attach(&mut command).unwrap();
            zoc_studio_hotpath::process::run(&mut command, Duration::from_millis(500)).unwrap();
            assert_eq!(
                group.finish().unwrap(),
                Some("The command reached the task's process and thread limit.")
            );
            assert!(!path.exists());

            budget.limits.max_processes = 32;
            let memory = CommandGroup::create(&budget).unwrap();
            let mut command = crate::command_sandbox::prepare(
                &root,
                &root,
                "/usr/bin/python3",
                &[
                    "-I".into(),
                    "-c".into(),
                    "bytearray(192 * 1024 * 1024)".into(),
                ],
                || false,
            )
            .unwrap();
            memory.attach(&mut command).unwrap();
            let output =
                zoc_studio_hotpath::process::run(&mut command, Duration::from_secs(5)).unwrap();
            assert_ne!(output.status_code, Some(0));
            assert_eq!(
                memory.finish().unwrap(),
                Some("The command reached the task's memory limit.")
            );

            budget.limits.cpu_percent = 5;
            let cpu = CommandGroup::create(&budget).unwrap();
            let mut command = crate::command_sandbox::prepare(
                &root,
                &root,
                "/bin/sh",
                &["-c".into(), "while :; do :; done".into()],
                || false,
            )
            .unwrap();
            cpu.attach(&mut command).unwrap();
            let output =
                zoc_studio_hotpath::process::run(&mut command, Duration::from_millis(500)).unwrap();
            assert!(output.timed_out);
            assert!(event(&cpu.path, "cpu.stat", "nr_throttled").unwrap());
            assert_eq!(cpu.finish().unwrap(), None);
        }
    }
}

#[cfg(not(target_os = "linux"))]
mod platform {
    use super::Budget;
    use std::{io, path::PathBuf, process::Command};

    const REASON: &str = "Task command resource limits require Linux cgroup v2.";

    pub(super) fn root() -> Result<PathBuf, String> {
        Err(REASON.into())
    }

    pub(crate) struct CommandGroup;

    impl CommandGroup {
        pub(crate) fn create(budget: &Budget) -> Result<Self, String> {
            budget.validate()?;
            Err(REASON.into())
        }

        pub(crate) fn attach(&self, _command: &mut Command) -> io::Result<()> {
            Err(io::Error::other(REASON))
        }

        pub(crate) fn finish(self) -> Result<Option<&'static str>, String> {
            Err(REASON.into())
        }
    }
}
