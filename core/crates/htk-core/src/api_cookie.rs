//! A small, persistent cookie jar for the API testing client.
//!
//! Cookies live in one JSON document (`~/.htk/api-cookies.json`, mode `0600`)
//! keyed by context id (collection or environment). The jar implements the
//! matching rules the client needs — host/domain, path, `Secure`, expiry — and
//! deliberately keeps values out of every error and log line.
//!
//! Limits: [`MAX_COOKIES_PER_CONTEXT`] cookies per context and
//! [`MAX_COOKIE_BYTES`] bytes for a whole `Set-Cookie` header. Oversized or
//! malformed cookies are dropped rather than failing a request.

use std::{
    collections::BTreeMap,
    fs,
    io::{self, Write},
    path::{Path, PathBuf},
    sync::Mutex,
    time::{SystemTime, UNIX_EPOCH},
};

use serde::{Deserialize, Serialize};
use tracing::warn;

/// Cookies retained per context; the oldest are evicted beyond this.
pub const MAX_COOKIES_PER_CONTEXT: usize = 2000;
/// Largest accepted `name=value` pair (and whole `Set-Cookie` header).
pub const MAX_COOKIE_BYTES: usize = 4096;

/// One stored cookie. Mirrors RFC 6265 attributes we act on.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct StoredCookie {
    pub name: String,
    pub value: String,
    pub domain: String,
    /// `true` for cookies without a `Domain` attribute.
    pub host_only: bool,
    pub path: String,
    pub secure: bool,
    pub http_only: bool,
    /// Unix seconds; `None` is a session cookie (kept across requests here).
    pub expires_unix_s: Option<i64>,
    pub created_unix_s: i64,
    #[serde(default)]
    pub last_access_unix_s: i64,
}

#[derive(Debug, Default, Serialize, Deserialize)]
struct JarFile {
    #[serde(default)]
    version: u32,
    #[serde(default)]
    contexts: BTreeMap<String, Vec<StoredCookie>>,
}

/// Thread-safe, file-backed cookie store.
#[derive(Debug)]
pub struct CookieJar {
    path: PathBuf,
    data: Mutex<JarFile>,
}

impl CookieJar {
    /// Open (or create on first write) the jar at `path`.
    ///
    /// A missing, unreadable or malformed file is treated as an empty jar: a
    /// broken cookie file must never prevent requests from being sent.
    pub fn open(path: impl AsRef<Path>) -> Self {
        let path = path.as_ref().to_path_buf();
        let data = load(&path).unwrap_or_default();
        Self {
            path,
            data: Mutex::new(data),
        }
    }

    pub fn path(&self) -> &Path {
        &self.path
    }

    /// `Cookie` header value for a request to `url`, if any cookie matches.
    /// Expired cookies are pruned in memory.
    pub fn cookie_header(&self, context: &str, url: &str) -> Option<String> {
        self.cookie_header_at(context, url, now_unix_s())
    }

    /// Time-injectable form of [`CookieJar::cookie_header`].
    pub fn cookie_header_at(&self, context: &str, url: &str, now: i64) -> Option<String> {
        let target = request_target(url)?;
        let mut data = self.data.lock().expect("api cookie jar");
        let cookies = data.contexts.get_mut(context)?;
        let before = cookies.len();
        cookies.retain(|cookie| cookie.expires_unix_s.is_none_or(|expiry| expiry > now));
        let pruned = cookies.len() != before;

        let mut matching: Vec<&mut StoredCookie> = cookies
            .iter_mut()
            .filter(|cookie| cookie_matches(cookie, &target, now))
            .collect();
        // RFC 6265: longer paths first, then creation order.
        matching.sort_by(|left, right| {
            right
                .path
                .len()
                .cmp(&left.path.len())
                .then_with(|| left.created_unix_s.cmp(&right.created_unix_s))
        });
        let header = if matching.is_empty() {
            None
        } else {
            let header = matching
                .iter()
                .map(|cookie| format!("{}={}", cookie.name, cookie.value))
                .collect::<Vec<_>>()
                .join("; ");
            for cookie in &mut matching {
                cookie.last_access_unix_s = now;
            }
            Some(header)
        };
        let context_empty = cookies.is_empty();
        if pruned && context_empty {
            data.contexts.remove(context);
        }
        // Reads do not need to hit disk; the next mutation persists the jar.
        header
    }

    /// Record every `Set-Cookie` header from one response.
    ///
    /// Persistence failures are logged without values and never fail the send.
    pub fn store_response(&self, context: &str, url: &str, headers: &[(String, String)]) {
        self.store_response_at(context, url, headers, now_unix_s());
    }

