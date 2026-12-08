//! Bounded subprocess execution for native command tools and checks.
//!
//! A working directory is not a sandbox. This runner only owns lifecycle and output: a Unix process
//! group or Windows Job Object keeps descendants with the command, and nonblocking pipe drains
//! keep a descendant's inherited output handle from defeating the command deadline.

use std::io::{self, Read};
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

pub const OUTPUT_LIMIT_BYTES: usize = 1024 * 1024;
const POLL_INTERVAL: Duration = Duration::from_millis(10);
const CLEANUP_GRACE: Duration = Duration::from_millis(500);
const TRUNCATED: &str = "\n[command output truncated]\n";

pub struct CommandOutput<T = String> {
    pub status_code: Option<i32>,
    pub stdout: T,
    pub stderr: T,
    pub timed_out: bool,
    pub cancelled: bool,
    /// True when the capture limit or an incomplete pipe drain prevents a complete result.
    pub stdout_truncated: bool,
    pub stderr_truncated: bool,
}

#[derive(Default)]
struct Capture {
    bytes: Vec<u8>,
    truncated: bool,
    limit: usize,
}

impl Capture {
    fn append(&mut self, bytes: &[u8]) {
        let remaining = self.limit.saturating_sub(self.bytes.len());
        self.bytes
            .extend_from_slice(&bytes[..bytes.len().min(remaining)]);
        self.truncated |= bytes.len() > remaining;
    }
}

fn captured_text(bytes: &[u8], truncated: bool) -> String {
    let mut text = String::from_utf8_lossy(bytes).into_owned();
    if truncated {
        text.push_str(TRUNCATED);
    }
    text
}

struct Drain {
    capture: Arc<Mutex<Capture>>,
    stop: Arc<AtomicBool>,
    finished: Arc<AtomicBool>,
    thread: Option<std::thread::JoinHandle<()>>,
}

impl Drain {
    fn start<P: Read + Pipe + Send + 'static>(mut pipe: P, limit: usize) -> io::Result<Self> {
        pipe.nonblocking()?;
        let capture = Arc::new(Mutex::new(Capture {
            limit,
            ..Capture::default()
        }));
        let stop = Arc::new(AtomicBool::new(false));
        let finished = Arc::new(AtomicBool::new(false));
        let output = capture.clone();
        let stopped = stop.clone();
        let done = finished.clone();
        let thread = std::thread::spawn(move || {
            let mut buffer = [0u8; 8192];
            while !stopped.load(Ordering::Acquire) {
                let capacity = match pipe.available(buffer.len()) {
                    Ok(0) => {
                        std::thread::sleep(POLL_INTERVAL);
                        continue;
                    }
                    Ok(capacity) => capacity,
                    // Windows PeekNamedPipe reports the writer's normal closure as BrokenPipe.
                    Err(error) if error.kind() == io::ErrorKind::BrokenPipe => break,
                    Err(_) => {
                        output.lock().unwrap().truncated = true;
                        break;
                    }
                };
                match pipe.read(&mut buffer[..capacity]) {
                    Ok(0) => break,
                    Ok(read) => output.lock().unwrap().append(&buffer[..read]),
                    Err(error) if error.kind() == io::ErrorKind::WouldBlock => {
                        std::thread::sleep(POLL_INTERVAL);
                    }
                    Err(error) if error.kind() == io::ErrorKind::Interrupted => {}
                    Err(error) if error.kind() == io::ErrorKind::BrokenPipe => break,
                    Err(_) => {
                        output.lock().unwrap().truncated = true;
                        break;
                    }
                }
            }
            done.store(true, Ordering::Release);
        });
        Ok(Self {
            capture,
            stop,
            finished,
            thread: Some(thread),
        })
    }

    fn finish(&mut self, deadline: Instant) -> (Vec<u8>, bool) {
        while !self.finished.load(Ordering::Acquire) && Instant::now() < deadline {
            std::thread::sleep(POLL_INTERVAL);
        }
        if !self.finished.load(Ordering::Acquire) {
            self.capture.lock().unwrap().truncated = true;
        }
        self.stop.store(true, Ordering::Release);
        // Readers only perform nonblocking reads and poll at POLL_INTERVAL, so join is bounded
        // even if a child escaped the process group and retained a pipe handle.
        if let Some(thread) = self.thread.take() {
            let _ = thread.join();
        }
        let mut capture = self.capture.lock().unwrap();
        (std::mem::take(&mut capture.bytes), capture.truncated)
    }
}

impl Drop for Drain {
    fn drop(&mut self) {
        self.stop.store(true, Ordering::Release);
        if let Some(thread) = self.thread.take() {
            let _ = thread.join();
        }
    }
}

trait Pipe {
    fn nonblocking(&self) -> io::Result<()>;
    fn available(&self, capacity: usize) -> io::Result<usize>;
}

