//! Device pairing and remote-access identity.
//!
//! The companion pairs over the remote TLS listener: the desktop creates a
//! short-lived pairing session locally, the phone pins the listener's
//! certificate, and the claim exchanges the one-time code for a device token.
//! Only a SHA-256 hash of each token is stored; the plaintext token is returned
//! exactly once.
//!
//! [`RemoteIdentity`] owns the TLS server identity under `~/.htk/remote`:
//! a private CA plus a leaf certificate with SANs for the local hostname,
//! loopback and the machine's primary IPv4 address. Companion clients pin the
//! leaf's SHA-256 fingerprint rather than using the public web PKI.

use std::{
    collections::HashMap,
    net::{Ipv4Addr, Ipv6Addr, SocketAddr, UdpSocket},
    path::{Path, PathBuf},
    sync::Mutex,
    time::Duration,
};

use anyhow::{bail, Context, Result};
use base64::Engine as _;
use rcgen::{
    BasicConstraints, CertificateParams, DnType, ExtendedKeyUsagePurpose, IsCa, KeyPair,
    KeyUsagePurpose, SanType,
};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

/// Pairing codes expire after five minutes.
pub const PAIRING_TTL: Duration = Duration::from_secs(5 * 60);
/// A pairing session accepts at most this many claim attempts.
pub const PAIRING_MAX_ATTEMPTS: u32 = 5;
/// Upper bound on concurrently outstanding pairing sessions.
pub const MAX_ACTIVE_PAIRINGS: usize = 16;

const DEVICES_FILE_VERSION: u32 = 1;
const TOKEN_BYTES: usize = 32;
const TOKEN_PREFIX_LEN: usize = 8;

fn now_ms() -> i64 {
    chrono::Utc::now().timestamp_millis()
}

fn random_bytes<const N: usize>() -> Result<[u8; N]> {
    let mut bytes = [0u8; N];
    getrandom::getrandom(&mut bytes)
        .map_err(|error| anyhow::anyhow!("read system randomness: {error}"))?;
    Ok(bytes)
}

fn random_id(prefix: &str) -> Result<String> {
    let bytes = random_bytes::<16>()?;
    Ok(format!("{prefix}{}", hex::encode(bytes)))
}

fn base64url(bytes: &[u8]) -> String {
    base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(bytes)
}

fn sha256(bytes: &[u8]) -> [u8; 32] {
    let mut hasher = Sha256::new();
    hasher.update(bytes);
    hasher.finalize().into()
}

/// Compare two byte strings without an early exit on the first mismatch.
fn constant_time_eq(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    let mut difference = 0u8;
    for (left, right) in a.iter().zip(b) {
        difference |= left ^ right;
    }
    difference == 0
}

