//! Certificate authority and per-host leaf certificates.
//!
//! Phase 0 scope: in-memory CA, regenerated per run. Persistence and per-OS
//! trust installation arrive in Phase 1 (ADR-0005).

use std::{
    collections::HashMap,
    net::IpAddr,
    path::Path,
    sync::{Arc, Mutex},
};

use anyhow::{Context, Result};
use rcgen::{BasicConstraints, CertificateParams, DnType, IsCa, KeyPair, KeyUsagePurpose, SanType};
use rustls::{
    pki_types::{CertificateDer, PrivateKeyDer, PrivatePkcs8KeyDer},
    server::{ClientHello, ResolvesServerCert},
    sign::CertifiedKey,
    ServerConfig,
};
use tokio_rustls::TlsAcceptor;

pub struct Ca {
    pub cert_pem: String,
    issuer: rcgen::Certificate,
    issuer_key: KeyPair,
    leaves: Mutex<HashMap<String, Arc<CertifiedKey>>>,
}

impl Ca {
    /// Create a new CA and write `ca.pem` into `dir` so clients can trust it.
    pub fn create(dir: &Path) -> Result<Self> {
        std::fs::create_dir_all(dir).context("create CA directory")?;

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
        params.not_before = rcgen::date_time_ymd(2024, 1, 1);
        params.not_after = rcgen::date_time_ymd(2034, 1, 1);

        let key = KeyPair::generate()?;
        let cert = params.self_signed(&key)?;
        let cert_pem = cert.pem();

        std::fs::write(dir.join("ca.pem"), &cert_pem).context("write ca.pem")?;
        std::fs::write(dir.join("ca-key.pem"), key.serialize_pem()).context("write ca-key.pem")?;

        Ok(Self {
            cert_pem,
            issuer: cert,
            issuer_key: key,
            leaves: Mutex::new(HashMap::new()),
        })
    }

    pub fn ca_pem(&self) -> &str {
        &self.cert_pem
    }

    /// Build a TLS acceptor that answers SNI with a freshly signed leaf.
    pub fn acceptor(self: &Arc<Self>) -> Result<TlsAcceptor> {
        let resolver = Arc::new(CaResolver {
            ca: Arc::clone(self),
        });
        let mut config = ServerConfig::builder()
            .with_no_client_auth()
            .with_cert_resolver(resolver);
        // The proxy speaks HTTP/1.1 only in Phase 0.
        config.alpn_protocols = vec![b"http/1.1".to_vec()];
        Ok(TlsAcceptor::from(Arc::new(config)))
    }

    fn leaf_for(&self, host: &str) -> Option<Arc<CertifiedKey>> {
        if let Some(hit) = self.leaves.lock().ok()?.get(host) {
            return Some(Arc::clone(hit));
        }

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
        params.not_before = rcgen::date_time_ymd(2024, 1, 1);
        params.not_after = rcgen::date_time_ymd(2029, 1, 1);

        let key = KeyPair::generate().ok()?;
        let cert = params
            .signed_by(&key, &self.issuer, &self.issuer_key)
            .ok()?;

        let key_der = PrivatePkcs8KeyDer::from(key.serialize_der());
        let signing_key =
            rustls::crypto::ring::sign::any_supported_type(&PrivateKeyDer::Pkcs8(key_der)).ok()?;
        let certified = Arc::new(CertifiedKey::new(
            vec![CertificateDer::from(cert.der().to_vec())],
            signing_key,
        ));

        if let Ok(mut cache) = self.leaves.lock() {
            cache.insert(host.to_string(), Arc::clone(&certified));
        }
        Some(certified)
    }
}

struct CaResolver {
    ca: Arc<Ca>,
}

impl std::fmt::Debug for CaResolver {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("CaResolver")
    }
}

impl ResolvesServerCert for CaResolver {
    fn resolve(&self, hello: ClientHello<'_>) -> Option<Arc<CertifiedKey>> {
        let name = hello.server_name()?;
        self.ca.leaf_for(name)
    }
}

/// Client-side TLS for origin connections (rustls + webpki roots only).
pub fn client_config() -> Result<rustls::ClientConfig> {
    let mut roots = rustls::RootCertStore::empty();
    roots.extend(webpki_roots::TLS_SERVER_ROOTS.iter().cloned());
    let mut config = rustls::ClientConfig::builder()
        .with_root_certificates(roots)
        .with_no_client_auth();
    config.alpn_protocols = vec![b"http/1.1".to_vec()];
    Ok(config)
}
