//! Who owns the supervised children — P3 item 19.
//!
//! ## The failure this closes
//!
//! Desktop_Core spawns two children: Workspace_Services (Python) and Agent_Runtime (Node). `SIGKILL`
//! the app — a crash, a force-quit, a `kill -9` during the exit test — and neither child is told
//! anything. They keep running, keep holding their loopback ports, and keep the workspace root they
//! were handed. The next launch spawns a *second* pair, and the symptom lands somewhere else: two
//! processes serving one workspace, a runtime that sits at `starting`, and an orphan nobody can find in
//! the UI because the app that spawned it is gone.
//!
//! So each spawn writes down who it is, and each launch reads that file before spawning anything.
//!
//! ## A pid is not an identity
//!
//! This is the whole reason the module exists rather than a `kill(pid)` in `sidecar.rs`. Pids are
//! recycled — on Linux after `pid_max` wraps, on macOS within minutes on a busy machine — so a recorded
//! pid may now belong to the user's editor, their database, or their shell. Killing on a pid alone turns
//! a leaked sidecar into arbitrary process termination, which is a far worse bug than the one it fixes.
//!
//! An [`Identity`] is therefore `(pid, start_time)`, and a record only matches a live process when
//! **both** agree. A pid that is now something else reads as [`Verdict::Vanished`] — the record is
//! dropped and nothing is signalled.
//!
//! ## Why the owner is recorded too
//!
//! Because "is this child an orphan?" is really "did *another* run spawn it?". The lease names the app
//! process that wrote it, so a launch that finds its own identity in the file is looking at its own
//! children and reaps nothing (see [`classify`]). Without that, any code path that re-read the lease
//! mid-session would kill the sidecars it was about to talk to.
//!
//! ## The split
//!
//! [`classify`] is pure over a [`ProcessTable`], so pid reuse, a stale file, a live orphan and the
//! self-owned case are all asserted against fabricated process tables. [`LiveTable`] is the only part
//! that reads the real machine, and reaping is the only part that signals anything.

use std::path::{Path, PathBuf};
use std::time::Duration;

use serde::{Deserialize, Serialize};

/// How long a `SIGTERM`'d orphan gets to exit before it is killed outright.
const TERM_GRACE: Duration = Duration::from_millis(2_000);
const TERM_POLL: Duration = Duration::from_millis(100);

/// What a child is, for the log. **Not a key**: `llama-server` runs one process per resident model
/// (UR10.1), so a role can name several records at once and the identity is what a record is keyed by.
pub const WORKSPACE_SERVICES: &str = "workspace-services";
pub const AGENT_RUNTIME: &str = "agent-runtime";
pub const ENGINE: &str = "llama-server";

/// Records kept in the file. A session that restarts a sidecar fifty times must not grow the lease
/// without bound; dead records are pruned on every write, so this is a ceiling on *live* children.
const MAX_RECORDS: usize = 16;

/// A process, identified so a recycled pid cannot impersonate it.
#[derive(Serialize, Deserialize, Clone, Copy, Debug, PartialEq, Eq)]
pub struct Identity {
    pub pid: u32,
    /// Seconds since the epoch at which this pid started, as the OS reports it.
    pub started_at: u64,
}

#[derive(Serialize, Deserialize, Clone, Debug)]
pub struct ChildRecord {
    pub role: String,
    #[serde(flatten)]
    pub identity: Identity,
}

/// `~/.zoc-studio/run/backend-lease.json`.
#[derive(Serialize, Deserialize, Clone, Debug, Default)]
pub struct Lease {
    /// The app process that spawned the children below. `None` in a file written before this existed.
    pub owner: Option<Identity>,
    #[serde(default)]
    pub children: Vec<ChildRecord>,
}

/// What to do about one recorded child.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Verdict {
    /// Alive, and spawned by a previous run: kill it before spawning a replacement.
    Orphan { role: String, identity: Identity },
    /// Gone, or the pid now belongs to something else. Drop the record, signal nothing.
    Vanished { role: String },
    /// This run's own child. Never signalled.
    Ours { role: String },
}

