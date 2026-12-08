//! Central outbound network gate — ui-rebuild UR8. **Security-relevant.**
//!
//! Desktop_Core owns the effective policy. Every in-process client asks this
//! module before constructing a request, while child processes receive the same
//! resolved policy through `ZOC_OFFLINE`. Loopback remains available so the
//! renderer, Agent_Runtime, Workspace_Services and local models keep working.

use std::net::IpAddr;
use std::sync::Arc;

use parking_lot::RwLock;
use serde::Serialize;

use crate::workspace::load_config;

pub const OFFLINE_ENV: &str = "ZOC_OFFLINE";
const BLOCKED_CATEGORIES: &[&str] = &[
    "model catalog",
    "engine registry",
    "cloud providers",
    "MCP",
    "updater",
    "web search",
    "GitHub pull requests",
];

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
pub struct OfflineStatus {
    pub enabled: bool,
    pub enforced_by_env: bool,
    pub allow_list: Vec<String>,
    pub blocked_categories: Vec<String>,
}

#[derive(Default)]
pub struct NetGuard {
    user_enabled: RwLock<bool>,
    env_enabled: bool,
}

fn parse_env(value: Option<&str>) -> bool {
    value.is_some_and(|raw| {
        matches!(
            raw.trim().to_ascii_lowercase().as_str(),
            "1" | "true" | "yes" | "on" | "offline"
        )
    })
}

impl NetGuard {
    pub fn from_process() -> Self {
        Self::from_sources(
            load_config().offline_enabled,
            std::env::var(OFFLINE_ENV).ok().as_deref(),
        )
    }

    pub fn from_sources(user_enabled: bool, env: Option<&str>) -> Self {
        Self {
            user_enabled: RwLock::new(user_enabled),
            env_enabled: parse_env(env),
        }
    }

    pub fn enabled(&self) -> bool {
        self.env_enabled || *self.user_enabled.read()
    }

    pub fn status(&self) -> OfflineStatus {
        let enabled = self.enabled();
        OfflineStatus {
            enabled,
            enforced_by_env: self.env_enabled,
            allow_list: if enabled {
                vec![
                    "127.0.0.1".into(),
                    "localhost".into(),
                    "::1".into(),
                    "configured local model endpoint (loopback only)".into(),
                ]
            } else {
                vec!["normal network operation".into()]
            },
            blocked_categories: if enabled {
                BLOCKED_CATEGORIES
                    .iter()
                    .map(|entry| (*entry).into())
                    .collect()
            } else {
                Vec::new()
            },
        }
    }

    pub fn set_user_enabled(&self, enabled: bool) -> Result<OfflineStatus, String> {
        if self.env_enabled && !enabled {
            return Err(format!(
                "offline mode is enforced by {OFFLINE_ENV} for this process"
            ));
        }
        let mut config = load_config();
        config.offline_enabled = enabled;
        crate::workspace::write_config(&config)?;
        *self.user_enabled.write() = enabled;
        Ok(self.status())
    }

    pub fn check_url(&self, raw: &str) -> Result<(), String> {
        if !self.enabled() {
            return Ok(());
        }
        let url = reqwest::Url::parse(raw).map_err(|_| "offline mode refused an invalid URL")?;
        let host = url
            .host_str()
            .ok_or_else(|| "offline mode refused a URL with no host".to_string())?;
        if loopback_host(host) {
            return Ok(());
        }
        Err(format!(
            "Offline mode refused outbound access to {host}. Only loopback destinations are allowed."
        ))
    }

    pub fn check_cloud_inference(&self, raw: &str) -> Result<(), String> {
        if self.enabled() {
            return Err("Offline mode blocked cloud inference.".into());
        }
        self.check_url(raw)
    }
}

pub fn loopback_host(host: &str) -> bool {
    let normalized = host.trim_matches(['[', ']']).trim_end_matches('.');
    normalized.eq_ignore_ascii_case("localhost")
        || normalized
            .parse::<IpAddr>()
            .is_ok_and(|address| address.is_loopback())
}

#[tauri::command]
pub fn offline_status(guard: tauri::State<'_, Arc<NetGuard>>) -> OfflineStatus {
    guard.status()
}

#[tauri::command]
pub fn offline_set(
    guard: tauri::State<'_, Arc<NetGuard>>,
    enabled: bool,
) -> Result<OfflineStatus, String> {
    guard.set_user_enabled(enabled)
}

/// Renderer-facing form of the same central policy used by native clients.
/// Success carries no data; refusal preserves the reason as the IPC error.
#[tauri::command]
pub fn network_check(
    guard: tauri::State<'_, Arc<NetGuard>>,
    url: String,
    cloud_inference: Option<bool>,
) -> Result<(), String> {
    if cloud_inference.unwrap_or(false) {
        guard.check_cloud_inference(&url)
    } else {
        guard.check_url(&url)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn environment_values_enforce_offline() {
        for value in ["1", "true", "YES", "on", "offline"] {
            let guard = NetGuard::from_sources(false, Some(value));
            assert!(guard.enabled(), "{value}");
            assert!(guard.status().enforced_by_env);
        }
        assert!(!NetGuard::from_sources(false, Some("0")).enabled());
    }

    #[test]
    fn gate_allows_loopback_and_refuses_every_remote_shape() {
        let guard = NetGuard::from_sources(true, None);
        for url in [
            "http://127.0.0.1:8080/v1",
            "http://localhost:9999",
            "http://[::1]:3000",
        ] {
            assert!(guard.check_url(url).is_ok(), "{url}");
        }
        for url in [
            "https://huggingface.co/api/models",
            "https://api.openai.com/v1",
            "http://192.168.1.2:8080",
            "http://localhost.evil.example",
        ] {
            let error = guard.check_url(url).unwrap_err();
            assert!(error.contains("Offline mode refused"), "{error}");
        }
    }

    #[test]
    fn offline_cloud_inference_cannot_use_a_loopback_proxy() {
        let endpoint = "http://127.0.0.1:8080/v1/chat/completions";
        let offline = NetGuard::from_sources(true, None);
        assert!(offline.check_cloud_inference(endpoint).is_err());
        assert!(offline.check_url(endpoint).is_ok());
        assert!(NetGuard::default().check_cloud_inference(endpoint).is_ok());
    }

    #[test]
    fn effective_status_names_all_networked_surfaces() {
        let status = NetGuard::from_sources(true, None).status();
        for category in BLOCKED_CATEGORIES {
            assert!(status
                .blocked_categories
                .iter()
                .any(|entry| entry == category));
        }
        assert!(status.allow_list.iter().all(|entry| {
            entry.contains("127.0.0.1")
                || entry.contains("localhost")
                || entry.contains("::1")
                || entry.contains("loopback")
        }));
    }
}