#[cfg(unix)]
impl<P: std::os::fd::AsRawFd> Pipe for P {
    fn nonblocking(&self) -> io::Result<()> {
        let fd = self.as_raw_fd();
        // SAFETY: the pipe owns a live descriptor; fcntl neither takes ownership nor retains it.
        let flags = unsafe { libc::fcntl(fd, libc::F_GETFL) };
        if flags < 0 || unsafe { libc::fcntl(fd, libc::F_SETFL, flags | libc::O_NONBLOCK) } < 0 {
            return Err(io::Error::last_os_error());
        }
        Ok(())
    }
    fn available(&self, capacity: usize) -> io::Result<usize> {
        Ok(capacity)
    }
}

#[cfg(windows)]
impl<P: std::os::windows::io::AsRawHandle> Pipe for P {
    fn nonblocking(&self) -> io::Result<()> {
        Ok(())
    }
    fn available(&self, capacity: usize) -> io::Result<usize> {
        let mut available = 0;
        // SAFETY: the pipe owns a live handle. Peek does not consume bytes, and only this reader
        // consumes them, so reading no more than `available` cannot wait for another write.
        let success = unsafe {
            windows_sys::Win32::System::Pipes::PeekNamedPipe(
                self.as_raw_handle(),
                std::ptr::null_mut(),
                0,
                std::ptr::null_mut(),
                &mut available,
                std::ptr::null_mut(),
            )
        };
        if success == 0 {
            return Err(io::Error::last_os_error());
        }
        Ok(capacity.min(available as usize))
    }
}

/// Run a command and reap its process tree, including background children after a successful exit.
/// The returned output is capped per stream; excess bytes are drained and discarded.
pub fn run(command: &mut Command, timeout: Duration) -> io::Result<CommandOutput> {
    run_with_cancel(command, timeout, || false)
}

/// Binary-safe bounded capture. Callers must reject truncated output before interpreting bytes.
pub fn run_bytes(
    command: &mut Command,
    timeout: Duration,
    output_limit: usize,
) -> io::Result<CommandOutput<Vec<u8>>> {
    run_bytes_with_cancel(command, timeout, output_limit, || false)
}

/// Reap a killed child without letting an uninterruptible OS wait hold up the caller.
/// This runs for errors as well as normal completion, including failures while opening drains.
fn reap(mut child: Child) {
    if matches!(child.try_wait(), Ok(Some(_))) {
        return;
    }
    let _ = child.kill();
    std::thread::spawn(move || {
        let _ = child.wait();
    });
}

/// Like [`run`], with a cheap caller-owned cancellation probe (for example a closed tool socket).
pub fn run_with_cancel(
    command: &mut Command,
    timeout: Duration,
    is_cancelled: impl FnMut() -> bool,
) -> io::Result<CommandOutput> {
    let output = run_bytes_with_cancel(command, timeout, OUTPUT_LIMIT_BYTES, is_cancelled)?;
    Ok(CommandOutput {
        status_code: output.status_code,
        stdout: captured_text(&output.stdout, output.stdout_truncated),
        stderr: captured_text(&output.stderr, output.stderr_truncated),
        timed_out: output.timed_out,
        cancelled: output.cancelled,
        stdout_truncated: output.stdout_truncated,
        stderr_truncated: output.stderr_truncated,
    })
}

fn run_bytes_with_cancel(
    command: &mut Command,
    timeout: Duration,
    output_limit: usize,
    mut is_cancelled: impl FnMut() -> bool,
) -> io::Result<CommandOutput<Vec<u8>>> {
    command
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    platform::configure(command);
    let mut child = command.spawn()?;
    let result = (|| {
        let tree = platform::Tree::attach(&child)?;
        let mut stdout = Drain::start(child.stdout.take().unwrap(), output_limit)?;
        let mut stderr = Drain::start(child.stderr.take().unwrap(), output_limit)?;
        let deadline = Instant::now()
            .checked_add(timeout)
            .unwrap_or_else(Instant::now);
        let mut timed_out = false;
        let mut cancelled = false;
        let mut status_code = None;
        loop {
            if let Some(status) = child.try_wait()? {
                status_code = status.code();
                break;
            }
            if is_cancelled() {
                cancelled = true;
                break;
            }
            if Instant::now() >= deadline {
                timed_out = true;
                break;
            }
            std::thread::sleep(POLL_INTERVAL);
        }
        tree.terminate();
        let cleanup_deadline = Instant::now() + CLEANUP_GRACE;
        if timed_out || cancelled {
            let _ = child.kill();
            while Instant::now() < cleanup_deadline {
                if let Some(status) = child.try_wait()? {
                    status_code = status.code();
                    break;
                }
                std::thread::sleep(POLL_INTERVAL);
            }
        }
        let (stdout, stdout_truncated) = stdout.finish(cleanup_deadline);
        let (stderr, stderr_truncated) = stderr.finish(cleanup_deadline);
        Ok(CommandOutput {
            status_code,
            stdout,
            stderr,
            timed_out,
            cancelled,
            stdout_truncated,
            stderr_truncated,
        })
    })();
    // The tree guard has already terminated descendants on every closure exit.
    reap(child);
    result
}

