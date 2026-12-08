//! Authentication and package identity for the Linux update feed.

use std::cmp::Ordering;

use base64::{engine::general_purpose::STANDARD, Engine};
use minisign_verify::{PublicKey, Signature};
use reqwest_updater::Url;
use semver::Version;
use serde::Deserialize;
use serde_json::Value;
use sha2::{Digest, Sha256};

const DOMAIN: &[u8] = b"ZOC-AI-UPDATE-FEED-V2\n";
const MAX_PAYLOAD: usize = 256 * 1024;
const MAX_SIGNATURE: usize = 4096;

pub(super) struct Target<'a> {
    pub os: &'a str,
    pub arch: &'a str,
    pub bundle: &'a str,
    pub backend: &'a str,
    pub current_version: &'a str,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Release {
    schema_version: u32,
    target: String,
    arch: String,
    bundle: String,
    backend: String,
    from_version: String,
    artifact_bytes: usize,
    artifact_sha256: String,
    provenance_sha256: String,
}

pub(super) struct VerifiedFeed {
    version: Version,
    url: Url,
    public_key: PublicKey,
    signature: Signature,
    encoded_signature: String,
    pub artifact_bytes: usize,
    artifact_sha256: String,
    provenance_sha256: String,
}

fn bounded_text<'a>(text: Option<&'a str>, limit: usize, error: &str) -> Result<&'a str, String> {
    text.filter(|value| !value.is_empty() && value.len() <= limit)
        .ok_or_else(|| error.to_owned())
}

pub(super) fn public_key(encoded: &str) -> Result<PublicKey, String> {
    let encoded = bounded_text(
        Some(encoded.trim()),
        MAX_SIGNATURE,
        "Invalid update signing key",
    )?;
    let decoded = STANDARD
        .decode(encoded)
        .map_err(|_| "Invalid update signing key".to_owned())?;
    let decoded =
        std::str::from_utf8(&decoded).map_err(|_| "Invalid update signing key".to_owned())?;
    PublicKey::decode(decoded).map_err(|_| "Invalid update signing key".to_owned())
}

fn signature(encoded: &str) -> Result<Signature, String> {
    let encoded = bounded_text(Some(encoded), MAX_SIGNATURE, "Invalid update signature")?;
    let decoded = STANDARD
        .decode(encoded)
        .map_err(|_| "Invalid update signature".to_owned())?;
    let decoded =
        std::str::from_utf8(&decoded).map_err(|_| "Invalid update signature".to_owned())?;
    Signature::decode(decoded).map_err(|_| "Invalid update signature".to_owned())
}

pub(super) fn is_sha256(value: &str) -> bool {
    value.len() == 64
        && value
            .bytes()
            .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
}

pub(super) fn verify(raw: &Value, key: &str, target: &Target<'_>) -> Result<VerifiedFeed, String> {
    let outer = raw
        .as_object()
        .ok_or_else(|| "Invalid update feed".to_owned())?;
    let envelope = outer
        .get("zocSignedFeed")
        .and_then(Value::as_object)
        .filter(|envelope| envelope.len() == 2)
        .ok_or_else(|| "The update feed has no signed metadata".to_owned())?;
    let payload = bounded_text(
        envelope.get("payload").and_then(Value::as_str),
        MAX_PAYLOAD,
        "Invalid signed update metadata",
    )?;
    let public_key = public_key(key)?;
    let proof = signature(
        envelope
            .get("signature")
            .and_then(Value::as_str)
            .ok_or_else(|| "The update feed has no signature".to_owned())?,
    )?;
    let mut message = Vec::with_capacity(DOMAIN.len() + payload.len());
    message.extend_from_slice(DOMAIN);
    message.extend_from_slice(payload.as_bytes());
    public_key
        .verify(&message, &proof, false)
        .map_err(|_| "The update feed signature is invalid".to_owned())?;

    let signed: Value =
        serde_json::from_str(payload).map_err(|_| "Invalid signed update metadata".to_owned())?;
    let fields = signed
        .as_object()
        .ok_or_else(|| "Invalid signed update metadata".to_owned())?;
    if fields.contains_key("zocSignedFeed")
        || outer.len() != fields.len() + 1
        || fields
            .iter()
            .any(|(name, value)| outer.get(name) != Some(value))
    {
        return Err("Update metadata differs from the signed feed".into());
    }
    let release: Release = serde_json::from_value(signed["zocRelease"].clone())
        .map_err(|_| "Invalid signed release identity".to_owned())?;
    if release.schema_version != 2
        || release.target != target.os
        || release.arch != target.arch
        || release.bundle != target.bundle
        || release.backend != target.backend
        || release.from_version != target.current_version
    {
        return Err("The signed update targets a different installation".into());
    }
    if release.artifact_bytes == 0
        || !is_sha256(&release.artifact_sha256)
        || !is_sha256(&release.provenance_sha256)
    {
        return Err("Invalid signed release digests or package size".into());
    }
    let version = signed["version"]
        .as_str()
        .and_then(|value| Version::parse(value.strip_prefix('v').unwrap_or(value)).ok())
        .ok_or_else(|| "Invalid signed update version".to_owned())?;
    let url = signed["url"]
        .as_str()
        .and_then(|value| Url::parse(value).ok())
        .filter(|url| {
            url.scheme() == "https"
                && url.host_str().is_some()
                && url.username().is_empty()
                && url.password().is_none()
                && url.fragment().is_none()
        })
        .ok_or_else(|| "The signed update needs a credential-free HTTPS URL".to_owned())?;
    let encoded_signature = signed["signature"]
        .as_str()
        .ok_or_else(|| "The signed update has no package signature".to_owned())?;
    Ok(VerifiedFeed {
        version,
        url,
        public_key,
        signature: signature(encoded_signature)?,
        encoded_signature: encoded_signature.to_owned(),
        artifact_bytes: release.artifact_bytes,
        artifact_sha256: release.artifact_sha256,
        provenance_sha256: release.provenance_sha256,
    })
}

