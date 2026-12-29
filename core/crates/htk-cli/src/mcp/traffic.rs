//! Captured traffic for AI tools: search, read, and turn into requests.

use std::collections::{BTreeMap, BTreeSet};

use htk_core::{decode_body, split_api_url, BlobRef, Exchange, HostTraffic, SearchPage, Store};
use serde_json::{json, Value};

use super::{
    access::Access,
    collections::{self, text, MASK},
    tools::{invalid, is_secret_name, mask_body, mask_tokens, shown_url, ToolResult, Tools},
};

const BODY_CHARS: usize = 10_000;
/// Captures looked at, and endpoints added, by one import.
const IMPORT_CAPTURES: usize = 1_000;
const IMPORT_ENDPOINTS: usize = 100;
const MAX_BODY_BYTES: usize = 1024 * 1024;
/// Shorter values are too common to say a response produced them.
const MIN_TOKEN: usize = 8;

/// Headers a browser or client library adds by itself.
const AUTOMATIC_HEADERS: [&str; 24] = [
    "accept-encoding",
    "accept-language",
    "cache-control",
    "connection",
    "content-length",
    "cookie",
    "dnt",
    "expect",
    "forwarded",
    "host",
    "if-modified-since",
    "if-none-match",
    "keep-alive",
    "origin",
    "postman-token",
    "pragma",
    "priority",
    "referer",
    "te",
    "trailer",
    "transfer-encoding",
    "upgrade",
    "upgrade-insecure-requests",
    "user-agent",
];
const AUTOMATIC_PREFIXES: [&str; 5] = [":", "sec-", "proxy-", "x-forwarded-", "x-htk-"];

fn header<'a>(headers: &'a [(String, String)], name: &str) -> &'a str {
    headers
        .iter()
        .find(|(key, _)| key.eq_ignore_ascii_case(name))
        .map_or("", |(_, value)| value)
}

impl Tools {
    fn captures(&self) -> Result<Store, String> {
        Store::open_read_only(&self.root.join("store"))
            .map_err(|error| format!("Could not read captured traffic: {error:#}"))?
            .ok_or_else(|| "Nothing has been captured on this computer yet.".to_string())
    }

    fn matching(
        &self,
        store: &Store,
        arguments: &Value,
        access: &Access,
        offset: usize,
        limit: usize,
    ) -> Result<SearchPage, String> {
        let mut hosts = access.readable_hosts();
        let host = text(arguments, "host").trim().to_ascii_lowercase();
        if !host.is_empty() {
            hosts.retain(|shared| *shared == host);
            if hosts.is_empty() {
                return Err(not_shared(&host));
            }
        }
        let status_class = match text(arguments, "status") {
            "" => None,
            status => Some(
                status
                    .strip_suffix("xx")
                    .and_then(|class| class.parse().ok())
                    .ok_or("status must be 2xx, 3xx, 4xx or 5xx")?,
            ),
        };
        let wanted = HostTraffic {
            hosts,
            url_contains: text(arguments, "url_contains").trim().to_string(),
            method: Some(text(arguments, "method").to_string()).filter(|m| !m.is_empty()),
            status_class,
        };
        store
            .host_traffic(&wanted, offset, limit)
            .map_err(|error| format!("Could not search captured traffic: {error:#}"))
    }

    pub(super) fn search_traffic(&self, arguments: &Value, access: &Access) -> ToolResult {
        let number = |key: &str, default: u64| {
            arguments
                .get(key)
                .and_then(Value::as_u64)
                .unwrap_or(default) as usize
        };
        let page = self.matching(
            &self.captures()?,
            arguments,
            access,
            number("offset", 0),
            number("limit", 30).clamp(1, 100),
        )?;
        let requests: Vec<Value> = page
            .exchanges
            .iter()
            .map(|exchange| {
                json!({
                    "id": exchange.id,
                    "time": exchange.started_at,
                    "method": exchange.method,
                    "url": shown_url(&exchange.url),
                    "status": exchange.status,
                    "duration_ms": exchange.duration_ms,
                })
            })
            .collect();
        let mut result = json!({"total": page.total, "requests": requests});
        if page.total == 0 {
            result["note"] = json!(format!(
                "Only traffic for these hosts is shared: {}. If something is missing, ask the \
                 user to add its host in HTK under Settings > AI access.",
                access.readable_hosts().join(", ")
            ));
        }
        Ok(result)
    }

