//! Native task recovery: real directories and mocked Git metadata, no sockets.
use super::*;
use std::fs;

pub(crate) struct Fixture {
    _temp: tempfile::TempDir,
    pub(crate) main: PathBuf,
    pub(crate) tree: PathBuf,
    private: PathBuf,
    foreign: PathBuf,
}

impl Fixture {
    pub(crate) fn new() -> Self {
        let temp = tempfile::tempdir().unwrap();
        let main = temp.path().join("main project");
        let tree = main.join(".zoc/worktrees/owner");
        let foreign = temp.path().join("foreign-git");
        let private = main.join(".git/worktrees/owner");
        fs::create_dir_all(&private).unwrap();
        fs::create_dir_all(&tree).unwrap();
        fs::create_dir_all(&foreign).unwrap();
        fs::write(
            tree.join(".git"),
            format!("gitdir: {}\n", private.display()),
        )
        .unwrap();
        fs::write(
            private.join("gitdir"),
            format!("{}\n", tree.join(".git").display()),
        )
        .unwrap();
        fs::write(private.join("commondir"), "../..\n").unwrap();
        fs::write(tree.join("result.txt"), "retained task edits\n").unwrap();
        fs::write(main.join("result.txt"), "main stays unchanged\n").unwrap();
        Self {
            _temp: temp,
            main,
            tree,
            private,
            foreign,
        }
    }

    pub(crate) fn runner(&self, fault: &'static str) -> MetadataRunner<'_> {
        MetadataRunner {
            fixture: self,
            fault,
        }
    }
}

pub(crate) struct MetadataRunner<'a> {
    fixture: &'a Fixture,
    fault: &'static str,
}

impl GitRunner for MetadataRunner<'_> {
    fn run(&self, cwd: &Path, args: &[&str]) -> Result<String, GitError> {
        assert!(
            matches!(
                args.first(),
                Some(&"worktree" | &"rev-parse" | &"symbolic-ref" | &"merge-base")
            ),
            "Recovery must not write with Git: {args:?}"
        );
        if args.first() == Some(&"worktree") {
            assert_eq!(args, ["worktree", "list", "--porcelain", "-z"]);
            return Ok(if self.fault == "unregistered" {
                String::new()
            } else {
                format!(
                    "worktree {}\0HEAD {}\0branch refs/heads/zoc/run/owner\0\0",
                    self.fixture.tree.display(),
                    if self.fault == "registered-head" {
                        "b"
                    } else {
                        "a"
                    }
                    .repeat(40)
                )
            });
        }
        if args == ["rev-parse", "--git-common-dir"] {
            let root = if cwd == self.fixture.tree && self.fault == "foreign" {
                self.fixture.foreign.clone()
            } else {
                self.fixture.main.join(".git")
            };
            return Ok(root.display().to_string());
        }
        if args.first() == Some(&"symbolic-ref") {
            return Ok(if self.fault == "branch" {
                "main".into()
            } else {
                "zoc/run/owner".into()
            });
        }
        Ok(if self.fault == "commit" {
            "invalid commit".into()
        } else {
            "a".repeat(40)
        })
    }
}

#[test]
fn native_recovery_capture_is_read_only_and_works_after_desktop_restart() {
    let fixture = Fixture::new();
    let roots = RunRoots::default();
    let saved = capture_with(&fixture.runner(""), &fixture.main, &roots, "owner", None).unwrap();
    assert_eq!(saved.root, fixture.tree.display().to_string());
    assert!(saved.device.parse::<u64>().is_ok() && saved.inode.parse::<u64>().is_ok());
    assert!(roots.get("owner").is_none());
    let restored = restore_with(
        &fixture.runner(""),
        &fixture.main,
        &roots,
        RestoreWorktree {
            run_id: "continued",
            owner: "owner",
            previous: "owner",
            checkpoint_run: "owner",
            read_only: false,
            expected: Some(&saved),
        },
    )
    .unwrap();
    assert_eq!(restored.workspace, saved);
    assert_eq!(roots.root_for("continued"), Some(fixture.tree.clone()));
    assert_eq!(roots.owner_for("continued").as_deref(), Some("owner"));
    assert_eq!(roots.root_for("owner"), Some(fixture.tree.clone()));
    assert!(roots.begin_effect("owner").is_err());
    assert_eq!(
        fs::read_to_string(fixture.tree.join("result.txt")).unwrap(),
        "retained task edits\n"
    );
    assert_eq!(
        fs::read_to_string(fixture.main.join("result.txt")).unwrap(),
        "main stays unchanged\n"
    );
}