/// Timestamps exposed by the device list (never the token or its hash).
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct DeviceInfo {
    pub id: String,
    pub name: String,
    pub kind: String,
    pub created_at_unix_ms: i64,
    pub last_seen_unix_ms: i64,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
struct DeviceRecord {
    id: String,
    name: String,
    kind: String,
    created_at_unix_ms: i64,
    last_seen_unix_ms: i64,
    /// Lowercase hex SHA-256 of the bearer token.
    token_sha256: String,
    /// First few token characters, for display only.
    token_prefix: String,
}

impl DeviceRecord {
    fn info(&self) -> DeviceInfo {
        DeviceInfo {
            id: self.id.clone(),
            name: self.name.clone(),
            kind: self.kind.clone(),
            created_at_unix_ms: self.created_at_unix_ms,
            last_seen_unix_ms: self.last_seen_unix_ms,
        }
    }
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(default)]
struct DevicesDocument {
    version: u32,
    devices: Vec<DeviceRecord>,
}

impl Default for DevicesDocument {
    fn default() -> Self {
        Self {
            version: DEVICES_FILE_VERSION,
            devices: Vec::new(),
        }
    }
}

/// Paired companions persisted in `~/.htk/devices.json` (mode 0600).
pub struct DeviceStore {
    path: PathBuf,
    state: Mutex<DevicesDocument>,
}

impl DeviceStore {
    /// Open (or create) the device file. A malformed file is an error: silently
    /// treating it as empty would make every paired phone unauthenticated with
    /// no diagnosis.
    pub fn open(path: &Path) -> Result<Self> {
        if let Some(parent) = path.parent() {
            std::fs::create_dir_all(parent)
                .with_context(|| format!("create device directory {}", parent.display()))?;
        }
        let document = match std::fs::read_to_string(path) {
            Ok(text) => serde_json::from_str(&text)
                .with_context(|| format!("parse device file {}", path.display()))?,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                DevicesDocument::default()
            }
            Err(error) => {
                return Err(error).with_context(|| format!("read device file {}", path.display()))
            }
        };
        if !path.exists() {
            write_document(path, &document)?;
        } else {
            restrict_permissions(path)?;
        }
        Ok(Self {
            path: path.to_path_buf(),
            state: Mutex::new(document),
        })
    }

    pub fn path(&self) -> &Path {
        &self.path
    }

    /// Devices without secrets, newest first.
    pub fn list(&self) -> Vec<DeviceInfo> {
        let mut devices: Vec<DeviceInfo> = self
            .state
            .lock()
            .expect("device store mutex")
            .devices
            .iter()
            .map(DeviceRecord::info)
            .collect();
        devices.sort_by_key(|device| std::cmp::Reverse(device.created_at_unix_ms));
        devices
    }

    pub fn count(&self) -> usize {
        self.state.lock().expect("device store mutex").devices.len()
    }

    /// Issue a fresh token for `name`/`kind`. Returns the plaintext token once;
    /// only its hash and display prefix are persisted.
    pub fn issue_token(&self, name: &str, kind: &str) -> Result<(DeviceInfo, String)> {
        let token = base64url(&random_bytes::<TOKEN_BYTES>()?);
        let mut state = self.state.lock().expect("device store mutex");
        let now = now_ms();
        let record = DeviceRecord {
            id: random_id("dev_")?,
            name: name.trim().to_string(),
            kind: kind.trim().to_string(),
            created_at_unix_ms: now,
            last_seen_unix_ms: now,
            token_sha256: hex::encode(sha256(token.as_bytes())),
            token_prefix: token.chars().take(TOKEN_PREFIX_LEN).collect(),
        };
        state.devices.push(record.clone());
        write_document(&self.path, &state)?;
        Ok((record.info(), token))
    }

    /// Resolve a presented bearer token. Missing, unknown and revoked tokens
    /// all return `None`; the digest comparison is constant-time.
    ///
    /// A successful lookup refreshes `last_seen_unix_ms` and persists it before
    /// the RPC handler runs.
    pub fn authenticate(&self, token: &str) -> Result<Option<DeviceInfo>> {
        if token.is_empty() {
            return Ok(None);
        }
        let digest = sha256(token.as_bytes());
        let mut state = self.state.lock().expect("device store mutex");
        let Some(index) = state.devices.iter().position(|record| {
            constant_time_eq(
                record.token_sha256.as_bytes(),
                hex::encode(digest).as_bytes(),
            )
        }) else {
            return Ok(None);
        };
        let now = now_ms();
        state.devices[index].last_seen_unix_ms = now;
        let info = state.devices[index].info();
        write_document(&self.path, &state)?;
        Ok(Some(info))
    }

    /// Revoke one device. Returns whether a record was removed.
    pub fn revoke(&self, device_id: &str) -> Result<bool> {
        let mut state = self.state.lock().expect("device store mutex");
        let before = state.devices.len();
        state.devices.retain(|record| record.id != device_id);
        let removed = state.devices.len() != before;
        if removed {
            write_document(&self.path, &state)?;
        }
        Ok(removed)
    }
}

fn restrict_permissions(path: &Path) -> Result<()> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o600))
            .with_context(|| format!("set device file permissions {}", path.display()))?;
    }
    #[cfg(not(unix))]
    let _ = path;
    Ok(())
}

fn write_document(path: &Path, document: &DevicesDocument) -> Result<()> {
    let json = serde_json::to_string_pretty(document)?;
    let temporary = path.with_extension("json.tmp");
    std::fs::write(&temporary, format!("{json}\n"))
        .with_context(|| format!("write device file {}", temporary.display()))?;
    restrict_permissions(&temporary)?;
    std::fs::rename(&temporary, path)
        .with_context(|| format!("replace device file {}", path.display()))?;
    Ok(())
}