    fn capture(&self, store: &Store, id: &str, access: &Access) -> Result<Exchange, String> {
        let exchange = store
            .exchange(id)
            .map_err(|error| format!("Could not read captured traffic: {error:#}"))?;
        exchange
            .filter(|exchange| {
                access
                    .readable_hosts()
                    .contains(&host_name(&exchange.url).to_ascii_lowercase())
            })
            // The same answer for both, so ids of hidden captures stay hidden.
            .ok_or_else(|| format!("No shared capture {id:?}. Use search_traffic to find one."))
    }

    pub(super) fn get_traffic(&self, arguments: &Value, access: &Access) -> ToolResult {
        let store = self.captures()?;
        let exchange = self.capture(&store, text(arguments, "id"), access)?;
        let headers = |headers: &[(String, String)]| -> Vec<String> {
            headers
                .iter()
                .map(|(name, value)| {
                    let value = match collections::shown(name, value) {
                        // Redirects can carry tokens in their query.
                        Value::String(value) if value.contains('?') => shown_url(&value),
                        Value::String(value) => value,
                        other => other.to_string(),
                    };
                    format!("{name}: {value}")
                })
                .collect()
        };
        let body =
            |blob: &Option<BlobRef>, headers: &[(String, String)], size: usize| match load_body(
                &store, blob, headers,
            ) {
                Some(bytes) => match String::from_utf8(bytes) {
                    Ok(body) => {
                        let masked = mask_body(&body);
                        let mut cut: String = masked.chars().take(BODY_CHARS).collect();
                        if cut.len() < masked.len() {
                            cut.push_str("\n… (cut short)");
                        }
                        cut
                    }
                    Err(_) => format!("(binary, {size} bytes)"),
                },
                None if size == 0 => String::new(),
                None => format!("(not stored, {size} bytes)"),
            };
        let mut result = json!({
            "id": exchange.id,
            "time": exchange.started_at,
            "method": exchange.method,
            "url": shown_url(&exchange.url),
            "status": exchange.status,
            "duration_ms": exchange.duration_ms,
            "protocol": exchange.protocol,
            "request_headers": headers(&exchange.request_headers),
            "request_body": body(
                &exchange.request_body, &exchange.request_headers, exchange.request_body_bytes),
            "response_headers": headers(&exchange.response_headers),
            "response_body": body(
                &exchange.response_body, &exchange.response_headers, exchange.response_body_bytes),
        });
        if exchange.protocol == "tls" {
            result["note"] =
                json!("The app did not accept HTK's certificate, so its contents are unknown.");
        }
        Ok(result)
    }

    pub(super) fn import_traffic(&self, arguments: &Value, access: &Access) -> ToolResult {
        let (collection, _) = self.collection(arguments)?;
        let store = self.captures()?;
        let by_id = arguments.get("ids").is_some();
        let mut captures = if let Some(ids) = arguments.get("ids") {
            let ids = ids.as_array().ok_or("ids must be a list")?;
            ids.iter()
                .map(|id| self.capture(&store, id.as_str().unwrap_or(""), access))
                .collect::<Result<Vec<_>, _>>()?
        } else {
            if text(arguments, "host").is_empty() && text(arguments, "url_contains").is_empty() {
                return Err("Pass ids, host or url_contains to say what to import.".into());
            }
            self.matching(&store, arguments, access, 0, IMPORT_CAPTURES)?
                .exchanges
        };
        captures.sort_by(|a, b| a.started_at.cmp(&b.started_at));

        let mut skipped: BTreeMap<&str, usize> = BTreeMap::new();
        let mut endpoints: Vec<Endpoint> = Vec::new();
        for capture in &captures {
            if let Some(reason) = unsuitable(capture, by_id) {
                *skipped.entry(reason).or_default() += 1;
                continue;
            }
            let request = load_body(&store, &capture.request_body, &capture.request_headers);
            let operation = graphql_operation(request.as_deref());
            let key = (
                capture.method.to_ascii_uppercase(),
                collections::endpoint(&capture.url, &Value::Null),
                operation.clone(),
            );
            let sample = Sample { capture, request };
            // Keep the first position (a login comes before what uses its
            // token) and the newest example.
            match endpoints.iter_mut().find(|endpoint| endpoint.key == key) {
                Some(endpoint) => endpoint.sample = sample,
                None => endpoints.push(Endpoint {
                    key,
                    operation,
                    sample,
                }),
            }
        }
        if endpoints.len() > IMPORT_ENDPOINTS {
            return Err(format!(
                "That matches {} endpoints; at most {IMPORT_ENDPOINTS} can be added at once. \
                 Narrow it with url_contains or method.",
                endpoints.len()
            ));
        }

        let result = self
            .store
            .update_collection(&collection.id, |document| {
                add_endpoints(document, &store, &captures, &endpoints, arguments).map_err(invalid)
            })
            .map_err(|error| error.to_string())?
            .1;
        let mut answer = json!({
            "collection": collection.name,
            "added": result.added,
            "already_saved": result.already_saved,
            "skipped": skipped,
        });
        if !result.missing.is_empty() {
            answer["variables_to_fill"] = json!(result.missing);
            answer["note"] = json!(
                "Ask the user to fill these variables in HTK. Their captured values are secrets, \
                 so they were not copied."
            );
        }
        if !result.notes.is_empty() {
            answer["notes"] = json!(result.notes);
        }
        Ok(answer)
    }
}

