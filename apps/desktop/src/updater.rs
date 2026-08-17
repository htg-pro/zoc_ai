//! Guarded application updater — ui-rebuild UR8.1/UR8.5.
//!
//! The updater plugin remains registered so Rust can use its signature-verified
//! implementation, but the webview has no direct updater capability. Both the
//! release check and the announced artifact URL pass through [`NetGuard`]
//! immediately before the plugin can dispatch a request.

use std::future::Future;
use std::sync::Arc;
use std::time::Duration;

use parking_lot::Mutex;
use serde::Serialize;
use tauri::AppHandle;
use tauri_plugin_updater::{Update, UpdaterExt};

use crate::net_guard::NetGuard;

/// This is also supplied explicitly to `UpdaterBuilder`, so the guarded URL and
/// the URL actually used by the plugin cannot drift apart.
const UPDATE_ENDPOINT: &str =
    "https://releases.zoc.studio/updates/{{target}}/{{arch}}/{{current_version}}";

/// Deadline for the metadata check — the one updater request a user sits and waits
/// on. Matches `model_catalog`'s `HTTP_TIMEOUT` so the two networked surfaces give
/// up on the same schedule (UR8.6).
const METADATA_TIMEOUT: Duration = Duration::from_secs(20);

/// Connect deadline for every updater request, the installer download included.
///
/// Applied through `configure_client` rather than `UpdaterBuilder::timeout` because
/// `check()` writes `timeout: None` into the `Update` it hands back (plugin 2.10.1),
/// dropping the builder's deadline, while `configure_client` is cloned forward. So
/// this is the only bound that reaches `updater_install`'s download — and that
/// download deliberately gets no *whole-request* deadline, for the reason
/// `model_catalog`'s `download_client` writes down: it would abort a large installer
/// mid-stream. Without any of this, a black-holed network left both commands waiting
/// on reqwest's default of no timeout at all, so the surface never said it was
/// offline (UR8.6).
///
/// The closure has to stay inline at the call site: the plugin's `configure_client`
/// takes *its* `reqwest::ClientBuilder` (0.13), which is a different type from the
/// `reqwest` this crate depends on directly (0.12), and that type is not re-exported.
/// Hence the two guards below — one for the mechanism, one for the wiring.
const CONNECT_TIMEOUT: Duration = Duration::from_secs(20);

#[derive(Default)]
pub struct GuardedUpdaterState {
    pending: Mutex<Option<Update>>,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct AvailableUpdate {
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
    // A failed/new check must never leave an older release installable.
    state.pending.lock().take();

    let update = guarded_request(&guard, UPDATE_ENDPOINT, || async move {
        let endpoint = reqwest::Url::parse(UPDATE_ENDPOINT)
            .map_err(|error| format!("invalid updater endpoint: {error}"))?;
        let updater = app
            .updater_builder()
            .endpoints(vec![endpoint])
            .map_err(|error| error.to_string())?
            .timeout(METADATA_TIMEOUT)
            .configure_client(|client| client.connect_timeout(CONNECT_TIMEOUT))
            .build()
            .map_err(|error| error.to_string())?;
        updater.check().await.map_err(|error| error.to_string())
    })
    .await?;

    let Some(update) = update else {
        return Ok(None);
    };

    // The metadata endpoint may announce a different host for the artifact.
    // Validate that exact destination before making it available for install.
    guard.check_url(update.download_url.as_str())?;
    let available = AvailableUpdate {
        version: update.version.clone(),
        current_version: update.current_version.clone(),
        notes: update.body.clone(),
        date: update.date.map(|date| date.to_string()),
    };
    *state.pending.lock() = Some(update);
    Ok(Some(available))
}

#[tauri::command]
pub async fn updater_install(
    guard: tauri::State<'_, Arc<NetGuard>>,
    state: tauri::State<'_, Arc<GuardedUpdaterState>>,
) -> Result<(), String> {
    let update = state
        .pending
        .lock()
        .clone()
        .ok_or_else(|| "No update is pending".to_string())?;
    let download_url = update.download_url.to_string();

    guarded_request(&guard, &download_url, || async move {
        update
            .download_and_install(|_, _| {}, || {})
            .await
            .map_err(|error| error.to_string())
    })
    .await?;

    state.pending.lock().take();
    Ok(())
}

#[cfg(test)]
mod tests {
    use std::sync::atomic::{AtomicBool, Ordering};

    use super::*;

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

    /// `[Guard]` UR8.6, the mechanism: a `connect_timeout`-bounded client gives up on
    /// a black-holed host instead of hanging.
    ///
    /// 192.0.2.1 is TEST-NET-1 (RFC 5737) — routable in shape, answered by nothing, so
    /// the SYN is dropped rather than refused. Verified on this host: `curl
    /// --connect-timeout 1` against it returns at 1010ms with rc=28, not instantly.
    ///
    /// The oracle is `is_timeout()` **and** an elapsed floor. Either alone is vacuous:
    /// a host that answered "network unreachable" instantly would satisfy "returned an
    /// error quickly" while proving nothing about a deadline being read, and the floor
    /// is what fails if `connect_timeout` stops being applied.
    #[tokio::test]
    async fn a_connect_bound_gives_up_on_a_black_holed_host() {
        let connect = Duration::from_millis(200);
        let client = reqwest::ClientBuilder::new()
            .connect_timeout(connect)
            .build()
            .expect("client builds");

        let started = std::time::Instant::now();
        let error = client
            .get("http://192.0.2.1:81/")
            .send()
            .await
            .expect_err("TEST-NET-1 answers nothing");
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
        assert!(
            wiring.contains(".configure_client(|client| client.connect_timeout(CONNECT_TIMEOUT))"),
            "the connect bound that reaches updater_install was dropped"
        );
    }
}
