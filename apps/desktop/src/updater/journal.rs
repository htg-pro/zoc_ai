//! Durable, local evidence around the package-manager boundary.

use std::fs::{self, File};
use std::io::{self, Read};
use std::path::{Path, PathBuf};

use semver::Version;
use serde::{Deserialize, Serialize};

use super::{feed::is_sha256, package::InstallError, Flavor};

const MAX_RECORD: usize = 4096;

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
enum Phase {
    VerifiedDownload,
    InstallerStarted,
    InstallerDispatched,
    AuthorizationCancelled,
    InstallerFailed,
    InstallerSucceeded,
    Acknowledged,
}

#[derive(Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct ReleaseBinding {
    pub artifact_sha256: String,
    pub provenance_sha256: String,
}

#[derive(Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct Attempt {
    schema_version: u8,
    id: String,
    current_version: String,
    version: String,
    flavor: Flavor,
    phase: Phase,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    release: Option<ReleaseBinding>,
}

impl Attempt {
    pub fn new(
        id: String,
        current: &Version,
        version: String,
        flavor: Flavor,
        release: ReleaseBinding,
    ) -> Self {
        Self {
            schema_version: 2,
            id,
            current_version: current.to_string(),
            version,
            flavor,
            phase: Phase::VerifiedDownload,
            release: Some(release),
        }
    }

    fn validate(&self) -> io::Result<()> {
        let valid_id = self.id.len() == 32 && self.id.bytes().all(|byte| byte.is_ascii_hexdigit());
        let valid_versions = Version::parse(&self.current_version)
            .ok()
            .zip(Version::parse(&self.version).ok())
            .is_some_and(|(current, candidate)| candidate.cmp_precedence(&current).is_gt());
        let valid_release = match (self.schema_version, &self.release) {
            (1, None) => !matches!(
                self.phase,
                Phase::InstallerDispatched | Phase::AuthorizationCancelled | Phase::InstallerFailed
            ),
            (2, Some(release)) => {
                is_sha256(&release.artifact_sha256) && is_sha256(&release.provenance_sha256)
            }
            _ => false,
        };
        if valid_release && valid_id && valid_versions {
            Ok(())
        } else {
            Err(io::Error::new(
                io::ErrorKind::InvalidData,
                "Invalid update journal identity",
            ))
        }
    }

    pub fn inspect(
        &self,
        current: &Version,
        flavor: Option<Flavor>,
        installed_here: Option<&str>,
    ) -> Option<Recovery> {
        let matching_flavor = flavor == Some(self.flavor);
        let current = current.to_string();
        let version = || self.version.clone();
        match self.phase {
            Phase::VerifiedDownload if matching_flavor && current == self.current_version => {
                Some(Recovery::DownloadInterrupted { version: version() })
            }
            Phase::VerifiedDownload | Phase::Acknowledged => None,
            Phase::InstallerSucceeded if matching_flavor && current == self.version => {
                Some(Recovery::Installed { version: version() })
            }
            Phase::InstallerSucceeded
                if matching_flavor
                    && current == self.current_version
                    && installed_here == Some(&self.id) =>
            {
                Some(Recovery::RestartRequired { version: version() })
            }
            Phase::InstallerStarted
            | Phase::InstallerDispatched
            | Phase::AuthorizationCancelled
            | Phase::InstallerFailed
            | Phase::InstallerSucceeded => Some(Recovery::ReviewRequired {
                id: self.id.clone(),
                version: version(),
            }),
        }
    }
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum Recovery {
    Busy,
    DownloadInterrupted { version: String },
    ReviewRequired { id: String, version: String },
    RestartRequired { version: String },
    Installed { version: String },
}

impl Recovery {
    pub fn blocking_reason(&self) -> Option<&'static str> {
        match self {
            Self::Busy => Some("An update operation is in progress."),
            Self::ReviewRequired { .. } => {
                Some("Check the update in your system package manager before proceeding.")
            }
            Self::RestartRequired { .. } => Some("Restart Zoc AI to finish the update."),
            Self::DownloadInterrupted { .. } | Self::Installed { .. } => None,
        }
    }
}

pub(super) struct Journal {
    path: PathBuf,
}

#[derive(Debug)]
pub(super) struct JournalLock {
    #[cfg(target_os = "linux")]
    file: File,
}