impl VerifiedFeed {
    pub fn installation_binding(&self) -> super::journal::ReleaseBinding {
        super::journal::ReleaseBinding {
            artifact_sha256: self.artifact_sha256.clone(),
            provenance_sha256: self.provenance_sha256.clone(),
        }
    }

    pub fn matches_selection(&self, version: &str, url: &Url, signature: &str) -> bool {
        self.version.to_string() == version
            && self.url == *url
            && self.encoded_signature == signature
    }

    pub fn update_available(&self, current: &Version) -> Result<bool, String> {
        match self.version.cmp_precedence(current) {
            Ordering::Greater => Ok(true),
            Ordering::Equal if self.version == *current => Ok(false),
            Ordering::Equal => {
                Err("The signed feed describes a different build of this version".into())
            }
            Ordering::Less => Err("The signed feed describes an older release".into()),
        }
    }

    pub fn verify_artifact(&self, bytes: &[u8]) -> Result<(), String> {
        if bytes.len() != self.artifact_bytes
            || format!("{:x}", Sha256::digest(bytes)) != self.artifact_sha256
        {
            return Err("The update package differs from the signed feed".into());
        }
        self.public_key
            .verify(bytes, &self.signature, true)
            .map_err(|_| "The update package signature is invalid".into())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const KEY: &str = include_str!("fixtures/test-key.pub");
    const VALID: &str = include_str!("fixtures/valid.json");
    const BAD_ARTIFACT: &str = include_str!("fixtures/bad-package-signature.json");
    const PACKAGE: &[u8] = b"zoc signed update artifact fixture\n";

    fn target() -> Target<'static> {
        Target {
            os: "linux",
            arch: "x86_64",
            bundle: "deb",
            backend: "off",
            current_version: "1.2.3",
        }
    }

    fn error(raw: &Value, target: &Target<'_>) -> String {
        verify(raw, KEY, target)
            .err()
            .expect("fixture must be rejected")
    }

    #[test]
    fn verifies_tauri_feed_selection_and_its_separately_signed_package() {
        let raw: Value = serde_json::from_str(VALID).unwrap();
        let release: tauri_plugin_updater::RemoteRelease =
            serde_json::from_value(raw.clone()).unwrap();
        let verified = verify(&raw, KEY, &target()).unwrap();
        let chosen = "linux-x86_64-deb";
        assert!(verified.matches_selection(
            &release.version.to_string(),
            release.download_url(chosen).unwrap(),
            release.signature(chosen).unwrap(),
        ));
        assert!(!verified.matches_selection(
            "1.4.0",
            release.download_url(chosen).unwrap(),
            release.signature(chosen).unwrap(),
        ));
        assert!(verified
            .update_available(&Version::parse("1.2.3").unwrap())
            .unwrap());
        assert!(!verified
            .update_available(&Version::parse("1.3.0").unwrap())
            .unwrap());
        assert!(verified
            .update_available(&Version::parse("1.3.0+local").unwrap())
            .unwrap_err()
            .contains("different build"));
        assert!(verified
            .update_available(&Version::parse("1.4.0").unwrap())
            .unwrap_err()
            .contains("older release"));
        assert_eq!(verified.artifact_bytes, PACKAGE.len());
        verified.verify_artifact(PACKAGE).unwrap();
        let binding = verified.installation_binding();
        assert_eq!(binding.artifact_sha256, raw["zocRelease"]["artifactSha256"]);
        assert_eq!(
            binding.provenance_sha256,
            raw["zocRelease"]["provenanceSha256"]
        );
    }

