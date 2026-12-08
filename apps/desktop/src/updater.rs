//! Guarded application updater — ui-rebuild UR8.1/UR8.5.
//!
//! The updater plugin fetches metadata. The desktop owns authentication and
//! records the handoff to the Linux package manager.

mod feed;
mod journal;
mod package;

use std::future::Future;
use std::sync::Arc;
use std::time::Duration;

use parking_lot::Mutex;
use semver::Version;
use serde::{Deserialize, Serialize};
use tauri::utils::{config::BundleType, platform::bundle_type};
use tauri::{AppHandle, Manager};
use tauri_plugin_updater::{Update, UpdaterExt};

use crate::net_guard::NetGuard;
use journal::{Attempt, Journal, Recovery};

#[cfg(any(
    test,
    not(all(feature = "signed-update-qualification", target_os = "linux"))
))]
const UPDATE_ENDPOINT: &str = "https://releases.zoc.studio/updates/";

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "lowercase")]
enum Bundle {
    Deb,
    Rpm,
}

impl Bundle {
    fn as_str(self) -> &'static str {
        match self {
            Self::Deb => "deb",
            Self::Rpm => "rpm",
        }
    }
}

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "lowercase")]
enum Backend {
    Off,
    Vulkan,
}

impl Backend {
    fn as_str(self) -> &'static str {
        match self {
            Self::Off => "off",
            Self::Vulkan => "vulkan",
        }
    }
}

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(deny_unknown_fields)]
struct Flavor {
    bundle: Bundle,
    backend: Backend,
}

fn compiled_backend(config: Option<&str>) -> Option<Backend> {
    match config {
        None | Some("") => Some(Backend::Off),
        Some(value) if value.trim().eq_ignore_ascii_case("off") => Some(Backend::Off),
        Some(value) if value.trim().eq_ignore_ascii_case("vulkan") => Some(Backend::Vulkan),
        _ => None,
    }
}

fn metadata_url(
    mut url: reqwest_updater::Url,
    version: &Version,
    flavor: Flavor,
) -> reqwest_updater::Url {
    url.path_segments_mut()
        .expect("update URL has hierarchical paths")
        .pop_if_empty()
        .extend([
            std::env::consts::OS,
            std::env::consts::ARCH,
            flavor.bundle.as_str(),
            flavor.backend.as_str(),
            &version.to_string(),
        ]);
    url
}

// Release activation requires signed-feed, bad-signature, interrupted-install,
// rollback and user-data preservation qualification. Configuration alone cannot
// enable updates before that evidence exists.
#[cfg(any(
    test,
    not(all(feature = "signed-update-qualification", target_os = "linux"))
))]
const RELEASE_UPDATES_QUALIFIED: bool = false;

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct UpdaterStatus {
    pub available: bool,
    pub reason: Option<String>,
    pub recovery: Option<Recovery>,
    pub qualification: bool,
}

fn active_signing_key(config: Option<&serde_json::Value>) -> Result<&str, &'static str> {
    if config
        .and_then(|value| value.get("active"))
        .and_then(|value| value.as_bool())
        != Some(true)
    {
        return Err("Application updates are disabled in this release configuration.");
    }
    let key = config
        .and_then(|value| value.get("pubkey"))
        .and_then(serde_json::Value::as_str)
        .map(str::trim)
        .filter(|key| !key.is_empty())
        .ok_or("Application updates are disabled because the release signing key is missing.")?;
    feed::public_key(key).map_err(|_| {
        "Application updates are disabled because the release signing key is invalid."
    })?;
    Ok(key)
}

struct UpdateSource<'a> {
    feed_base: reqwest_updater::Url,
    signing_key: &'a str,
    pin_artifact_origin: bool,
}

impl UpdateSource<'_> {
    fn check_artifact(&self, url: &reqwest_updater::Url) -> Result<(), String> {
        if self.pin_artifact_origin && url.origin() != self.feed_base.origin() {
            return Err(
                "The qualification update package must use its configured HTTPS origin.".into(),
            );
        }
        Ok(())
    }
}

