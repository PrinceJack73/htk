//! Persistent daemon settings (`~/.htk/config.json`).
//!
//! Settings are read once when the daemon starts and are intentionally not hot
//! reloaded: retention, the QUIC listener, TLS roots and body budgets shape
//! long-lived runtime state, so the UI saves a document and asks the user to
//! restart. `GetSettings`/`SetSettings` expose the same JSON document as the
//! file.

use std::{
    fs,
    net::SocketAddr,
    path::{Path, PathBuf},
    sync::Mutex,
};

use anyhow::{bail, Context, Result};
use serde::{Deserialize, Serialize};

use htk_core::{
    pause::MAX_PAUSE_BODY_LIMIT, pause::PAUSE_BODY_LIMIT, FrameLimits, MAX_EXCHANGE_PAYLOAD,
    MAX_FRAME_PAYLOAD,
};

use crate::DEFAULT_PAUSE_TIMEOUT_SECS;

/// Largest body the proxy buffers per exchange when applying rules or pausing.
pub const MAX_BODY_BYTES_CEILING: usize = 256 * 1024 * 1024;
/// Default body budget, matching the historical daemon behaviour (1 MiB).
pub const DEFAULT_MAX_BODY_BYTES: usize = 1024 * 1024;
/// Longest breakpoint wait accepted from settings.
pub const MAX_PAUSE_TIMEOUT_SECS: u64 = 60 * 60;

fn default_max_sessions() -> usize {
    50
}

fn default_max_session_exchanges() -> usize {
    20_000
}

fn default_h3_listen() -> String {
    "127.0.0.1:8443".to_string()
}

fn default_remote_listen() -> String {
    "0.0.0.0:8091".to_string()
}

fn default_off() -> String {
    "off".to_string()
}

fn default_on() -> String {
    "on".to_string()
}

fn default_max_body_bytes() -> usize {
    DEFAULT_MAX_BODY_BYTES
}

fn default_pause_timeout_secs() -> u64 {
    DEFAULT_PAUSE_TIMEOUT_SECS
}

fn default_pause_body_limit_bytes() -> usize {
    PAUSE_BODY_LIMIT
}

/// Parse an `on`/`off` (or true/false) setting.
pub fn parse_switch(name: &str, raw: &str) -> Result<bool> {
    match raw.trim().to_ascii_lowercase().as_str() {
        "on" | "true" | "1" | "enabled" => Ok(true),
        "off" | "false" | "0" | "disabled" => Ok(false),
        _ => bail!("{name} must be `on` or `off`, got {raw:?}"),
    }
}

/// Validate the advertised companion host: empty (auto), an IP literal, or a
/// plain DNS name. Schemes, paths and ports belong in `remote_listen`.
///
/// Wildcard, broadcast and multicast literals are rejected: they are bind or
/// discovery addresses, so a phone that dialed them could never connect. The
/// daemon also normalises them defensively at offer time.
pub fn validate_remote_host(raw: &str) -> Option<String> {
    let value = raw.trim();
    if value.is_empty() {
        return None;
    }
    if let Ok(addr) = value.parse::<std::net::IpAddr>() {
        let unreachable = addr.is_unspecified()
            || addr.is_multicast()
            || matches!(addr, std::net::IpAddr::V4(v4) if v4.is_broadcast());
        if unreachable {
            return Some(format!(
                "must be an address the phone can dial, got {raw:?}"
            ));
        }
        return None;
    }
    if value.len() > 253
        || value.starts_with('-')
        || value.ends_with('-')
        || !value
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || byte == b'-' || byte == b'.')
    {
        return Some(format!("must be an IP or host name, got {raw:?}"));
    }
    None
}