/// Information retained for a pending pairing, used when the claim succeeds.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct PairingGrant {
    pub device_name: String,
    pub device_kind: String,
}

#[derive(Clone, Debug)]
pub struct PairingBegin {
    pub pairing_id: String,
    pub code: String,
    pub expires_at_unix_ms: i64,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ClaimError {
    /// Unknown, already claimed, or expired sessions that were pruned.
    NotFound,
    Expired,
    WrongCode,
    TooManyAttempts,
}

#[derive(Clone, Debug)]
struct PairingSession {
    code: String,
    device_name: String,
    device_kind: String,
    expires_at_unix_ms: i64,
    attempts: u32,
}

/// In-memory, single-use pairing sessions.
pub struct PairingSessions {
    ttl: Duration,
    max_attempts: u32,
    sessions: Mutex<HashMap<String, PairingSession>>,
}

impl Default for PairingSessions {
    fn default() -> Self {
        Self::with_limits(PAIRING_TTL, PAIRING_MAX_ATTEMPTS)
    }
}

impl PairingSessions {
    pub fn new() -> Self {
        Self::default()
    }

    /// Test hook: shorter TTLs and attempt caps for expiry/rate-limit coverage.
    pub fn with_limits(ttl: Duration, max_attempts: u32) -> Self {
        Self {
            ttl,
            max_attempts: max_attempts.max(1),
            sessions: Mutex::new(HashMap::new()),
        }
    }

    /// Create a pairing session. The returned code is zero-padded to six
    /// digits; the session is consumed by the first successful claim.
    pub fn begin(&self, device_name: &str, device_kind: &str) -> Result<PairingBegin> {
        let mut sessions = self.sessions.lock().expect("pairing mutex");
        let now = now_ms();
        sessions.retain(|_, session| session.expires_at_unix_ms > now);
        if sessions.len() >= MAX_ACTIVE_PAIRINGS {
            bail!("too many pairing sessions are active; wait for one to expire");
        }
        let pairing_id = random_id("pair_")?;
        let code = format!(
            "{:06}",
            u32::from_be_bytes(random_bytes::<4>()?) % 1_000_000
        );
        let expires_at_unix_ms = now + self.ttl.as_millis() as i64;
        sessions.insert(
            pairing_id.clone(),
            PairingSession {
                code: code.clone(),
                device_name: device_name.trim().to_string(),
                device_kind: device_kind.trim().to_string(),
                expires_at_unix_ms,
                attempts: 0,
            },
        );
        Ok(PairingBegin {
            pairing_id,
            code,
            expires_at_unix_ms,
        })
    }

    /// Consume a pairing session with a matching code.
    pub fn claim(&self, pairing_id: &str, code: &str) -> Result<PairingGrant, ClaimError> {
        let mut sessions = self.sessions.lock().expect("pairing mutex");
        let now = now_ms();
        let Some(session) = sessions.get_mut(pairing_id) else {
            return Err(ClaimError::NotFound);
        };
        if now >= session.expires_at_unix_ms {
            sessions.remove(pairing_id);
            return Err(ClaimError::Expired);
        }
        session.attempts += 1;
        if session.attempts > self.max_attempts {
            sessions.remove(pairing_id);
            return Err(ClaimError::TooManyAttempts);
        }
        let matches = constant_time_eq(session.code.as_bytes(), code.as_bytes());
        if !matches {
            if session.attempts >= self.max_attempts {
                sessions.remove(pairing_id);
                return Err(ClaimError::TooManyAttempts);
            }
            return Err(ClaimError::WrongCode);
        }
        let session = sessions.remove(pairing_id).expect("session present");
        Ok(PairingGrant {
            device_name: session.device_name,
            device_kind: session.device_kind,
        })
    }

