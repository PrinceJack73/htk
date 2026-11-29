//! HAR 1.2 import.
//!
//! A HAR document is parsed into a new, immediately closed session. Every
//! `log.entries` item becomes one [`Exchange`] with `client = "har"`; request
//! and response bodies are decoded (`content.encoding: "base64"` included) and
//! stored as content-addressed blobs under the same byte cap as live capture.
//!
//! The parser is deliberately lenient about optional HAR fields (a browser
//! export omits plenty of them) but strict about the document shape: `log`
//! must exist, `log.entries` must be an array, and every entry needs a URL.
//! Unknown fields are ignored.
//!
//! HTK's own extension carries trailers on request and response:
//!
//! ```json
//! "_trailers": [{ "name": "grpc-status", "value": "0" }]
//! ```
//!
//! Export (`har.rs`) writes the same extension, so export → import
//! round-trips both trailer sets.

use anyhow::{bail, Context, Result};
use base64::Engine as _;
use serde::Deserialize;
use serde_json::Value;
use sha2::{Digest, Sha256};

use crate::{
    capture::Exchange,
    store::{SessionRow, Store},
};

/// Body bytes larger than this are counted but not stored, matching the
/// proxy's default capture cap.
pub const DEFAULT_MAX_BODY_BYTES: usize = 1024 * 1024;

/// Import tuning. `max_body_bytes == 0` stores no bodies at all; oversized
/// bodies still contribute their real length to session counters.
#[derive(Debug, Clone, Copy)]
pub struct ImportOptions {
    pub max_body_bytes: usize,
}

impl Default for ImportOptions {
    fn default() -> Self {
        Self {
            max_body_bytes: DEFAULT_MAX_BODY_BYTES,
        }
    }
}

/// What one import produced.
#[derive(Debug, Clone)]
pub struct ImportOutcome {
    /// The new session, already ended, with counted exchanges.
    pub session: SessionRow,
    /// Number of entries imported.
    pub entries: usize,
    /// Non-empty bodies that were decoded but not stored because they
    /// exceeded `max_body_bytes` (or `max_body_bytes` was zero).
    pub bodies_skipped: usize,
}

/// Parse `bytes` and store every entry as an exchange in a new closed session.
///
/// `name` is trimmed; blank falls back to "HAR import". On failure the
/// partially created session and its rows are removed best-effort.
pub fn import(
    bytes: &[u8],
    name: &str,
    store: &Store,
    options: ImportOptions,
) -> Result<ImportOutcome> {
    let entries = parse(bytes)?;
    let name = match name.trim() {
        "" => "HAR import",
        trimmed => trimmed,
    };
    let session = store.create_session(name)?;

    let result = (|| -> Result<ImportOutcome> {
        let mut exchanges = Vec::with_capacity(entries.len());
        let mut bodies_skipped = 0usize;
        for (index, entry) in entries.into_iter().enumerate() {
            let exchange =
                entry.into_exchange(&session, index, store, options, &mut bodies_skipped)?;
            exchanges.push(exchange);
        }
        store.insert_batch(&exchanges)?;
        store.end_session(&session.id)?;
        let session = store
            .session(&session.id)?
            .with_context(|| format!("imported session {} vanished", session.id))?;
        Ok(ImportOutcome {
            session,
            entries: exchanges.len(),
            bodies_skipped,
        })
    })();

    if result.is_err() {
        let _ = store.delete_session(&session.id);
    }
    result
}

/// Validate a HAR document and return its entries without touching the store.
/// Useful for clients that want to check a document before importing it.
pub fn parse(bytes: &[u8]) -> Result<Vec<ImportEntry>> {
    let document: HarDocument =
        serde_json::from_slice(bytes).context("HAR document is not valid JSON")?;
    let log = document.log.context("HAR document has no `log` object")?;
    if let Some(version) = log.version.as_deref() {
        if !version.trim().is_empty() && !version.trim().starts_with("1.") {
            bail!("unsupported HAR version {version:?} (expected 1.x)");
        }
    }
    let entries = log
        .entries
        .context("HAR document has no `log.entries` array")?;

    entries
        .into_iter()
        .enumerate()
        .map(|(index, entry)| {
            ImportEntry::from_har(entry).with_context(|| format!("HAR entry {index}"))
        })
        .collect()
}

