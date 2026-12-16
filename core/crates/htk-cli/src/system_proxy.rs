//! System proxy control for the CLI (recovery path).
//!
//! The desktop app applies the same per-user settings (networksetup via
//! osascript on macOS, WinINet registry values on Windows); this exists so the
//! proxy can be turned off from a terminal when the app is not running.

use std::process::Command;

use anyhow::{bail, Context, Result};

pub struct ProxyTarget {
    pub host: String,
    pub port: u16,
}

pub fn set(enabled: bool, target: &ProxyTarget, service: Option<&str>) -> Result<String> {
    if cfg!(target_os = "windows") {
        return set_windows(enabled, target, service);
    }
    if !cfg!(target_os = "macos") {
        bail!("system proxy control is supported on macOS and Windows");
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

#[cfg(any(windows, test))]
const WINDOWS_INTERNET_SETTINGS: &str =
    r"HKCU\Software\Microsoft\Windows\CurrentVersion\Internet Settings";

/// Set the per-user WinINet proxy in the registry and ask WinINet to reload.
/// No administrator rights are required.
#[cfg(windows)]
fn set_windows(enabled: bool, target: &ProxyTarget, service: Option<&str>) -> Result<String> {
    let _ = service;
    run(
        "reg",
        &[
            "add",
            WINDOWS_INTERNET_SETTINGS,
            "/v",
            "ProxyEnable",
            "/t",
            "REG_DWORD",
            "/d",
            if enabled { "1" } else { "0" },
            "/f",
        ],
    )
    .context("update ProxyEnable")?;
    if enabled {
        let host = if target.host.contains(':') && !target.host.starts_with('[') {
            format!("[{}]", target.host)
        } else {
            target.host.clone()
        };
        let endpoint = format!("{host}:{}", target.port);
        let server = format!("http={endpoint};https={endpoint}");
        run(
            "reg",
            &[
                "add",
                WINDOWS_INTERNET_SETTINGS,
                "/v",
                "ProxyServer",
                "/t",
                "REG_SZ",
                "/d",
                &server,
                "/f",
            ],
        )
        .context("update ProxyServer")?;
    }
    // Best effort: broadcast the registry change to WinINet. The registry
    // values are authoritative even if PowerShell is restricted.
    let _ = refresh_wininet();
    Ok("Windows (current user)".to_string())
}

#[cfg(any(windows, test))]
fn refresh_wininet() -> Result<()> {
    use base64::Engine as _;

    const SCRIPT: &str = r#"$ProgressPreference = 'SilentlyContinue'
$sig = '[DllImport("wininet.dll", SetLastError=true)] public static extern bool InternetSetOption(IntPtr hInternet, int dwOption, IntPtr lpBuffer, int dwBufferLength);'
$t = Add-Type -MemberDefinition $sig -Name HtkWinInetCli -Namespace Htk -PassThru
[void]$t::InternetSetOption([IntPtr]::Zero, 39, [IntPtr]::Zero, 0)
[void]$t::InternetSetOption([IntPtr]::Zero, 37, [IntPtr]::Zero, 0)
"#;
    let mut utf16 = Vec::with_capacity(SCRIPT.len() * 2);
    for unit in SCRIPT.encode_utf16() {
        utf16.extend_from_slice(&unit.to_le_bytes());
    }
    let encoded = base64::engine::general_purpose::STANDARD.encode(utf16);
    let output = Command::new("powershell.exe")
        .args([
            "-NoProfile",
            "-NonInteractive",
            "-ExecutionPolicy",
            "Bypass",
            "-EncodedCommand",
            &encoded,
        ])
        .output()
        .context("run powershell.exe")?;
    if !output.status.success() {
        bail!("WinINet refresh exited with {}", output.status);
    }
    Ok(())
}

#[cfg(not(windows))]
fn set_windows(_enabled: bool, _target: &ProxyTarget, _service: Option<&str>) -> Result<String> {
    bail!("Windows system proxy control is only available on Windows")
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