#[cfg(unix)]
mod platform {
    use super::*;
    use std::os::unix::process::CommandExt;
    pub fn configure(command: &mut Command) {
        command.process_group(0);
    }
    pub struct Tree {
        group: i32,
        terminated: std::cell::Cell<bool>,
    }
    impl Tree {
        pub fn attach(child: &Child) -> io::Result<Self> {
            Ok(Self {
                group: child.id() as i32,
                terminated: std::cell::Cell::new(false),
            })
        }
        pub fn terminate(&self) {
            if self.terminated.replace(true) {
                return;
            }
            // SAFETY: a fresh child was placed in its own process group before exec. A negative
            // group id signals that group, never the desktop's or calling terminal's group.
            unsafe {
                libc::kill(-self.group, libc::SIGKILL);
            }
        }
    }
    impl Drop for Tree {
        fn drop(&mut self) {
            self.terminate();
        }
    }
}

#[cfg(windows)]
mod platform {
    use super::*;
    use std::os::windows::{io::AsRawHandle, process::CommandExt};
    use windows_sys::Win32::Foundation::{CloseHandle, HANDLE, INVALID_HANDLE_VALUE};
    use windows_sys::Win32::System::Diagnostics::ToolHelp::*;
    use windows_sys::Win32::System::JobObjects::*;
    use windows_sys::Win32::System::Threading::*;

