//! Keeps phone apps online when they refuse the HTK certificate.
//!
//! Android apps ignore user-installed CAs unless they opt in, so decrypting
//! every tunnel from a paired phone would cut most apps off. When an app
//! rejects our certificate, later connections from the same TLS client to the
//! same host are relayed end to end, still encrypted. Apps that accept the
//! certificate (browsers, debug builds) keep being decrypted.
//!
//! Only tunnels registered by the daemon as phone tunnels are affected.

use std::{
    collections::{hash_map::DefaultHasher, HashMap, HashSet},
    hash::{Hash, Hasher},
    io::Cursor,
    net::SocketAddr,
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};

use anyhow::{bail, Result};
use rustls::{server::Acceptor, AlertDescription};
use tokio::io::{AsyncRead, AsyncReadExt};

/// How long a rejection is remembered before decryption is tried again.
const REMEMBER: Duration = Duration::from_secs(5 * 60);

/// Upper bound for a buffered ClientHello.
const MAX_CLIENT_HELLO: usize = 64 * 1024;

type Key = (String, u64);

#[derive(Default)]
pub struct TlsPassthrough {
    phones: Mutex<HashSet<SocketAddr>>,
    rejected: Mutex<HashMap<Key, Instant>>,
}

impl TlsPassthrough {
    /// Mark a proxy client address as a phone tunnel until the guard drops.
    pub fn register_phone(self: &Arc<Self>, peer: SocketAddr) -> PhoneTunnelGuard {
        self.phones.lock().expect("phone tunnels").insert(peer);
        PhoneTunnelGuard {
            registry: Arc::clone(self),
            peer,
        }
    }

    pub(crate) fn is_phone(&self, peer: &SocketAddr) -> bool {
        self.phones.lock().expect("phone tunnels").contains(peer)
    }

    pub(crate) fn remember(&self, host: &str, client: u64) {
        let mut rejected = self.rejected.lock().expect("rejected TLS clients");
        rejected.retain(|_, at| at.elapsed() < REMEMBER);
        rejected.insert((host.to_ascii_lowercase(), client), Instant::now());
    }

    pub(crate) fn is_rejected(&self, host: &str, client: u64) -> bool {
        self.rejected
            .lock()
            .expect("rejected TLS clients")
            .get(&(host.to_ascii_lowercase(), client))
            .is_some_and(|at| at.elapsed() < REMEMBER)
    }

    /// Try decryption again everywhere, for example after the phone may have
    /// installed the certificate.
    pub fn forget_rejections(&self) {
        self.rejected.lock().expect("rejected TLS clients").clear();
    }
}

pub struct PhoneTunnelGuard {
    registry: Arc<TlsPassthrough>,
    peer: SocketAddr,
}

impl Drop for PhoneTunnelGuard {
    fn drop(&mut self) {
        if let Ok(mut phones) = self.registry.phones.lock() {
            phones.remove(&self.peer);
        }
    }
}

/// The phone app behind a CONNECT, as the companion reports it.
pub(crate) struct PhoneApp {
    pub id: u64,
    pub name: String,
}

impl PhoneApp {
    /// Parses `<id> <label>`, both percent-encoded.
    pub(crate) fn parse(value: &str) -> Option<Self> {
        let (id, label) = value.trim().split_once(' ').unwrap_or((value.trim(), ""));
        if id.is_empty() {
            return None;
        }
        let decode = |text: &str| -> String {
            crate::har::percent_decode(text)
                .chars()
                .filter(|c| !c.is_control())
                .take(80)
                .collect()
        };
        let mut hasher = DefaultHasher::new();
        id.hash(&mut hasher);
        let label = decode(label);
        Some(Self {
            id: hasher.finish(),
            name: if label.is_empty() { decode(id) } else { label },
        })
    }
}

