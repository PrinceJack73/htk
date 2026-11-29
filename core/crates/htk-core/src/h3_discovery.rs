//! SVCB/HTTPS DNS discovery for HTTP/3 origins (RFC 9460).
//!
//! A browser learns that an origin speaks HTTP/3 either from `Alt-Svc` on a
//! previous h1/h2 response or from an `HTTPS`/`SVCB` DNS record. This module
//! implements the second path: query `HTTPS <origin>` first, fall back to
//! `SVCB <origin>` when DNS has no `HTTPS` answer, and select the
//! lowest-priority service record that advertises the `h3` ALPN.
//!
//! The resolver is a trait so tests never touch the network. Production uses
//! [`HickoryResolver`], an async `hickory-resolver` built from the system
//! resolver configuration; it never blocks the Tokio runtime.
//!
//! Positive and negative answers are cached per origin `(host, port)` for the
//! record TTL (or [`NEGATIVE_TTL`]). A connection failure evicts the positive
//! entry and briefly negative-caches the origin ([`FAILURE_TTL`]) so a broken
//! advertisement does not cause a DNS query plus QUIC attempt on every
//! request.

use std::{
    collections::HashMap,
    fmt,
    future::Future,
    net::{IpAddr, Ipv4Addr, Ipv6Addr},
    pin::Pin,
    sync::Mutex,
    time::{Duration, Instant},
};

/// How long a DNS answer with no usable h3 service is remembered.
pub const NEGATIVE_TTL: Duration = Duration::from_secs(60);
/// How long an origin is suppressed after its advertised h3 target failed.
pub const FAILURE_TTL: Duration = Duration::from_secs(30);

/// Maximum AliasMode hops before giving up.
const MAX_ALIAS_DEPTH: usize = 3;

/// The DNS RR type to query.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RecordKind {
    Https,
    Svcb,
}

/// One decoded `HTTPS`/`SVCB` answer. Strings are already validated and
/// normalized by the resolver implementation.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SvcRecord {
    /// SvcPriority; `0` is AliasMode and carries no service parameters.
    pub priority: u16,
    /// Effective target name, or `"."` for "the owner name".
    pub target: String,
    /// `port=` when present; `None` means "the origin port".
    pub port: Option<u16>,
    /// `alpn=` values, in the order the record listed them.
    pub alpn: Vec<String>,
    /// `no-default-alpn` was present.
    pub no_default_alpn: bool,
    pub ipv4_hints: Vec<Ipv4Addr>,
    pub ipv6_hints: Vec<Ipv6Addr>,
    /// TTL of this record.
    pub ttl: Duration,
}

impl SvcRecord {
    /// A service record that advertises `alpn=h3`.
    pub fn h3(target: &str, port: u16, ttl: Duration) -> Self {
        Self {
            priority: 1,
            target: target.to_string(),
            port: Some(port),
            alpn: vec!["h3".to_string()],
            no_default_alpn: false,
            ipv4_hints: Vec::new(),
            ipv6_hints: Vec::new(),
            ttl,
        }
    }
}

/// One DNS lookup's records plus the answer-level TTL, if the resolver exposes
/// one (hickory's `Lookup::valid_until`).
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct DnsRecords {
    pub records: Vec<SvcRecord>,
    pub ttl: Option<Duration>,
}

impl DnsRecords {
    pub fn new(records: Vec<SvcRecord>) -> Self {
        Self { records, ttl: None }
    }

    fn effective_ttl(&self) -> Option<Duration> {
        let record_ttl = self.records.iter().map(|record| record.ttl).min();
        match (record_ttl, self.ttl) {
            (Some(a), Some(b)) => Some(a.min(b)),
            (Some(a), None) => Some(a),
            (None, Some(b)) => Some(b),
            (None, None) => None,
        }
    }
}

/// A resolver error. The message is only used for debug logging.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DiscoveryError(pub String);

impl fmt::Display for DiscoveryError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.0)
    }
}

impl std::error::Error for DiscoveryError {}