    pub fn active(&self) -> usize {
        let now = now_ms();
        self.sessions
            .lock()
            .expect("pairing mutex")
            .values()
            .filter(|session| session.expires_at_unix_ms > now)
            .count()
    }
}

/// TLS identity for the remote listener.
pub struct RemoteIdentity {
    dir: PathBuf,
    cert_pem: String,
    key_pem: String,
    ca_pem: String,
    cert_der: Vec<u8>,
    ca_der: Vec<u8>,
    fingerprint: [u8; 32],
}

impl RemoteIdentity {
    /// Load `{cert,key,ca}.pem` from `dir`, creating a private CA and a leaf
    /// certificate on first run. Keys are written with mode 0600.
    pub fn load_or_create(dir: &Path) -> Result<Self> {
        std::fs::create_dir_all(dir)
            .with_context(|| format!("create remote identity directory {}", dir.display()))?;
        let cert_path = dir.join("cert.pem");
        let key_path = dir.join("key.pem");
        let ca_path = dir.join("ca.pem");
        let ca_key_path = dir.join("ca-key.pem");

        if cert_path.exists() && key_path.exists() && ca_path.exists() {
            let cert_pem = std::fs::read_to_string(&cert_path)
                .with_context(|| format!("read {}", cert_path.display()))?;
            let key_pem = std::fs::read_to_string(&key_path)
                .with_context(|| format!("read {}", key_path.display()))?;
            let ca_pem = std::fs::read_to_string(&ca_path)
                .with_context(|| format!("read {}", ca_path.display()))?;
            let cert_der = pem_der(&cert_pem).context("parse remote certificate")?;
            let ca_der = pem_der(&ca_pem).context("parse remote CA certificate")?;
            enforce_key_permissions(&key_path)?;
            if ca_key_path.exists() {
                enforce_key_permissions(&ca_key_path)?;
            }
            let fingerprint = sha256(&cert_der);
            return Ok(Self {
                dir: dir.to_path_buf(),
                cert_pem,
                key_pem,
                ca_pem,
                cert_der,
                ca_der,
                fingerprint,
            });
        }

        // Generate both halves together: a half-written identity would pin a
        // fingerprint the phone can never re-verify.
        let ca_key = KeyPair::generate()?;
        let ca_cert = ca_params()?.self_signed(&ca_key)?;
        let leaf_key = KeyPair::generate()?;
        let leaf_cert = leaf_params()?.signed_by(&leaf_key, &ca_cert, &ca_key)?;

        let cert_pem = leaf_cert.pem();
        let key_pem = leaf_key.serialize_pem();
        let ca_pem = ca_cert.pem();
        let cert_der = leaf_cert.der().to_vec();
        let ca_der = ca_cert.der().to_vec();
        let fingerprint = sha256(&cert_der);

        write_secret(ca_key_path.as_path(), &ca_key.serialize_pem())?;
        std::fs::write(&ca_path, &ca_pem)
            .with_context(|| format!("write {}", ca_path.display()))?;
        write_secret(&key_path, &key_pem)?;
        std::fs::write(&cert_path, &cert_pem)
            .with_context(|| format!("write {}", cert_path.display()))?;

        Ok(Self {
            dir: dir.to_path_buf(),
            cert_pem,
            key_pem,
            ca_pem,
            cert_der,
            ca_der,
            fingerprint,
        })
    }

    pub fn dir(&self) -> &Path {
        &self.dir
    }

    /// Leaf certificate PEM, the value exposed to clients that want to inspect
    /// or trust the host certificate directly.
    pub fn certificate_pem(&self) -> &str {
        &self.cert_pem
    }

    pub fn certificate_der(&self) -> &[u8] {
        &self.cert_der
    }

    pub fn private_key_pem(&self) -> &str {
        &self.key_pem
    }

    /// Private CA PEM. Companion clients pin the leaf fingerprint instead, but
    /// this is what a test client (or a future trust-on-first-use flow) uses.
    pub fn ca_pem(&self) -> &str {
        &self.ca_pem
    }

    pub fn ca_der(&self) -> &[u8] {
        &self.ca_der
    }

    /// SHA-256 of the DER-encoded leaf certificate.
    pub fn fingerprint(&self) -> [u8; 32] {
        self.fingerprint
    }

