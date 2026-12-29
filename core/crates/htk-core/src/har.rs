//! HAR 1.2 export.
//!
//! Exchanges come from the SQLite store and bodies from the blob store (which
//! has already undone its own zstd compression). Text bodies are inlined;
//! binary bodies carry `encoding: "base64"`. Fields we do not capture yet
//! (DNS/connect timings, server IPs) are either `-1` or omitted.

use anyhow::Result;
use base64::Engine as _;
use serde::{Deserialize, Serialize};

use crate::{
    capture::Exchange,
    store::{BlobRef, SessionRow, Store},
};

const HAR_VERSION: &str = "1.2";

/// Build a HAR document for one session. Entries are ordered oldest first.
pub fn export(session: &SessionRow, exchanges: &[Exchange], store: &Store) -> Result<Vec<u8>> {
    let log = Log {
        version: HAR_VERSION.to_string(),
        creator: Creator {
            name: "HTK2".to_string(),
            version: env!("CARGO_PKG_VERSION").to_string(),
        },
        pages: vec![Page {
            started_date_time: session.started_at.clone(),
            id: session.id.clone(),
            title: session.name.clone(),
            page_timings: PageTimings {
                on_content_load: -1,
                on_load: -1,
            },
        }],
        entries: exchanges
            .iter()
            .map(|exchange| entry(exchange, &session.id, store))
            .collect::<Result<Vec<_>>>()?,
    };
    Ok(serde_json::to_vec_pretty(&Har { log })?)
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct Har {
    pub log: Log,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Log {
    pub version: String,
    pub creator: Creator,
    #[serde(default)]
    pub pages: Vec<Page>,
    #[serde(default)]
    pub entries: Vec<Entry>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct Creator {
    pub name: String,
    pub version: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Page {
    pub started_date_time: String,
    pub id: String,
    pub title: String,
    pub page_timings: PageTimings,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct PageTimings {
    pub on_content_load: i64,
    pub on_load: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Entry {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub pageref: Option<String>,
    pub started_date_time: String,
    pub time: f64,
    pub request: Request,
    pub response: Response,
    pub cache: Cache,
    pub timings: Timings,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub server_ip_address: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub connection: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct Cache {}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Request {
    pub method: String,
    pub url: String,
    pub http_version: String,
    pub headers: Vec<NameValue>,
    pub query_string: Vec<NameValue>,
    pub cookies: Vec<NameValue>,
    pub headers_size: i64,
    pub body_size: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub post_data: Option<PostData>,
    /// HTK extension: trailers sent after the request body. Import reads the
    /// same `_trailers` field, so export → import round-trips them.
    #[serde(default, rename = "_trailers", skip_serializing_if = "Vec::is_empty")]
    pub trailers: Vec<NameValue>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct PostData {
    pub mime_type: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub text: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub encoding: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Response {
    pub status: u16,
    pub status_text: String,
    pub http_version: String,
    pub headers: Vec<NameValue>,
    pub content: Content,
    pub redirect_url: String,
    pub headers_size: i64,
    pub body_size: i64,
    #[serde(default)]
    pub cookies: Vec<NameValue>,
    /// HTK extension: trailers received after the response body (gRPC status,
    /// checksums). Omitted when the exchange had none.
    #[serde(default, rename = "_trailers", skip_serializing_if = "Vec::is_empty")]
    pub trailers: Vec<NameValue>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Content {
    pub size: u64,
    pub mime_type: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub text: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub encoding: Option<String>,
}

/// Only the total is measured; the split between send and receive is unknown.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct Timings {
    pub send: f64,
    pub wait: f64,
    pub receive: f64,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct NameValue {
    pub name: String,
    pub value: String,
}

fn entry(exchange: &Exchange, page_id: &str, store: &Store) -> Result<Entry> {
    let request_body = load_body(store, exchange.request_body.as_ref())?;
    let response_body = load_body(store, exchange.response_body.as_ref())?;
    let request_mime = header(&exchange.request_headers, "content-type")
        .unwrap_or("application/octet-stream")
        .to_string();
    let response_mime = header(&exchange.response_headers, "content-type")
        .unwrap_or("application/octet-stream")
        .to_string();

    let post_data = if exchange.request_body.is_some() || !request_body.is_empty() {
        let (text, encoding) = encode_body(&request_mime, &request_body);
        Some(PostData {
            mime_type: request_mime,
            text,
            encoding,
        })
    } else {
        None
    };

    let (text, encoding) = encode_body(&response_mime, &response_body);
    let redirect_url = header(&exchange.response_headers, "location")
        .unwrap_or_default()
        .to_string();

    Ok(Entry {
        pageref: Some(page_id.to_string()),
        started_date_time: exchange.started_at.clone(),
        time: exchange.duration_ms as f64,
        request: Request {
            method: exchange.method.clone(),
            url: exchange.url.clone(),
            http_version: har_http_version(&exchange.protocol),
            headers: name_values(&exchange.request_headers),
            query_string: query_string(&exchange.url),
            cookies: cookies(
                exchange
                    .request_headers
                    .iter()
                    .filter(|(name, _)| name.eq_ignore_ascii_case("cookie"))
                    .map(|(_, value)| value.as_str()),
            ),
            headers_size: -1,
            body_size: request_body.len() as i64,
            post_data,
            trailers: name_values(&exchange.request_trailers),
        },
        response: Response {
            status: exchange.status,
            status_text: reason_phrase(exchange.status).to_string(),
            http_version: har_http_version(&exchange.protocol),
            headers: name_values(&exchange.response_headers),
            content: Content {
                size: response_body.len() as u64,
                mime_type: response_mime,
                text,
                encoding,
            },
            redirect_url,
            headers_size: -1,
            body_size: response_body.len() as i64,
            cookies: cookies(
                exchange
                    .response_headers
                    .iter()
                    .filter(|(name, _)| name.eq_ignore_ascii_case("set-cookie"))
                    .map(|(_, value)| value.as_str()),
            ),
            trailers: name_values(&exchange.trailers),
        },
        cache: Cache {},
        timings: Timings {
            send: -1.0,
            wait: exchange.duration_ms as f64,
            receive: -1.0,
        },
        server_ip_address: server_ip(&exchange.url),
        connection: None,
    })
}

fn load_body(store: &Store, blob: Option<&BlobRef>) -> Result<Vec<u8>> {
    match blob {
        Some(blob) => Ok(store.get_blob(&blob.id)?.unwrap_or_default()),
        None => Ok(Vec::new()),
    }
}

fn header<'a>(headers: &'a [(String, String)], name: &str) -> Option<&'a str> {
    headers
        .iter()
        .find(|(key, _)| key.eq_ignore_ascii_case(name))
        .map(|(_, value)| value.as_str())
}

fn name_values(headers: &[(String, String)]) -> Vec<NameValue> {
    headers
        .iter()
        .map(|(name, value)| NameValue {
            name: name.clone(),
            value: value.clone(),
        })
        .collect()
}

fn query_string(url: &str) -> Vec<NameValue> {
    let Some((_, query)) = url.split_once('?') else {
        return Vec::new();
    };
    let query = query.split('#').next().unwrap_or(query);
    query
        .split('&')
        .filter(|pair| !pair.is_empty())
        .map(|pair| {
            let (name, value) = pair.split_once('=').unwrap_or((pair, ""));
            NameValue {
                name: percent_decode(name),
                value: percent_decode(value),
            }
        })
        .collect()
}

fn cookies<'a>(values: impl Iterator<Item = &'a str>) -> Vec<NameValue> {
    values
        .flat_map(|value| value.split(';'))
        .filter_map(|pair| pair.trim().split_once('='))
        .map(|(name, value)| NameValue {
            name: name.trim().to_string(),
            value: value.trim().trim_matches('"').to_string(),
        })
        .collect()
}

pub(crate) fn percent_decode(input: &str) -> String {
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut index = 0usize;
    while index < bytes.len() {
        match bytes[index] {
            b'%' if index + 2 < bytes.len() => {
                let hex = std::str::from_utf8(&bytes[index + 1..index + 3]).ok();
                match hex.and_then(|hex| u8::from_str_radix(hex, 16).ok()) {
                    Some(byte) => {
                        out.push(byte);
                        index += 3;
                    }
                    None => {
                        out.push(b'%');
                        index += 1;
                    }
                }
            }
            b'+' => {
                out.push(b' ');
                index += 1;
            }
            byte => {
                out.push(byte);
                index += 1;
            }
        }
    }
    String::from_utf8_lossy(&out).into_owned()
}

/// Inline text, otherwise base64. `text` is `None` for an empty body.
fn encode_body(mime_type: &str, bytes: &[u8]) -> (Option<String>, Option<String>) {
    if bytes.is_empty() {
        return (None, None);
    }
    if is_text(mime_type, bytes) {
        return (Some(String::from_utf8_lossy(bytes).into_owned()), None);
    }
    (
        Some(base64::engine::general_purpose::STANDARD.encode(bytes)),
        Some("base64".to_string()),
    )
}

fn is_text(mime_type: &str, bytes: &[u8]) -> bool {
    if std::str::from_utf8(bytes).is_err() || bytes.contains(&0) {
        return false;
    }
    let mime_type = mime_type.to_ascii_lowercase();
    !(mime_type.starts_with("image/")
        || mime_type.starts_with("audio/")
        || mime_type.starts_with("video/")
        || mime_type.contains("octet-stream")
        || mime_type.contains("zip")
        || mime_type.contains("pdf"))
}

fn server_ip(url: &str) -> Option<String> {
    let rest = url.split_once("://").map(|(_, rest)| rest)?;
    let authority = rest.split(['/', '?']).next().unwrap_or_default();
    let host = match authority.rsplit_once(':') {
        Some((host, port)) if port.parse::<u16>().is_ok() => host,
        _ => authority,
    };
    host.trim_matches(['[', ']'])
        .parse::<std::net::IpAddr>()
        .ok()
        .map(|ip| ip.to_string())
}

/// HAR names HTTP/2 as `HTTP/2.0`; everything else we speak is HTTP/1.1.
fn har_http_version(protocol: &str) -> String {
    if protocol == "h2" {
        "HTTP/2.0".to_string()
    } else {
        "HTTP/1.1".to_string()
    }
}

fn reason_phrase(status: u16) -> &'static str {
    match status {
        100 => "Continue",
        200 => "OK",
        201 => "Created",
        202 => "Accepted",
        204 => "No Content",
        206 => "Partial Content",
        301 => "Moved Permanently",
        302 => "Found",
        303 => "See Other",
        304 => "Not Modified",
        307 => "Temporary Redirect",
        308 => "Permanent Redirect",
        400 => "Bad Request",
        401 => "Unauthorized",
        403 => "Forbidden",
        404 => "Not Found",
        405 => "Method Not Allowed",
        408 => "Request Timeout",
        409 => "Conflict",
        415 => "Unsupported Media Type",
        422 => "Unprocessable Entity",
        429 => "Too Many Requests",
        500 => "Internal Server Error",
        501 => "Not Implemented",
        502 => "Bad Gateway",
        503 => "Service Unavailable",
        504 => "Gateway Timeout",
        _ => "",
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::store::Store;

    fn temp_store(name: &str) -> Store {
        let dir = std::env::temp_dir().join(format!(
            "htk-har-{}-{name}-{}",
            std::process::id(),
            chrono::Utc::now().timestamp_nanos_opt().unwrap_or(0)
        ));
        Store::open(&dir).expect("store")
    }

    fn session(id: &str) -> SessionRow {
        SessionRow {
            id: id.to_string(),
            name: "demo".to_string(),
            started_at: "2026-01-01T00:00:00.000+00:00".to_string(),
            ended_at: None,
            request_count: 0,
            bytes_captured: 0,
        }
    }

    fn exchange(url: &str) -> Exchange {
        Exchange {
            id: "ex_har".to_string(),
            started_at: "2026-01-01T00:00:01.000+00:00".to_string(),
            duration_ms: 42,
            tls: url.starts_with("https"),
            method: "GET".to_string(),
            url: url.to_string(),
            status: 200,
            protocol: "http/1.1".to_string(),
            trailers: Vec::new(),
            request_trailers: Vec::new(),
            request_headers: vec![
                ("Accept".to_string(), "*/*".to_string()),
                ("Cookie".to_string(), "a=1; b=2".to_string()),
            ],
            response_headers: vec![
                (
                    "Content-Type".to_string(),
                    "text/plain; charset=utf-8".to_string(),
                ),
                ("Set-Cookie".to_string(), "sid=abc; Path=/".to_string()),
            ],
            request_body_bytes: 0,
            response_body_bytes: 0,
            client: "127.0.0.1:5000".to_string(),
            parent_exchange_id: None,
            session_id: Some("sess_demo".to_string()),
            request_body: None,
            response_body: None,
        }
    }

    fn attach(
        store: &Store,
        exchange: &mut Exchange,
        request: Option<&[u8]>,
        response: Option<&[u8]>,
    ) {
        exchange.request_body = request.map(|bytes| {
            let blob = store.put_blob(bytes).expect("request blob");
            exchange.request_body_bytes = bytes.len();
            blob
        });
        exchange.response_body = response.map(|bytes| {
            let blob = store.put_blob(bytes).expect("response blob");
            exchange.response_body_bytes = bytes.len();
            blob
        });
    }

    fn parsed(bytes: &[u8]) -> serde_json::Value {
        serde_json::from_slice(bytes).expect("valid JSON")
    }

    #[test]
    fn har_shape_round_trips_through_serde() {
        let store = temp_store("shape");
        let mut ex = exchange("https://example.com/a?b=1");
        attach(&store, &mut ex, None, None);
        let bytes = export(&session("sess_demo"), &[ex], &store).expect("export");

        let har: Har = serde_json::from_slice(&bytes).expect("parse HAR");
        assert_eq!(har.log.version, "1.2");
        assert_eq!(har.log.creator.name, "HTK2");
        assert_eq!(har.log.pages.len(), 1);
        assert_eq!(har.log.pages[0].id, "sess_demo");
        assert_eq!(har.log.entries.len(), 1);

        let entry = &har.log.entries[0];
        assert_eq!(entry.request.method, "GET");
        assert_eq!(entry.request.url, "https://example.com/a?b=1");
        assert_eq!(entry.response.status, 200);
        assert_eq!(entry.timings.wait, 42.0);
        assert_eq!(entry.timings.send, -1.0);
        assert_eq!(entry.pageref.as_deref(), Some("sess_demo"));
        assert_eq!(entry.server_ip_address, None);

        let again = serde_json::to_vec(&har).expect("reserialize");
        let reparsed: Har = serde_json::from_slice(&again).expect("reparse");
        assert_eq!(har, reparsed);
    }

    #[test]
    fn inlines_text_bodies_and_parses_headers_queries_and_cookies() {
        let store = temp_store("text");
        let mut ex = exchange("https://example.com/search?q=hello%20world&x=1&flag");
        ex.method = "POST".to_string();
        ex.request_headers
            .push(("Content-Type".to_string(), "application/json".to_string()));
        attach(
            &store,
            &mut ex,
            Some(br#"{"ok":true}"#),
            Some(b"plain text response"),
        );

        let json = parsed(&export(&session("sess_demo"), &[ex], &store).expect("export"));
        let entry = &json["log"]["entries"][0];

        assert_eq!(entry["request"]["postData"]["mimeType"], "application/json");
        assert_eq!(entry["request"]["postData"]["text"], r#"{"ok":true}"#);
        assert!(entry["request"]["postData"].get("encoding").is_none());
        assert_eq!(entry["request"]["bodySize"], 11);

        assert_eq!(entry["response"]["content"]["text"], "plain text response");
        assert!(entry["response"]["content"].get("encoding").is_none());
        assert_eq!(entry["response"]["content"]["size"], 19);

        let query = entry["request"]["queryString"].as_array().expect("query");
        assert_eq!(query.len(), 3);
        assert_eq!(query[0]["name"], "q");
        assert_eq!(query[0]["value"], "hello world");
        assert_eq!(query[1]["value"], "1");
        assert_eq!(query[2]["name"], "flag");
        assert_eq!(query[2]["value"], "");

        assert_eq!(entry["request"]["headers"][0]["name"], "Accept");
        assert_eq!(entry["request"]["cookies"][0]["name"], "a");
        assert_eq!(entry["request"]["cookies"][1]["value"], "2");
        assert_eq!(entry["response"]["cookies"][0]["name"], "sid");
        assert_eq!(entry["response"]["cookies"][0]["value"], "abc");
    }

    #[test]
    fn base64_encodes_binary_bodies() {
        let store = temp_store("binary");
        let mut ex = exchange("https://example.com/blob");
        ex.response_headers = vec![(
            "Content-Type".to_string(),
            "application/octet-stream".to_string(),
        )];
        let binary = [0x00u8, 0xff, 0xfe, 0x01, 0x02];
        attach(&store, &mut ex, None, Some(&binary));

        let json = parsed(&export(&session("sess_demo"), &[ex], &store).expect("export"));
        let content = &json["log"]["entries"][0]["response"]["content"];
        assert_eq!(content["encoding"], "base64");
        let decoded = base64::engine::general_purpose::STANDARD
            .decode(content["text"].as_str().expect("text"))
            .expect("base64");
        assert_eq!(decoded, binary);
        assert_eq!(content["size"], 5);
        assert_eq!(content["mimeType"], "application/octet-stream");
    }

    #[test]
    fn exports_trailers_as_the_import_extension() {
        let store = temp_store("trailers");
        let mut ex = exchange("https://grpc.test/Call");
        ex.request_trailers = vec![("x-checksum".to_string(), "abc".to_string())];
        ex.trailers = vec![
            ("grpc-status".to_string(), "0".to_string()),
            ("grpc-message".to_string(), "OK".to_string()),
        ];

        let json = parsed(&export(&session("sess_demo"), &[ex], &store).expect("export"));
        let entry = &json["log"]["entries"][0];
        assert_eq!(
            entry["request"]["_trailers"],
            serde_json::json!([{"name": "x-checksum", "value": "abc"}])
        );
        assert_eq!(
            entry["response"]["_trailers"],
            serde_json::json!([
                {"name": "grpc-status", "value": "0"},
                {"name": "grpc-message", "value": "OK"}
            ])
        );
    }

    #[test]
    fn entries_without_trailers_omit_the_extension() {
        let store = temp_store("no-trailers");
        let mut ex = exchange("https://example.com/plain");
        attach(&store, &mut ex, None, None);

        let json = parsed(&export(&session("sess_demo"), &[ex], &store).expect("export"));
        let entry = &json["log"]["entries"][0];
        assert!(entry["request"].get("_trailers").is_none());
        assert!(entry["response"].get("_trailers").is_none());
    }

    #[test]
    fn exported_trailers_round_trip_through_import() {
        let store = temp_store("trailer-round-trip");
        let mut ex = exchange("https://grpc.test/Call");
        ex.method = "POST".to_string();
        ex.request_trailers = vec![("x-checksum".to_string(), "abc".to_string())];
        ex.trailers = vec![("grpc-status".to_string(), "0".to_string())];
        attach(&store, &mut ex, None, None);

        let bytes = export(&session("sess_demo"), &[ex], &store).expect("export");
        let outcome = crate::har_import::import(
            &bytes,
            "round trip",
            &store,
            crate::har_import::ImportOptions::default(),
        )
        .expect("import exported HAR");
        let imported = store
            .session_exchanges(&outcome.session.id)
            .expect("exchanges")
            .remove(0);

        assert_eq!(
            imported.request_trailers,
            [("x-checksum".to_string(), "abc".to_string())]
        );
        assert_eq!(
            imported.trailers,
            [("grpc-status".to_string(), "0".to_string())]
        );
    }
}
