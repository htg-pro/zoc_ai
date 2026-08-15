//! Guarded application updater — ui-rebuild UR8.1/UR8.5.
//!
//! The updater plugin remains registered so Rust can use its signature-verified
//! implementation, but the webview has no direct updater capability. Both the
//! release check and the announced artifact URL pass through [`NetGuard`]
//! immediately before the plugin can dispatch a request.

use std::future::Future;
use std::sync::Arc;

use parking_lot::Mutex;
use serde::Serialize;
use tauri::AppHandle;
use tauri_plugin_updater::{Update, UpdaterExt};

use crate::net_guard::NetGuard;

/// This is also supplied explicitly to `UpdaterBuilder`, so the guarded URL and
/// the URL actually used by the plugin cannot drift apart.
const UPDATE_ENDPOINT: &str =
    "https://releases.zoc.studio/updates/{{target}}/{{arch}}/{{current_version}}";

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
}