#[cfg(target_os = "linux")]
impl Drop for JournalLock {
    fn drop(&mut self) {
        use std::os::fd::AsRawFd;

        // A concurrently forked child can hold a duplicate until exec closes it.
        // Unlock the shared file description before dropping our descriptor.
        // SAFETY: the lock owns the live descriptor.
        unsafe { libc::flock(self.file.as_raw_fd(), libc::LOCK_UN) };
    }
}

impl Journal {
    pub fn new(data_dir: PathBuf) -> Self {
        Self {
            path: data_dir.join("update-installation.json"),
        }
    }

    pub fn read(&self) -> Result<Option<Attempt>, String> {
        self.read_record().map_err(|error| {
            format!(
                "Could not read update recovery at {}. Check the system package manager and restore the recovery record before installing another update. ({error})",
                self.path.display()
            )
        })
    }

    fn read_record(&self) -> io::Result<Option<Attempt>> {
        let mut options = File::options();
        options.read(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            options.custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK);
        }
        let file = match options.open(&self.path) {
            Ok(file) => file,
            Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(None),
            Err(error) => return Err(error),
        };
        if !file.metadata()?.is_file() {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                "Expected a regular update journal",
            ));
        }
        let mut data = Vec::new();
        file.take(MAX_RECORD as u64 + 1).read_to_end(&mut data)?;
        if data.len() > MAX_RECORD {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                "Update journal exceeds its size limit",
            ));
        }
        let record: Attempt = serde_json::from_slice(&data)?;
        record.validate()?;
        Ok(Some(record))
    }

    fn directory(&self) -> &Path {
        self.path
            .parent()
            .expect("update journal has a data directory")
    }

    /// The lock sits beside the journal, so atomic replacement never changes
    /// the inode that coordinates separate desktop processes.
    #[cfg(target_os = "linux")]
    pub fn lock(&self) -> Result<JournalLock, String> {
        use std::os::fd::AsRawFd;
        use std::os::unix::fs::OpenOptionsExt;

        let lock = || -> io::Result<JournalLock> {
            fs::create_dir_all(self.directory())?;
            let file = File::options()
                .write(true)
                .create(true)
                .truncate(false)
                .mode(0o600)
                .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
                .open(self.directory().join("update-installation.lock"))?;
            if !file.metadata()?.is_file() {
                return Err(io::Error::new(
                    io::ErrorKind::InvalidData,
                    "Expected a regular update lock",
                ));
            }
            // SAFETY: the File holds a live descriptor for the entire lock lifetime.
            if unsafe { libc::flock(file.as_raw_fd(), libc::LOCK_EX | libc::LOCK_NB) } != 0 {
                return Err(io::Error::last_os_error());
            }
            Ok(JournalLock { file })
        };
        lock().map_err(|error| match error.kind() {
            io::ErrorKind::WouldBlock => "Another Zoc AI process is handling an update.".into(),
            _ => format!("Could not lock update recovery: {error}"),
        })
    }

    #[cfg(not(target_os = "linux"))]
    pub fn lock(&self) -> Result<JournalLock, String> {
        Err("Update recovery is available for Linux packages.".into())
    }

    fn write(&self, attempt: &Attempt) -> Result<(), String> {
        let save = || -> io::Result<()> {
            attempt.validate()?;
            let data = serde_json::to_vec(attempt)?;
            if data.len() > MAX_RECORD {
                return Err(io::Error::new(
                    io::ErrorKind::InvalidData,
                    "Update journal exceeds its size limit",
                ));
            }
            let staging = tempfile::NamedTempFile::new_in(self.directory())?;
            use std::io::Write;
            staging.as_file().write_all(&data)?;
            staging.as_file().sync_all()?;
            staging.persist(&self.path).map_err(|error| error.error)?;
            File::open(self.directory())?.sync_all()?;
            if let Some(parent) = self
                .directory()
                .parent()
                .filter(|path| !path.as_os_str().is_empty())
            {
                File::open(parent)?.sync_all()?;
            }
            Ok(())
        };
        save().map_err(|error| format!("Could not save update recovery: {error}"))
    }

    /// Caller holds the journal lock. Once the started marker reaches disk, the
    /// installer is invoked once. Errors and process exits leave that marker.
    pub fn install<I: FnOnce(&mut dyn FnMut()) -> Result<(), InstallError>>(
        &self,
        mut attempt: Attempt,
        prepare: impl FnOnce() -> Result<I, String>,
    ) -> Result<(), String> {
        self.write(&attempt)?;
        let install = prepare()?;
        attempt.phase = Phase::InstallerStarted;
        self.write(&attempt)?;
        let outcome = install(&mut || {
            attempt.phase = Phase::InstallerDispatched;
            if let Err(error) = self.write(&attempt) {
                tracing::warn!(%error, "Could not record update installer dispatch");
            }
        });
        if let Err(error) = outcome {
            let terminal = match error {
                InstallError::AuthorizationCancelled => Some(Phase::AuthorizationCancelled),
                InstallError::ExitedUnsuccessfully(_) => Some(Phase::InstallerFailed),
                InstallError::Other(_) => None,
            };
            if let Some(phase) = terminal {
                attempt.phase = phase;
                self.write(&attempt)
                    .map_err(|journal_error| format!("{error} {journal_error}"))?;
            }
            return Err(error.to_string());
        }
        attempt.phase = Phase::InstallerSucceeded;
        self.write(&attempt).map_err(|error| {
            format!("The installer reported success, but its result could not be recorded. {error}")
        })
    }

    pub fn acknowledge(
        &self,
        id: &str,
        current: &Version,
        flavor: Option<Flavor>,
        installed_here: Option<&str>,
    ) -> Result<(), String> {
        let _lock = self.lock()?;
        let mut attempt = self
            .read()?
            .filter(|record| {
                record.id == id
                    && matches!(
                        record.inspect(current, flavor, installed_here),
                        Some(Recovery::ReviewRequired { .. })
                    )
            })
            .ok_or_else(|| {
                "The update recovery record has changed. Refresh the status and try again."
                    .to_owned()
            })?;
        attempt.phase = Phase::Acknowledged;
        self.write(&attempt)
    }
}