fn not_shared(host: &str) -> String {
    format!(
        "Traffic for {host} is not shared with AI tools. Only the user can share it, in HTK under \
         Settings > AI access."
    )
}

fn host_name(url: &str) -> &str {
    let rest = url.split_once("://").map_or(url, |(_, rest)| rest);
    let authority = rest.split(['/', '?']).next().unwrap_or("");
    match authority.rsplit_once(':') {
        Some((host, port)) if port.parse::<u16>().is_ok() => host,
        _ => authority,
    }
}

/// The complete decoded body; `None` when absent, cut short or unreadable.
fn load_body(
    store: &Store,
    blob: &Option<BlobRef>,
    headers: &[(String, String)],
) -> Option<Vec<u8>> {
    let bytes = store.get_blob(&blob.as_ref()?.id).ok()??;
    let (bytes, cut) = decode_body(bytes, headers, MAX_BODY_BYTES);
    (!cut).then_some(bytes)
}

struct Sample<'a> {
    capture: &'a Exchange,
    request: Option<Vec<u8>>,
}

struct Endpoint<'a> {
    key: (String, (Option<String>, Vec<String>), Option<String>),
    operation: Option<String>,
    sample: Sample<'a>,
}

#[derive(Default)]
struct Imported {
    added: Vec<Value>,
    already_saved: usize,
    missing: BTreeSet<String>,
    notes: BTreeSet<String>,
}

/// Why a capture is not worth saving as a request.
fn unsuitable(capture: &Exchange, chosen: bool) -> Option<&'static str> {
    if capture.protocol == "tls" {
        return Some("not decrypted");
    }
    let method = capture.method.to_ascii_uppercase();
    if !collections::METHODS.contains(&method.as_str()) || capture.status == 101 {
        return Some("not a plain HTTP request");
    }
    let path = capture.url.split('?').next().unwrap_or("");
    if mask_tokens(path).contains(MASK) {
        return Some("secret in the address");
    }
    if chosen {
        return None;
    }
    if !(200..300).contains(&capture.status) {
        return Some("not successful");
    }
    let kind = header(&capture.response_headers, "content-type").to_ascii_lowercase();
    let asset = [
        "image/",
        "font/",
        "video/",
        "audio/",
        "text/css",
        "text/html",
        "javascript",
    ]
    .iter()
    .any(|asset| kind.contains(asset));
    if method == "OPTIONS" || (method == "GET" && asset) {
        return Some("page or asset, not an API call");
    }
    None
}

fn graphql_operation(body: Option<&[u8]>) -> Option<String> {
    let body: Value = serde_json::from_slice(body?).ok()?;
    let query = body.get("query")?.as_str()?;
    match text(&body, "operationName") {
        "" => query
            .split(['{', '('])
            .next()?
            .split_whitespace()
            .nth(1)
            .map(str::to_string),
        name => Some(name.to_string()),
    }
}

/// Secret values found in a request, by the variable that replaces them.
type Secrets = BTreeMap<String, String>;