/// The machine's process table, injected so [`classify`] is testable.
pub trait ProcessTable {
    /// The identity of `pid` right now, or `None` if no such process exists.
    fn identity(&self, pid: u32) -> Option<Identity>;
}

/// Read the real table through `sysinfo`.
pub struct LiveTable;

impl ProcessTable for LiveTable {
    fn identity(&self, pid: u32) -> Option<Identity> {
        let mut system = sysinfo::System::new();
        let target = sysinfo::Pid::from_u32(pid);
        system.refresh_processes_specifics(
            sysinfo::ProcessesToUpdate::Some(&[target]),
            true,
            sysinfo::ProcessRefreshKind::nothing(),
        );
        system.process(target).map(|process| Identity {
            pid,
            started_at: process.start_time(),
        })
    }
}

/// This process, as the lease records it.
pub fn current_identity(table: &impl ProcessTable) -> Identity {
    let pid = std::process::id();
    table.identity(pid).unwrap_or(Identity {
        // A process that cannot find itself in the table is a container quirk, not a reason to give up:
        // `started_at: 0` still records the pid, and the mismatch it causes next launch is a `Vanished`
        // — the safe verdict.
        pid,
        started_at: 0,
    })
}

/// Judge every recorded child. Pure.
pub fn classify(lease: &Lease, current: &Identity, table: &impl ProcessTable) -> Vec<Verdict> {
    // Our own lease: the children in it are the ones this run is supervising.
    let ours = lease.owner == Some(*current);
    lease
        .children
        .iter()
        .map(|child| {
            if ours {
                return Verdict::Ours {
                    role: child.role.clone(),
                };
            }
            match table.identity(child.identity.pid) {
                Some(live) if live == child.identity => Verdict::Orphan {
                    role: child.role.clone(),
                    identity: child.identity,
                },
                // Either the pid is gone or it is somebody else's now. Both are "not our child".
                _ => Verdict::Vanished {
                    role: child.role.clone(),
                },
            }
        })
        .collect()
}

/// What a reap did, for the log and for the tests.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct ReapReport {
    /// Roles whose orphan was signalled.
    pub killed: Vec<String>,
    /// Roles whose record was stale — dropped without signalling anything.
    pub vanished: Vec<String>,
    /// Every orphan that was signalled, for [`escalate_after_grace`] to follow up on.
    pub signalled: Vec<Identity>,
}

/// Kill the orphans `classify` found, using `kill` to signal each one.
///
/// `kill` is injected for the same reason the table is: a test must be able to assert *which* pid would
/// have been signalled without signalling anything.
pub fn reap(verdicts: &[Verdict], mut kill: impl FnMut(&Identity) -> bool) -> ReapReport {
    let mut report = ReapReport::default();
    for verdict in verdicts {
        match verdict {
            Verdict::Orphan { role, identity } => {
                if kill(identity) {
                    report.killed.push(role.clone());
                } else {
                    // It exited between the classification and the signal, which is the ordinary race
                    // and not a failure: the port is free either way.
                    report.vanished.push(role.clone());
                }
            }
            Verdict::Vanished { role } => report.vanished.push(role.clone()),
            Verdict::Ours { .. } => {}
        }
    }
    report
}

/// `SIGTERM` one orphan, without waiting for it.
///
/// Terminate rather than kill because these are our own sidecars: Workspace_Services flushes its
/// transcript store on the way out, and killing it outright would leave a Session's last turn unwritten.
///
/// **Nothing is awaited here, deliberately.** This runs inside Tauri's `setup`, before the window
/// exists, so a two-second wait per orphan is two seconds of blank screen at every launch that follows a
/// crash. It is also unnecessary: the children bind *ephemeral* ports (`server.listen(0)`), so a
/// replacement never waits for a dying process to release one. What an orphan really costs — RAM, an
/// engine's VRAM, and a second writer of the same state files — is settled by
/// [`escalate_after_grace`] on its own thread.
pub fn signal_term(identity: &Identity) -> bool {
    with_process(identity, |process| {
        // `kill_with` answers `None` where the signal does not exist (Windows), which is where the
        // unconditional `kill` is the only option rather than a fallback.
        process
            .kill_with(sysinfo::Signal::Term)
            .unwrap_or_else(|| process.kill())
    })
    .unwrap_or(false)
}