#[cfg(all(test, target_os = "linux"))]
mod tests {
    use super::*;
    use crate::updater::{Backend, Bundle};

    const DEB_CPU: Flavor = Flavor {
        bundle: Bundle::Deb,
        backend: Backend::Off,
    };

    const ID: &str = "11111111111111111111111111111111";

    fn current() -> Version {
        Version::new(1, 0, 0)
    }

    fn candidate() -> Version {
        Version::new(1, 1, 0)
    }

    fn attempt() -> Attempt {
        Attempt::new(
            ID.into(),
            &current(),
            candidate().to_string(),
            DEB_CPU,
            ReleaseBinding {
                artifact_sha256: "a".repeat(64),
                provenance_sha256: "b".repeat(64),
            },
        )
    }

    fn fixture() -> (tempfile::TempDir, Journal) {
        let home = tempfile::tempdir().unwrap();
        let journal = Journal::new(home.path().join("application"));
        (home, journal)
    }

    fn inspect(
        journal: &Journal,
        current: &Version,
        flavor: Flavor,
        here: Option<&str>,
    ) -> Option<Recovery> {
        journal
            .read()
            .unwrap()
            .and_then(|attempt| attempt.inspect(current, Some(flavor), here))
    }

    #[test]
    fn reopening_after_failed_staging_allows_a_new_check() {
        type Installer = fn(&mut dyn FnMut()) -> Result<(), InstallError>;
        let (home, journal) = fixture();
        let _lock = journal.lock().unwrap();
        let prepare = || Err::<Installer, String>("staging stopped".into());
        assert_eq!(
            journal.install(attempt(), prepare).unwrap_err(),
            "staging stopped"
        );
        let reopened = Journal::new(home.path().join("application"));
        assert!(matches!(
            inspect(&reopened, &current(), DEB_CPU, None),
            Some(Recovery::DownloadInterrupted { .. })
        ));
        assert!(reopened
            .read()
            .unwrap()
            .unwrap()
            .inspect(&current(), Some(DEB_CPU), None)
            .unwrap()
            .blocking_reason()
            .is_none());
    }

    #[test]
    fn reopening_after_handoff_requires_review_even_if_the_new_build_launches() {
        let (home, journal) = fixture();
        let lock = journal.lock().unwrap();
        let result = std::panic::catch_unwind(|| {
            journal.install(attempt(), || {
                Ok(|_: &mut dyn FnMut()| panic!("process interrupted"))
            })
        });
        assert!(result.is_err());
        drop(lock);
        let reopened = Journal::new(home.path().join("application"));
        for version in [current(), candidate()] {
            let status = inspect(&reopened, &version, DEB_CPU, None).unwrap();
            assert!(matches!(status, Recovery::ReviewRequired { .. }));
            assert!(status.blocking_reason().is_some());
        }
        assert!(reopened
            .acknowledge("earlier-attempt-id", &current(), Some(DEB_CPU), None)
            .is_err());
        reopened
            .acknowledge(ID, &current(), Some(DEB_CPU), None)
            .unwrap();
        assert!(inspect(&reopened, &current(), DEB_CPU, None).is_none());
        assert!(reopened
            .acknowledge(ID, &current(), Some(DEB_CPU), None)
            .is_err());
    }