    pub fn fingerprint_hex(&self) -> String {
        hex::encode(self.fingerprint)
    }
}

fn ca_params() -> Result<CertificateParams> {
    let mut params = CertificateParams::new(Vec::<String>::new())?;
    params
        .distinguished_name
        .push(DnType::OrganizationName, "HTK2");
    params
        .distinguished_name
        .push(DnType::CommonName, "HTK2 Remote Companion CA");
    params.is_ca = IsCa::Ca(BasicConstraints::Unconstrained);
    params.key_usages = vec![
        KeyUsagePurpose::KeyCertSign,
        KeyUsagePurpose::CrlSign,
        KeyUsagePurpose::DigitalSignature,
    ];
    params.serial_number = Some(rcgen::SerialNumber::from_slice(&[
        0x48, 0x54, 0x4b, 0x32, 0x52, 0x43,
    ]));
    params.not_before = rcgen::date_time_ymd(2024, 1, 1);
    params.not_after = rcgen::date_time_ymd(2036, 1, 1);
    Ok(params)
}

fn leaf_params() -> Result<CertificateParams> {
    let mut names = vec!["localhost".to_string()];
    if let Some(hostname) = local_hostname() {
        names.push(hostname.clone());
        names.push(format!("{hostname}.local"));
    }
    if let Some(ip) = local_ipv4() {
        names.push(ip.to_string());
    }
    let mut params = CertificateParams::new(names)?;
    params
        .distinguished_name
        .push(DnType::OrganizationName, "HTK2");
    params.distinguished_name.push(
        DnType::CommonName,
        local_hostname().unwrap_or_else(|| "HTK2 Remote Companion".to_string()),
    );
    params.is_ca = IsCa::NoCa;
    params.use_authority_key_identifier_extension = true;
    params.key_usages = vec![
        KeyUsagePurpose::DigitalSignature,
        KeyUsagePurpose::KeyEncipherment,
    ];
    params.extended_key_usages = vec![ExtendedKeyUsagePurpose::ServerAuth];
    params
        .subject_alt_names
        .push(SanType::IpAddress(std::net::IpAddr::V4(
            Ipv4Addr::LOCALHOST,
        )));
    params
        .subject_alt_names
        .push(SanType::IpAddress(std::net::IpAddr::V6(
            Ipv6Addr::LOCALHOST,
        )));
    if let Some(ip) = local_ipv4() {
        params
            .subject_alt_names
            .push(SanType::IpAddress(std::net::IpAddr::V4(ip)));
    }
    params.not_before = rcgen::date_time_ymd(2024, 1, 1);
    params.not_after = rcgen::date_time_ymd(2036, 1, 1);
    Ok(params)
}

/// Hostname used as a certificate SAN and offered to the phone. The environment
/// wins (the desktop app sets it); otherwise the OS host name is queried.
pub fn local_hostname() -> Option<String> {
    for key in ["HOSTNAME", "COMPUTERNAME"] {
        if let Ok(value) = std::env::var(key) {
            let value = value.trim().trim_end_matches('.');
            if valid_hostname(value) {
                return Some(value.to_string());
            }
        }
    }
    let output = std::process::Command::new("hostname").output().ok()?;
    if !output.status.success() {
        return None;
    }
    let value = String::from_utf8_lossy(&output.stdout).trim().to_string();
    let value = value.split('.').next().unwrap_or_default();
    valid_hostname(value).then(|| value.to_string())
}

fn valid_hostname(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 253
        && value
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || byte == b'-' || byte == b'.')
        && !value.starts_with('-')
        && !value.ends_with('-')
}

/// Primary non-loopback IPv4 address, discovered without sending packets.
///
/// A UDP `connect` only consults the routing table; the test-network address
/// is never contacted. `None` means the machine currently has no LAN address.
pub fn local_ipv4() -> Option<Ipv4Addr> {
    let socket = UdpSocket::bind((Ipv4Addr::UNSPECIFIED, 0)).ok()?;
    socket.connect((Ipv4Addr::new(192, 0, 2, 1), 9)).ok()?;
    match socket.local_addr().ok()? {
        SocketAddr::V4(addr) if !addr.ip().is_loopback() => Some(*addr.ip()),
        _ => None,
    }
}