/// One validated HAR entry, ready to be stored.
#[derive(Debug, Clone)]
pub struct ImportEntry {
    pub started_at: String,
    pub duration_ms: u64,
    pub method: String,
    pub url: String,
    pub status: u16,
    pub protocol: String,
    pub request_headers: Vec<(String, String)>,
    pub response_headers: Vec<(String, String)>,
    pub request_body: Vec<u8>,
    pub response_body: Vec<u8>,
    pub request_trailers: Vec<(String, String)>,
    pub response_trailers: Vec<(String, String)>,
}

impl ImportEntry {
    fn from_har(entry: HarEntry) -> Result<Self> {
        let request = entry.request.context("request object is missing")?;
        let url = request
            .url
            .as_deref()
            .map(str::trim)
            .filter(|url| !url.is_empty())
            .context("request.url is missing")?
            .to_string();

        let response = entry.response.unwrap_or_default();
        let method = request
            .method
            .as_deref()
            .map(str::trim)
            .filter(|method| !method.is_empty())
            .unwrap_or("GET")
            .to_string();

        let request_headers = headers(request.headers);
        let response_headers = headers(response.headers);
        let request_body = request
            .post_data
            .as_ref()
            .map(decode_post_data)
            .transpose()?
            .unwrap_or_default();
        let response_body = response
            .content
            .as_ref()
            .map(decode_content)
            .transpose()?
            .unwrap_or_default();

        let status = response.status.unwrap_or(0).clamp(0, u16::MAX as i64) as u16;
        let protocol = protocol_of(
            request
                .http_version
                .as_deref()
                .or(response.http_version.as_deref()),
        );
        let duration_ms = entry
            .time
            .filter(|time| time.is_finite() && *time >= 0.0)
            .map(|time| time.round() as u64)
            .or_else(|| entry.timings.as_ref().and_then(HarTimings::total))
            .unwrap_or(0);

        Ok(Self {
            started_at: entry.started_date_time.unwrap_or_default(),
            duration_ms,
            method,
            url,
            status,
            protocol,
            request_headers,
            response_headers,
            request_body,
            response_body,
            request_trailers: name_values(request.trailers),
            response_trailers: name_values(response.trailers),
        })
    }

    fn into_exchange(
        self,
        session: &SessionRow,
        index: usize,
        store: &Store,
        options: ImportOptions,
        bodies_skipped: &mut usize,
    ) -> Result<Exchange> {
        let request_body = store_body(store, &self.request_body, options.max_body_bytes)?;
        let response_body = store_body(store, &self.response_body, options.max_body_bytes)?;
        if request_body.is_none() && !self.request_body.is_empty() {
            *bodies_skipped += 1;
        }
        if response_body.is_none() && !self.response_body.is_empty() {
            *bodies_skipped += 1;
        }

        Ok(Exchange {
            id: exchange_id(&session.id, index),
            started_at: timestamp_or(&self.started_at, &session.started_at, index),
            duration_ms: self.duration_ms,
            tls: self.url.starts_with("https://"),
            method: self.method,
            url: self.url,
            status: self.status,
            protocol: self.protocol,
            request_headers: self.request_headers,
            response_headers: self.response_headers,
            request_trailers: self.request_trailers,
            trailers: self.response_trailers,
            request_body_bytes: self.request_body.len(),
            response_body_bytes: self.response_body.len(),
            client: "har".to_string(),
            parent_exchange_id: None,
            session_id: Some(session.id.clone()),
            request_body,
            response_body,
        })
    }
}