    #[test]
    #[ignore = "subprocess fixture used by process_exit_at_each_handoff_boundary"]
    fn exit_during_update() {
        let Some(root) = std::env::var_os("ZOC_UPDATE_TEST_ROOT") else {
            return;
        };
        let journal = Journal::new(PathBuf::from(root));
        let _lock = journal.lock().unwrap();
        let result = journal.install(attempt(), || {
            if std::env::var_os("ZOC_UPDATE_TEST_EXIT_BEFORE_HANDOFF").is_some() {
                std::process::exit(93);
            }
            Ok(|dispatch: &mut dyn FnMut()| {
                dispatch();
                std::process::exit(94)
            })
        });
        panic!("fixture did not exit during installation: {result:?}");
    }

    #[test]
    fn process_exit_at_each_handoff_boundary() {
        use std::process::Command;

        for before in [true, false] {
            let (home, journal) = fixture();
            let mut child = Command::new(std::env::current_exe().unwrap());
            child
                .args([
                    "--exact",
                    "updater::journal::tests::exit_during_update",
                    "--ignored",
                ])
                .env("ZOC_UPDATE_TEST_ROOT", journal.directory())
                .env_remove("ZOC_UPDATE_TEST_EXIT_BEFORE_HANDOFF");
            if before {
                child.env("ZOC_UPDATE_TEST_EXIT_BEFORE_HANDOFF", "1");
            }
            let result = child.output().unwrap();
            assert_eq!(result.status.code(), Some(if before { 93 } else { 94 }));

            let reopened = Journal::new(home.path().join("application"));
            let _lock = reopened.lock().unwrap();
            assert_eq!(
                reopened.read().unwrap().unwrap().phase,
                if before {
                    Phase::VerifiedDownload
                } else {
                    Phase::InstallerDispatched
                }
            );
            let status = inspect(&reopened, &current(), DEB_CPU, None);
            if before {
                assert!(matches!(status, Some(Recovery::DownloadInterrupted { .. })));
            } else {
                assert!(matches!(status, Some(Recovery::ReviewRequired { .. })));
            }
        }
    }

    #[test]
    fn cancelled_system_authorization_is_durable_and_requires_review() {
        let (_home, journal) = fixture();
        let _lock = journal.lock().unwrap();
        let result = journal.install(attempt(), || {
            Ok(|dispatch: &mut dyn FnMut()| {
                dispatch();
                assert_eq!(
                    journal.read().unwrap().unwrap().phase,
                    Phase::InstallerDispatched
                );
                Err(InstallError::AuthorizationCancelled)
            })
        });
        assert!(result.unwrap_err().contains("authorization was cancelled"));
        assert_eq!(
            journal.read().unwrap().unwrap().phase,
            Phase::AuthorizationCancelled
        );
        assert!(matches!(
            inspect(&journal, &current(), DEB_CPU, None),
            Some(Recovery::ReviewRequired { .. })
        ));
    }

    #[test]
    fn prior_journal_records_reopen_and_keep_their_original_schema() {
        let (_home, journal) = fixture();
        let lock = journal.lock().unwrap();
        let mut legacy = serde_json::to_value(attempt()).unwrap();
        legacy["schemaVersion"] = 1.into();
        legacy["phase"] = "installerStarted".into();
        legacy.as_object_mut().unwrap().remove("release");
        fs::write(&journal.path, serde_json::to_vec(&legacy).unwrap()).unwrap();
        drop(lock);

        assert!(matches!(
            inspect(&journal, &current(), DEB_CPU, None),
            Some(Recovery::ReviewRequired { .. })
        ));
        journal
            .acknowledge(ID, &current(), Some(DEB_CPU), None)
            .unwrap();
        let saved: serde_json::Value =
            serde_json::from_slice(&fs::read(&journal.path).unwrap()).unwrap();
        assert_eq!(saved["schemaVersion"], 1);
        assert_eq!(saved["phase"], "acknowledged");
        assert!(saved.get("release").is_none());
    }