#[cfg(any(
    test,
    not(all(feature = "signed-update-qualification", target_os = "linux"))
))]
fn release_source(config: Option<&serde_json::Value>) -> Result<UpdateSource<'_>, &'static str> {
    if !RELEASE_UPDATES_QUALIFIED {
        return Err("Application updates are disabled until signed-feed, installer, rollback, and user-data preservation checks are qualified.");
    }
    if config.is_some_and(|value| value.get("qualificationProfile").is_some()) {
        return Err("Application updates require a release configuration.");
    }
    Ok(UpdateSource {
        feed_base: reqwest_updater::Url::parse(UPDATE_ENDPOINT).expect("valid fixed update URL"),
        signing_key: active_signing_key(config)?,
        pin_artifact_origin: false,
    })
}

#[cfg(all(feature = "signed-update-qualification", target_os = "linux"))]
fn qualification_source<'a>(
    identifier: &str,
    config: Option<&'a serde_json::Value>,
) -> Result<UpdateSource<'a>, &'static str> {
    let marker = std::hint::black_box("ZOC_AI_SIGNED_UPDATE_QUALIFICATION_V1");
    let config = config.ok_or("The signed update qualification configuration is missing.")?;
    if identifier != "ai.zoc.studio.update-qualification"
        || config["qualificationProfile"].as_str() != Some(marker)
    {
        return Err("This executable requires the dedicated signed update qualification profile.");
    }
    for flag in [
        "dangerousInsecureTransportProtocol",
        "dangerousAcceptInvalidCerts",
        "dangerousAcceptInvalidHostnames",
        "dangerous-insecure-transport-protocol",
        "dangerous-accept-invalid-certs",
        "dangerous-accept-invalid-hostnames",
    ] {
        if config
            .get(flag)
            .is_some_and(|value| value.as_bool() != Some(false))
        {
            return Err(
                "Signed update qualification requires normal HTTPS certificate validation.",
            );
        }
    }
    let feed_base = config["qualificationFeed"]
        .as_str()
        .and_then(|value| reqwest_updater::Url::parse(value).ok())
        .filter(|url| {
            url.scheme() == "https"
                && url
                    .host_str()
                    .is_some_and(|host| host.trim_end_matches('.') != "releases.zoc.studio")
                && url.username().is_empty()
                && url.password().is_none()
                && url.path() == "/updates/"
                && url.query().is_none()
                && url.fragment().is_none()
        })
        .ok_or("Signed update qualification requires a separate HTTPS /updates/ feed.")?;
    Ok(UpdateSource {
        feed_base,
        signing_key: active_signing_key(Some(config))?,
        pin_artifact_origin: true,
    })
}

fn configured_source(app: &AppHandle) -> Result<UpdateSource<'_>, &'static str> {
    let config = app.config().plugins.0.get("updater");
    #[cfg(all(feature = "signed-update-qualification", target_os = "linux"))]
    {
        qualification_source(&app.config().identifier, config)
    }
    #[cfg(not(all(feature = "signed-update-qualification", target_os = "linux")))]
    {
        release_source(config)
    }
}

fn installed_bundle() -> Option<Bundle> {
    if !cfg!(target_os = "linux") {
        return None;
    }
    match bundle_type() {
        Some(BundleType::Deb) => Some(Bundle::Deb),
        Some(BundleType::Rpm) => Some(Bundle::Rpm),
        _ => None,
    }
}

fn installed_flavor() -> Option<Flavor> {
    Some(Flavor {
        bundle: installed_bundle()?,
        backend: compiled_backend(option_env!("ZOC_LLAMACPP_GPU"))?,
    })
}

fn release_status(app: &AppHandle) -> UpdaterStatus {
    let reason = configured_source(app)
        .map_err(str::to_owned)
        .and_then(|_| {
            installed_flavor()
                .ok_or_else(|| {
                    "This installation does not support the signed package updater.".to_owned()
                })
                .and_then(|flavor| package::available(flavor.bundle))
        })
        .err();
    UpdaterStatus {
        available: reason.is_none(),
        reason,
        recovery: None,
        qualification: cfg!(all(
            feature = "signed-update-qualification",
            target_os = "linux"
        )),
    }
}

fn require_qualified(status: &UpdaterStatus) -> Result<(), String> {
    if status.available {
        Ok(())
    } else {
        Err(status
            .reason
            .clone()
            .unwrap_or_else(|| "Application updates are disabled.".into()))
    }
}

/// Deadline for the metadata check — the one updater request a user sits and waits
/// on. Matches `model_catalog`'s `HTTP_TIMEOUT` so the two networked surfaces give
/// up on the same schedule (UR8.6).
const METADATA_TIMEOUT: Duration = Duration::from_secs(20);