/// Address the companion should dial: an explicit override, else the primary
/// LAN IPv4, else loopback (useful only when the phone is tunneled to the Mac).
///
/// An unspecified address (`0.0.0.0`, `::`) is a bind address, never a dial
/// target, so it is treated as if no override were given.
pub fn offer_host(remote_host: Option<&str>) -> String {
    if let Some(host) = remote_host.map(str::trim).filter(|host| !host.is_empty()) {
        let unspecified = host
            .parse::<std::net::IpAddr>()
            .map(|addr| addr.is_unspecified())
            .unwrap_or(false);
        if !unspecified {
            return host.to_string();
        }
    }
    local_ipv4()
        .map(|ip| ip.to_string())
        .unwrap_or_else(|| Ipv4Addr::LOCALHOST.to_string())
}

fn write_secret(path: &Path, contents: &str) -> Result<()> {
    let temporary = path.with_extension("pem.tmp");
    std::fs::write(&temporary, contents)
        .with_context(|| format!("write {}", temporary.display()))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&temporary, std::fs::Permissions::from_mode(0o600))?;
    }
    std::fs::rename(&temporary, path).with_context(|| format!("replace {}", path.display()))?;
    Ok(())
}

fn enforce_key_permissions(path: &Path) -> Result<()> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let mode = std::fs::metadata(path)
            .with_context(|| format!("stat {}", path.display()))?
            .permissions()
            .mode();
        if mode & 0o077 != 0 {
            std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o600))?;
        }
    }
    #[cfg(not(unix))]
    let _ = path;
    Ok(())
}