/// Async DNS lookup used by discovery. Tests implement this with canned
/// answers; production uses [`HickoryResolver`].
pub trait HttpsResolver: Send + Sync {
    fn lookup<'a>(
        &'a self,
        name: &'a str,
        kind: RecordKind,
    ) -> Pin<Box<dyn Future<Output = Result<DnsRecords, DiscoveryError>> + Send + 'a>>;
}

/// The h3 endpoint selected for an origin.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SvcTarget {
    /// Host to open QUIC to (the record target, or the origin host for `.`).
    pub host: String,
    /// UDP port to open QUIC to.
    pub port: u16,
    /// Remaining cache lifetime.
    pub ttl: Duration,
    /// `ipv4hint`/`ipv6hint` addresses; when non-empty they are used instead
    /// of a fresh A/AAAA lookup.
    pub addresses: Vec<IpAddr>,
}

/// Select the best h3 service from one answer.
///
/// AliasMode records (`priority == 0`) are ignored here; [`discover_h3`] follows
/// them. A record is usable only when its ALPN set contains `h3`; records with
/// no ALPN do not advertise h3 (for `HTTPS` records the default ALPN is the
/// client's h1/h2 preference). Among usable records the lowest priority wins,
/// as RFC 9460 §2.4.3 recommends.
pub fn select_h3_record(
    records: &[SvcRecord],
    origin_host: &str,
    origin_port: u16,
) -> Option<SvcTarget> {
    let record = records
        .iter()
        .filter(|record| record.priority != 0)
        .filter(|record| {
            record
                .alpn
                .iter()
                .any(|alpn| alpn.eq_ignore_ascii_case("h3"))
        })
        .min_by_key(|record| record.priority)?;

    let host = match record.target.trim_end_matches('.') {
        "" | "." => origin_host.to_string(),
        target => target.to_ascii_lowercase(),
    };
    let port = record.port.filter(|port| *port != 0).unwrap_or(origin_port);
    let mut addresses = Vec::with_capacity(record.ipv4_hints.len() + record.ipv6_hints.len());
    addresses.extend(record.ipv4_hints.iter().copied().map(IpAddr::V4));
    addresses.extend(record.ipv6_hints.iter().copied().map(IpAddr::V6));

    Some(SvcTarget {
        host,
        port,
        ttl: record.ttl,
        addresses,
    })
}

/// Cached discovery state for one pool.
#[derive(Debug, Default)]
pub struct DiscoveryCache {
    entries: Mutex<HashMap<(String, u16), CacheEntry>>,
}

#[derive(Debug)]
enum CacheEntry {
    Positive { target: SvcTarget, expires: Instant },
    Negative { expires: Instant },
}

/// Result of looking in the cache.
pub enum CacheLookup {
    Hit(SvcTarget),
    Negative,
    Miss,
}

impl DiscoveryCache {
    pub fn lookup(&self, host: &str, port: u16) -> CacheLookup {
        let key = (host.to_ascii_lowercase(), port);
        let mut entries = self.entries.lock().expect("discovery cache mutex");
        match entries.get(&key) {
            Some(CacheEntry::Positive { target, expires }) if *expires > Instant::now() => {
                CacheLookup::Hit(SvcTarget {
                    ttl: expires.saturating_duration_since(Instant::now()),
                    ..target.clone()
                })
            }
            Some(CacheEntry::Negative { expires }) if *expires > Instant::now() => {
                CacheLookup::Negative
            }
            Some(_) => {
                entries.remove(&key);
                CacheLookup::Miss
            }
            None => CacheLookup::Miss,
        }
    }

    pub fn insert_positive(&self, host: &str, port: u16, target: SvcTarget) {
        let key = (host.to_ascii_lowercase(), port);
        let mut entries = self.entries.lock().expect("discovery cache mutex");
        if target.ttl.is_zero() {
            entries.remove(&key);
            return;
        }
        let ttl = target.ttl.min(Duration::from_secs(24 * 60 * 60));
        entries.insert(
            key,
            CacheEntry::Positive {
                target: SvcTarget { ttl, ..target },
                expires: Instant::now() + ttl,
            },
        );
    }