/// Daemon settings persisted as JSON.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default)]
pub struct AppSettings {
    /// Finished sessions to keep; `0` keeps every session.
    pub max_sessions: usize,
    /// Exchanges to keep per session; `0` keeps every exchange.
    pub max_session_exchanges: usize,
    /// Largest WebSocket frame payload retained (bytes; `0` stores none).
    pub max_frame_payload_bytes: usize,
    /// Total WebSocket payload retained per exchange (bytes; `0` stores none).
    pub max_exchange_payload_bytes: u64,
    /// Breakpoint wait before continuing unchanged.
    pub pause_timeout_secs: u64,
    /// Largest response body buffered for a paused exchange (bytes; `0` keeps
    /// no body).
    pub pause_body_limit_bytes: usize,
    /// Direct HTTP/3 listen address, or `off` to disable the listener.
    pub h3_listen: String,
    /// Discover upstream HTTP/3 through HTTPS/SVCB DNS records (`on`/`off`).
    pub h3_svcb: String,
    /// Allow 0-RTT for idempotent upstream HTTP/3 requests (`on`/`off`).
    pub h3_0rtt: String,
    /// Advertise `MAX_PUSH_ID` and capture upstream HTTP/3 pushed responses
    /// as child exchanges (`on`/`off`).
    pub h3_push: String,
    /// Extra PEM roots trusted for upstream TLS.
    pub upstream_cas: Vec<PathBuf>,
    /// Largest body buffered per exchange for rules and pauses.
    pub max_body_bytes: usize,
    /// Remote companion listener (`on`/`off`; default `off`).
    pub remote_access: String,
    /// Address the remote TLS gRPC listener binds (`host:port`).
    pub remote_listen: String,
    /// Host name or IP advertised to companions. Empty selects the primary
    /// non-loopback IPv4 address.
    pub remote_host: String,
}

impl Default for AppSettings {
    fn default() -> Self {
        Self {
            max_sessions: default_max_sessions(),
            max_session_exchanges: default_max_session_exchanges(),
            max_frame_payload_bytes: MAX_FRAME_PAYLOAD,
            max_exchange_payload_bytes: MAX_EXCHANGE_PAYLOAD,
            pause_timeout_secs: default_pause_timeout_secs(),
            pause_body_limit_bytes: default_pause_body_limit_bytes(),
            h3_listen: default_h3_listen(),
            h3_svcb: default_on(),
            h3_0rtt: default_on(),
            h3_push: default_on(),
            upstream_cas: Vec::new(),
            max_body_bytes: default_max_body_bytes(),
            remote_access: default_off(),
            remote_listen: default_remote_listen(),
            remote_host: String::new(),
        }
    }
}

impl AppSettings {
    /// Validate values a daemon can safely adopt. Returns the first problem.
    pub fn validate(&self) -> Result<()> {
        FrameLimits::new(
            self.max_frame_payload_bytes,
            self.max_exchange_payload_bytes,
        )
        .validate()
        .context("WebSocket payload budgets")?;
        if self.pause_timeout_secs == 0 {
            bail!("pause_timeout_secs must be at least 1");
        }
        if self.pause_timeout_secs > MAX_PAUSE_TIMEOUT_SECS {
            bail!("pause_timeout_secs must be <= {MAX_PAUSE_TIMEOUT_SECS}");
        }
        if self.pause_body_limit_bytes > MAX_PAUSE_BODY_LIMIT {
            bail!("pause_body_limit_bytes must be <= {MAX_PAUSE_BODY_LIMIT}");
        }
        if self.max_body_bytes > MAX_BODY_BYTES_CEILING {
            bail!("max_body_bytes must be <= {MAX_BODY_BYTES_CEILING}");
        }
        if self.h3_listen.trim() != "off" {
            self.h3_listen.parse::<SocketAddr>().with_context(|| {
                format!(
                    "h3_listen must be a socket address or `off`, got {:?}",
                    self.h3_listen
                )
            })?;
        }
        parse_switch("h3_svcb", &self.h3_svcb)?;
        parse_switch("h3_0rtt", &self.h3_0rtt)?;
        parse_switch("h3_push", &self.h3_push)?;
        parse_switch("remote_access", &self.remote_access)?;
        self.remote_listen.parse::<SocketAddr>().with_context(|| {
            format!(
                "remote_listen must be a socket address, got {:?}",
                self.remote_listen
            )
        })?;
        if let Some(problem) = validate_remote_host(&self.remote_host) {
            bail!("remote_host {problem}");
        }
        for path in &self.upstream_cas {
            if path.as_os_str().is_empty() {
                bail!("upstream_cas entries must not be empty");
            }
        }
        Ok(())
    }

