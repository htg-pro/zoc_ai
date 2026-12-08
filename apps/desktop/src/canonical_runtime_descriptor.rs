//! Private discovery for the Python compatibility adapter. Never stored in a repository.
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::OnceLock;

use anyhow::{Context, Result};
use parking_lot::Mutex;
use serde::Serialize;

static DIRECTORY: OnceLock<tempfile::TempDir> = OnceLock::new();
static GENERATION: Mutex<u64> = Mutex::new(0);

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Descriptor<'a> {
    version: u8,
    state: &'a str,
    generation: u64,
    workspace_root: &'a str,
    #[serde(skip_serializing_if = "Option::is_none")]
    base_url: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    token: Option<&'a str>,
}

pub fn path() -> Result<PathBuf> {
    if DIRECTORY.get().is_none() {
        let directory = tempfile::Builder::new()
            .prefix("zoc-runtime-discovery-")
            .tempdir()?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(directory.path(), std::fs::Permissions::from_mode(0o700))?;
        }
        let _ = DIRECTORY.set(directory);
    }
    Ok(DIRECTORY
        .get()
        .context("runtime discovery directory missing")?
        .path()
        .join("runtime.json"))
}

fn write_at(path: &Path, descriptor: &Descriptor<'_>) -> Result<()> {
    let mut temporary = tempfile::NamedTempFile::new_in(path.parent().context("missing parent")?)?;
    // NamedTempFile is created exclusively with 0600 on Unix; no broad-permission intermediate.
    serde_json::to_writer(&mut temporary, descriptor)?;
    temporary.flush()?;
    temporary.as_file().sync_all()?;
    temporary.persist(path).map_err(|error| error.error)?;
    std::fs::File::open(path.parent().context("missing parent")?)?.sync_all()?;
    Ok(())
}

pub fn publish(root: &str, endpoint: Option<(u16, &str)>) -> Result<()> {
    let mut generation = GENERATION.lock();
    *generation = generation
        .checked_add(1)
        .context("runtime generation exhausted")?;
    let path = path()?;
    let descriptor = Descriptor {
        version: 1,
        state: if endpoint.is_some() {
            "ready"
        } else {
            "unavailable"
        },
        generation: *generation,
        workspace_root: root,
        base_url: endpoint.map(|(port, _)| format!("http://127.0.0.1:{port}")),
        token: endpoint.map(|(_, token)| token),
    };
    if let Err(error) = write_at(&path, &descriptor) {
        // A previous credential must never survive a failed invalidation.
        let _ = std::fs::remove_file(&path);
        return Err(error);
    }
    Ok(())
}

pub fn invalidate() {
    if let Err(error) = publish("", None) {
        tracing::error!(%error, "canonical runtime discovery unavailable");
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn publication_is_private_and_invalidation_removes_credentials() {
        let folder = tempfile::tempdir().unwrap();
        let path = folder.path().join("runtime.json");
        let ready = Descriptor {
            version: 1,
            state: "ready",
            generation: 1,
            workspace_root: "/fixture",
            base_url: Some("http://127.0.0.1:2345".into()),
            token: Some("secret"),
        };
        write_at(&path, &ready).unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(
                std::fs::metadata(&path).unwrap().permissions().mode() & 0o777,
                0o600
            );
        }
        write_at(
            &path,
            &Descriptor {
                state: "unavailable",
                generation: 2,
                base_url: None,
                token: None,
                ..ready
            },
        )
        .unwrap();
        let value: serde_json::Value =
            serde_json::from_slice(&std::fs::read(path).unwrap()).unwrap();
        assert_eq!(value["generation"], 2);
        assert!(value.get("token").is_none());
        assert!(value.get("baseUrl").is_none());
    }
}
