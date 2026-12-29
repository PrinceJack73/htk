//! Certificate authority and per-host leaf certificates.
//!
//! Phase 0 scope: in-memory CA, regenerated per run. Persistence and per-OS
//! trust installation arrive in Phase 1 (ADR-0005).

use std::{
    collections::HashMap,
    net::IpAddr,
    path::Path,
    sync::{Arc, Mutex},
    time::Duration,
};

use anyhow::{Context, Result};
use base64::Engine as _;
use chrono::Datelike;
use rcgen::{
    BasicConstraints, CertificateParams, DnType, ExtendedKeyUsagePurpose, IsCa, KeyPair,
    KeyUsagePurpose, SanType,
};
use rustls::{
    pki_types::{CertificateDer, PrivateKeyDer, PrivatePkcs8KeyDer},
    server::{ClientHello, ResolvesServerCert},
    sign::CertifiedKey,
    ServerConfig,
};
use tokio_rustls::TlsAcceptor;

/// Chrome and Android apps built on its network stack refuse certificates of a
/// system-trusted CA that are valid for longer than about a year.
const LEAF_DAYS_AHEAD: i64 = 60;
/// Room for a phone whose clock is behind this computer's.
const LEAF_DAYS_BACK: i64 = 30;
const REISSUE_AFTER_DAYS: i64 = 30;

type Issued = (chrono::DateTime<chrono::Utc>, Arc<CertifiedKey>);

pub struct Ca {
    pub cert_pem: String,
    issuer: rcgen::Certificate,
    issuer_key: KeyPair,
    leaves: Mutex<HashMap<String, Issued>>,
}

impl Ca {
    /// Load the CA from `dir`, creating it on first run.
    ///
    /// The private key is the stable identity: `ca.pem` is only written when
    /// it does not exist, so a trust install survives daemon restarts even
    /// though the signing certificate object is rebuilt from the same key.
    pub fn load_or_create(dir: &Path) -> Result<Self> {
        std::fs::create_dir_all(dir).context("create CA directory")?;

        let key_path = dir.join("ca-key.pem");
        let cert_path = dir.join("ca.pem");

        let key = if key_path.exists() {
            let pem = std::fs::read_to_string(&key_path).context("read ca-key.pem")?;
            KeyPair::from_pem(&pem).context("parse ca-key.pem")?
        } else {
            let key = KeyPair::generate()?;
            write_secret(&key_path, &key.serialize_pem())?;
            key
        };

        // Reused only to sign leaves; the on-disk PEM is the trust anchor.
        let issuer = ca_params()?.self_signed(&key)?;
        let cert_pem = if cert_path.exists() {
            std::fs::read_to_string(&cert_path).context("read ca.pem")?
        } else {
            let pem = issuer.pem();
            std::fs::write(&cert_path, &pem).context("write ca.pem")?;
            pem
        };

        Ok(Self {
            cert_pem,
            issuer,
            issuer_key: key,
            leaves: Mutex::new(HashMap::new()),
        })
    }

    pub fn ca_pem(&self) -> &str {
        &self.cert_pem
    }

    /// Build a TLS acceptor that answers SNI with a freshly signed leaf.
    pub fn acceptor(self: &Arc<Self>) -> Result<TlsAcceptor> {
        // Browsers may use h2 through the tunnel; HTTP/1.1 remains the
        // fallback for clients that do not offer it and for WebSockets.
        self.acceptor_with_alpn(&[b"h2", b"http/1.1"])
    }

    /// Acceptor variant with explicit ALPN protocols (tests use this to stand
    /// up a local h2 origin behind the same CA).
    pub fn acceptor_with_alpn(self: &Arc<Self>, alpn: &[&[u8]]) -> Result<TlsAcceptor> {
        self.acceptor_for_alpn(None, alpn)
    }

    /// Acceptor for a known CONNECT target. Clients that omit SNI (IP literals)
    /// still receive a certificate for that host.
    pub fn acceptor_for_alpn(
        self: &Arc<Self>,
        fallback_host: Option<&str>,
        alpn: &[&[u8]],
    ) -> Result<TlsAcceptor> {
        let resolver = Arc::new(CaResolver {
            ca: Arc::clone(self),
            fallback: fallback_host.map(str::to_string),
        });
        let mut config = ServerConfig::builder()
            .with_no_client_auth()
            .with_cert_resolver(resolver);
        config.alpn_protocols = alpn.iter().map(|protocol| protocol.to_vec()).collect();
        Ok(TlsAcceptor::from(Arc::new(config)))
    }