/// Read one ClientHello. Returns every byte read, to be replayed, and a
/// fingerprint of the TLS client (`None` when the bytes are not a ClientHello).
pub(crate) async fn read_client_hello<R>(
    stream: &mut R,
    mut bytes: Vec<u8>,
) -> Result<(Vec<u8>, Option<u64>)>
where
    R: AsyncRead + Unpin,
{
    let mut acceptor = Acceptor::default();
    let mut parsed = 0;
    let mut buffer = [0u8; 4096];
    loop {
        while parsed < bytes.len() {
            let mut unread = Cursor::new(&bytes[parsed..]);
            match acceptor.read_tls(&mut unread) {
                Ok(read) if read > 0 => parsed += read,
                _ => return Ok((bytes, None)),
            }
            match acceptor.accept() {
                Ok(Some(accepted)) => {
                    let client = fingerprint(&accepted.client_hello());
                    return Ok((bytes, Some(client)));
                }
                Ok(None) => {}
                Err(_) => return Ok((bytes, None)),
            }
        }
        if bytes.len() > MAX_CLIENT_HELLO {
            bail!("TLS ClientHello is too large");
        }
        let read = stream.read(&mut buffer).await?;
        if read == 0 {
            return Ok((bytes, None));
        }
        bytes.extend_from_slice(&buffer[..read]);
    }
}

/// Tells apps on one phone apart by their TLS stack, for companions that do not
/// name the app. Google's apps share Chrome's stack, so this can mix them up.
fn fingerprint(hello: &rustls::server::ClientHello<'_>) -> u64 {
    // Browsers randomise GREASE values (0x?a?a) on every connection.
    let stable = |value: &u16| value & 0x0f0f != 0x0a0a;
    let mut hasher = DefaultHasher::new();
    hello
        .cipher_suites()
        .iter()
        .map(|suite| u16::from(*suite))
        .filter(stable)
        .collect::<Vec<_>>()
        .hash(&mut hasher);
    hello
        .signature_schemes()
        .iter()
        .map(|scheme| u16::from(*scheme))
        .filter(stable)
        .collect::<Vec<_>>()
        .hash(&mut hasher);
    hello
        .alpn()
        .map(|protocols| protocols.map(<[u8]>::to_vec).collect::<Vec<_>>())
        .hash(&mut hasher);
    hasher.finish()
}

/// True when a failed client handshake means "I do not trust this CA".
pub(crate) fn is_certificate_rejection(error: &std::io::Error) -> bool {
    matches!(
        error
            .get_ref()
            .and_then(|inner| inner.downcast_ref::<rustls::Error>()),
        Some(rustls::Error::AlertReceived(
            AlertDescription::UnknownCA
                | AlertDescription::CertificateUnknown
                | AlertDescription::BadCertificate
                // Trusts another HTK desktop: same CA name, different key.
                | AlertDescription::DecryptError
        ))
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rejections_are_per_client_and_host_until_forgotten() {
        let registry = TlsPassthrough::default();
        registry.remember("API.example.com", 1);
        assert!(registry.is_rejected("api.example.com", 1));
        assert!(!registry.is_rejected("api.example.com", 2));
        assert!(!registry.is_rejected("other.example.com", 1));
        registry.forget_rejections();
        assert!(!registry.is_rejected("api.example.com", 1));
    }

    #[test]
    fn phone_tunnels_are_forgotten_when_the_guard_drops() {
        let registry = Arc::new(TlsPassthrough::default());
        let peer: SocketAddr = "127.0.0.1:5000".parse().expect("address");
        let guard = registry.register_phone(peer);
        assert!(registry.is_phone(&peer));
        drop(guard);
        assert!(!registry.is_phone(&peer));
    }

    #[tokio::test]
    async fn bytes_that_are_not_tls_are_returned_untouched() {
        let mut stream: &[u8] = b" world";
        let (bytes, client) = read_client_hello(&mut stream, b"hello".to_vec())
            .await
            .expect("read");
        assert!(client.is_none());
        assert!(bytes.starts_with(b"hello"));
    }
}