fn variable_name(name: &str) -> String {
    let mut out = String::new();
    for word in name
        .split(|c: char| !c.is_ascii_alphanumeric())
        .filter(|word| !word.is_empty())
    {
        if out.is_empty() {
            // Keep camelCase keys as they are.
            let lower = word.chars().all(|c| !c.is_ascii_lowercase());
            let mut letters = word.chars();
            let first = letters.next().unwrap_or('v').to_ascii_lowercase();
            out.push(first);
            out.extend(letters.map(|c| if lower { c.to_ascii_lowercase() } else { c }));
        } else {
            let mut letters = word.chars();
            out.extend(letters.next().map(|c| c.to_ascii_uppercase()));
            out.extend(letters.map(|c| c.to_ascii_lowercase()));
        }
    }
    if out.starts_with(|c: char| c.is_ascii_digit()) || out.is_empty() {
        out.insert_str(0, "secret");
    }
    out
}

fn is_secret(name: &str, value: &str) -> bool {
    !value.is_empty() && (is_secret_name(name) || mask_tokens(value).contains(MASK))
}

fn replace_secret(name: &str, value: &str, secrets: &mut Secrets) -> String {
    let scheme = value.split_once(' ').filter(|(scheme, _)| {
        name.to_ascii_lowercase().ends_with("authorization")
            && scheme.chars().all(|c| c.is_ascii_alphabetic())
    });
    let (prefix, variable, secret) = match scheme {
        Some((scheme, secret)) if scheme.eq_ignore_ascii_case("bearer") => {
            (format!("{scheme} "), "token".to_string(), secret)
        }
        Some((scheme, secret)) => (
            format!("{scheme} "),
            format!("{}Auth", scheme.to_ascii_lowercase()),
            secret,
        ),
        None => (String::new(), variable_name(name), value),
    };
    secrets.insert(variable.clone(), secret.to_string());
    format!("{prefix}{{{{{variable}}}}}")
}

fn replace_json_secrets(value: &mut Value, secrets: &mut Secrets) {
    match value {
        Value::Object(map) => {
            for (key, entry) in map {
                let scalar = match &*entry {
                    Value::String(text) => Some(text.clone()),
                    Value::Number(number) => Some(number.to_string()),
                    _ => None,
                };
                match scalar {
                    Some(text) if is_secret(key, &text) => {
                        *entry = json!(replace_secret(key, &text, secrets));
                    }
                    _ => replace_json_secrets(entry, secrets),
                }
            }
        }
        Value::Array(items) => {
            for item in items {
                replace_json_secrets(item, secrets);
            }
        }
        _ => {}
    }
}

/// A secret some captured response handed out.
struct Issued {
    at: String,
    field: String,
    value: String,
}

fn issued_secrets(store: &Store, captures: &[Exchange]) -> Vec<Issued> {
    fn walk(value: &Value, at: &str, found: &mut Vec<Issued>) {
        match value {
            Value::Object(map) => {
                for (field, entry) in map {
                    match entry {
                        Value::String(value) if is_secret(field, value) => found.push(Issued {
                            at: at.to_string(),
                            field: field.to_ascii_lowercase(),
                            value: value.clone(),
                        }),
                        _ => walk(entry, at, found),
                    }
                }
            }
            Value::Array(items) => items.iter().for_each(|item| walk(item, at, found)),
            _ => {}
        }
    }
    let mut found = Vec::new();
    for capture in captures {
        if header(&capture.response_headers, "content-type").contains("json") {
            let body = load_body(store, &capture.response_body, &capture.response_headers)
                .and_then(|body| serde_json::from_slice::<Value>(&body).ok());
            if let Some(body) = body {
                walk(&body, &capture.started_at, &mut found);
            }
        }
    }
    found
}

/// HTK stores credentials as `<redacted: 24 bytes>`. The length still tells
/// which token, received earlier, was sent.
fn restore(name: &str, value: &str, sent_at: &str, issued: &[Issued]) -> Option<String> {
    let length: usize = value
        .strip_prefix("<redacted: ")?
        .strip_suffix(" bytes>")?
        .parse()
        .ok()?;
    let prefixes: &[&str] = if name.eq_ignore_ascii_case("authorization") {
        &["Bearer ", ""]
    } else {
        &[""]
    };
    prefixes.iter().find_map(|prefix| {
        issued
            .iter()
            .filter(|secret| {
                secret.at.as_str() <= sent_at
                    && secret.value.len() >= MIN_TOKEN
                    && prefix.len() + secret.value.len() == length
            })
            // The newest one, but a refresh token only if nothing else fits.
            .max_by_key(|secret| (!secret.field.contains("refresh"), &secret.at))
            .map(|secret| format!("{prefix}{}", secret.value))
    })
}

