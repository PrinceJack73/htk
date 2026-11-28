//! macOS system proxy control for the CLI (recovery path).
//!
//! The desktop app does the same through `osascript`; this exists so the proxy
//! can be turned off when the app is not running.

use std::process::Command;

use anyhow::{bail, Context, Result};

pub struct ProxyTarget {
    pub host: String,
    pub port: u16,
}

pub fn set(enabled: bool, target: &ProxyTarget, service: Option<&str>) -> Result<String> {
    if !cfg!(target_os = "macos") {
        bail!("system proxy control is macOS-only");
    }

    let service = match service {
        Some(service) => service.to_string(),
        None => primary_service()?,
    };

    if enabled {
        run(
            "networksetup",
            &[
                "-setwebproxy",
                &service,
                &target.host,
                &target.port.to_string(),
            ],
        )?;
        run(
            "networksetup",
            &[
                "-setsecurewebproxy",
                &service,
                &target.host,
                &target.port.to_string(),
            ],
        )?;
    } else {
        run("networksetup", &["-setwebproxystate", &service, "off"])?;
        run(
            "networksetup",
            &["-setsecurewebproxystate", &service, "off"],
        )?;
    }

    Ok(service)
}

fn run(program: &str, args: &[&str]) -> Result<()> {
    let output = Command::new(program)
        .args(args)
        .output()
        .with_context(|| format!("run {program}"))?;
    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr);
        let stdout = String::from_utf8_lossy(&output.stdout);
        let detail = if stderr.trim().is_empty() {
            stdout.trim().to_string()
        } else {
            stderr.trim().to_string()
        };
        bail!(
            "{program} {} failed: {detail}. If this needs admin rights, run it from a terminal with sudo.",
            args.join(" ")
        );
    }
    Ok(())
}

/// Network service behind the default route, e.g. "Wi-Fi" for `en1`.
pub fn primary_service() -> Result<String> {
    let route = Command::new("route")
        .args(["-n", "get", "default"])
        .output()
        .context("run route")?;
    let route_text = String::from_utf8_lossy(&route.stdout);
    let device = route_text
        .lines()
        .find_map(|line| line.trim().strip_prefix("interface:"))
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .context("no default route found")?
        .to_string();

    let order = Command::new("networksetup")
        .arg("-listnetworkserviceorder")
        .output()
        .context("run networksetup")?;
    let order_text = String::from_utf8_lossy(&order.stdout);

    let mut candidate: Option<String> = None;
    for line in order_text.lines() {
        let trimmed = line.trim();

        // Service lines start with "(N) Name"; hardware lines start with
        // "(Hardware Port: …)" and must not be mistaken for a service.
        if let Some(rest) = trimmed.strip_prefix('(') {
            if let Some(index) = rest.find(')') {
                let number = &rest[..index];
                if !number.is_empty() && number.chars().all(|c| c.is_ascii_digit()) {
                    let name = rest[index + 1..].trim().trim_start_matches('*').trim();
                    if !name.is_empty() {
                        candidate = Some(name.to_string());
                    }
                }
            }
        }

        if trimmed.contains(&format!("Device: {device})")) {
            return candidate.context("network service not found for device");
        }
    }

    bail!("no network service found for {device}")
}