fn store_body(
    store: &Store,
    body: &[u8],
    max_body_bytes: usize,
) -> Result<Option<crate::store::BlobRef>> {
    if body.is_empty() || max_body_bytes == 0 || body.len() > max_body_bytes {
        return Ok(None);
    }
    Ok(Some(store.put_blob(body)?))
}

/// Stable, collision-free id: the session is new, so (session, index) is
/// unique. Hashing keeps it short and gives the same id on a repeated import
/// of the same document into the same session (which never happens: each
/// import creates a session).
fn exchange_id(session_id: &str, index: usize) -> String {
    let digest = Sha256::digest(format!("{session_id}:{index}").as_bytes());
    format!("ex_har_{}", &hex::encode(digest)[..16])
}

/// HAR `startedDateTime` is usually RFC 3339. Keep valid values verbatim so
/// the imported row sorts like the capture did; otherwise place the entry one
/// millisecond after the session start plus its index.
fn timestamp_or(raw: &str, session_started_at: &str, index: usize) -> String {
    if chrono::DateTime::parse_from_rfc3339(raw).is_ok() {
        return raw.to_string();
    }
    match chrono::DateTime::parse_from_rfc3339(session_started_at) {
        Ok(started) => (started + chrono::Duration::milliseconds(index as i64))
            .to_rfc3339_opts(chrono::SecondsFormat::Millis, true),
        Err(_) => chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true),
    }
}

/// HAR names the protocol in the `httpVersion` field: `HTTP/2.0`, `HTTP/3`,
/// `h2`, `h3`, occasionally `QUIC`. Everything unrecognised is HTTP/1.1.
fn protocol_of(version: Option<&str>) -> String {
    let version = version.unwrap_or_default().trim().to_ascii_lowercase();
    if version.contains("http/2") || version == "h2" {
        "h2".to_string()
    } else if version.contains("http/3") || version == "h3" || version.contains("quic") {
        "h3".to_string()
    } else {
        "http/1.1".to_string()
    }
}

fn headers(raw: Vec<RawNameValue>) -> Vec<(String, String)> {
    raw.into_iter()
        .map(|header| (header.name, scalar(&header.value)))
        .filter(|(name, _)| !name.trim().is_empty())
        .map(|(name, value)| (name.trim().to_string(), value))
        .collect()
}

fn name_values(raw: Vec<RawNameValue>) -> Vec<(String, String)> {
    raw.into_iter()
        .map(|entry| (entry.name.trim().to_string(), scalar(&entry.value)))
        .filter(|(name, _)| !name.is_empty())
        .collect()
}

fn scalar(value: &Value) -> String {
    match value {
        Value::String(value) => value.clone(),
        Value::Null => String::new(),
        other => other.to_string(),
    }
}

/// Decode `content.text`, honouring `content.encoding: "base64"`. Unknown
/// encodings are rejected rather than silently stored as garbage.
fn decode_content(content: &HarContent) -> Result<Vec<u8>> {
    decode_text(content.text.as_deref(), content.encoding.as_deref())
}

fn decode_post_data(post_data: &HarPostData) -> Result<Vec<u8>> {
    match post_data.text.as_deref() {
        Some(text) => decode_text(Some(text), post_data.encoding.as_deref()),
        None => Ok(urlencoded_params(&post_data.params)),
    }
}

fn decode_text(text: Option<&str>, encoding: Option<&str>) -> Result<Vec<u8>> {
    let Some(text) = text else {
        return Ok(Vec::new());
    };
    match encoding.map(str::trim).filter(|value| !value.is_empty()) {
        Some(encoding) if encoding.eq_ignore_ascii_case("base64") => {
            let compact: String = text
                .chars()
                .filter(|character| !character.is_ascii_whitespace())
                .collect();
            base64::engine::general_purpose::STANDARD
                .decode(compact.as_bytes())
                .context("body is not valid base64")
        }
        Some(encoding) => bail!("unsupported body encoding {encoding:?}"),
        None => Ok(text.as_bytes().to_vec()),
    }
}