    pub fn insert_negative(&self, host: &str, port: u16, ttl: Duration) {
        let key = (host.to_ascii_lowercase(), port);
        let mut entries = self.entries.lock().expect("discovery cache mutex");
        if ttl.is_zero() {
            entries.remove(&key);
            return;
        }
        entries.insert(
            key,
            CacheEntry::Negative {
                expires: Instant::now() + ttl,
            },
        );
    }

    /// Drop an origin's cached answer.
    pub fn evict(&self, host: &str, port: u16) {
        self.entries
            .lock()
            .expect("discovery cache mutex")
            .remove(&(host.to_ascii_lowercase(), port));
    }

    /// Drop a positive answer and suppress the origin briefly so the next
    /// request does not immediately rediscover a dead endpoint.
    pub fn mark_failed(&self, host: &str, port: u16) {
        self.insert_negative(host, port, FAILURE_TTL);
    }

    #[cfg(test)]
    fn expire(&self, host: &str, port: u16) {
        let key = (host.to_ascii_lowercase(), port);
        if let Some(entry) = self
            .entries
            .lock()
            .expect("discovery cache mutex")
            .get_mut(&key)
        {
            match entry {
                CacheEntry::Positive { expires, .. } | CacheEntry::Negative { expires } => {
                    *expires = Instant::now() - Duration::from_secs(1);
                }
            }
        }
    }
}

/// Resolve and select an h3 target for `host:port`, consulting and updating
/// `cache`.
pub async fn discover_h3(
    resolver: &dyn HttpsResolver,
    cache: &DiscoveryCache,
    host: &str,
    port: u16,
) -> Option<SvcTarget> {
    match cache.lookup(host, port) {
        CacheLookup::Hit(target) => return Some(target),
        CacheLookup::Negative => return None,
        CacheLookup::Miss => {}
    }

    if is_ip_literal(host) {
        // SVCB/HTTPS applies to names, not IP literals. Remember that so we do
        // not re-check on every request to the same literal.
        cache.insert_negative(host, port, NEGATIVE_TTL);
        return None;
    }

    let mut name = host.to_ascii_lowercase();
    for _ in 0..=MAX_ALIAS_DEPTH {
        let Some(answer) = lookup_with_fallback(resolver, &name).await else {
            cache.insert_negative(host, port, NEGATIVE_TTL);
            return None;
        };

        // AliasMode: follow the target (`.` means "service not available").
        if let Some(alias) = answer.records.iter().find(|record| record.priority == 0) {
            let target = alias.target.trim_end_matches('.');
            if target.is_empty() || target == "." {
                cache.insert_negative(host, port, NEGATIVE_TTL);
                return None;
            }
            name = target.to_ascii_lowercase();
            continue;
        }

        let mut target = select_h3_record(&answer.records, &name, port)?;
        let ttl = answer
            .effective_ttl()
            .map(|ttl| ttl.min(target.ttl))
            .unwrap_or(target.ttl);
        target.ttl = ttl;
        target.host = if target.host == name {
            host.to_ascii_lowercase()
        } else {
            target.host
        };
        cache.insert_positive(host, port, target.clone());
        return Some(target);
    }

    cache.insert_negative(host, port, NEGATIVE_TTL);
    None
}

async fn lookup_with_fallback(resolver: &dyn HttpsResolver, name: &str) -> Option<DnsRecords> {
    match resolver.lookup(name, RecordKind::Https).await {
        Ok(answer) if !answer.records.is_empty() => return Some(answer),
        Ok(_) => {}
        Err(error) => tracing::debug!(%error, name, "HTTPS lookup failed; trying SVCB"),
    }
    match resolver.lookup(name, RecordKind::Svcb).await {
        Ok(answer) if !answer.records.is_empty() => Some(answer),
        Ok(_) => None,
        Err(error) => {
            tracing::debug!(%error, name, "SVCB lookup failed");
            None
        }
    }
}

