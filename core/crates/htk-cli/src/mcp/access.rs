//! What the user allows AI tools to do: `~/.htk/mcp.json`, written by the
//! desktop's Settings page and read again for every call.

use std::{net::IpAddr, path::Path};

use serde::Deserialize;

pub const OFF_MESSAGE: &str = "AI access is turned off in HTK. Ask the user to turn it on in the \
HTK desktop app under Settings > AI access.";

pub const TRAFFIC_OFF_MESSAGE: &str = "Reading captured traffic is turned off in HTK. If it is \
needed, ask the user to turn on \"Share captured traffic\" in the HTK desktop app under Settings > \
AI access.";

#[derive(Debug, Clone, Default, Deserialize)]
pub struct Access {
    #[serde(default)]
    pub enabled: bool,
    /// `host` (any port) or `host:port`, besides this computer.
    #[serde(default)]
    pub allowed_hosts: Vec<String>,
    /// Separate from `enabled`: captures can hold anything the user browsed.
    #[serde(default)]
    pub traffic: bool,
    /// Hosts whose captured traffic may be read, besides this computer.
    #[serde(default)]
    pub traffic_hosts: Vec<String>,
}

impl Access {
    /// A missing or unreadable file means off.
    pub fn load(root: &Path) -> Self {
        std::fs::read_to_string(root.join("mcp.json"))
            .ok()
            .and_then(|text| serde_json::from_str(&text).ok())
            .unwrap_or_default()
    }

    /// Host names, without ports, whose captures may be read.
    pub fn readable_hosts(&self) -> Vec<String> {
        ["localhost", "127.0.0.1", "[::1]"]
            .into_iter()
            .map(str::to_string)
            .chain(
                self.traffic_hosts
                    .iter()
                    .map(|host| host.trim().to_ascii_lowercase()),
            )
            .collect()
    }

    pub fn check(&self, host: &str, port: u16) -> Result<(), String> {
        let host = host.trim_matches(['[', ']']).to_ascii_lowercase();
        let local = host == "localhost"
            || host
                .parse::<IpAddr>()
                .is_ok_and(|address| address.is_loopback());
        let approved = self.allowed_hosts.iter().any(|entry| {
            let entry = entry.trim().to_ascii_lowercase();
            entry.trim_matches(['[', ']']) == host
                || entry == format!("{host}:{port}")
                || entry == format!("[{host}]:{port}")
        });
        if local || approved {
            return Ok(());
        }
        Err(format!(
            "HTK blocked this request: {host}:{port} is not approved for AI access. Only the user \
             can approve it, in HTK under Settings > AI access."
        ))
    }
}