    pub fn configure(command: &mut Command) {
        command.creation_flags(CREATE_SUSPENDED);
    }
    pub struct Tree {
        job: HANDLE,
    }
    impl Tree {
        pub fn attach(child: &Child) -> io::Result<Self> {
            // Start suspended so the child cannot create a descendant before it joins the job.
            unsafe {
                let job = CreateJobObjectW(std::ptr::null(), std::ptr::null());
                if job.is_null() {
                    return Err(io::Error::last_os_error());
                }
                let tree = Self { job };
                let mut limits: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = std::mem::zeroed();
                limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
                if SetInformationJobObject(
                    job,
                    JobObjectExtendedLimitInformation,
                    &limits as *const _ as *const _,
                    std::mem::size_of_val(&limits) as u32,
                ) == 0
                    || AssignProcessToJobObject(job, child.as_raw_handle()) == 0
                {
                    return Err(io::Error::last_os_error());
                }
                let snapshot = CreateToolhelp32Snapshot(TH32CS_SNAPTHREAD, 0);
                if snapshot == INVALID_HANDLE_VALUE {
                    return Err(io::Error::last_os_error());
                }
                let mut entry: THREADENTRY32 = std::mem::zeroed();
                entry.dwSize = std::mem::size_of::<THREADENTRY32>() as u32;
                let mut found = false;
                let mut valid = Thread32First(snapshot, &mut entry);
                while valid != 0 {
                    if entry.th32OwnerProcessID == child.id() {
                        let thread = OpenThread(THREAD_SUSPEND_RESUME, 0, entry.th32ThreadID);
                        if !thread.is_null() {
                            found = ResumeThread(thread) != u32::MAX;
                            CloseHandle(thread);
                        }
                        break;
                    }
                    valid = Thread32Next(snapshot, &mut entry);
                }
                CloseHandle(snapshot);
                if !found {
                    return Err(io::Error::last_os_error());
                }
                Ok(tree)
            }
        }
        pub fn terminate(&self) {
            unsafe {
                TerminateJobObject(self.job, 1);
            }
        }
    }
    impl Drop for Tree {
        fn drop(&mut self) {
            unsafe {
                CloseHandle(self.job);
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    struct UnreadablePipe;
    impl Read for UnreadablePipe {
        fn read(&mut self, _buffer: &mut [u8]) -> io::Result<usize> {
            Err(io::Error::other("capture failed"))
        }
    }
    impl Pipe for UnreadablePipe {
        fn nonblocking(&self) -> io::Result<()> {
            Ok(())
        }
        fn available(&self, capacity: usize) -> io::Result<usize> {
            Ok(capacity)
        }
    }

    #[test]
    fn a_pipe_read_failure_marks_the_capture_incomplete() {
        let mut drain = Drain::start(UnreadablePipe, 100).unwrap();
        let (bytes, truncated) = drain.finish(Instant::now() + Duration::from_secs(1));
        assert!(bytes.is_empty());
        assert!(
            truncated,
            "a read failure must not look like an empty complete result"
        );
    }

    struct ClosedPipe;
    impl Read for ClosedPipe {
        fn read(&mut self, _buffer: &mut [u8]) -> io::Result<usize> {
            unreachable!("a closed pipe has no readable bytes")
        }
    }
    impl Pipe for ClosedPipe {
        fn nonblocking(&self) -> io::Result<()> {
            Ok(())
        }
        fn available(&self, _capacity: usize) -> io::Result<usize> {
            Err(io::Error::from(io::ErrorKind::BrokenPipe))
        }
    }

    #[test]
    fn a_closed_windows_style_pipe_is_complete_empty_output() {
        let mut drain = Drain::start(ClosedPipe, 100).unwrap();
        let (bytes, truncated) = drain.finish(Instant::now() + Duration::from_secs(1));
        assert!(bytes.is_empty());
        assert!(
            !truncated,
            "normal writer closure is EOF, not a capture failure"
        );
    }

    #[cfg(unix)]
    #[test]
    fn a_timeout_stops_a_descendant_and_does_not_wait_for_its_pipes() {
        let dir = tempfile::tempdir().unwrap();
        let marker = dir.path().join("late-output");
        let mut command = Command::new("sh");
        command
            .args(["-c", "(sleep 1; printf leaked > \"$1\") & wait", "sh"])
            .arg(&marker);
        let started = Instant::now();
        let output = run(&mut command, Duration::from_millis(50)).unwrap();
        assert!(output.timed_out);
        assert!(started.elapsed() < Duration::from_millis(800));
        std::thread::sleep(Duration::from_millis(1100));
        assert!(
            !marker.exists(),
            "the command's descendant survived the timeout"
        );
    }

    #[cfg(unix)]
    #[test]
    fn successful_exit_also_reaps_background_descendants() {
        let mut command = Command::new("sh");
        command.args(["-c", "sleep 10 & printf done"]);
        let started = Instant::now();
        let output = run(&mut command, Duration::from_secs(1)).unwrap();
        assert!(!output.timed_out);
        assert_eq!(output.status_code, Some(0));
        assert_eq!(output.stdout, "done");
        assert!(started.elapsed() < Duration::from_millis(800));
    }

    #[cfg(unix)]
    #[test]
    fn caller_cancellation_terminates_the_tree_before_the_deadline() {
        let mut command = Command::new("sh");
        command.args(["-c", "sleep 10 & wait"]);
        let started = Instant::now();
        let output = run_with_cancel(&mut command, Duration::from_secs(30), || {
            started.elapsed() >= Duration::from_millis(50)
        })
        .unwrap();
        assert!(output.cancelled);
        assert!(!output.timed_out);
        assert!(started.elapsed() < Duration::from_millis(800));
    }

    #[cfg(unix)]
    #[test]
    fn chatty_commands_are_drained_without_unbounded_output() {
        let mut command = Command::new("sh");
        command.args([
            "-c",
            "head -c 2097152 /dev/zero; head -c 2097152 /dev/zero >&2",
        ]);
        let output = run(&mut command, Duration::from_secs(5)).unwrap();
        assert!(!output.timed_out);
        assert_eq!(output.status_code, Some(0));
        assert_eq!(output.stdout.len(), OUTPUT_LIMIT_BYTES + TRUNCATED.len());
        assert_eq!(output.stderr.len(), OUTPUT_LIMIT_BYTES + TRUNCATED.len());
        assert!(output.stdout.ends_with(TRUNCATED));
        assert!(output.stdout_truncated);
        assert!(output.stderr_truncated);
    }

    #[cfg(unix)]
    #[test]
    fn binary_capture_preserves_bytes_and_reports_which_stream_exceeded_its_limit() {
        let mut command = Command::new("sh");
        command.args(["-c", "printf '\\377\\000\\376'; printf abcdef >&2"]);
        let output = run_bytes(&mut command, Duration::from_secs(1), 4).unwrap();
        assert_eq!(output.status_code, Some(0));
        assert_eq!(output.stdout, vec![255, 0, 254]);
        assert_eq!(output.stderr, b"abcd");
        assert!(!output.stdout_truncated);
        assert!(output.stderr_truncated);
    }

    #[cfg(windows)]
    #[test]
    fn timeout_terminates_the_job_and_bounds_pipe_drain() {
        let mut command = Command::new("cmd");
        command.args(["/C", "start /B ping -n 20 127.0.0.1 & ping -n 20 127.0.0.1"]);
        let started = Instant::now();
        let output = run(&mut command, Duration::from_millis(50)).unwrap();
        assert!(output.timed_out);
        assert!(started.elapsed() < Duration::from_secs(2));
    }
}