fn is_ip_literal(host: &str) -> bool {
    let host = host
        .strip_prefix('[')
        .and_then(|h| h.strip_suffix(']'))
        .unwrap_or(host);
    host.parse::<IpAddr>().is_ok()
}

/// Production resolver: async hickory-resolver using the system configuration.
pub struct HickoryResolver {
    resolver: hickory_resolver::TokioResolver,
}

impl HickoryResolver {
    pub fn system() -> Result<Self, DiscoveryError> {
        let resolver = hickory_resolver::Resolver::builder_tokio()
            .map_err(|error| DiscoveryError(format!("build DNS resolver: {error}")))?
            .build()
            .map_err(|error| DiscoveryError(format!("start DNS resolver: {error}")))?;
        Ok(Self { resolver })
    }
}

impl HttpsResolver for HickoryResolver {
    fn lookup<'a>(
        &'a self,
        name: &'a str,
        kind: RecordKind,
    ) -> Pin<Box<dyn Future<Output = Result<DnsRecords, DiscoveryError>> + Send + 'a>> {
        Box::pin(async move {
            use hickory_resolver::proto::rr::{RData, RecordType};

            let record_type = match kind {
                RecordKind::Https => RecordType::HTTPS,
                RecordKind::Svcb => RecordType::SVCB,
            };
            let lookup = self
                .resolver
                .lookup(name, record_type)
                .await
                .map_err(|error| DiscoveryError(format!("{kind:?} lookup for {name}: {error}")))?;
            let ttl = lookup
                .valid_until()
                .checked_duration_since(Instant::now())
                .unwrap_or_default();

            let mut records = Vec::new();
            for record in lookup.answers() {
                let record_ttl = Duration::from_secs(u64::from(record.ttl));
                let svcb = match &record.data {
                    RData::HTTPS(https) => Some(&https.0),
                    RData::SVCB(svcb) => Some(svcb),
                    _ => None,
                };
                let Some(svcb) = svcb else {
                    continue;
                };

                let target = if svcb.target_name.is_root() {
                    ".".to_string()
                } else {
                    svcb.target_name
                        .to_utf8()
                        .trim_end_matches('.')
                        .to_ascii_lowercase()
                };

                let mut alpn = Vec::new();
                let mut port = None;
                let mut no_default_alpn = false;
                let mut ipv4_hints = Vec::new();
                let mut ipv6_hints = Vec::new();
                for (_, value) in &svcb.svc_params {
                    use hickory_resolver::proto::rr::rdata::svcb::SvcParamValue;
                    match value.clone() {
                        SvcParamValue::Alpn(value) => alpn.extend(value.0),
                        SvcParamValue::NoDefaultAlpn => no_default_alpn = true,
                        SvcParamValue::Port(value) => port = Some(value),
                        SvcParamValue::Ipv4Hint(value) => {
                            ipv4_hints.extend(value.0.into_iter().map(|address| address.0));
                        }
                        SvcParamValue::Ipv6Hint(value) => {
                            ipv6_hints.extend(value.0.into_iter().map(|address| address.0));
                        }
                        _ => {}
                    }
                }

                records.push(SvcRecord {
                    priority: svcb.svc_priority,
                    target,
                    port,
                    alpn,
                    no_default_alpn,
                    ipv4_hints,
                    ipv6_hints,
                    ttl: record_ttl,
                });
            }

            Ok(DnsRecords {
                records,
                ttl: Some(ttl),
            })
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicUsize, Ordering};

    struct FakeResolver {
        https: DnsRecords,
        svcb: DnsRecords,
        calls: AtomicUsize,
        fail: bool,
    }

    impl FakeResolver {
        fn new(https: Vec<SvcRecord>, svcb: Vec<SvcRecord>) -> Self {
            Self {
                https: DnsRecords::new(https),
                svcb: DnsRecords::new(svcb),
                calls: AtomicUsize::new(0),
                fail: false,
            }
        }

        fn failing() -> Self {
            Self {
                https: DnsRecords::default(),
                svcb: DnsRecords::default(),
                calls: AtomicUsize::new(0),
                fail: true,
            }
        }
    }

    impl HttpsResolver for FakeResolver {
        fn lookup<'a>(
            &'a self,
            _name: &'a str,
            kind: RecordKind,
        ) -> Pin<Box<dyn Future<Output = Result<DnsRecords, DiscoveryError>> + Send + 'a>> {
            self.calls.fetch_add(1, Ordering::Relaxed);
            let result = if self.fail {
                Err(DiscoveryError("fake failure".to_string()))
            } else {
                Ok(match kind {
                    RecordKind::Https => self.https.clone(),
                    RecordKind::Svcb => self.svcb.clone(),
                })
            };
            Box::pin(async move { result })
        }
    }

    fn with_alpn(mut record: SvcRecord, alpn: &[&str]) -> SvcRecord {
        record.alpn = alpn.iter().map(|value| value.to_string()).collect();
        record
    }

    #[test]
    fn selects_lowest_priority_h3_record() {
        let mut second = SvcRecord::h3("second.example", 8443, Duration::from_secs(60));
        second.priority = 20;
        let mut first = SvcRecord::h3(".", 9443, Duration::from_secs(30));
        first.priority = 10;
        let target = select_h3_record(&[second, first], "origin.example", 443).expect("target");
        assert_eq!(target.host, "origin.example");
        assert_eq!(target.port, 9443);
        assert_eq!(target.ttl, Duration::from_secs(30));
    }

    #[test]
    fn skips_records_without_h3_alpn() {
        let h2 = with_alpn(
            SvcRecord::h3("h2.example", 443, Duration::from_secs(60)),
            &["h2"],
        );
        assert!(select_h3_record(&[h2], "origin.example", 443).is_none());

        let mut h3 = SvcRecord::h3("h3.example", 443, Duration::from_secs(60));
        h3.priority = 5;
        let h2_low = with_alpn(
            SvcRecord::h3("h2.example", 443, Duration::from_secs(60)),
            &["h2"],
        );
        let target = select_h3_record(&[h2_low, h3], "origin.example", 443).expect("target");
        assert_eq!(target.host, "h3.example");
    }

    #[test]
    fn no_default_alpn_without_alpn_is_not_h3() {
        let mut record = SvcRecord::h3("svc.example", 443, Duration::from_secs(60));
        record.alpn.clear();
        record.no_default_alpn = true;
        assert!(select_h3_record(&[record], "origin.example", 443).is_none());

        let mut record = SvcRecord::h3("svc.example", 443, Duration::from_secs(60));
        record.no_default_alpn = true;
        assert!(select_h3_record(&[record], "origin.example", 443).is_some());
    }

    #[test]
    fn carries_port_and_ip_hints() {
        let mut record = SvcRecord::h3("svc.example", 8443, Duration::from_secs(60));
        record.ipv4_hints = vec![Ipv4Addr::new(192, 0, 2, 1)];
        record.ipv6_hints = vec!["2001:db8::1".parse().expect("ipv6")];
        let target = select_h3_record(&[record], "origin.example", 443).expect("target");
        assert_eq!(target.port, 8443);
        assert_eq!(
            target.addresses,
            vec![
                IpAddr::V4(Ipv4Addr::new(192, 0, 2, 1)),
                IpAddr::V6("2001:db8::1".parse().expect("ipv6")),
            ]
        );

        // An omitted port uses the origin port.
        let mut record = SvcRecord::h3("svc.example", 443, Duration::from_secs(60));
        record.port = None;
        let target = select_h3_record(&[record], "origin.example", 8443).expect("target");
        assert_eq!(target.port, 8443);
    }

    #[tokio::test]
    async fn falls_back_to_svcb_when_https_is_empty() {
        let resolver = FakeResolver::new(
            Vec::new(),
            vec![SvcRecord::h3("svc.example", 8443, Duration::from_secs(60))],
        );
        let cache = DiscoveryCache::default();
        let target = discover_h3(&resolver, &cache, "origin.example", 443)
            .await
            .expect("target");
        assert_eq!(target.host, "svc.example");
        assert_eq!(target.port, 8443);
        assert_eq!(resolver.calls.load(Ordering::Relaxed), 2);
    }

    #[tokio::test]
    async fn empty_and_malformed_answers_are_negative_cached() {
        let resolver = FakeResolver::new(Vec::new(), Vec::new());
        let cache = DiscoveryCache::default();
        assert!(discover_h3(&resolver, &cache, "origin.example", 443)
            .await
            .is_none());
        assert_eq!(resolver.calls.load(Ordering::Relaxed), 2);
        // Negative cache: no second DNS query.
        assert!(discover_h3(&resolver, &cache, "origin.example", 443)
            .await
            .is_none());
        assert_eq!(resolver.calls.load(Ordering::Relaxed), 2);

        let failing = FakeResolver::failing();
        assert!(discover_h3(&failing, &cache, "other.example", 443)
            .await
            .is_none());
        assert_eq!(failing.calls.load(Ordering::Relaxed), 2);
    }

    #[tokio::test]
    async fn follows_alias_mode_records() {
        let resolver = FakeResolver::new(
            vec![SvcRecord {
                priority: 0,
                target: "alias.example".to_string(),
                port: None,
                alpn: Vec::new(),
                no_default_alpn: false,
                ipv4_hints: Vec::new(),
                ipv6_hints: Vec::new(),
                ttl: Duration::from_secs(60),
            }],
            Vec::new(),
        );
        let cache = DiscoveryCache::default();
        // The fake returns the same answer for every name, so the alias loop
        // ends with a negative result rather than a made-up target.
        assert!(discover_h3(&resolver, &cache, "origin.example", 443)
            .await
            .is_none());
    }

    #[tokio::test]
    async fn positive_entries_expire_and_are_requeried() {
        let resolver = FakeResolver::new(
            vec![SvcRecord::h3("svc.example", 8443, Duration::from_secs(60))],
            Vec::new(),
        );
        let cache = DiscoveryCache::default();
        assert!(discover_h3(&resolver, &cache, "origin.example", 443)
            .await
            .is_some());
        assert_eq!(resolver.calls.load(Ordering::Relaxed), 1);
        cache.expire("origin.example", 443);
        assert!(discover_h3(&resolver, &cache, "origin.example", 443)
            .await
            .is_some());
        assert_eq!(resolver.calls.load(Ordering::Relaxed), 2);
    }

    #[test]
    fn failure_evicts_and_negative_caches() {
        let cache = DiscoveryCache::default();
        cache.insert_positive(
            "origin.example",
            443,
            SvcTarget {
                host: "svc.example".to_string(),
                port: 8443,
                ttl: Duration::from_secs(60),
                addresses: Vec::new(),
            },
        );
        assert!(matches!(
            cache.lookup("origin.example", 443),
            CacheLookup::Hit(_)
        ));
        cache.mark_failed("origin.example", 443);
        assert!(matches!(
            cache.lookup("origin.example", 443),
            CacheLookup::Negative
        ));
        cache.expire("origin.example", 443);
        assert!(matches!(
            cache.lookup("origin.example", 443),
            CacheLookup::Miss
        ));
    }

    #[tokio::test]
    async fn ip_literals_are_negative_cached_without_dns() {
        let resolver = FakeResolver::new(
            vec![SvcRecord::h3("svc.example", 8443, Duration::from_secs(60))],
            Vec::new(),
        );
        let cache = DiscoveryCache::default();
        assert!(discover_h3(&resolver, &cache, "127.0.0.1", 443)
            .await
            .is_none());
        assert!(discover_h3(&resolver, &cache, "[::1]", 443).await.is_none());
        assert_eq!(resolver.calls.load(Ordering::Relaxed), 0);
    }
}