    #[test]
    fn package_success_is_confirmed_by_the_matching_build_on_reopen() {
        let (home, journal) = fixture();
        let _lock = journal.lock().unwrap();
        journal
            .install(attempt(), || {
                Ok(|dispatch: &mut dyn FnMut()| {
                    dispatch();
                    Ok(())
                })
            })
            .unwrap();
        assert!(matches!(
            inspect(&journal, &current(), DEB_CPU, Some(ID)),
            Some(Recovery::RestartRequired { .. })
        ));
        let reopened = Journal::new(home.path().join("application"));
        assert!(matches!(
            inspect(&reopened, &candidate(), DEB_CPU, None),
            Some(Recovery::Installed { .. })
        ));
        assert!(matches!(
            inspect(&reopened, &current(), DEB_CPU, None),
            Some(Recovery::ReviewRequired { .. })
        ));
        assert!(matches!(
            inspect(
                &reopened,
                &candidate(),
                Flavor {
                    bundle: Bundle::Rpm,
                    ..DEB_CPU
                },
                None
            ),
            Some(Recovery::ReviewRequired { .. })
        ));
        assert!(matches!(
            inspect(
                &reopened,
                &candidate(),
                Flavor {
                    backend: Backend::Vulkan,
                    ..DEB_CPU
                },
                None
            ),
            Some(Recovery::ReviewRequired { .. })
        ));
        assert!(matches!(
            inspect(&reopened, &Version::new(1, 2, 0), DEB_CPU, None),
            Some(Recovery::ReviewRequired { .. })
        ));
    }

    #[test]
    fn failed_handoff_write_prevents_installer_invocation() {
        let (_home, journal) = fixture();
        let _lock = journal.lock().unwrap();
        let preserved = journal.directory().join("verified.json");
        let result = journal.install(attempt(), || {
            fs::rename(&journal.path, &preserved).unwrap();
            fs::create_dir(&journal.path).unwrap();
            Ok(|_: &mut dyn FnMut()| panic!("installer called after a journal write failed"))
        });
        assert!(result
            .unwrap_err()
            .contains("Could not save update recovery"));
        assert!(journal.read().is_err());
        let record: Attempt = serde_json::from_reader(File::open(preserved).unwrap()).unwrap();
        assert_eq!(record.phase, Phase::VerifiedDownload);
    }

    #[test]
    fn failure_to_record_success_retains_uncertainty() {
        let (_home, journal) = fixture();
        let _lock = journal.lock().unwrap();
        let preserved = journal.directory().join("started.json");
        let result = journal.install(attempt(), || {
            Ok(|dispatch: &mut dyn FnMut()| {
                dispatch();
                fs::rename(&journal.path, &preserved).unwrap();
                fs::create_dir(&journal.path).unwrap();
                Ok(())
            })
        });
        assert!(result.unwrap_err().contains("installer reported success"));
        fs::remove_dir(&journal.path).unwrap();
        fs::rename(preserved, &journal.path).unwrap();
        assert!(matches!(
            inspect(&journal, &candidate(), DEB_CPU, None),
            Some(Recovery::ReviewRequired { .. })
        ));
    }

    #[test]
    fn separate_journals_cannot_hold_the_installer_lock_at_the_same_time() {
        let (home, journal) = fixture();
        let lock = journal.lock().unwrap();
        let other = Journal::new(home.path().join("application"));
        assert!(other.lock().unwrap_err().contains("Another Zoc AI process"));
        assert!(other
            .acknowledge(ID, &current(), Some(DEB_CPU), None)
            .is_err());
        let inherited_descriptor = lock.file.try_clone().unwrap();
        drop(lock);
        assert!(other.lock().is_ok());
        drop(inherited_descriptor);
    }

    #[test]
    fn corrupt_or_oversized_records_remain_available_for_manual_recovery() {
        let (_home, journal) = fixture();
        let lock = journal.lock().unwrap();
        drop(lock);
        for bytes in [vec![b'{'], vec![b' '; 4097]] {
            fs::write(&journal.path, &bytes).unwrap();
            assert!(journal
                .read()
                .unwrap_err()
                .contains("system package manager"));
            assert!(journal
                .acknowledge(ID, &current(), Some(DEB_CPU), None)
                .is_err());
            assert_eq!(fs::read(&journal.path).unwrap(), bytes);
        }
    }
}