/// Look up `identity` and hand the live process to `f`, but only while it is still *that* process.
///
/// The identity re-check is the point: between classification and signalling the pid could have been
/// recycled, and this is the last moment at which that is detectable.
fn with_process<T>(identity: &Identity, f: impl FnOnce(&sysinfo::Process) -> T) -> Option<T> {
    let target = sysinfo::Pid::from_u32(identity.pid);
    let mut system = sysinfo::System::new();
    system.refresh_processes_specifics(
        sysinfo::ProcessesToUpdate::Some(&[target]),
        true,
        sysinfo::ProcessRefreshKind::nothing(),
    );
    let process = system.process(target)?;
    if process.start_time() != identity.started_at {
        return None;
    }
    Some(f(process))
}

/// After the grace period, `SIGKILL` whichever of `identities` ignored the `SIGTERM`.
///
/// On a detached thread rather than blocking startup: the app is running by the time this fires, and a
/// sidecar that ignores `SIGTERM` for two seconds is a bug in the sidecar rather than a reason to hold
/// back a window. Polled rather than slept-then-killed once, so a child that exits promptly is never
/// signalled a second time.
pub fn escalate_after_grace(identities: Vec<Identity>) {
    if identities.is_empty() {
        return;
    }
    std::thread::spawn(move || {
        let deadline = std::time::Instant::now() + TERM_GRACE;
        let mut survivors = identities;
        while std::time::Instant::now() < deadline && !survivors.is_empty() {
            std::thread::sleep(TERM_POLL);
            survivors.retain(|identity| with_process(identity, |_| ()).is_some());
        }
        for identity in survivors {
            if with_process(&identity, |process| process.kill()).unwrap_or(false) {
                tracing::warn!(
                    pid = identity.pid,
                    "a previous run's child ignored SIGTERM and was killed"
                );
            }
        }
    });
}

/// `~/.zoc-studio/run/backend-lease.json`, beside the logs every other module writes.
pub fn default_path() -> PathBuf {
    dirs::home_dir()
        .map(|home| home.join(".zoc-studio"))
        .unwrap_or_else(|| PathBuf::from(".zoc-studio"))
        .join("run")
        .join("backend-lease.json")
}

/// Read the lease. A missing, unreadable or unparseable file is [`Lease::default`] — the file is a
/// cache of a fact about the last run, and refusing to start over a corrupt one would be worse than
/// leaking the orphan it described.
pub fn load(path: &Path) -> Lease {
    std::fs::read_to_string(path)
        .ok()
        .and_then(|raw| serde_json::from_str(&raw).ok())
        .unwrap_or_default()
}

pub fn store(path: &Path, lease: &Lease) -> std::io::Result<()> {
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent)?;
    }
    std::fs::write(path, serde_json::to_vec_pretty(lease)?)
}

/// Record a child this run just spawned, replacing any earlier record for the same role.
///
/// Called after every spawn, including a restart: the pid changes and the old one is no longer ours to
/// signal.
pub fn record_child(path: &Path, role: &str, pid: u32, table: &impl ProcessTable) {
    let mut lease = load(path);
    let current = current_identity(table);
    // A lease this run does not own describes the *previous* run. Claiming it here rather than merging
    // keeps a half-reaped file from naming two owners' children at once.
    if lease.owner != Some(current) {
        lease = Lease {
            owner: Some(current),
            children: Vec::new(),
        };
    }
    let identity = table
        .identity(pid)
        .unwrap_or(Identity { pid, started_at: 0 });
    // Keyed by pid, not by role: one role can hold several children at once, and the record that must
    // not be duplicated is a pid. Dead records are dropped on the way past — a restart's old pid is
    // nothing to signal, and pruning here is what keeps the file bounded within one long session.
    lease.children.retain(|child| {
        child.identity.pid != pid && table.identity(child.identity.pid) == Some(child.identity)
    });
    lease.children.push(ChildRecord {
        role: role.to_string(),
        identity,
    });
    if lease.children.len() > MAX_RECORDS {
        let overflow = lease.children.len() - MAX_RECORDS;
        // Oldest first: the newest records are the ones most likely to still be running.
        lease.children.drain(0..overflow);
    }
    if let Err(error) = store(path, &lease) {
        tracing::warn!(%role, pid, error = %error, "could not record the backend lease");
    }
}