    /// Time-injectable form of [`CookieJar::store_response`].
    pub fn store_response_at(
        &self,
        context: &str,
        url: &str,
        headers: &[(String, String)],
        now: i64,
    ) {
        let Some(target) = request_target(url) else {
            return;
        };
        let mut changed = false;
        let mut data = self.data.lock().expect("api cookie jar");
        for (name, value) in headers {
            if !name.eq_ignore_ascii_case("set-cookie") {
                continue;
            }
            let Some(parsed) = parse_set_cookie(value, &target, now) else {
                continue;
            };
            let cookies = data.contexts.entry(context.to_string()).or_default();
            let existing = cookies.iter().position(|cookie| {
                cookie.name == parsed.name
                    && cookie.domain == parsed.domain
                    && cookie.path == parsed.path
            });
            if parsed.expires_unix_s.is_some_and(|expiry| expiry <= now) {
                // Expired (e.g. Max-Age=0): delete any matching cookie.
                if let Some(index) = existing {
                    cookies.remove(index);
                    changed = true;
                }
                continue;
            }
            match existing {
                Some(index) => {
                    cookies[index] = parsed;
                    changed = true;
                }
                None => {
                    if cookies.len() >= MAX_COOKIES_PER_CONTEXT {
                        // Evict the least recently used cookie.
                        if let Some((index, _)) =
                            cookies.iter().enumerate().min_by_key(|(_, cookie)| {
                                (cookie.last_access_unix_s, cookie.created_unix_s)
                            })
                        {
                            cookies.remove(index);
                        }
                    }
                    cookies.push(parsed);
                    changed = true;
                }
            }
        }
        if changed {
            if let Err(error) = save(&self.path, &data) {
                warn!(%error, "write API cookie jar failed");
            }
        }
    }

    /// Drop one context (used when a collection/environment is deleted).
    pub fn clear_context(&self, context: &str) {
        let mut data = self.data.lock().expect("api cookie jar");
        if data.contexts.remove(context).is_some() {
            if let Err(error) = save(&self.path, &data) {
                warn!(%error, "write API cookie jar failed");
            }
        }
    }
}

struct RequestTarget {
    host: String,
    path: String,
    secure: bool,
}

fn request_target(url: &str) -> Option<RequestTarget> {
    let target = crate::api_client::split_target(url).ok()?;
    let path = target.path.split('?').next().unwrap_or("/");
    Some(RequestTarget {
        host: target.host.trim_matches(['[', ']']).to_ascii_lowercase(),
        path: normalise_path(path),
        secure: target.tls,
    })
}

fn normalise_path(path: &str) -> String {
    if path.is_empty() {
        "/".to_string()
    } else if path.starts_with('/') {
        path.to_string()
    } else {
        format!("/{path}")
    }
}

fn cookie_matches(cookie: &StoredCookie, target: &RequestTarget, now: i64) -> bool {
    if cookie.expires_unix_s.is_some_and(|expiry| expiry <= now) {
        return false;
    }
    if cookie.secure && !target.secure {
        return false;
    }
    if !domain_matches(&target.host, &cookie.domain, cookie.host_only) {
        return false;
    }
    path_matches(&cookie.path, &target.path)
}

fn domain_matches(host: &str, domain: &str, host_only: bool) -> bool {
    if host == domain {
        return true;
    }
    if host_only || is_ip_literal(host) || is_ip_literal(domain) {
        return false;
    }
    host.len() > domain.len()
        && host.ends_with(domain)
        && host.as_bytes()[host.len() - domain.len() - 1] == b'.'
}

fn path_matches(cookie_path: &str, request_path: &str) -> bool {
    if cookie_path == request_path {
        return true;
    }
    if !request_path.starts_with(cookie_path) {
        return false;
    }
    cookie_path.ends_with('/')
        || request_path.as_bytes().get(cookie_path.len()).copied() == Some(b'/')
}

fn is_ip_literal(host: &str) -> bool {
    host.parse::<std::net::IpAddr>().is_ok()
}