#[test]
fn native_recovery_retries_unopened_attempt_using_actual_checkpoint_writer() {
    let fixture = Fixture::new();
    let roots = RunRoots::default();
    let saved = capture_with(&fixture.runner(""), &fixture.main, &roots, "owner", None).unwrap();
    let restore = |run_id, previous, checkpoint_run| {
        restore_with(
            &fixture.runner(""),
            &fixture.main,
            &roots,
            RestoreWorktree {
                run_id,
                owner: "owner",
                previous,
                checkpoint_run,
                read_only: false,
                expected: Some(&saved),
            },
        )
    };
    restore("segment_b", "owner", "owner").unwrap();
    // C was persisted but stopped before the native handoff. Its checkpoint still belongs to B.
    let lease = roots.begin_effect("segment_b").unwrap();
    assert!(restore("segment_d", "unopened_c", "segment_b").is_err());
    drop(lease);
    assert!(restore("segment_d", "unopened_c", "owner").is_err());
    restore("segment_d", "unopened_c", "segment_b").unwrap();
    for earlier in ["owner", "segment_b", "unopened_c"] {
        assert!(roots.begin_effect(earlier).is_err());
        assert_eq!(roots.root_for(earlier).as_ref(), Some(&fixture.tree));
    }
    assert!(roots.begin_effect("segment_d").is_ok());
}

#[test]
fn native_recovery_refuses_missing_foreign_unregistered_or_changed_owner() {
    for fault in [
        "unregistered",
        "foreign",
        "branch",
        "commit",
        "registered-head",
    ] {
        let fixture = Fixture::new();
        let roots = RunRoots::default();
        assert!(
            restore_with(
                &fixture.runner(fault),
                &fixture.main,
                &roots,
                RestoreWorktree {
                    run_id: "continued",
                    owner: "owner",
                    previous: "owner",
                    checkpoint_run: "owner",
                    read_only: false,
                    expected: None,
                },
            )
            .is_err(),
            "{fault}"
        );
        assert!(roots.get("continued").is_none());
        assert_eq!(
            fs::read_to_string(fixture.main.join("result.txt")).unwrap(),
            "main stays unchanged\n"
        );
    }
    let fixture = Fixture::new();
    fs::remove_dir_all(&fixture.tree).unwrap();
    assert!(capture_with(
        &fixture.runner(""),
        &fixture.main,
        &RunRoots::default(),
        "owner",
        None
    )
    .is_err());
    assert!(!fixture.tree.exists());
}

#[test]
fn native_recovery_handoff_waits_for_effects_then_demotes_old_writer() {
    let fixture = Fixture::new();
    let roots = RunRoots::default();
    roots.bind(&Isolation {
        run_id: "owner".into(),
        root: fixture.tree.display().to_string(),
        branch: Some("zoc/run/owner".into()),
        base: Some("a".repeat(40)),
        isolated: true,
        reason: None,
    });
    let lease = roots.begin_effect("owner").unwrap();
    assert!(restore_with(
        &fixture.runner(""),
        &fixture.main,
        &roots,
        RestoreWorktree {
            run_id: "continued",
            owner: "owner",
            previous: "owner",
            checkpoint_run: "owner",
            read_only: false,
            expected: None,
        },
    )
    .is_err());
    assert!(!roots.is_read_only("owner"));
    drop(lease);
    let restored = restore_with(
        &fixture.runner(""),
        &fixture.main,
        &roots,
        RestoreWorktree {
            run_id: "continued",
            owner: "owner",
            previous: "owner",
            checkpoint_run: "owner",
            read_only: false,
            expected: None,
        },
    )
    .unwrap();
    assert!(roots.is_read_only("owner") && roots.begin_effect("owner").is_err());
    assert!(roots.begin_effect("continued").is_ok());
    let reviewed = restore_with(
        &fixture.runner(""),
        &fixture.main,
        &roots,
        RestoreWorktree {
            run_id: "reviewed",
            owner: "owner",
            previous: "continued",
            checkpoint_run: "continued",
            read_only: true,
            expected: Some(&restored.workspace),
        },
    )
    .unwrap();
    assert!(roots.is_read_only("continued") && roots.is_read_only("reviewed"));
    assert!(roots.begin_effect("reviewed").is_err());
    assert_eq!(reviewed.isolation.root, restored.isolation.root);
}