/// Drop one child's record — a clean stop, so the next launch has nothing to reap.
///
/// By pid rather than by role, for the reason [`record_child`] gives: stopping one resident model must
/// not forget the other one that is still running.
pub fn forget_pid(path: &Path, pid: u32) {
    let mut lease = load(path);
    if lease.children.iter().all(|child| child.identity.pid != pid) {
        return;
    }
    lease.children.retain(|child| child.identity.pid != pid);
    if let Err(error) = store(path, &lease) {
        tracing::warn!(pid, error = %error, "could not update the backend lease");
    }
}

/// Reap the previous run's children and take ownership. Called once, before anything is spawned.
pub fn adopt(
    path: &Path,
    table: &impl ProcessTable,
    kill: impl FnMut(&Identity) -> bool,
) -> ReapReport {
    let lease = load(path);
    let current = current_identity(table);
    let verdicts = classify(&lease, &current, table);
    let mut report = reap(&verdicts, kill);
    report.signalled = verdicts
        .iter()
        .filter_map(|verdict| match verdict {
            Verdict::Orphan { identity, .. } => Some(*identity),
            _ => None,
        })
        .collect();
    // Written even when there was nothing to reap: the owner line is what makes the *next* launch able
    // to tell this run's children from its own.
    if let Err(error) = store(
        path,
        &Lease {
            owner: Some(current),
            children: Vec::new(),
        },
    ) {
        tracing::warn!(error = %error, "could not claim the backend lease");
    }
    report
}