    /// Parse and validate a JSON document.
    pub fn from_json(json: &str) -> Result<Self> {
        let settings: Self = serde_json::from_str(json).context("parse settings JSON")?;
        settings.validate()?;
        Ok(settings)
    }

    pub fn to_json(&self) -> String {
        serde_json::to_string_pretty(self).unwrap_or_else(|_| "{}".to_string())
    }

    /// Read a settings file. Missing files use the built-in defaults.
    pub fn from_file(path: &Path) -> Result<Self> {
        match fs::read_to_string(path) {
            Ok(text) => Self::from_json(&text),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(Self::default()),
            Err(error) => Err(error).with_context(|| format!("read {}", path.display())),
        }
    }
}

/// Settings document persisted on disk. Mutated only through `SetSettings`.
pub struct SettingsStore {
    path: PathBuf,
    state: Mutex<AppSettings>,
}

impl SettingsStore {
    /// Open the settings file, creating a default document when absent.
    pub fn open(path: &Path) -> Result<Self> {
        if let Some(parent) = path.parent() {
            fs::create_dir_all(parent)
                .with_context(|| format!("create settings dir {}", parent.display()))?;
        }
        let settings = match AppSettings::from_file(path) {
            Ok(settings) => settings,
            Err(error) => {
                tracing::warn!(
                    %error,
                    path = %path.display(),
                    "settings file unreadable; using defaults until saved"
                );
                AppSettings::default()
            }
        };
        if !path.exists() {
            write_document(path, &settings)?;
        }
        Ok(Self {
            path: path.to_path_buf(),
            state: Mutex::new(settings),
        })
    }

    /// The document the daemon loaded at startup.
    pub fn document(&self) -> String {
        self.state.lock().expect("settings mutex").to_json()
    }

    /// Validate, persist and return the canonical document. The running daemon
    /// keeps its startup values until restarted.
    pub fn replace_json(&self, json: &str) -> Result<String> {
        let settings = AppSettings::from_json(json)?;
        write_document(&self.path, &settings)?;
        let document = settings.to_json();
        *self.state.lock().expect("settings mutex") = settings;
        Ok(document)
    }

    /// Persist `remote_access` (and optionally `remote_listen`) without
    /// touching unrelated settings. Used by `SetRemoteAccess`, which also
    /// starts or stops the listener immediately.
    pub fn set_remote_access(&self, enabled: bool, listen: Option<&str>) -> Result<AppSettings> {
        let mut state = self.state.lock().expect("settings mutex");
        let mut next = state.clone();
        next.remote_access = if enabled { "on" } else { "off" }.to_string();
        if let Some(listen) = listen.map(str::trim).filter(|listen| !listen.is_empty()) {
            next.remote_listen = listen.to_string();
        }
        next.validate()?;
        write_document(&self.path, &next)?;
        *state = next.clone();
        Ok(next)
    }
}