/// Parse one `Set-Cookie` header for the given request target.
fn parse_set_cookie(value: &str, target: &RequestTarget, now: i64) -> Option<StoredCookie> {
    if value.len() > MAX_COOKIE_BYTES {
        return None;
    }
    let mut parts = value.split(';');
    let pair = parts.next()?.trim();
    let (name, value) = pair.split_once('=')?;
    let name = name.trim();
    let value = value.trim();
    if !valid_cookie_name(name) || !valid_cookie_value(value) {
        return None;
    }
    if name.len() + value.len() > MAX_COOKIE_BYTES {
        return None;
    }

    let mut domain = target.host.clone();
    let mut host_only = true;
    let mut path = default_cookie_path(&target.path);
    let mut secure = false;
    let mut http_only = false;
    let mut expires_unix_s = None;
    let mut max_age = None;

    for attribute in parts {
        let attribute = attribute.trim();
        if attribute.is_empty() {
            continue;
        }
        let (key, attribute_value) = match attribute.split_once('=') {
            Some((key, value)) => (key.trim(), value.trim()),
            None => (attribute, ""),
        };
        match key.to_ascii_lowercase().as_str() {
            "domain" => {
                let candidate = attribute_value
                    .trim_start_matches('.')
                    .trim_end_matches('.')
                    .to_ascii_lowercase();
                if candidate.is_empty()
                    || is_ip_literal(&candidate)
                    || !domain_matches(&target.host, &candidate, false)
                {
                    // A Domain that does not match the origin is rejected
                    // outright (RFC 6265 §5.3 step 6).
                    if candidate != target.host {
                        return None;
                    }
                }
                domain = candidate;
                host_only = false;
            }
            "path" => {
                if attribute_value.starts_with('/') {
                    path = attribute_value.to_string();
                }
            }
            "secure" => secure = true,
            "httponly" => http_only = true,
            "max-age" => {
                if let Ok(seconds) = attribute_value.parse::<i64>() {
                    max_age = Some(now.saturating_add(seconds));
                }
            }
            "expires" => {
                if let Ok(time) = httpdate::parse_http_date(attribute_value) {
                    if let Ok(duration) = time.duration_since(UNIX_EPOCH) {
                        expires_unix_s = Some(duration.as_secs().min(i64::MAX as u64) as i64);
                    }
                }
            }
            _ => {}
        }
    }
    // Max-Age wins over Expires (RFC 6265 §5.3 step 3).
    if max_age.is_some() {
        expires_unix_s = max_age;
    }

    Some(StoredCookie {
        name: name.to_string(),
        value: value.to_string(),
        domain,
        host_only,
        path,
        secure,
        http_only,
        expires_unix_s,
        created_unix_s: now,
        last_access_unix_s: now,
    })
}

fn default_cookie_path(request_path: &str) -> String {
    if !request_path.starts_with('/') || request_path == "/" {
        return "/".to_string();
    }
    match request_path.rfind('/') {
        Some(0) | None => "/".to_string(),
        Some(index) => request_path[..index].to_string(),
    }
}

// Like browsers (RFC 6265 section 5), accept what servers really send rather than the
// stricter grammar servers are asked to follow: spaces, commas, quotes and
// names such as `cart[id]` are common. Control characters stay rejected.
fn valid_cookie_name(name: &str) -> bool {
    !name.is_empty()
        && name.len() <= 256
        && name
            .bytes()
            .all(|byte| (0x20..0x7f).contains(&byte) && byte != b';' && byte != b'=')
}

fn valid_cookie_value(value: &str) -> bool {
    value.len() <= MAX_COOKIE_BYTES
        && value
            .bytes()
            .all(|byte| (0x20..0x7f).contains(&byte) && byte != b';')
}

fn load(path: &Path) -> Option<JarFile> {
    let bytes = match fs::read(path) {
        Ok(bytes) => bytes,
        Err(error) if error.kind() == io::ErrorKind::NotFound => return None,
        Err(error) => {
            warn!(%error, "read API cookie jar failed");
            return None;
        }
    };
    match serde_json::from_slice::<JarFile>(&bytes) {
        Ok(mut file) => {
            let now = now_unix_s();
            for cookies in file.contexts.values_mut() {
                cookies.retain(|cookie| cookie.expires_unix_s.is_none_or(|expiry| expiry > now));
            }
            Some(file)
        }
        Err(_) => {
            // Do not include file contents in the message: it holds secrets.
            warn!("API cookie jar is not valid JSON; starting empty");
            None
        }
    }
}

fn save(path: &Path, data: &JarFile) -> io::Result<()> {
    let bytes = serde_json::to_vec(data).map_err(io::Error::other)?;
    write_private(path, &bytes)
}

/// Atomic write with mode `0600`; the jar can contain session tokens.
fn write_private(path: &Path, bytes: &[u8]) -> io::Result<()> {
    let parent = path
        .parent()
        .ok_or_else(|| io::Error::new(io::ErrorKind::InvalidInput, "cookie jar has no parent"))?;
    fs::create_dir_all(parent)?;
    let file_name = path
        .file_name()
        .and_then(std::ffi::OsStr::to_str)
        .unwrap_or("api-cookies.json");
    let temporary = parent.join(format!(
        ".{file_name}.tmp-{}-{}",
        std::process::id(),
        SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|duration| duration.as_nanos())
            .unwrap_or(0)
    ));
    {
        let mut options = fs::OpenOptions::new();
        options.write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            options.mode(0o600);
        }
        let mut file = options.open(&temporary)?;
        file.write_all(bytes)?;
        file.sync_all()?;
    }
    if let Err(error) = fs::rename(&temporary, path) {
        let _ = fs::remove_file(&temporary);
        return Err(error);
    }
    Ok(())
}