    /// QUIC server TLS configuration for the client-facing HTTP/3 listener.
    ///
    /// TLS 1.3 only with ALPN `h3`, no client auth and no 0-RTT, reusing the
    /// same per-SNI leaf resolver as the TCP MITM acceptor. `fallback_host` is
    /// the certificate identity for clients that send no SNI (for example
    /// literal IP addresses).
    pub fn quic_server_config(
        self: &Arc<Self>,
        fallback_host: Option<&str>,
    ) -> Result<quinn::ServerConfig> {
        // The QUIC config is built from the ring provider, which must be
        // installed before rustls resolves a default.
        crate::init_crypto();
        let resolver = Arc::new(CaResolver {
            ca: Arc::clone(self),
            fallback: fallback_host.map(str::to_string),
        });
        let mut tls = ServerConfig::builder_with_protocol_versions(&[&rustls::version::TLS13])
            .with_no_client_auth()
            .with_cert_resolver(resolver);
        tls.alpn_protocols = vec![b"h3".to_vec()];
        tls.max_early_data_size = 0;
        let crypto = quinn::crypto::rustls::QuicServerConfig::try_from(tls)
            .map_err(|error| anyhow::anyhow!("build QUIC server TLS config: {error}"))?;
        let mut config = quinn::ServerConfig::with_crypto(Arc::new(crypto));
        let mut transport = quinn::TransportConfig::default();
        let idle = Duration::from_secs(60)
            .try_into()
            .map_err(|error| anyhow::anyhow!("QUIC idle timeout: {error}"))?;
        transport.max_idle_timeout(Some(idle));
        transport.keep_alive_interval(Some(Duration::from_secs(10)));
        config.transport_config(Arc::new(transport));
        Ok(config)
    }

    fn leaf_for(&self, host: &str) -> Option<Arc<CertifiedKey>> {
        if let Some((issued, hit)) = self.leaves.lock().ok()?.get(host) {
            let age = chrono::Utc::now().signed_duration_since(*issued);
            if (0..REISSUE_AFTER_DAYS).contains(&age.num_days()) {
                return Some(Arc::clone(hit));
            }
        }

        let (certificate, key_der) = self.sign_leaf(host)?;
        let signing_key =
            rustls::crypto::ring::sign::any_supported_type(&PrivateKeyDer::Pkcs8(key_der)).ok()?;
        let certified = Arc::new(CertifiedKey::new(vec![certificate], signing_key));

        if let Ok(mut cache) = self.leaves.lock() {
            cache.insert(
                host.to_string(),
                (chrono::Utc::now(), Arc::clone(&certified)),
            );
        }
        Some(certified)
    }

    /// Issue a fresh leaf certificate and private key for `host`.
    ///
    /// QUIC origins (and other transports that need an explicit certificate
    /// rather than an SNI resolver) use this; the MITM acceptor keeps using the
    /// cached [`CertifiedKey`] path above.
    pub fn issue_leaf(
        &self,
        host: &str,
    ) -> Result<(CertificateDer<'static>, PrivatePkcs8KeyDer<'static>)> {
        self.sign_leaf(host)
            .ok_or_else(|| anyhow::anyhow!("issue leaf certificate for {host}"))
    }

    fn sign_leaf(
        &self,
        host: &str,
    ) -> Option<(CertificateDer<'static>, PrivatePkcs8KeyDer<'static>)> {
        let mut params = if let Ok(ip) = host.parse::<IpAddr>() {
            let mut params = CertificateParams::new(Vec::<String>::new()).ok()?;
            params.subject_alt_names.push(SanType::IpAddress(ip));
            params
        } else {
            CertificateParams::new(vec![host.to_string()]).ok()?
        };
        params.distinguished_name.push(DnType::CommonName, host);
        params.is_ca = IsCa::NoCa;
        params.use_authority_key_identifier_extension = true;
        params.extended_key_usages = vec![ExtendedKeyUsagePurpose::ServerAuth];
        let (year, month, day) = days_from_now(-LEAF_DAYS_BACK);
        params.not_before = rcgen::date_time_ymd(year, month, day);
        let (year, month, day) = days_from_now(LEAF_DAYS_AHEAD);
        params.not_after = rcgen::date_time_ymd(year, month, day);

        let key = KeyPair::generate().ok()?;
        let cert = params
            .signed_by(&key, &self.issuer, &self.issuer_key)
            .ok()?;

        Some((
            CertificateDer::from(cert.der().to_vec()),
            PrivatePkcs8KeyDer::from(key.serialize_der()),
        ))
    }
}