/// Decode the first certificate block in a PEM document.
pub fn pem_der(pem: &str) -> Result<Vec<u8>> {
    let body: String = pem
        .split("-----BEGIN CERTIFICATE-----")
        .nth(1)
        .context("no certificate block")?
        .split("-----END CERTIFICATE-----")
        .next()
        .unwrap_or_default()
        .split_whitespace()
        .collect();
    if body.is_empty() {
        bail!("empty certificate block");
    }
    base64::engine::general_purpose::STANDARD
        .decode(body)
        .context("decode certificate PEM")
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_dir(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "htk-pairing-{name}-{}-{}",
            std::process::id(),
            chrono::Utc::now().timestamp_nanos_opt().unwrap_or(0)
        ));
        let _ = std::fs::remove_dir_all(&dir);
        dir
    }

    #[test]
    fn tokens_are_returned_once_and_only_hashes_are_persisted() {
        let dir = temp_dir("devices");
        let path = dir.join("devices.json");
        let store = DeviceStore::open(&path).expect("open");
        let (device, token) = store.issue_token("Pixel", "android").expect("issue");
        assert_eq!(device.name, "Pixel");
        assert_eq!(device.kind, "android");
        assert_eq!(store.count(), 1);

        let persisted = std::fs::read_to_string(&path).expect("read");
        assert!(!persisted.contains(&token), "plaintext token on disk");
        assert!(persisted.contains("token_sha256"));
        assert!(persisted.contains("token_prefix"));
        assert_eq!(
            token.len(),
            43,
            "32 random bytes, base64url without padding"
        );
        assert!(token
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || byte == b'-' || byte == b'_'));
        assert_eq!(store.list().len(), 1);
        assert!(!format!("{:?}", store.list()).contains("sha256"));

        let seen = store.authenticate(&token).expect("auth").expect("valid");
        assert_eq!(seen.id, device.id);
        assert!(store.authenticate("wrong").expect("auth").is_none());

        assert!(store.revoke(&device.id).expect("revoke"));
        assert!(store.authenticate(&token).expect("auth").is_none());
        assert!(store.list().is_empty());
        let _ = std::fs::remove_dir_all(dir);
    }

    #[cfg(unix)]
    #[test]
    fn the_device_file_is_private() {
        use std::os::unix::fs::PermissionsExt;
        let dir = temp_dir("mode");
        let store = DeviceStore::open(&dir.join("devices.json")).expect("open");
        let mode = std::fs::metadata(store.path())
            .expect("metadata")
            .permissions()
            .mode();
        assert_eq!(mode & 0o077, 0, "device file mode was {mode:o}");
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn pairing_consumes_the_session_and_rejects_a_second_claim() {
        let sessions = PairingSessions::new();
        let begin = sessions.begin("Pixel", "android").expect("begin");
        assert_eq!(begin.code.len(), 6);
        assert!(begin.code.bytes().all(|byte| byte.is_ascii_digit()));

        let grant = sessions
            .claim(&begin.pairing_id, &begin.code)
            .expect("claim");
        assert_eq!(grant.device_name, "Pixel");
        assert_eq!(grant.device_kind, "android");
        assert_eq!(
            sessions.claim(&begin.pairing_id, &begin.code),
            Err(ClaimError::NotFound)
        );
    }

    #[test]
    fn wrong_codes_are_limited_per_session() {
        let sessions = PairingSessions::with_limits(PAIRING_TTL, 3);
        let begin = sessions.begin("Phone", "ios").expect("begin");
        assert_eq!(
            sessions.claim(&begin.pairing_id, "000000"),
            Err(ClaimError::WrongCode)
        );
        assert_eq!(
            sessions.claim(&begin.pairing_id, "111111"),
            Err(ClaimError::WrongCode)
        );
        assert_eq!(
            sessions.claim(&begin.pairing_id, "222222"),
            Err(ClaimError::TooManyAttempts)
        );
        assert_eq!(
            sessions.claim(&begin.pairing_id, &begin.code),
            Err(ClaimError::NotFound)
        );
    }

    #[test]
    fn expired_sessions_cannot_be_claimed() {
        let sessions = PairingSessions::with_limits(Duration::from_millis(0), 5);
        let begin = sessions.begin("Phone", "ios").expect("begin");
        std::thread::sleep(Duration::from_millis(2));
        assert_eq!(
            sessions.claim(&begin.pairing_id, &begin.code),
            Err(ClaimError::Expired)
        );
    }

    #[test]
    fn remote_identity_is_stable_and_has_a_stable_fingerprint() {
        let dir = temp_dir("identity");
        let first = RemoteIdentity::load_or_create(&dir).expect("create");
        let fingerprint = first.fingerprint();
        assert_eq!(fingerprint.len(), 32);
        assert_eq!(fingerprint, sha256(first.certificate_der()));
        assert_ne!(
            fingerprint,
            sha256(first.ca_der()),
            "the pin must be the leaf certificate, not the CA"
        );
        assert_eq!(
            first.fingerprint_hex(),
            hex::encode(sha256(first.certificate_der()))
        );
        assert!(first.certificate_pem().contains("BEGIN CERTIFICATE"));
        assert!(!first.certificate_der().is_empty());
        let paths = [
            dir.join("cert.pem"),
            dir.join("key.pem"),
            dir.join("ca.pem"),
            dir.join("ca-key.pem"),
        ];
        for path in &paths {
            assert!(path.exists(), "{} missing", path.display());
        }
        drop(first);

        let second = RemoteIdentity::load_or_create(&dir).expect("reload");
        assert_eq!(fingerprint, second.fingerprint());
        assert_eq!(second.fingerprint_hex().len(), 64);

        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            for name in ["key.pem", "ca-key.pem"] {
                let mode = std::fs::metadata(dir.join(name))
                    .expect("metadata")
                    .permissions()
                    .mode();
                assert_eq!(mode & 0o077, 0, "{name} mode was {mode:o}");
            }
        }
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn offer_host_prefers_the_override() {
        assert_eq!(offer_host(Some("192.168.1.20")), "192.168.1.20");
        assert!(!offer_host(None).is_empty());
    }

    #[test]
    fn offer_host_never_advertises_a_wildcard_bind_address() {
        let fallback = offer_host(None);
        assert_eq!(offer_host(Some("0.0.0.0")), fallback);
        assert_eq!(offer_host(Some("::")), fallback);
        assert_eq!(offer_host(Some("  ")), fallback);
        // Explicit loopback stays available for simulator/port-forward setups.
        assert_eq!(offer_host(Some("127.0.0.1")), "127.0.0.1");
    }
}