/// The startup call: reap over the live table, and say what happened.
pub fn adopt_this_run() -> ReapReport {
    let path = default_path();
    let report = adopt(&path, &LiveTable, signal_term);
    // The follow-up is the other half of the two-step: a `SIGTERM` nobody escalates leaves an engine
    // that ignored it still holding its VRAM.
    escalate_after_grace(report.signalled.clone());
    if !report.killed.is_empty() {
        tracing::warn!(
            roles = ?report.killed,
            "killed children left behind by a previous run"
        );
    }
    if !report.vanished.is_empty() {
        tracing::info!(roles = ?report.vanished, "dropped stale backend lease records");
    }
    report
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::HashMap;

    /// A fabricated process table: exactly the pids the test says exist.
    struct Fake(HashMap<u32, u64>);

    impl Fake {
        fn with(pairs: &[(u32, u64)]) -> Self {
            Fake(pairs.iter().copied().collect())
        }
    }

    impl ProcessTable for Fake {
        fn identity(&self, pid: u32) -> Option<Identity> {
            self.0.get(&pid).map(|started_at| Identity {
                pid,
                started_at: *started_at,
            })
        }
    }

    fn lease(owner: Option<Identity>, children: &[(&str, u32, u64)]) -> Lease {
        Lease {
            owner,
            children: children
                .iter()
                .map(|(role, pid, started_at)| ChildRecord {
                    role: (*role).to_string(),
                    identity: Identity {
                        pid: *pid,
                        started_at: *started_at,
                    },
                })
                .collect(),
        }
    }

    #[test]
    fn a_live_child_of_a_previous_run_is_an_orphan() {
        let table = Fake::with(&[(101, 5_000), (999, 1_000)]);
        let previous = Identity {
            pid: 42,
            started_at: 900,
        };
        let current = Identity {
            pid: 999,
            started_at: 1_000,
        };
        let verdicts = classify(
            &lease(Some(previous), &[(WORKSPACE_SERVICES, 101, 5_000)]),
            &current,
            &table,
        );
        assert_eq!(
            verdicts,
            vec![Verdict::Orphan {
                role: WORKSPACE_SERVICES.to_string(),
                identity: Identity {
                    pid: 101,
                    started_at: 5_000
                },
            }]
        );
    }

    #[test]
    fn a_recycled_pid_is_never_killed() {
        // The pid is alive, and it is *not* our child: same number, different start time. This is the
        // case that would otherwise terminate whatever now holds it.
        let table = Fake::with(&[(101, 9_999)]);
        let verdicts = classify(
            &lease(
                Some(Identity {
                    pid: 42,
                    started_at: 900,
                }),
                &[(AGENT_RUNTIME, 101, 5_000)],
            ),
            &Identity {
                pid: 7,
                started_at: 1_000,
            },
            &table,
        );
        assert_eq!(
            verdicts,
            vec![Verdict::Vanished {
                role: AGENT_RUNTIME.to_string()
            }]
        );

        let mut signalled: Vec<u32> = Vec::new();
        let report = reap(&verdicts, |identity| {
            signalled.push(identity.pid);
            true
        });
        assert!(signalled.is_empty(), "nothing may be signalled");
        assert_eq!(report.killed, Vec::<String>::new());
        assert_eq!(report.vanished, vec![AGENT_RUNTIME.to_string()]);
    }

    #[test]
    fn this_runs_own_children_are_left_alone() {
        let current = Identity {
            pid: 7,
            started_at: 1_000,
        };
        let table = Fake::with(&[(101, 5_000), (7, 1_000)]);
        let verdicts = classify(
            &lease(Some(current), &[(WORKSPACE_SERVICES, 101, 5_000)]),
            &current,
            &table,
        );
        // Alive and matching, and still not an orphan: we are the owner.
        assert_eq!(
            verdicts,
            vec![Verdict::Ours {
                role: WORKSPACE_SERVICES.to_string()
            }]
        );
    }

    #[test]
    fn a_lease_with_no_owner_is_treated_as_a_previous_runs() {
        // What a file written before this module existed looks like. `None` is not this run, so its
        // children are candidates — which is the reading that reaps a leak rather than ignoring it.
        let table = Fake::with(&[(101, 5_000)]);
        let verdicts = classify(
            &lease(None, &[(AGENT_RUNTIME, 101, 5_000)]),
            &Identity {
                pid: 7,
                started_at: 1_000,
            },
            &table,
        );
        assert!(matches!(verdicts[0], Verdict::Orphan { .. }));
    }

    #[test]
    fn a_kill_that_loses_the_race_is_not_reported_as_killed() {
        let verdicts = vec![Verdict::Orphan {
            role: AGENT_RUNTIME.to_string(),
            identity: Identity {
                pid: 101,
                started_at: 5_000,
            },
        }];
        let report = reap(&verdicts, |_| false);
        assert_eq!(report.killed, Vec::<String>::new());
        assert_eq!(report.vanished, vec![AGENT_RUNTIME.to_string()]);
    }

    #[test]
    fn adopt_reaps_then_claims_the_lease() {
        let dir = tempfile::tempdir().expect("tempdir");
        let path = dir.path().join("run").join("backend-lease.json");
        let table = Fake::with(&[(101, 5_000), (std::process::id(), 1_000)]);
        store(
            &path,
            &lease(
                Some(Identity {
                    pid: 42,
                    started_at: 900,
                }),
                &[(WORKSPACE_SERVICES, 101, 5_000)],
            ),
        )
        .expect("store");

        let mut signalled: Vec<u32> = Vec::new();
        let report = adopt(&path, &table, |identity| {
            signalled.push(identity.pid);
            true
        });
        assert_eq!(signalled, vec![101]);
        assert_eq!(report.killed, vec![WORKSPACE_SERVICES.to_string()]);
        // Carried out for the escalation thread: a `SIGTERM` nobody follows up on is a sidecar that
        // ignores it and keeps its VRAM.
        assert_eq!(
            report.signalled,
            vec![Identity {
                pid: 101,
                started_at: 5_000
            }]
        );

        let claimed = load(&path);
        assert_eq!(claimed.owner, Some(current_identity(&table)));
        // Emptied: the children it listed are dead, and this run has not spawned any yet.
        assert!(claimed.children.is_empty());
    }

    #[test]
    fn two_children_of_one_role_both_survive() {
        let dir = tempfile::tempdir().expect("tempdir");
        let path = dir.path().join("backend-lease.json");
        // The engine case: one `llama-server` per resident model (UR10.1), so the role is a label and
        // the pid is the key. Keying by role would have evicted the first model's record and leaked it.
        let table = Fake::with(&[(101, 5_000), (202, 6_000), (std::process::id(), 1_000)]);

        record_child(&path, ENGINE, 101, &table);
        record_child(&path, ENGINE, 202, &table);
        let stored = load(&path);
        assert_eq!(stored.children.len(), 2);
        assert_eq!(stored.owner, Some(current_identity(&table)));
    }

    #[test]
    fn a_restarted_childs_dead_record_is_pruned_on_the_next_write() {
        let dir = tempfile::tempdir().expect("tempdir");
        let path = dir.path().join("backend-lease.json");
        let alive = Fake::with(&[(101, 5_000), (std::process::id(), 1_000)]);
        record_child(&path, AGENT_RUNTIME, 101, &alive);

        // 101 is gone — a crash and a respawn. Its record must not survive the write that adds 202, or
        // a session of fifty restarts would leave fifty records naming one live process.
        let after_restart = Fake::with(&[(202, 6_000), (std::process::id(), 1_000)]);
        record_child(&path, AGENT_RUNTIME, 202, &after_restart);
        let stored = load(&path);
        assert_eq!(stored.children.len(), 1);
        assert_eq!(stored.children[0].identity.pid, 202);
    }

    #[test]
    fn the_record_list_is_bounded() {
        let dir = tempfile::tempdir().expect("tempdir");
        let path = dir.path().join("backend-lease.json");
        let mut pairs: Vec<(u32, u64)> = (1..=(MAX_RECORDS as u32 + 5))
            .map(|pid| (pid + 1_000, u64::from(pid)))
            .collect();
        pairs.push((std::process::id(), 1));
        let table = Fake::with(&pairs);
        for pid in 1..=(MAX_RECORDS as u32 + 5) {
            record_child(&path, ENGINE, pid + 1_000, &table);
        }
        let stored = load(&path);
        assert_eq!(stored.children.len(), MAX_RECORDS);
        // The newest survive: they are the ones most likely to still be running.
        assert_eq!(
            stored.children.last().expect("last").identity.pid,
            MAX_RECORDS as u32 + 5 + 1_000
        );
    }

    #[test]
    fn recording_over_another_runs_lease_discards_its_children() {
        let dir = tempfile::tempdir().expect("tempdir");
        let path = dir.path().join("backend-lease.json");
        let table = Fake::with(&[(101, 5_000), (std::process::id(), 1_000)]);
        store(
            &path,
            &lease(
                Some(Identity {
                    pid: 42,
                    started_at: 900,
                }),
                &[(WORKSPACE_SERVICES, 555, 4_000)],
            ),
        )
        .expect("store");

        record_child(&path, AGENT_RUNTIME, 101, &table);
        let stored = load(&path);
        // The previous run's child is not adopted: a lease naming two owners' children could send this
        // run's shutdown after a process it never spawned.
        assert_eq!(stored.children.len(), 1);
        assert_eq!(stored.children[0].role, AGENT_RUNTIME);
    }

    #[test]
    fn forgetting_one_pid_leaves_the_others() {
        let dir = tempfile::tempdir().expect("tempdir");
        let path = dir.path().join("backend-lease.json");
        let table = Fake::with(&[(101, 5_000), (202, 6_000), (std::process::id(), 1_000)]);
        record_child(&path, WORKSPACE_SERVICES, 101, &table);
        record_child(&path, AGENT_RUNTIME, 202, &table);

        forget_pid(&path, 202);
        let stored = load(&path);
        assert_eq!(stored.children.len(), 1);
        assert_eq!(stored.children[0].role, WORKSPACE_SERVICES);
    }

    #[test]
    fn a_corrupt_lease_reads_as_empty_rather_than_failing_startup() {
        let dir = tempfile::tempdir().expect("tempdir");
        let path = dir.path().join("backend-lease.json");
        std::fs::write(&path, b"{not json").expect("write");
        let stored = load(&path);
        assert!(stored.owner.is_none());
        assert!(stored.children.is_empty());
    }

    #[test]
    fn the_live_table_finds_this_process_and_not_a_made_up_one() {
        let table = LiveTable;
        let me = table
            .identity(std::process::id())
            .expect("this process exists");
        assert_eq!(me.pid, std::process::id());
        // Anything the OS reports has *some* start time; zero would mean the field was never read.
        assert!(me.started_at > 0);
        assert!(table.identity(u32::MAX - 1).is_none());
    }
}

