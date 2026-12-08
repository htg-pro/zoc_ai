//! Single Linux package-manager invocation for an approved and verified update.

use tempfile::NamedTempFile;

use super::Bundle;

#[cfg(target_os = "linux")]
use std::{io::Write, path::Path, process::Command};

#[cfg(target_os = "linux")]
const PKEXEC: &str = "/usr/bin/pkexec";

#[derive(Debug, thiserror::Error)]
pub(super) enum InstallError {
    #[error("System update authorization was cancelled. Check your system package manager.")]
    AuthorizationCancelled,
    #[error("The system package installer did not complete successfully ({0}). Check your system package manager.")]
    ExitedUnsuccessfully(String),
    #[error("{0}")]
    Other(String),
}

#[cfg(target_os = "linux")]
fn installer(bundle: Bundle) -> (&'static str, &'static str) {
    match bundle {
        Bundle::Deb => ("/usr/bin/dpkg", "-i"),
        Bundle::Rpm => ("/usr/bin/rpm", "-U"),
    }
}

#[cfg(target_os = "linux")]
pub(super) fn available(bundle: Bundle) -> Result<(), String> {
    use std::os::unix::fs::PermissionsExt;

    for program in [PKEXEC, installer(bundle).0] {
        if !Path::new(program)
            .metadata()
            .is_ok_and(|info| info.is_file() && info.permissions().mode() & 0o111 != 0)
        {
            return Err(format!(
                "The signed updater requires {program}. Use your system package manager to update."
            ));
        }
    }
    Ok(())
}

#[cfg(not(target_os = "linux"))]
pub(super) fn available(_bundle: Bundle) -> Result<(), String> {
    Err("Signed package installation requires Linux.".into())
}

#[cfg(target_os = "linux")]
pub(super) fn stage(bundle: Bundle, bytes: &[u8]) -> Result<NamedTempFile, String> {
    let header: &[u8] = match bundle {
        Bundle::Deb => b"!<arch>\ndebian-binary",
        Bundle::Rpm => &[0xed, 0xab, 0xee, 0xdb],
    };
    if !bytes.starts_with(header) {
        return Err("The signed update has the wrong Linux package format.".into());
    }
    let stage = || -> std::io::Result<NamedTempFile> {
        let mut archive = tempfile::Builder::new()
            .prefix("zoc-ai-update-")
            .suffix(&format!(".{}", bundle.as_str()))
            .tempfile()?;
        archive.write_all(bytes)?;
        archive.as_file().sync_all()?;
        Ok(archive)
    };
    stage().map_err(|error| format!("Could not stage the verified package: {error}"))
}

#[cfg(not(target_os = "linux"))]
pub(super) fn stage(_bundle: Bundle, _bytes: &[u8]) -> Result<NamedTempFile, String> {
    Err("Signed package installation requires Linux.".into())
}

#[cfg(target_os = "linux")]
pub(super) fn install(
    bundle: Bundle,
    archive: NamedTempFile,
    dispatched: &mut dyn FnMut(),
) -> Result<(), InstallError> {
    let (program, mode) = installer(bundle);
    let mut child = Command::new(PKEXEC)
        .arg("--disable-internal-agent")
        .arg(program)
        .arg(mode)
        .arg(archive.path())
        .spawn()
        .map_err(|error| {
            InstallError::Other(format!(
                "Could not run the system package installer: {error}"
            ))
        })?;
    dispatched();
    let status = child.wait().map_err(|error| {
        InstallError::Other(format!(
            "Could not wait for the system package installer: {error}"
        ))
    })?;
    installer_outcome(status)
}

#[cfg(target_os = "linux")]
fn installer_outcome(status: std::process::ExitStatus) -> Result<(), InstallError> {
    if status.success() {
        Ok(())
    } else if status.code() == Some(126) {
        // pkexec returns 126 when the authentication dialog is dismissed.
        Err(InstallError::AuthorizationCancelled)
    } else {
        Err(InstallError::ExitedUnsuccessfully(status.to_string()))
    }
}

#[cfg(not(target_os = "linux"))]
pub(super) fn install(
    _bundle: Bundle,
    _archive: NamedTempFile,
    _dispatched: &mut dyn FnMut(),
) -> Result<(), InstallError> {
    Err(InstallError::Other(
        "Signed package installation requires Linux.".into(),
    ))
}

#[cfg(all(test, target_os = "linux"))]
mod tests {
    use super::*;

    #[test]
    fn user_cancellation_is_distinct_from_other_installer_errors() {
        use std::os::unix::process::ExitStatusExt;
        use std::process::ExitStatus;

        assert!(installer_outcome(ExitStatus::from_raw(0)).is_ok());
        assert!(matches!(
            installer_outcome(ExitStatus::from_raw(126 << 8)),
            Err(InstallError::AuthorizationCancelled)
        ));
        for value in [1 << 8, 127 << 8, 9] {
            assert!(matches!(
                installer_outcome(ExitStatus::from_raw(value)),
                Err(InstallError::ExitedUnsuccessfully(_))
            ));
        }
    }

    #[test]
    fn stages_package_bytes_privately_for_one_installation() {
        use std::os::unix::fs::PermissionsExt;

        let bytes = b"!<arch>\ndebian-binary fixture";
        assert!(stage(Bundle::Rpm, bytes).is_err());
        let archive = stage(Bundle::Deb, bytes).unwrap();
        let path = archive.path().to_owned();
        assert!(path.is_absolute());
        assert_eq!(path.extension().unwrap(), "deb");
        assert_eq!(std::fs::read(&path).unwrap(), bytes);
        assert_eq!(
            archive.as_file().metadata().unwrap().permissions().mode() & 0o077,
            0
        );
        drop(archive);
        assert!(!path.exists());
    }
}