const CONNECT_TIMEOUT: Duration = Duration::from_secs(20);
const READ_TIMEOUT: Duration = Duration::from_secs(30);

fn update_transport(client: reqwest_updater::ClientBuilder) -> reqwest_updater::ClientBuilder {
    // Match the updater plugin's provider for callers that construct the
    // download transport independently of its metadata check.
    if rustls::crypto::CryptoProvider::get_default().is_none() {
        let _ = rustls::crypto::ring::default_provider().install_default();
    }
    client
        .connect_timeout(CONNECT_TIMEOUT)
        .read_timeout(READ_TIMEOUT)
        .https_only(true)
        .redirect(reqwest_updater::redirect::Policy::none())
}

struct PendingUpdate {
    id: String,
    update: Update,
    feed: feed::VerifiedFeed,
}

#[derive(Default)]
pub struct GuardedUpdaterState {
    operation: Arc<tokio::sync::Mutex<()>>,
    pending: Mutex<Option<PendingUpdate>>,
    installed_here: Mutex<Option<String>>,
}

fn journal(app: &AppHandle) -> Result<Journal, String> {
    app.path()
        .app_data_dir()
        .map(Journal::new)
        .map_err(|error| format!("Could not locate update recovery: {error}"))
}

fn recovery_status(
    app: &AppHandle,
    journal: &Journal,
    state: &GuardedUpdaterState,
) -> Result<Option<Recovery>, String> {
    Ok(journal.read()?.and_then(|attempt| {
        attempt.inspect(
            &app.package_info().version,
            installed_flavor(),
            state.installed_here.lock().as_deref(),
        )
    }))
}

fn require_recovery_clear(
    app: &AppHandle,
    journal: &Journal,
    state: &GuardedUpdaterState,
) -> Result<(), String> {
    if let Some(reason) =
        recovery_status(app, journal, state)?.and_then(|value| value.blocking_reason())
    {
        return Err(reason.into());
    }
    Ok(())
}

#[tauri::command]
pub fn updater_status(
    app: AppHandle,
    state: tauri::State<'_, Arc<GuardedUpdaterState>>,
) -> UpdaterStatus {
    let mut status = release_status(&app);
    let recovery = match state.operation.try_lock() {
        Ok(_operation) => journal(&app).and_then(|journal| recovery_status(&app, &journal, &state)),
        Err(_) => Ok(Some(Recovery::Busy)),
    };
    match recovery {
        Ok(recovery) => {
            if let Some(reason) = recovery.as_ref().and_then(Recovery::blocking_reason) {
                status.available = false;
                status.reason = Some(reason.into());
            }
            status.recovery = recovery;
        }
        Err(reason) => {
            status.available = false;
            status.reason = Some(reason);
        }
    }
    status
}