fn write_document(path: &Path, settings: &AppSettings) -> Result<()> {
    let document = settings.to_json();
    let temporary = path.with_extension("json.tmp");
    fs::write(&temporary, format!("{document}\n"))
        .with_context(|| format!("write settings {}", temporary.display()))?;
    fs::rename(&temporary, path).with_context(|| format!("replace settings {}", path.display()))?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use htk_core::{MAX_EXCHANGE_PAYLOAD_CEILING, MAX_FRAME_PAYLOAD_CEILING};

    fn temp_path(name: &str) -> PathBuf {
        std::env::temp_dir().join(format!(
            "htk-settings-{}-{name}-{}.json",
            std::process::id(),
            chrono::Utc::now().timestamp_nanos_opt().unwrap_or(0)
        ))
    }

    #[test]
    fn defaults_match_the_historical_daemon() {
        let settings = AppSettings::default();
        assert_eq!(settings.max_sessions, 50);
        assert_eq!(settings.max_session_exchanges, 20_000);
        assert_eq!(settings.max_frame_payload_bytes, MAX_FRAME_PAYLOAD);
        assert_eq!(settings.max_exchange_payload_bytes, MAX_EXCHANGE_PAYLOAD);
        assert_eq!(settings.pause_timeout_secs, DEFAULT_PAUSE_TIMEOUT_SECS);
        assert_eq!(settings.pause_body_limit_bytes, PAUSE_BODY_LIMIT);
        assert_eq!(settings.h3_listen, "127.0.0.1:8443");
        assert_eq!(settings.h3_svcb, "on");
        assert_eq!(settings.h3_0rtt, "on");
        assert_eq!(settings.h3_push, "on");
        assert_eq!(settings.max_body_bytes, DEFAULT_MAX_BODY_BYTES);
        assert_eq!(settings.remote_access, "off");
        assert_eq!(settings.remote_listen, "0.0.0.0:8091");
        assert_eq!(settings.remote_host, "");
        settings.validate().expect("defaults are valid");
    }

    #[test]
    fn missing_fields_fall_back_to_defaults() {
        let settings = AppSettings::from_json(r#"{"max_sessions": 3}"#).expect("parse");
        assert_eq!(settings.max_sessions, 3);
        assert_eq!(
            settings.max_session_exchanges,
            AppSettings::default().max_session_exchanges
        );
        assert_eq!(settings.h3_listen, "127.0.0.1:8443");
    }

    #[test]
    fn rejects_values_the_daemon_cannot_safely_use() {
        let settings = AppSettings {
            pause_timeout_secs: 0,
            ..Default::default()
        };
        assert!(settings.validate().is_err());
        let settings = AppSettings {
            pause_timeout_secs: MAX_PAUSE_TIMEOUT_SECS + 1,
            ..Default::default()
        };
        assert!(settings.validate().is_err());

        let settings = AppSettings {
            pause_body_limit_bytes: MAX_PAUSE_BODY_LIMIT + 1,
            ..Default::default()
        };
        assert!(settings.validate().is_err());
        let settings = AppSettings {
            pause_body_limit_bytes: 0,
            ..Default::default()
        };
        assert!(settings.validate().is_ok());

        let settings = AppSettings {
            h3_listen: "not-an-address".to_string(),
            ..Default::default()
        };
        assert!(settings.validate().is_err());
        let settings = AppSettings {
            h3_listen: "off".to_string(),
            ..Default::default()
        };
        assert!(settings.validate().is_ok());
        let settings = AppSettings {
            h3_svcb: "maybe".to_string(),
            ..Default::default()
        };
        assert!(settings.validate().is_err());
        let settings = AppSettings {
            h3_0rtt: "off".to_string(),
            ..Default::default()
        };
        assert!(settings.validate().is_ok());
        let settings = AppSettings {
            h3_push: "maybe".to_string(),
            ..Default::default()
        };
        assert!(settings.validate().is_err());

        let settings = AppSettings {
            max_frame_payload_bytes: MAX_FRAME_PAYLOAD_CEILING + 1,
            ..Default::default()
        };
        assert!(settings.validate().is_err());
        let settings = AppSettings {
            max_frame_payload_bytes: 0,
            max_exchange_payload_bytes: MAX_EXCHANGE_PAYLOAD_CEILING + 1,
            ..Default::default()
        };
        assert!(settings.validate().is_err());

        let settings = AppSettings {
            max_body_bytes: MAX_BODY_BYTES_CEILING + 1,
            ..Default::default()
        };
        assert!(settings.validate().is_err());

        let settings = AppSettings {
            upstream_cas: vec![PathBuf::new()],
            ..Default::default()
        };
        assert!(settings.validate().is_err());

        let settings = AppSettings {
            remote_access: "maybe".to_string(),
            ..Default::default()
        };
        assert!(settings.validate().is_err());
        let settings = AppSettings {
            remote_listen: "not-an-address".to_string(),
            ..Default::default()
        };
        assert!(settings.validate().is_err());
        let settings = AppSettings {
            remote_host: "http://192.168.1.2:8091".to_string(),
            ..Default::default()
        };
        assert!(settings.validate().is_err());
        let settings = AppSettings {
            remote_access: "on".to_string(),
            remote_listen: "0.0.0.0:9091".to_string(),
            remote_host: "192.168.1.2".to_string(),
            ..Default::default()
        };
        assert!(settings.validate().is_ok());
    }

    #[test]
    fn remote_access_updates_are_persisted_without_clobbering_other_settings() {
        let path = temp_path("remote");
        let store = SettingsStore::open(&path).expect("store");
        store
            .replace_json(r#"{"max_sessions":7}"#)
            .expect("base settings");
        let updated = store
            .set_remote_access(true, Some("0.0.0.0:9191"))
            .expect("enable");
        assert_eq!(updated.remote_access, "on");
        assert_eq!(updated.remote_listen, "0.0.0.0:9191");
        assert_eq!(updated.max_sessions, 7, "unrelated settings preserved");
        assert_eq!(
            AppSettings::from_file(&path).expect("file"),
            updated,
            "the runtime switch is durable"
        );
        let disabled = store.set_remote_access(false, None).expect("disable");
        assert_eq!(disabled.remote_access, "off");
        assert_eq!(disabled.remote_listen, "0.0.0.0:9191");
        let _ = fs::remove_file(path);
    }

    #[test]
    fn persists_and_returns_the_canonical_document() {
        let path = temp_path("roundtrip");
        let store = SettingsStore::open(&path).expect("store");
        assert!(path.exists());
        assert_eq!(
            AppSettings::from_json(&store.document()).expect("load"),
            AppSettings::default()
        );

        let document = store
            .replace_json(r#"{"max_sessions":7,"h3_listen":"off"}"#)
            .expect("replace");
        let saved = AppSettings::from_json(&document).expect("canonical");
        assert_eq!(saved.max_sessions, 7);
        assert_eq!(saved.h3_listen, "off");
        assert_eq!(saved.pause_body_limit_bytes, PAUSE_BODY_LIMIT);

        let document = store
            .replace_json(r#"{"pause_body_limit_bytes":4096}"#)
            .expect("replace pause limit");
        let saved = AppSettings::from_json(&document).expect("canonical");
        assert_eq!(saved.pause_body_limit_bytes, 4096);
        assert_eq!(
            AppSettings::from_file(&path).expect("file"),
            saved,
            "the pause limit round-trips through the file"
        );

        // The running state reflects the saved document for GetSettings.
        assert_eq!(
            AppSettings::from_json(&store.document()).expect("state"),
            saved
        );

        // Invalid documents are rejected without touching the file.
        let before = fs::read_to_string(&path).expect("read");
        assert!(store.replace_json(r#"{"pause_timeout_secs":0}"#).is_err());
        assert_eq!(fs::read_to_string(&path).expect("read again"), before);

        let _ = fs::remove_file(path);
    }

    #[test]
    fn a_malformed_file_opens_with_defaults_instead_of_failing() {
        let path = temp_path("malformed");
        fs::write(&path, "{not json").expect("write");
        let store = SettingsStore::open(&path).expect("open");
        assert_eq!(
            AppSettings::from_json(&store.document()).expect("document"),
            AppSettings::default()
        );
        let _ = fs::remove_file(path);
    }
}