fn urlencoded_params(params: &[HarParam]) -> Vec<u8> {
    let mut out = String::new();
    for param in params {
        if param.name.is_empty() {
            continue;
        }
        if !out.is_empty() {
            out.push('&');
        }
        out.push_str(&percent_encode(param.name.trim()));
        out.push('=');
        out.push_str(&percent_encode(&scalar(&param.value)));
    }
    out.into_bytes()
}

fn percent_encode(value: &str) -> String {
    let mut out = String::with_capacity(value.len());
    for byte in value.bytes() {
        match byte {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => {
                out.push(byte as char);
            }
            b' ' => out.push('+'),
            other => out.push_str(&format!("%{other:02X}")),
        }
    }
    out
}

// ---------------------------------------------------------------- document

#[derive(Debug, Deserialize)]
struct HarDocument {
    log: Option<HarLog>,
}

#[derive(Debug, Deserialize)]
struct HarLog {
    #[serde(default)]
    version: Option<String>,
    #[serde(default)]
    entries: Option<Vec<HarEntry>>,
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
struct HarEntry {
    #[serde(default)]
    started_date_time: Option<String>,
    #[serde(default)]
    time: Option<f64>,
    #[serde(default)]
    request: Option<HarRequest>,
    #[serde(default)]
    response: Option<HarResponse>,
    #[serde(default)]
    timings: Option<HarTimings>,
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
struct HarRequest {
    #[serde(default)]
    method: Option<String>,
    #[serde(default)]
    url: Option<String>,
    #[serde(default)]
    http_version: Option<String>,
    #[serde(default)]
    headers: Vec<RawNameValue>,
    #[serde(default)]
    post_data: Option<HarPostData>,
    #[serde(default, rename = "_trailers")]
    trailers: Vec<RawNameValue>,
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
struct HarPostData {
    #[serde(default)]
    text: Option<String>,
    #[serde(default)]
    encoding: Option<String>,
    #[serde(default)]
    params: Vec<HarParam>,
}

#[derive(Debug, Default, Deserialize)]
struct HarParam {
    #[serde(default)]
    name: String,
    #[serde(default)]
    value: Value,
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
struct HarResponse {
    #[serde(default)]
    status: Option<i64>,
    #[serde(default)]
    http_version: Option<String>,
    #[serde(default)]
    headers: Vec<RawNameValue>,
    #[serde(default)]
    content: Option<HarContent>,
    #[serde(default, rename = "_trailers")]
    trailers: Vec<RawNameValue>,
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
struct HarContent {
    #[serde(default)]
    text: Option<String>,
    #[serde(default)]
    encoding: Option<String>,
}

#[derive(Debug, Default, Deserialize)]
struct HarTimings {
    #[serde(default)]
    send: Option<f64>,
    #[serde(default)]
    wait: Option<f64>,
    #[serde(default)]
    receive: Option<f64>,
}

impl HarTimings {
    /// Sum the measured phases when the top-level `time` is absent.
    fn total(&self) -> Option<u64> {
        let values = [self.send, self.wait, self.receive];
        let mut measured = false;
        let mut total = 0.0f64;
        for value in values.into_iter().flatten() {
            if value.is_finite() && value >= 0.0 {
                measured = true;
                total += value;
            }
        }
        measured.then(|| total.round() as u64)
    }
}

#[derive(Debug, Default, Deserialize)]
struct RawNameValue {
    #[serde(default)]
    name: String,
    #[serde(default)]
    value: Value,
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn temp_store(name: &str) -> Store {
        let dir = std::env::temp_dir().join(format!(
            "htk-har-import-{}-{name}-{}",
            std::process::id(),
            chrono::Utc::now().timestamp_nanos_opt().unwrap_or(0)
        ));
        Store::open(&dir).expect("store")
    }