#[tauri::command]
pub async fn updater_acknowledge_recovery(
    app: AppHandle,
    state: tauri::State<'_, Arc<GuardedUpdaterState>>,
    id: String,
) -> Result<(), String> {
    let _operation = state
        .operation
        .try_lock()
        .map_err(|_| "An update operation is in progress.")?;
    journal(&app)?.acknowledge(
        &id,
        &app.package_info().version,
        installed_flavor(),
        state.installed_here.lock().as_deref(),
    )?;
    state.pending.lock().take();
    Ok(())
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct AvailableUpdate {
    pub check_id: String,
    pub version: String,
    pub current_version: String,
    pub notes: Option<String>,
    pub date: Option<String>,
}

async fn guarded_request<T, F, Fut>(guard: &NetGuard, url: &str, request: F) -> Result<T, String>
where
    F: FnOnce() -> Fut,
    Fut: Future<Output = Result<T, String>>,
{
    guard.check_url(url)?;
    request().await
}

#[tauri::command]
pub async fn updater_check(
    app: AppHandle,
    guard: tauri::State<'_, Arc<NetGuard>>,
    state: tauri::State<'_, Arc<GuardedUpdaterState>>,
) -> Result<Option<AvailableUpdate>, String> {
    let _operation = state
        .operation
        .try_lock()
        .map_err(|_| "An update operation is in progress.")?;
    // A failed/new check must never leave an older release installable.
    state.pending.lock().take();
    require_qualified(&release_status(&app))?;
    require_recovery_clear(&app, &journal(&app)?, &state)?;
    let flavor = installed_flavor().ok_or_else(|| "Unsupported update installation".to_owned())?;
    let source = configured_source(&app)?;
    let endpoint = metadata_url(
        source.feed_base.clone(),
        &app.package_info().version,
        flavor,
    );
    let update = guarded_request(&guard, endpoint.as_str(), || async {
        let updater = app
            .updater_builder()
            .endpoints(vec![endpoint.clone()])
            .map_err(|error| error.to_string())?
            .timeout(METADATA_TIMEOUT)
            // Authenticate stale or equal-version replies before reporting current.
            .version_comparator(|_, _| true)
            .configure_client(update_transport)
            .build()
            .map_err(|error| error.to_string())?;
        updater.check().await.map_err(|error| error.to_string())
    })
    .await?;

    let update =
        update.ok_or_else(|| "Update service did not return signed metadata".to_owned())?;
    let verified = feed::verify(
        &update.raw_json,
        source.signing_key,
        &feed::Target {
            os: std::env::consts::OS,
            arch: std::env::consts::ARCH,
            bundle: flavor.bundle.as_str(),
            backend: flavor.backend.as_str(),
            current_version: &update.current_version,
        },
    )?;
    if !verified.matches_selection(&update.version, &update.download_url, &update.signature) {
        return Err("The installer selection differs from the signed update".into());
    }
    if !verified.update_available(&app.package_info().version)? {
        return Ok(None);
    }

    // The metadata endpoint may announce a different host for the artifact.
    // Validate that exact destination before making it available for install.
    source.check_artifact(&update.download_url)?;
    guard.check_url(update.download_url.as_str())?;
    let mut entropy = [0u8; 16];
    getrandom::getrandom(&mut entropy)
        .map_err(|error| format!("Could not identify the update check: {error}"))?;
    let check_id = format!("{:032x}", u128::from_ne_bytes(entropy));
    let available = AvailableUpdate {
        check_id: check_id.clone(),
        version: update.version.clone(),
        current_version: update.current_version.clone(),
        notes: update.body.clone(),
        date: update.date.map(|date| date.to_string()),
    };
    *state.pending.lock() = Some(PendingUpdate {
        id: check_id,
        update,
        feed: verified,
    });
    Ok(Some(available))
}

async fn download_package(pending: &PendingUpdate) -> Result<Vec<u8>, String> {
    let client = update_transport(reqwest_updater::Client::builder())
        .build()
        .map_err(|error| error.to_string())?;
    let mut response = client
        .get(pending.update.download_url.clone())
        .header(reqwest_updater::header::ACCEPT, "application/octet-stream")
        .send()
        .await
        .map_err(|error| error.to_string())?;
    if !response.status().is_success()
        || response
            .content_length()
            .is_some_and(|length| length != pending.feed.artifact_bytes as u64)
    {
        return Err("Update package response does not match the signed release".into());
    }
    let mut bytes = Vec::new();
    while let Some(chunk) = response.chunk().await.map_err(|error| error.to_string())? {
        if chunk.len() > pending.feed.artifact_bytes - bytes.len() {
            return Err("Update package exceeds its signed size".into());
        }
        bytes
            .try_reserve(chunk.len())
            .map_err(|_| "Not enough memory to stage the update package".to_owned())?;
        bytes.extend_from_slice(&chunk);
    }
    pending.feed.verify_artifact(&bytes)?;
    Ok(bytes)
}

#[tauri::command]
pub async fn updater_install(
    app: AppHandle,
    guard: tauri::State<'_, Arc<NetGuard>>,
    state: tauri::State<'_, Arc<GuardedUpdaterState>>,
    check_id: String,
) -> Result<(), String> {
    let operation = Arc::clone(&state.operation)
        .try_lock_owned()
        .map_err(|_| "An update operation is in progress.")?;
    let qualification = release_status(&app);
    if !qualification.available {
        state.pending.lock().take();
    }
    require_qualified(&qualification)?;
    let flavor = installed_flavor().ok_or_else(|| "Unsupported update installation".to_owned())?;
    let journal = journal(&app)?;
    let file_lock = journal.lock()?;
    require_recovery_clear(&app, &journal, &state)?;
    let pending = take_pending(&state.pending, &check_id)?;
    configured_source(&app)?.check_artifact(&pending.update.download_url)?;
    let url = pending.update.download_url.to_string();
    let downloaded = guarded_request(&guard, &url, || download_package(&pending)).await;
    let bytes = match downloaded.and_then(|bytes| guard.check_url(&url).map(|()| bytes)) {
        Ok(bytes) => bytes,
        Err(error) => {
            *state.pending.lock() = Some(pending);
            return Err(error);
        }
    };
    let policy = Arc::clone(guard.inner());
    let attempt = Attempt::new(
        pending.id.clone(),
        &app.package_info().version,
        pending.update.version,
        flavor,
        pending.feed.installation_binding(),
    );
    let state = Arc::clone(state.inner());
    tokio::task::spawn_blocking(move || {
        // Both locks stay with the installer if the renderer stops waiting.
        let (_operation, _file_lock) = (operation, file_lock);
        journal.install(attempt, || {
            #[cfg(all(feature = "signed-update-qualification", target_os = "linux"))]
            if std::env::var_os("ZOC_UPDATE_TRIAL_PAUSE").as_deref()
                == Some(std::ffi::OsStr::new("before-handoff"))
            {
                std::thread::sleep(Duration::from_secs(30));
                return Err(
                    "The qualification checkpoint expired before installer handoff.".into(),
                );
            }
            let package = package::stage(flavor.bundle, &bytes)?;
            policy.check_url(&url)?;
            Ok(move |dispatched: &mut dyn FnMut()| {
                package::install(flavor.bundle, package, dispatched)
            })
        })?;
        *state.installed_here.lock() = Some(pending.id);
        Ok(())
    })
    .await
    .map_err(|error| format!("Update installer task failed: {error}"))?
}

fn take_pending(
    pending: &Mutex<Option<PendingUpdate>>,
    check_id: &str,
) -> Result<PendingUpdate, String> {
    let mut pending = pending.lock();
    if !pending.as_ref().is_some_and(|update| update.id == check_id) {
        return Err("The selected update is no longer pending. Check for updates again.".into());
    }
    Ok(pending.take().expect("pending update matched the check"))
}

#[cfg(test)]
mod tests {
    use std::sync::atomic::{AtomicBool, Ordering};

    use super::*;

    #[test]
    fn metadata_routes_each_backend_and_package_format_to_its_own_feed() {
        let version = Version::parse("1.2.3-beta.1+test").unwrap();
        for (bundle, backend, suffix) in [
            (Bundle::Deb, Backend::Off, "deb/off/1.2.3-beta.1+test"),
            (Bundle::Rpm, Backend::Vulkan, "rpm/vulkan/1.2.3-beta.1+test"),
        ] {
            let url = metadata_url(
                UPDATE_ENDPOINT.parse().unwrap(),
                &version,
                Flavor { bundle, backend },
            );
            assert_eq!(
                url.path(),
                format!(
                    "/updates/{}/{}/{suffix}",
                    std::env::consts::OS,
                    std::env::consts::ARCH
                )
            );
        }
        assert_eq!(compiled_backend(None), Some(Backend::Off));
        assert_eq!(compiled_backend(Some(" Vulkan ")), Some(Backend::Vulkan));
        assert_eq!(compiled_backend(Some("cuda")), None);
    }

    #[test]
    fn unqualified_release_cannot_enable_updates_with_configuration() {
        let active = serde_json::json!({
            "active": true,
            "pubkey": include_str!("updater/fixtures/test-key.pub"),
            "qualificationProfile": "ZOC_AI_SIGNED_UPDATE_QUALIFICATION_V1",
            "qualificationFeed": "https://updates.example.test/updates/",
        });
        assert!(release_source(Some(&active))
            .err()
            .unwrap()
            .contains("qualified"));
    }

    #[test]
    fn inactive_or_unsigned_configuration_is_disabled_even_after_qualification() {
        for config in [
            serde_json::json!({"active": false, "pubkey": "key"}),
            serde_json::json!({"active": true, "pubkey": ""}),
            serde_json::json!({"active": true, "pubkey": "invalid"}),
            serde_json::json!({"active": true}),
            serde_json::json!({"active": "true", "pubkey": "key"}),
        ] {
            assert!(active_signing_key(Some(&config)).is_err());
        }
        assert!(active_signing_key(None).is_err());
        let signed = serde_json::json!({
            "active": true,
            "pubkey": include_str!("updater/fixtures/test-key.pub"),
        });
        assert!(active_signing_key(Some(&signed)).is_ok());
    }

    #[cfg(all(feature = "signed-update-qualification", target_os = "linux"))]
    #[test]
    fn qualification_profile_pins_the_feed_and_artifact_origin() {
        let id = "ai.zoc.studio.update-qualification";
        let mut config = serde_json::json!({
            "active": true,
            "pubkey": include_str!("updater/fixtures/test-key.pub"),
            "qualificationProfile": "ZOC_AI_SIGNED_UPDATE_QUALIFICATION_V1",
            "qualificationFeed": "https://updates.example.test:8443/updates/",
        });
        assert!(qualification_source("ai.zoc.studio", Some(&config)).is_err());
        let source = qualification_source(id, Some(&config)).unwrap();
        assert!(source
            .check_artifact(
                &"https://updates.example.test:8443/package.deb"
                    .parse()
                    .unwrap()
            )
            .is_ok());
        for url in [
            "https://updates.example.test/package.deb",
            "https://other.example.test:8443/package.deb",
        ] {
            assert!(source.check_artifact(&url.parse().unwrap()).is_err());
        }
        for invalid in [
            "https://releases.zoc.studio./updates/",
            "http://updates.example.test/updates/",
            "https://operator@updates.example.test/updates/",
            "https://updates.example.test/updates/?route=alternate",
        ] {
            let mut altered = config.clone();
            altered["qualificationFeed"] = invalid.into();
            assert!(qualification_source(id, Some(&altered)).is_err());
        }
        config["dangerous-accept-invalid-certs"] = true.into();
        assert!(qualification_source(id, Some(&config)).is_err());
    }

    #[cfg(all(feature = "signed-update-qualification", target_os = "linux"))]
    #[test]
    #[ignore = "requires compiling the dedicated qualification overlay through TAURI_CONFIG"]
    fn embedded_qualification_context_selects_the_trial_feed() {
        let context: tauri::Context<tauri::Wry> = tauri::generate_context!();
        let config = context.config();
        let source = qualification_source(&config.identifier, config.plugins.0.get("updater"))
            .expect("embedded Tauri context selects the configured trial profile");
        assert_eq!(
            source.feed_base.as_str(),
            std::env::var("ZOC_UPDATE_QUALIFICATION_FEED").unwrap()
        );
        let key = std::fs::read_to_string(
            std::env::var_os("ZOC_UPDATE_QUALIFICATION_PUBLIC_KEY").unwrap(),
        )
        .unwrap();
        assert_eq!(source.signing_key, key.trim());
    }

    #[tokio::test]
    async fn offline_refusal_happens_before_the_updater_request_is_created() {
        let guard = NetGuard::from_sources(true, None);
        let contacted = AtomicBool::new(false);

        let result = guarded_request(&guard, UPDATE_ENDPOINT, || async {
            contacted.store(true, Ordering::SeqCst);
            Ok(())
        })
        .await;

        assert!(result.unwrap_err().contains("Offline mode refused"));
        assert!(!contacted.load(Ordering::SeqCst));
    }

    #[tokio::test]
    async fn disabling_offline_restores_the_same_request_without_a_restart() {
        let guard = NetGuard::from_sources(false, None);
        let contacted = AtomicBool::new(false);

        guarded_request(&guard, UPDATE_ENDPOINT, || async {
            contacted.store(true, Ordering::SeqCst);
            Ok(())
        })
        .await
        .unwrap();

        assert!(contacted.load(Ordering::SeqCst));
    }

    /// A local TCP address that accepts nothing, so a connect to it hangs until the client's own
    /// deadline fires.
    ///
    /// Built rather than borrowed. This used to point at 192.0.2.1 (TEST-NET-1, RFC 5737) on the
    /// reasoning that a reserved address is answered by nothing — true of the open internet, and false
    /// of any machine behind a proxy or in a namespace that rejects unroutable destinations. On this
    /// sandbox `curl --noproxy '*' --connect-timeout 1 http://192.0.2.1:81/` returns **rc=7 at 0.000s**:
    /// refused instantly, not dropped. The test then failed for a reason that had nothing to do with the
    /// property under test, which is the worst kind of red.
    ///
    /// A listener with a one-deep accept queue that never calls `accept` is a black hole that needs no
    /// network at all: once the queue is full the kernel drops further SYNs (`tcp_abort_on_overflow=0`,
    /// the default), so the client sits in SYN_SENT exactly as it would against a dropped packet.
    ///
    /// The returned guard owns the listener *and* the sockets holding the queue full — dropping it
    /// releases both, so the black hole cannot outlive the test.
    fn blackhole() -> (std::net::SocketAddr, BlackHole) {
        use socket2::{Domain, Socket, Type};

        let socket = Socket::new(Domain::IPV4, Type::STREAM, None).expect("socket");
        socket
            .bind(
                &"127.0.0.1:0"
                    .parse::<std::net::SocketAddr>()
                    .unwrap()
                    .into(),
            )
            .expect("bind");
        // One, not the 128 `std::net::TcpListener` would use: the shorter the queue the fewer
        // connections it takes to saturate, and saturation is the whole mechanism.
        socket.listen(1).expect("listen");
        let addr = socket
            .local_addr()
            .expect("local_addr")
            .as_socket()
            .expect("ipv4");

        // Fill the queue. Each of these completes its handshake and is never accepted; the first one
        // that cannot complete within a short bound is the signal that the queue is full, which is the
        // state the probe below needs. Bounded so a kernel with a deeper effective queue cannot hang
        // the test here instead of at the assertion.
        let mut held = Vec::new();
        for _ in 0..16 {
            match std::net::TcpStream::connect_timeout(&addr, Duration::from_millis(150)) {
                Ok(stream) => held.push(stream),
                Err(_) => break,
            }
        }
        (
            addr,
            BlackHole {
                _socket: socket,
                _held: held,
            },
        )
    }

    /// Keeps the black hole open for the life of a test. Fields are inert by design.
    struct BlackHole {
        _socket: socket2::Socket,
        _held: Vec<std::net::TcpStream>,
    }

    /// `[Guard]` UR8.6, the mechanism: a `connect_timeout`-bounded client gives up on
    /// a black-holed host instead of hanging.
    ///
    /// The oracle is `is_timeout()` **and** an elapsed floor. Either alone is vacuous:
    /// a host that answered "connection refused" instantly would satisfy "returned an
    /// error quickly" while proving nothing about a deadline being read, and the floor
    /// is what fails if `connect_timeout` stops being applied.
    ///
    /// Disable proxy discovery so the request reaches the private listener.
    #[tokio::test]
    async fn a_connect_bound_gives_up_on_a_black_holed_host() {
        let (addr, _hole) = blackhole();
        let connect = Duration::from_millis(200);
        let client = update_transport(reqwest_updater::Client::builder())
            .connect_timeout(connect)
            .no_proxy()
            .build()
            .expect("client builds");

        let started = std::time::Instant::now();
        let error = client
            .get(format!("https://{addr}/"))
            .send()
            .await
            .expect_err("a saturated accept queue answers nothing");
        let elapsed = started.elapsed();

        assert!(error.is_timeout(), "expected a timeout, got: {error}");
        assert!(
            elapsed >= connect,
            "returned before the deadline, so nothing waited on it: {elapsed:?}"
        );
        assert!(
            elapsed < connect * 20,
            "took far longer than the deadline: {elapsed:?}"
        );
    }

    /// `[Guard]` UR8.6, the wiring. This one is structural, and deliberately so.
    ///
    /// `UpdaterBuilder` is only reachable through `AppHandle::updater_builder`, and its
    /// `configure_client` hook takes the plugin's own `reqwest::ClientBuilder` — a
    /// different crate version from this crate's direct `reqwest`, not re-exported. So
    /// there is no way to call the wired closure from a test, and the test above would
    /// keep passing if both bounds were deleted from `updater_check`. Reading the source
    /// is the only oracle left; it catches the deletion, which is the failure that
    /// actually happened here.
    #[test]
    fn updater_check_applies_both_bounds() {
        let source = include_str!("updater.rs");
        let wiring = source
            .split("mod tests")
            .next()
            .expect("the module has a body before its tests");

        assert!(
            wiring.contains(".timeout(METADATA_TIMEOUT)"),
            "the metadata check lost its deadline"
        );
        assert!(wiring.contains(".configure_client(update_transport)"));
        assert!(wiring.contains("update_transport(reqwest_updater::Client::builder())"));
        assert!(wiring.contains(".connect_timeout(CONNECT_TIMEOUT)"));
        assert!(wiring.contains(".redirect(reqwest_updater::redirect::Policy::none())"));
    }
}