/// P3's exit test, in the part of it that is decidable without a window.
///
/// Everything above this point is asserted against a fabricated [`ProcessTable`], which is what makes
/// pid reuse and a stale file testable at all — but it also means none of it had ever signalled a real
/// process. These tests spawn actual children and kill them, because "the app recovers when you kill a
/// child at any moment" is a claim about `SIGTERM` reaching a pid, not about a `HashMap`.
#[cfg(test)]
mod real_process_tests {
    use super::*;
    use std::process::{Child, Command};
    use std::time::Instant;

    /// A child that sleeps until it is killed, plus its identity as the live table reports it.
    fn spawn_sleeper(argv: &[&str]) -> (Child, Identity) {
        let child = Command::new(argv[0])
            .args(&argv[1..])
            .spawn()
            .expect("spawn a test child");
        let identity = LiveTable
            .identity(child.id())
            .expect("the child is in the process table");
        (child, identity)
    }

    /// Wait for `child` to exit, reaping it so it does not linger as a zombie. `false` on timeout.
    fn exited_within(child: &mut Child, grace: Duration) -> bool {
        let deadline = Instant::now() + grace;
        while Instant::now() < deadline {
            match child.try_wait().expect("try_wait") {
                Some(_) => return true,
                None => std::thread::sleep(Duration::from_millis(50)),
            }
        }
        false
    }