fn now_unix_s() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_secs().min(i64::MAX as u64) as i64)
        .unwrap_or(0)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn jar() -> CookieJar {
        CookieJar::open(std::env::temp_dir().join(format!(
            "htk-api-cookies-unit-{}-{}.json",
            std::process::id(),
            now_unix_s()
        )))
    }

    fn set(jar: &CookieJar, context: &str, url: &str, cookie: &str) {
        jar.store_response(
            context,
            url,
            &[("set-cookie".to_string(), cookie.to_string())],
        );
    }

    #[test]
    fn matches_domain_path_secure_and_expiry() {
        let jar = jar();
        set(&jar, "c", "https://api.example.test/a/b", "sid=1; Path=/a");
        assert_eq!(
            jar.cookie_header("c", "https://api.example.test/a/b"),
            Some("sid=1".to_string())
        );
        assert_eq!(jar.cookie_header("c", "https://api.example.test/ab"), None);
        assert_eq!(
            jar.cookie_header("c", "http://api.example.test/a/b"),
            Some("sid=1".to_string())
        );

        set(
            &jar,
            "c",
            "https://api.example.test/",
            "s=2; Secure; Path=/",
        );
        assert!(!jar
            .cookie_header("c", "http://api.example.test/")
            .unwrap_or_default()
            .contains("s=2"));
        assert!(jar
            .cookie_header("c", "https://api.example.test/")
            .expect("secure")
            .contains("s=2"));

        set(
            &jar,
            "c",
            "https://api.example.test/",
            "old=1; Expires=Thu, 01 Jan 1970 00:00:00 GMT",
        );
        assert!(!jar
            .cookie_header("c", "https://api.example.test/")
            .expect("cookies")
            .contains("old="));
    }

    #[test]
    fn session_cookies_apply_to_subdomains_only_with_domain() {
        let jar = jar();
        set(&jar, "c", "https://a.example.test/", "host=1");
        assert!(jar
            .cookie_header("c", "https://a.example.test/")
            .is_some_and(|value| value.contains("host=1")));
        assert!(jar.cookie_header("c", "https://b.example.test/").is_none());

        set(
            &jar,
            "c",
            "https://a.example.test/",
            "wide=2; Domain=example.test",
        );
        assert!(jar
            .cookie_header("c", "https://b.example.test/")
            .is_some_and(|value| value.contains("wide=2")));
    }

    #[test]
    fn rejects_mismatched_domains_and_oversized_cookies() {
        let jar = jar();
        set(
            &jar,
            "c",
            "https://a.example.test/",
            "evil=1; Domain=other.test",
        );
        assert!(jar.cookie_header("c", "https://a.example.test/").is_none());

        let huge = format!("big={}", "x".repeat(MAX_COOKIE_BYTES));
        set(&jar, "c", "https://a.example.test/", &huge);
        assert!(jar.cookie_header("c", "https://a.example.test/").is_none());
    }

    #[test]
    fn accepts_the_cookie_characters_browsers_accept() {
        let jar = jar();
        let url = "https://a.example.test/";
        for value in ["a=one two", "b=1,2", "c[id]=3", "d=\"q\"", "e=x=y"] {
            set(&jar, "c", url, value);
        }
        let header = jar.cookie_header("c", url).expect("cookies");
        let mut pairs: Vec<&str> = header.split("; ").collect();
        pairs.sort_unstable();
        assert_eq!(pairs, ["a=one two", "b=1,2", "c[id]=3", "d=\"q\"", "e=x=y"]);
        set(&jar, "c", url, "bad=a\r\nX-Evil: 1");
        assert!(!jar
            .cookie_header("c", url)
            .expect("cookies")
            .contains("bad"));
    }

    #[test]
    fn caps_cookies_per_context() {
        let jar = jar();
        let headers: Vec<(String, String)> = (0..(MAX_COOKIES_PER_CONTEXT + 10))
            .map(|index| ("set-cookie".to_string(), format!("c{index}=v; Path=/")))
            .collect();
        jar.store_response("c", "https://a.example.test/", &headers);
        let header = jar
            .cookie_header("c", "https://a.example.test/")
            .expect("cookies");
        assert_eq!(header.split("; ").count(), MAX_COOKIES_PER_CONTEXT);
        assert!(header.contains(&format!("c{}=v", MAX_COOKIES_PER_CONTEXT + 9)));
    }
}