    #[test]
    #[ignore = "builds signed native packages in scripts/tests/test_build_update_feed.py"]
    fn generated_release_feed_contract() {
        let directory = std::path::PathBuf::from(std::env::var_os("ZOC_TEST_UPDATE_DIR").unwrap());
        let package = std::env::var_os("ZOC_TEST_UPDATE_PACKAGE").unwrap();
        let bundle = std::env::var("ZOC_TEST_UPDATE_BUNDLE").unwrap();
        let backend = std::env::var("ZOC_TEST_UPDATE_BACKEND").unwrap();
        let key = std::fs::read_to_string(directory.join("test-key.pub")).unwrap();
        let raw: Value =
            serde_json::from_slice(&std::fs::read(directory.join("feed.json")).unwrap()).unwrap();
        let target = Target {
            bundle: &bundle,
            backend: &backend,
            ..target()
        };
        let verified = verify(&raw, &key, &target).unwrap();
        let release: tauri_plugin_updater::RemoteRelease =
            serde_json::from_value(raw.clone()).unwrap();
        let name = format!("linux-x86_64-{bundle}");
        assert_eq!(release.version.to_string(), "1.3.0");
        assert!(verified.matches_selection(
            "1.3.0",
            release.download_url(&name).unwrap(),
            release.signature(&name).unwrap(),
        ));
        verified
            .verify_artifact(&std::fs::read(package).unwrap())
            .unwrap();
        assert!(verified
            .update_available(&Version::parse("1.2.3").unwrap())
            .unwrap());
        let wrong_backend = Target {
            backend: if backend == "off" { "vulkan" } else { "off" },
            ..target
        };
        assert!(verify(&raw, &key, &wrong_backend).is_err());
    }

    #[test]
    fn rejects_unsigned_outer_fields_and_wrong_feed_signatures() {
        let original: Value = serde_json::from_str(VALID).unwrap();
        let mut unsigned = original.clone();
        unsigned.as_object_mut().unwrap().remove("zocSignedFeed");
        assert!(error(&unsigned, &target()).contains("no signed metadata"));

        for (name, replacement) in [
            ("url", "https://another.example/package.deb"),
            ("version", "9.0.0"),
            ("notes", "unsigned notes"),
        ] {
            let mut altered = original.clone();
            altered[name] = replacement.into();
            assert!(error(&altered, &target()).contains("differs from the signed feed"));
        }

        let mut extra = original.clone();
        extra["untrusted"] = true.into();
        assert!(error(&extra, &target()).contains("differs from the signed feed"));
        let mut tampered_payload = original.clone();
        tampered_payload["zocSignedFeed"]["payload"] = format!(
            "{} ",
            original["zocSignedFeed"]["payload"].as_str().unwrap()
        )
        .into();
        assert!(error(&tampered_payload, &target()).contains("feed signature is invalid"));
        let mut cross_purpose = original.clone();
        cross_purpose["zocSignedFeed"]["signature"] = original["signature"].clone();
        assert!(error(&cross_purpose, &target()).contains("feed signature is invalid"));
    }

    #[test]
    fn rejects_replayed_feeds_for_another_platform_bundle_backend_or_installed_version() {
        let raw: Value = serde_json::from_str(VALID).unwrap();
        for target in [
            Target {
                os: "windows",
                ..target()
            },
            Target {
                arch: "aarch64",
                ..target()
            },
            Target {
                bundle: "rpm",
                ..target()
            },
            Target {
                backend: "vulkan",
                ..target()
            },
            Target {
                current_version: "1.2.2",
                ..target()
            },
        ] {
            assert!(error(&raw, &target).contains("different installation"));
        }
    }

    #[test]
    fn refuses_truncated_modified_and_independently_unsigned_package_bytes() {
        let valid: Value = serde_json::from_str(VALID).unwrap();
        let feed = verify(&valid, KEY, &target()).unwrap();
        assert!(feed.verify_artifact(&PACKAGE[..PACKAGE.len() - 1]).is_err());
        let mut different = PACKAGE.to_vec();
        different[0] ^= 1;
        assert!(feed.verify_artifact(&different).is_err());

        let wrong: Value = serde_json::from_str(BAD_ARTIFACT).unwrap();
        let feed = verify(&wrong, KEY, &target()).unwrap();
        assert_eq!(
            feed.verify_artifact(PACKAGE).unwrap_err(),
            "The update package signature is invalid"
        );
    }
}