    fn entry(method: &str, url: &str) -> serde_json::Value {
        json!({
            "startedDateTime": "2026-01-01T00:00:01.000Z",
            "time": 42.4,
            "request": {
                "method": method,
                "url": url,
                "httpVersion": "HTTP/2.0",
                "headers": [{"name": "Accept", "value": "*/*"}],
                "queryString": [],
                "cookies": [],
                "headersSize": -1,
                "bodySize": 0
            },
            "response": {
                "status": 200,
                "statusText": "OK",
                "httpVersion": "HTTP/2.0",
                "headers": [{"name": "Content-Type", "value": "text/plain"}],
                "content": {"size": 2, "mimeType": "text/plain", "text": "ok"},
                "redirectURL": "",
                "headersSize": -1,
                "bodySize": 2
            },
            "cache": {},
            "timings": {"send": 1.0, "wait": 40.0, "receive": 1.4}
        })
    }

    fn document(entries: Vec<serde_json::Value>) -> Vec<u8> {
        serde_json::to_vec(&json!({
            "log": {
                "version": "1.2",
                "creator": {"name": "browser", "version": "1"},
                "entries": entries
            }
        }))
        .expect("json")
    }

    #[test]
    fn imports_entries_with_headers_bodies_timings_and_protocol() {
        let store = temp_store("basic");
        let mut second = entry("POST", "https://api.test/items?x=1");
        second["request"]["postData"] = json!({
            "mimeType": "application/json",
            "text": "{\"ok\":true}"
        });
        second["response"]["content"] = json!({
            "size": 5,
            "mimeType": "application/octet-stream",
            "text": "AAEC/w==",
            "encoding": "base64"
        });
        second["request"]["httpVersion"] = json!("HTTP/3");
        second["response"]["httpVersion"] = json!("HTTP/3");

        let outcome = import(
            &document(vec![entry("GET", "https://example.com/a"), second]),
            "  browser export  ",
            &store,
            ImportOptions::default(),
        )
        .expect("import");

        assert_eq!(outcome.entries, 2);
        assert_eq!(outcome.session.name, "browser export");
        assert!(outcome.session.ended_at.is_some());
        assert_eq!(outcome.session.request_count, 2);
        assert_eq!(
            outcome.session.bytes_captured,
            2 + 4 + br#"{"ok":true}"#.len() as u64
        );

        let exchanges = store
            .session_exchanges(&outcome.session.id)
            .expect("exchanges");
        assert_eq!(exchanges.len(), 2);
        assert_eq!(exchanges[0].client, "har");
        assert_eq!(exchanges[0].protocol, "h2");
        assert_eq!(exchanges[0].duration_ms, 42);
        assert_eq!(exchanges[0].status, 200);
        assert_eq!(
            exchanges[0].request_headers,
            [("Accept".to_string(), "*/*".to_string())]
        );
        assert_eq!(
            exchanges[0].response_headers,
            [("Content-Type".to_string(), "text/plain".to_string())]
        );
        assert_eq!(
            store
                .get_blob(&exchanges[0].response_body.as_ref().expect("blob").id)
                .expect("get"),
            Some(b"ok".to_vec())
        );

        assert_eq!(exchanges[1].method, "POST");
        assert_eq!(exchanges[1].protocol, "h3");
        assert_eq!(
            store
                .get_blob(&exchanges[1].request_body.as_ref().expect("blob").id)
                .expect("get"),
            Some(br#"{"ok":true}"#.to_vec())
        );
        assert_eq!(
            store
                .get_blob(&exchanges[1].response_body.as_ref().expect("blob").id)
                .expect("get"),
            Some(vec![0x00, 0x01, 0x02, 0xff])
        );
        assert_eq!(exchanges[1].request_body_bytes, br#"{"ok":true}"#.len());
        assert_eq!(exchanges[1].response_body_bytes, 4);

        let sessions = store.list_sessions(10).expect("sessions");
        assert_eq!(sessions.len(), 1);
        assert_eq!(sessions[0].request_count, 2);
    }

    #[test]
    fn missing_document_fields_are_clear_errors() {
        let store = temp_store("invalid");
        let missing_entries = br#"{"log":{"version":"1.2"}}"#;
        let error = import(missing_entries, "bad", &store, ImportOptions::default())
            .expect_err("missing entries");
        assert!(format!("{error:#}").contains("log.entries"), "{error:#}");
        assert!(store.list_sessions(10).expect("sessions").is_empty());

        let missing_url = document(vec![json!({
            "request": {"method": "GET"},
            "response": {"status": 200},
            "time": 1
        })]);
        let error =
            import(&missing_url, "bad", &store, ImportOptions::default()).expect_err("missing url");
        assert!(format!("{error:#}").contains("request.url"), "{error:#}");
        assert!(store.list_sessions(10).expect("sessions").is_empty());

        let error = import(&document(vec![]), "empty", &store, ImportOptions::default())
            .expect("empty entries are valid");
        assert_eq!(error.entries, 0);
        assert_eq!(error.session.request_count, 0);
    }

    #[test]
    fn trailers_extension_is_preserved_on_both_sides() {
        let store = temp_store("trailers");
        let mut item = entry("PUT", "https://grpc.test/Call");
        item["request"]["_trailers"] = json!([{"name": "x-checksum", "value": "abc"}]);
        item["response"]["_trailers"] = json!([{"name": "grpc-status", "value": "0"}]);

        let outcome = import(
            &document(vec![item]),
            "grpc",
            &store,
            ImportOptions::default(),
        )
        .expect("import");
        let exchange = store
            .session_exchanges(&outcome.session.id)
            .expect("exchanges")
            .remove(0);

        assert_eq!(
            exchange.request_trailers,
            [("x-checksum".to_string(), "abc".to_string())]
        );
        assert_eq!(
            exchange.trailers,
            [("grpc-status".to_string(), "0".to_string())]
        );
    }

    #[test]
    fn oversized_bodies_keep_their_length_but_no_blob() {
        let store = temp_store("oversized");
        let mut item = entry("POST", "https://example.com/upload");
        item["request"]["postData"] = json!({
            "mimeType": "application/octet-stream",
            "text": "aGVsbG8gd29ybGQ=",
            "encoding": "base64"
        });

        let outcome = import(
            &document(vec![item]),
            "big",
            &store,
            ImportOptions { max_body_bytes: 5 },
        )
        .expect("import");
        assert_eq!(outcome.bodies_skipped, 1); // request too large, response "ok" fits
        let exchange = store
            .session_exchanges(&outcome.session.id)
            .expect("exchanges")
            .remove(0);
        assert!(exchange.request_body.is_none());
        assert_eq!(exchange.request_body_bytes, 11);
        assert!(exchange.response_body.is_some());
    }

    #[test]
    fn base64_decoding_ignores_line_breaks_and_rejects_bad_input() {
        let store = temp_store("base64");
        let mut item = entry("GET", "https://example.com/data");
        item["response"]["content"] = json!({
            "size": 3,
            "mimeType": "application/octet-stream",
            "text": "AAEC\n/w==",
            "encoding": "base64"
        });
        let outcome = import(
            &document(vec![item]),
            "lines",
            &store,
            ImportOptions::default(),
        )
        .expect("import");
        let exchange = store
            .session_exchanges(&outcome.session.id)
            .expect("exchanges")
            .remove(0);
        assert_eq!(
            store
                .get_blob(&exchange.response_body.expect("blob").id)
                .expect("get"),
            Some(vec![0x00, 0x01, 0x02, 0xff])
        );

        let mut bad = entry("GET", "https://example.com/data");
        bad["response"]["content"] = json!({"text": "!!!", "encoding": "base64"});
        let error = import(
            &document(vec![bad]),
            "bad64",
            &store,
            ImportOptions::default(),
        )
        .expect_err("invalid base64");
        assert!(format!("{error:#}").contains("base64"), "{error:#}");
    }
}