fn days_from_now(days: i64) -> (i32, u8, u8) {
    let date = chrono::Utc::now() + chrono::Duration::days(days);
    (date.year(), date.month() as u8, date.day() as u8)
}

fn ca_params() -> Result<CertificateParams> {
    let mut params = CertificateParams::new(Vec::<String>::new())?;
    params
        .distinguished_name
        .push(DnType::OrganizationName, "HTK2");
    params
        .distinguished_name
        .push(DnType::CommonName, "HTK2 Local Debug CA");
    params.is_ca = IsCa::Ca(BasicConstraints::Unconstrained);
    params.key_usages = vec![
        KeyUsagePurpose::KeyCertSign,
        KeyUsagePurpose::CrlSign,
        KeyUsagePurpose::DigitalSignature,
    ];
    // Deterministic subject, serial and validity keep the anchor recognisable
    // across restarts (ECDSA signatures themselves are randomised).
    params.serial_number = Some(rcgen::SerialNumber::from_slice(&[
        0x48, 0x54, 0x4b, 0x32, 0x43, 0x41,
    ]));
    params.not_before = rcgen::date_time_ymd(2024, 1, 1);
    params.not_after = rcgen::date_time_ymd(2034, 1, 1);
    Ok(params)
}

fn write_secret(path: &Path, contents: &str) -> Result<()> {
    std::fs::write(path, contents).with_context(|| format!("write {}", path.display()))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o600))?;
    }
    Ok(())
}

struct CaResolver {
    ca: Arc<Ca>,
    fallback: Option<String>,
}

impl std::fmt::Debug for CaResolver {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("CaResolver")
    }
}

impl ResolvesServerCert for CaResolver {
    fn resolve(&self, hello: ClientHello<'_>) -> Option<Arc<CertifiedKey>> {
        let Some(name) = hello.server_name() else {
            return self
                .fallback
                .as_deref()
                .and_then(|host| self.ca.leaf_for(host));
        };
        self.ca.leaf_for(name)
    }
}

/// Client-side TLS for origin connections (rustls + webpki roots only).
pub fn client_config() -> Result<rustls::ClientConfig> {
    client_config_with_extra_roots(&[])
}