    /// Spawn a child and wait for its first line of stdout before returning.
    ///
    /// The deterministic half of "is it ready to be signalled yet?": a child that prints when its
    /// handler is installed removes the only race these tests have.
    fn spawn_announcing(argv: &[&str]) -> (Child, Identity) {
        use std::io::{BufRead, BufReader};

        let mut child = Command::new(argv[0])
            .args(&argv[1..])
            .stdout(std::process::Stdio::piped())
            .spawn()
            .expect("spawn a test child");
        let stdout = child.stdout.take().expect("piped stdout");
        let mut line = String::new();
        BufReader::new(stdout)
            .read_line(&mut line)
            .expect("the child announces itself");
        assert!(!line.trim().is_empty(), "expected an announcement line");
        let identity = LiveTable
            .identity(child.id())
            .expect("the child is in the process table");
        (child, identity)
    }

    #[test]
    fn signal_term_actually_terminates_a_real_child() {
        let (mut child, identity) = spawn_sleeper(&["sleep", "30"]);
        assert!(
            signal_term(&identity),
            "the signal must have been delivered"
        );
        assert!(
            exited_within(&mut child, Duration::from_secs(3)),
            "a SIGTERM'd sleep must exit"
        );
    }

    #[test]
    fn a_child_that_ignores_sigterm_is_killed_after_the_grace() {
        // The sidecar that hangs on shutdown, and the reason escalation exists at all: without it this
        // process keeps its port and its memory for as long as the app runs.
        //
        // Python rather than `sh -c 'trap "" TERM; …'`: a shell exec-optimises `-c` into the command it
        // was handed, so the trap is gone by the time the signal lands. `SIG_IGN` is unambiguous.
        //
        // And the child *announces* that its handler is armed rather than the test sleeping for a guess:
        // signalling a python process that has not reached `signal.signal` yet kills it with the default
        // handler, which is a race that fails this test for the one reason it is not about.
        let (mut child, identity) = spawn_announcing(&[
            "python3",
            "-u",
            "-c",
            "import signal, time; signal.signal(signal.SIGTERM, signal.SIG_IGN); \
             print('armed'); time.sleep(30)",
        ]);
        assert!(signal_term(&identity));
        assert!(
            !exited_within(&mut child, Duration::from_millis(400)),
            "the point of this child is that it survives SIGTERM"
        );

        escalate_after_grace(vec![identity]);
        // TERM_GRACE plus slack for the thread to wake and the kill to land.
        assert!(
            exited_within(&mut child, TERM_GRACE + Duration::from_secs(3)),
            "SIGKILL must follow when SIGTERM was ignored"
        );
    }