#[cfg(unix)]
#[test]
fn native_recovery_refuses_symlinked_or_replaced_checkpoint_directory() {
    use std::os::unix::fs::symlink;
    let fixture = Fixture::new();
    let roots = RunRoots::default();
    let saved = capture_with(&fixture.runner(""), &fixture.main, &roots, "owner", None).unwrap();
    restore_with(
        &fixture.runner(""),
        &fixture.main,
        &roots,
        RestoreWorktree {
            run_id: "continued",
            owner: "owner",
            previous: "owner",
            checkpoint_run: "owner",
            read_only: false,
            expected: Some(&saved),
        },
    )
    .unwrap();
    let old = fixture.main.join("old-retained-tree");
    fs::rename(&fixture.tree, &old).unwrap();
    symlink(&old, &fixture.tree).unwrap();
    assert!(capture_with(
        &fixture.runner(""),
        &fixture.main,
        &roots,
        "owner",
        Some(&saved)
    )
    .is_err());
    assert!(roots.validate_identity("continued").is_err());
    let workspace = WorkspaceState::default();
    *workspace.root.lock() = Some(fixture.main.clone());
    assert!(root_for_run(&workspace, &roots, "continued").is_none());
    fs::remove_file(&fixture.tree).unwrap();
    fs::create_dir(&fixture.tree).unwrap();
    fs::write(
        fixture.tree.join(".git"),
        format!("gitdir: {}\n", fixture.private.display()),
    )
    .unwrap();
    assert!(capture_with(
        &fixture.runner(""),
        &fixture.main,
        &roots,
        "owner",
        Some(&saved)
    )
    .is_err());
}

#[test]
fn native_recovery_rejects_registration_with_a_different_backlink() {
    let fixture = Fixture::new();
    let followed = fixture.main.join("another-registration");
    fs::write(&followed, "fixture").unwrap();
    fs::write(
        fixture.private.join("gitdir"),
        format!("{}\n", followed.display()),
    )
    .unwrap();
    assert!(capture_with(
        &fixture.runner(""),
        &fixture.main,
        &RunRoots::default(),
        "owner",
        None
    )
    .is_err());
}

#[test]
fn native_recovery_rejects_reused_run_identity_or_owner_mismatch() {
    let fixture = Fixture::new();
    let roots = RunRoots::default();
    let saved = capture_with(&fixture.runner(""), &fixture.main, &roots, "owner", None).unwrap();
    assert!(restore_with(
        &fixture.runner(""),
        &fixture.main,
        &roots,
        RestoreWorktree {
            run_id: "owner",
            owner: "owner",
            previous: "owner",
            checkpoint_run: "owner",
            read_only: false,
            expected: Some(&saved),
        },
    )
    .is_err());
    let mut wrong = saved;
    wrong.owner_run_id = "foreign".into();
    assert!(restore_with(
        &fixture.runner(""),
        &fixture.main,
        &roots,
        RestoreWorktree {
            run_id: "continued",
            owner: "owner",
            previous: "owner",
            checkpoint_run: "owner",
            read_only: false,
            expected: Some(&wrong),
        },
    )
    .is_err());
    assert!(roots.get("continued").is_none());
}