/// Upstream TLS config with additional trust anchors (enterprise CAs, local
/// development origins). The built-in webpki roots remain trusted.
pub fn client_config_with_extra_roots(
    extra: &[CertificateDer<'static>],
) -> Result<rustls::ClientConfig> {
    let mut roots = rustls::RootCertStore::empty();
    roots.extend(webpki_roots::TLS_SERVER_ROOTS.iter().cloned());
    for cert in extra {
        roots
            .add(cert.clone())
            .with_context(|| "add extra upstream root certificate")?;
    }
    let mut config = rustls::ClientConfig::builder()
        .with_root_certificates(roots)
        .with_no_client_auth();
    // Prefer h2 to origins; the proxy also speaks HTTP/1.1 when an origin
    // declines ALPN or for WebSocket upgrades.
    config.alpn_protocols = vec![b"h2".to_vec(), b"http/1.1".to_vec()];
    Ok(config)
}

/// Load every certificate in a PEM file as an upstream trust anchor.
pub fn load_certificates(path: &Path) -> Result<Vec<CertificateDer<'static>>> {
    let pem = std::fs::read_to_string(path)
        .with_context(|| format!("read upstream CA {}", path.display()))?;
    let mut certificates = Vec::new();
    for block in pem.split("-----BEGIN CERTIFICATE-----").skip(1) {
        let body = block
            .split("-----END CERTIFICATE-----")
            .next()
            .unwrap_or_default()
            .split_whitespace()
            .collect::<String>();
        if body.is_empty() {
            continue;
        }
        let der = base64::engine::general_purpose::STANDARD
            .decode(body)
            .with_context(|| format!("decode certificate in {}", path.display()))?;
        certificates.push(CertificateDer::from(der));
    }
    if certificates.is_empty() {
        anyhow::bail!("no certificates found in {}", path.display());
    }
    Ok(certificates)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_dir(name: &str) -> std::path::PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "htk-ca-{}-{}-{}",
            std::process::id(),
            name,
            chrono::Utc::now().timestamp_nanos_opt().unwrap_or(0)
        ));
        let _ = std::fs::remove_dir_all(&dir);
        dir
    }

    #[test]
    fn site_certificates_are_current_and_short_lived() {
        let ca = Ca::load_or_create(&temp_dir("validity")).expect("CA");
        let (certificate, _) = ca.issue_leaf("example.com").expect("leaf");
        // The two UTCTime values of the validity field: YYMMDDHHMMSSZ.
        let dates: Vec<_> = certificate
            .windows(15)
            .filter(|bytes| bytes.starts_with(&[0x17, 13]) && bytes[14] == b'Z')
            .map(|bytes| {
                let text = std::str::from_utf8(&bytes[2..14]).expect("date");
                chrono::NaiveDateTime::parse_from_str(text, "%y%m%d%H%M%S").expect("date")
            })
            .collect();
        let now = chrono::Utc::now().naive_utc();
        assert_eq!(dates.len(), 2);
        assert!(dates[0] < now && now < dates[1]);
        assert!((dates[1] - dates[0]).num_days() < 100);
    }

    #[test]
    fn loads_pem_certificates_as_extra_upstream_roots() {
        let dir = temp_dir("extra-roots");
        let ca = Ca::load_or_create(&dir).expect("CA");
        let certificates = load_certificates(&dir.join("ca.pem")).expect("load");
        assert_eq!(certificates.len(), 1);
        assert_eq!(certificates[0], pem_to_der(ca.ca_pem()));

        let config = client_config_with_extra_roots(&certificates).expect("config");
        assert_eq!(
            config.alpn_protocols,
            vec![b"h2".to_vec(), b"http/1.1".to_vec()]
        );
    }

    fn pem_to_der(pem: &str) -> CertificateDer<'static> {
        let body: String = pem
            .lines()
            .filter(|line| !line.starts_with("-----"))
            .collect();
        use base64::Engine as _;
        CertificateDer::from(
            base64::engine::general_purpose::STANDARD
                .decode(body)
                .expect("decode"),
        )
    }

    #[test]
    fn reuses_the_same_key_and_certificate_across_opens() {
        let dir = temp_dir("stable");
        let first = Ca::load_or_create(&dir).expect("first");
        let cert = first.ca_pem().to_string();
        let key = std::fs::read_to_string(dir.join("ca-key.pem")).expect("key");
        drop(first);

        let second = Ca::load_or_create(&dir).expect("second");
        assert_eq!(cert, second.ca_pem());
        assert_eq!(
            key,
            std::fs::read_to_string(dir.join("ca-key.pem")).expect("key")
        );
    }

    #[cfg(unix)]
    #[test]
    fn private_key_is_not_world_readable() {
        use std::os::unix::fs::PermissionsExt;
        let dir = temp_dir("perms");
        Ca::load_or_create(&dir).expect("ca");
        let mode = std::fs::metadata(dir.join("ca-key.pem"))
            .expect("metadata")
            .permissions()
            .mode();
        assert_eq!(mode & 0o077, 0, "key mode was {:o}", mode);
    }

    #[test]
    fn accepts_a_pre_existing_ca_pem() {
        let dir = temp_dir("existing");
        Ca::load_or_create(&dir).expect("first");
        let mut pem = std::fs::read_to_string(dir.join("ca.pem")).expect("pem");
        pem.push('\n');
        std::fs::write(dir.join("ca.pem"), &pem).expect("write");
        let ca = Ca::load_or_create(&dir).expect("second");
        assert!(ca.ca_pem().ends_with('\n'));
    }
}