    #[test]
    fn a_recycled_pid_survives_a_real_reap() {
        // The failure this module's whole design exists to prevent, against a real process: a recorded
        // pid that now belongs to something else must not be signalled.
        let (mut child, identity) = spawn_sleeper(&["sleep", "3"]);
        let impostor = Identity {
            pid: identity.pid,
            // Same pid, different start time — which is what a recycled pid looks like.
            started_at: identity.started_at + 1,
        };
        assert!(
            !signal_term(&impostor),
            "a start-time mismatch must refuse to signal"
        );
        assert!(
            !exited_within(&mut child, Duration::from_millis(300)),
            "the live process must be untouched"
        );
        let _ = child.kill();
        let _ = child.wait();
    }

    #[test]
    fn adopt_kills_a_previous_runs_real_child_and_claims_the_lease() {
        let dir = tempfile::tempdir().expect("tempdir");
        let path = dir.path().join("run").join("backend-lease.json");
        let (mut child, identity) = spawn_sleeper(&["sleep", "30"]);

        store(
            &path,
            &Lease {
                // An owner that is not this process: the previous run, as a crashed app leaves it.
                owner: Some(Identity {
                    pid: 1,
                    started_at: 1,
                }),
                children: vec![ChildRecord {
                    role: AGENT_RUNTIME.to_string(),
                    identity,
                }],
            },
        )
        .expect("store");

        let report = adopt(&path, &LiveTable, signal_term);
        assert_eq!(report.killed, vec![AGENT_RUNTIME.to_string()]);
        assert!(
            exited_within(&mut child, Duration::from_secs(3)),
            "the orphan must be gone before this run spawns its replacement"
        );

        let claimed = load(&path);
        assert_eq!(claimed.owner, Some(current_identity(&LiveTable)));
        assert!(claimed.children.is_empty());
    }

    #[test]
    fn a_clean_stop_leaves_nothing_for_the_next_launch_to_signal() {
        let dir = tempfile::tempdir().expect("tempdir");
        let path = dir.path().join("backend-lease.json");
        let (mut child, _) = spawn_sleeper(&["sleep", "30"]);
        record_child(&path, WORKSPACE_SERVICES, child.id(), &LiveTable);
        assert_eq!(load(&path).children.len(), 1);

        // The shutdown path: stop the child, forget the record.
        let _ = child.kill();
        let _ = child.wait();
        forget_pid(&path, child.id());

        // Nothing recorded, so a launch that reads this file signals nothing — which is what keeps the
        // reap's log line meaningful instead of noise about pids that were never running.
        let report = adopt(&path, &LiveTable, |_| panic!("nothing may be signalled"));
        assert!(report.killed.is_empty());
        assert!(report.signalled.is_empty());
    }
}