fn is_plain_key(key: &str) -> bool {
    !key.is_empty() && key.chars().all(|c| c.is_ascii_alphanumeric() || c == '_')
}

/// Where `wanted` stands in a JSON response, as a JSON path.
fn json_path_of(value: &Value, wanted: &str, path: &str) -> Option<String> {
    match value {
        Value::String(text) if text == wanted => Some(path.to_string()),
        Value::Object(map) => map
            .iter()
            .filter(|(key, _)| is_plain_key(key))
            .find_map(|(key, entry)| json_path_of(entry, wanted, &format!("{path}.{key}"))),
        Value::Array(items) => items
            .iter()
            .enumerate()
            .find_map(|(index, item)| json_path_of(item, wanted, &format!("{path}[{index}]"))),
        _ => None,
    }
}

fn origin(url: &str) -> &str {
    let start = url.find("://").map_or(0, |index| index + 3);
    let end = url[start..]
        .find(['/', '?'])
        .map_or(url.len(), |index| start + index);
    &url[..end]
}

fn add_endpoints(
    document: &mut Value,
    store: &Store,
    captures: &[Exchange],
    endpoints: &[Endpoint],
    arguments: &Value,
) -> Result<Imported, String> {
    let mut result = Imported::default();
    if collections::variable(document, "baseUrl").is_none() {
        let mut counts: BTreeMap<&str, usize> = BTreeMap::new();
        for endpoint in endpoints {
            *counts
                .entry(origin(&endpoint.sample.capture.url))
                .or_default() += 1;
        }
        if let Some((base, _)) = counts.into_iter().max_by_key(|(_, count)| *count) {
            collections::add_variables(document, Some(&json!({ "baseUrl": base })))?;
        }
    }
    let base = collections::variable(document, "baseUrl")
        .unwrap_or("")
        .trim_end_matches('/')
        .to_string();

    let issued = issued_secrets(store, captures);
    // The new requests, to find where tokens come from.
    let mut saved: Vec<(&Endpoint, String)> = Vec::new();
    let mut needed: Secrets = Secrets::new();
    for endpoint in endpoints {
        let Sample { capture, request } = &endpoint.sample;
        let method = &endpoint.key.0;
        if collections::has_endpoint(
            document,
            method,
            &capture.url,
            endpoint.operation.as_deref(),
        ) {
            result.already_saved += 1;
            continue;
        }
        let mut secrets = Secrets::new();
        let (address, query) = split_api_url(&capture.url);
        let url = match address.strip_prefix(&base) {
            Some(rest) if !base.is_empty() && (rest.is_empty() || rest.starts_with('/')) => {
                format!("{{{{baseUrl}}}}{rest}")
            }
            _ => address.clone(),
        };
        let params: serde_json::Map<String, Value> = query
            .into_iter()
            .map(|(key, value)| {
                let value = if is_secret(&key, &value) {
                    replace_secret(&key, &value, &mut secrets)
                } else {
                    value
                };
                (key, json!(value))
            })
            .collect();
        let mut headers = serde_json::Map::new();
        for (name, value) in &capture.request_headers {
            let lower = name.to_ascii_lowercase();
            if AUTOMATIC_HEADERS.contains(&lower.as_str())
                || AUTOMATIC_PREFIXES
                    .iter()
                    .any(|prefix| lower.starts_with(prefix))
            {
                continue;
            }
            if lower == "accept" && value == "*/*" {
                continue;
            }
            let restored = restore(name, value, &capture.started_at, &issued);
            let value = restored.as_ref().unwrap_or(value);
            let value = if is_secret(name, value) {
                replace_secret(name, value, &mut secrets)
            } else {
                value.clone()
            };
            headers.insert(name.clone(), json!(value));
        }
        let name = match &endpoint.operation {
            Some(operation) => operation.clone(),
            None => {
                let path = &address[origin(&address).len()..];
                format!("{method} {}", if path.is_empty() { "/" } else { path })
            }
        };
        let mut request_arguments = json!({
            "method": method,
            "url": url,
            "name": name,
            "folder": text(arguments, "folder"),
            "params": params,
            "tests": tests_for(store, capture),
            "separate_case": true,
        });
        let kind = header(&capture.request_headers, "content-type").to_ascii_lowercase();
        let body = request
            .as_deref()
            .filter(|_| !kind.contains("multipart"))
            .and_then(|body| std::str::from_utf8(body).ok());
        match body {
            Some("") => {}
            Some(body) => {
                if let Ok(mut parsed @ (Value::Object(_) | Value::Array(_))) =
                    serde_json::from_str::<Value>(body)
                {
                    replace_json_secrets(&mut parsed, &mut secrets);
                    request_arguments["json_body"] = parsed;
                } else if kind.contains("urlencoded") {
                    let (_, fields) = split_api_url(&format!("http://form/?{body}"));
                    let fields: Vec<String> = body
                        .split('&')
                        .zip(fields)
                        .map(|(pair, (key, value))| {
                            if is_secret(&key, &value) {
                                let field = pair.split('=').next().unwrap_or(&key);
                                format!("{field}={}", replace_secret(&key, &value, &mut secrets))
                            } else {
                                pair.to_string()
                            }
                        })
                        .collect();
                    request_arguments["text_body"] = json!(fields.join("&"));
                } else if mask_tokens(body).contains(MASK) {
                    result
                        .notes
                        .insert(format!("{name}: the body holds a secret and was left out."));
                } else {
                    request_arguments["text_body"] = json!(body);
                }
            }
            None if capture.request_body_bytes > 0 => {
                result.notes.insert(format!(
                    "{name}: the body is a file, binary or was not fully captured, so it was left \
                     out."
                ));
            }
            None => {}
        }
        request_arguments["headers"] = Value::Object(headers);
        let (id, _) = collections::save_request(document, &request_arguments)?;
        result.added.push(json!({"request_id": id, "name": name}));
        saved.push((endpoint, id));
        needed.extend(secrets);
    }

    // `needed` holds one captured value per variable. Look for the response
    // that handed it out, in any capture of a request that was just added.
    for (variable, secret) in &needed {
        let source = (secret.len() >= MIN_TOKEN)
            .then(|| {
                saved.iter().find_map(|(endpoint, id)| {
                    let same = captures.iter().filter(|capture| {
                        capture.method.eq_ignore_ascii_case(&endpoint.key.0)
                            && collections::endpoint(&capture.url, &Value::Null) == endpoint.key.1
                    });
                    same.filter_map(|capture| {
                        load_body(store, &capture.response_body, &capture.response_headers)
                    })
                    .filter_map(|body| serde_json::from_slice::<Value>(&body).ok())
                    .find_map(|body| json_path_of(&body, secret, "$"))
                    .map(|path| (id, path))
                })
            })
            .flatten();
        if let Some((id, path)) = source {
            let rule = json!({
                "request_id": id,
                "extract": [{"name": variable, "source": "json", "path": path}],
            });
            collections::save_request(document, &rule)?;
        } else if !collections::extracts(document, variable)
            && collections::variable(document, variable)
                .unwrap_or("")
                .is_empty()
        {
            collections::add_variables(document, Some(&json!({ variable.as_str(): "" })))?;
            result.missing.insert(variable.clone());
        }
    }
    Ok(result)
}

/// Checks that should hold every time, not just for the captured data.
fn tests_for(store: &Store, capture: &Exchange) -> Value {
    let mut tests = Vec::new();
    // Redirects are followed when the request is sent.
    if !(300..400).contains(&capture.status) {
        tests.push(json!({
            "type": "status", "operator": "equals", "expected": capture.status,
        }));
    }
    if header(&capture.response_headers, "content-type").contains("json") {
        tests.push(json!({"type": "contentType", "operator": "contains", "expected": "json"}));
    }
    let body = load_body(store, &capture.response_body, &capture.response_headers)
        .and_then(|body| serde_json::from_slice::<Value>(&body).ok());
    if let Some(Value::Object(map)) = body {
        for key in map.keys().filter(|key| is_plain_key(key)).take(5) {
            tests.push(json!({
                "type": "body", "operator": "jsonPathExists", "target": format!("$.{key}"),
            }));
        }
    }
    json!(tests)
}
