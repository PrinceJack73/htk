//! Reading and editing collection documents. Edits touch only the fields they
//! name, so anything the desktop stores that is unknown here survives.

use htk_core::split_api_url;
use rand::Rng;
use serde_json::{json, Map, Value};

pub const MASK: &str = "[redacted]";

pub const METHODS: [&str; 7] = ["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"];

/// Valid operators per test type, matching the desktop editor.
const TEST_OPERATORS: [(&str, &[&str]); 5] = [
    ("status", &["equals", "inRange", "oneOf"]),
    ("duration", &["lessThan", "atMost"]),
    ("header", &["exists", "equals", "contains"]),
    (
        "body",
        &[
            "contains",
            "equalsJson",
            "jsonPathExists",
            "jsonPathEquals",
            "jsonPathContains",
        ],
    ),
    ("contentType", &["contains"]),
];

pub fn new_id(prefix: &str) -> String {
    format!("{prefix}_{:016x}", rand::thread_rng().gen::<u64>())
}

pub fn text<'a>(value: &'a Value, key: &str) -> &'a str {
    value.get(key).and_then(Value::as_str).unwrap_or("")
}

fn rows<'a>(value: &'a Value, key: &str) -> &'a [Value] {
    value
        .get(key)
        .and_then(Value::as_array)
        .map_or(&[], Vec::as_slice)
}

fn row_name(row: &Value) -> &str {
    match text(row, "key") {
        "" => text(row, "name"),
        key => key,
    }
}

fn is_folder(item: &Value) -> bool {
    text(item, "type") == "folder" || item.get("items").is_some_and(Value::is_array)
}

/// Every request with the names of the folders that hold it.
pub fn requests(document: &Value) -> Vec<(String, &Value)> {
    fn walk<'a>(items: &'a [Value], folder: &str, out: &mut Vec<(String, &'a Value)>) {
        for item in items {
            if is_folder(item) {
                let name = text(item, "name");
                let path = if folder.is_empty() {
                    name.to_string()
                } else {
                    format!("{folder}/{name}")
                };
                walk(rows(item, "items"), &path, out);
            } else if item.is_object() {
                out.push((folder.to_string(), item));
            }
        }
    }
    let mut out = Vec::new();
    walk(rows(document, "items"), "", &mut out);
    out
}

fn request_mut<'a>(items: &'a mut Value, id: &str) -> Option<&'a mut Value> {
    for item in items.as_array_mut()? {
        if is_folder(item) {
            if let Some(found) = request_mut(&mut item["items"], id) {
                return Some(found);
            }
        } else if text(item, "id") == id {
            return Some(item);
        }
    }
    None
}

/// The id of the request `wanted` names, by id or by unique name.
pub fn find_request(document: &Value, wanted: &str) -> Result<String, String> {
    let all = requests(document);
    let matches: Vec<&Value> = all
        .iter()
        .map(|(_, request)| *request)
        .filter(|request| text(request, "id") == wanted)
        .collect();
    let matches = if matches.is_empty() {
        all.iter()
            .map(|(_, request)| *request)
            .filter(|request| text(request, "name").eq_ignore_ascii_case(wanted.trim()))
            .collect()
    } else {
        matches
    };
    match matches.as_slice() {
        [request] if !text(request, "id").is_empty() => Ok(text(request, "id").to_string()),
        [_] => Err(format!(
            "Request {wanted:?} has no id yet. Ask the user to open and save the collection in \
             HTK once."
        )),
        [] => Err(format!(
            "No request {wanted:?} in this collection. Use get_collection to see them."
        )),
        several => Err(format!(
            "Several requests match {wanted:?}; use one of these ids: {}",
            ids(several)
        )),
    }
}

fn ids(requests: &[&Value]) -> String {
    requests
        .iter()
        .map(|request| format!("{} ({})", text(request, "id"), text(request, "name")))
        .collect::<Vec<_>>()
        .join(", ")
}

/// Replace a leading `{{variable}}` with its collection value when known.
fn expand_base(url: &str, document: &Value) -> String {
    if let Some((name, rest)) = url
        .strip_prefix("{{")
        .and_then(|rest| rest.split_once("}}"))
    {
        let value = rows(document, "variables")
            .iter()
            .find(|row| row_name(row) == name.trim())
            .map(|row| text(row, "value"))
            .filter(|value| value.contains("://"));
        if let Some(value) = value {
            return format!("{}{rest}", value.trim_end_matches('/'));
        }
    }
    url.to_string()
}

/// `(host, path)` identifying an endpoint. The host is `None` when it depends
/// on a variable. `:id`, `{id}` and `{{id}}` are the same path parameter.
fn route(url: &str, document: &Value) -> (Option<String>, Vec<String>) {
    let url = expand_base(url.trim(), document);
    let url = url.split(['?', '#']).next().unwrap_or("");
    let (host, path) = if let Some((_, rest)) = url.split_once("://") {
        let (host, path) = rest.split_once('/').unwrap_or((rest, ""));
        let host = (!host.contains("{{")).then(|| host.to_ascii_lowercase());
        (host, path)
    } else if let Some((_, path)) = url.strip_prefix("{{").and_then(|u| u.split_once("}}")) {
        (None, path)
    } else {
        (None, url)
    };
    let segments = path
        .split('/')
        .filter(|segment| !segment.is_empty())
        .map(|segment| {
            if segment.starts_with(':') || (segment.starts_with('{') && segment.ends_with('}')) {
                "{}".to_string()
            } else {
                segment.to_string()
            }
        })
        .collect();
    (host, segments)
}

fn is_id(segment: &str) -> bool {
    let hex = segment.chars().all(|c| c.is_ascii_hexdigit() || c == '-');
    segment.chars().all(|c| c.is_ascii_digit()) || (hex && segment.len() >= 16)
}

/// Like [`route`], but `/users/42` and `/users/:id` are one endpoint.
pub fn endpoint(url: &str, document: &Value) -> (Option<String>, Vec<String>) {
    let (host, path) = route(url, document);
    let path = path
        .into_iter()
        .map(|part| if is_id(&part) { "{}".into() } else { part })
        .collect();
    (host, path)
}

/// Whether a request for this endpoint is saved. A `name` (GraphQL sends every
/// operation to one URL) must match as well.
pub fn has_endpoint(document: &Value, method: &str, url: &str, name: Option<&str>) -> bool {
    let (host, path) = endpoint(url, document);
    requests(document).iter().any(|(_, request)| {
        let (saved_host, saved_path) = endpoint(text(request, "url"), document);
        text(request, "method").eq_ignore_ascii_case(method)
            && saved_path == path
            && (host.is_none() || saved_host.is_none() || host == saved_host)
            && name.is_none_or(|name| text(request, "name").eq_ignore_ascii_case(name))
    })
}

pub fn variable<'a>(document: &'a Value, name: &str) -> Option<&'a str> {
    rows(document, "variables")
        .iter()
        .find(|row| row_name(row) == name)
        .map(|row| text(row, "value"))
}

pub fn extracts(document: &Value, name: &str) -> bool {
    requests(document).iter().any(|(_, request)| {
        rows(request, "extract")
            .iter()
            .any(|rule| text(rule, "name") == name)
    })
}

/// The saved request for the same endpoint, if there is exactly one.
fn matching_request(
    document: &Value,
    method: &str,
    url: &str,
    name: Option<&str>,
) -> Result<Option<String>, String> {
    let (host, path) = route(url, document);
    let all = requests(document);
    let mut matches: Vec<&Value> = all
        .iter()
        .map(|(_, request)| *request)
        .filter(|request| {
            let saved = match text(request, "method") {
                "" => "GET",
                saved => saved,
            };
            let (saved_host, saved_path) = route(text(request, "url"), document);
            saved.eq_ignore_ascii_case(method)
                && saved_path == path
                && (host.is_none() || saved_host.is_none() || host == saved_host)
        })
        .collect();
    if let (true, Some(name)) = (matches.len() > 1, name) {
        let named = |request: &&Value| text(request, "name").eq_ignore_ascii_case(name);
        if matches.iter().any(|request| named(request)) {
            matches.retain(named);
        }
    }
    match matches.as_slice() {
        [] => Ok(None),
        [request] if !text(request, "id").is_empty() => Ok(Some(text(request, "id").to_string())),
        several => Err(format!(
            "This endpoint is already saved more than once. Pass request_id to choose which to \
             update, or separate_case: true to add another: {}",
            ids(several)
        )),
    }
}

/// Create or update one request. Returns `(id, created)`.
pub fn save_request(document: &mut Value, arguments: &Value) -> Result<(String, bool), String> {
    let method = match text(arguments, "method").trim() {
        "" => None,
        method => {
            let method = method.to_ascii_uppercase();
            if !METHODS.contains(&method.as_str()) {
                return Err(format!("method must be one of {}", METHODS.join(", ")));
            }
            Some(method)
        }
    };
    let name = Some(text(arguments, "name").trim()).filter(|name| !name.is_empty());
    let url = match text(arguments, "url").trim() {
        "" => None,
        url => Some(full_url(url, document)?),
    };

    let existing = match text(arguments, "request_id") {
        "" => {
            let (Some(method), Some(url)) = (&method, &url) else {
                return Err("method and url are required (or pass request_id to update)".into());
            };
            if arguments.get("separate_case") == Some(&json!(true)) {
                None
            } else {
                matching_request(document, method, url, name)?
            }
        }
        id => Some(find_request(document, id)?),
    };

    let created = existing.is_none();
    let mut request = match &existing {
        Some(id) => request_mut(&mut document["items"], id)
            .ok_or("the request disappeared")?
            .clone(),
        None => json!({
            "type": "request",
            "id": new_id("req"),
            "name": "",
            "headers": [],
            "params": [],
            "body": {"mode": "none"},
            "auth": {"type": "inherit"},
            "tests": [],
            "extract": [],
        }),
    };
    if let Some(method) = method {
        request["method"] = json!(method);
    }
    if let Some(url) = url {
        let (base, query) = split_api_url(&url);
        if !query.is_empty() || created {
            request["params"] = query
                .iter()
                .map(|(key, value)| new_row(key, value))
                .collect();
        }
        request["url"] = json!(base);
    }
    if let Some(name) = name {
        request["name"] = json!(name);
    } else if created {
        let label = format!(
            "{} /{}",
            text(&request, "method"),
            route(text(&request, "url"), document).1.join("/")
        );
        request["name"] = json!(label);
    }
    merge_rows(&mut request, "headers", arguments.get("headers"), true)?;
    merge_rows(&mut request, "params", arguments.get("params"), false)?;
    set_body(&mut request, arguments)?;
    merge_tests(&mut request, arguments)?;
    merge_extract(&mut request, arguments.get("extract"))?;

    let id = text(&request, "id").to_string();
    match existing {
        Some(id) => {
            *request_mut(&mut document["items"], &id).ok_or("the request disappeared")? = request;
        }
        None => folder_items(document, text(arguments, "folder"))?.push(request),
    }
    Ok((id, created))
}

fn full_url(url: &str, document: &Value) -> Result<String, String> {
    if url.contains(MASK) {
        return Err(masked("url"));
    }
    let lower = url.to_ascii_lowercase();
    if lower.starts_with("http://") || lower.starts_with("https://") || url.starts_with("{{") {
        return Ok(url.to_string());
    }
    if url.starts_with('/') {
        let has_base = rows(document, "variables")
            .iter()
            .any(|row| row_name(row) == "baseUrl");
        if has_base {
            return Ok(format!("{{{{baseUrl}}}}{url}"));
        }
        return Err(
            "This collection has no baseUrl variable. Pass a full URL, or call create_collection \
             with the same name and variables {\"baseUrl\": \"http://localhost:3000\"} to add it."
                .into(),
        );
    }
    Err("url must start with http://, https://, {{variable}} or /".into())
}

fn masked(field: &str) -> String {
    format!(
        "{field} contains {MASK}, which HTK shows in place of a secret. Leave {field} out to keep \
         the saved value, or use a {{{{variable}}}}."
    )
}

fn new_row(key: &str, value: &str) -> Value {
    json!({"id": new_id("kv"), "key": key, "value": value, "enabled": true})
}

fn scalar(value: &Value) -> Result<String, String> {
    match value {
        Value::String(text) => Ok(text.clone()),
        Value::Number(_) | Value::Bool(_) => Ok(value.to_string()),
        _ => Err("values must be text, numbers or true/false (null removes one)".into()),
    }
}

/// Merge `{name: value}` into a stored row list; `null` removes a row.
fn merge_rows(
    owner: &mut Value,
    field: &str,
    changes: Option<&Value>,
    ignore_case: bool,
) -> Result<(), String> {
    let Some(changes) = changes else {
        return Ok(());
    };
    let changes = changes
        .as_object()
        .ok_or_else(|| format!("{field} must be an object of name: value"))?;
    if !owner[field].is_array() {
        owner[field] = json!([]);
    }
    let rows = owner[field].as_array_mut().expect("just made an array");
    for (name, value) in changes {
        let same = |row: &Value| {
            row_name(row) == name || (ignore_case && row_name(row).eq_ignore_ascii_case(name))
        };
        if value.is_null() {
            rows.retain(|row| !same(row));
            continue;
        }
        let value = scalar(value)?;
        match rows.iter_mut().find(|row| same(row)) {
            // The AI is echoing back a value HTK masked: keep the real one.
            Some(_) if value.contains(MASK) => {}
            Some(row) => {
                row["value"] = json!(value);
                row["enabled"] = json!(true);
            }
            None if value.contains(MASK) => return Err(masked(field)),
            None => rows.push(new_row(name, &value)),
        }
    }
    Ok(())
}

fn set_body(request: &mut Value, arguments: &Value) -> Result<(), String> {
    let body = match (arguments.get("json_body"), arguments.get("text_body")) {
        (None, None) => return Ok(()),
        (Some(_), Some(_)) => return Err("pass json_body or text_body, not both".into()),
        (Some(Value::Null), _) | (_, Some(Value::Null)) => json!({"mode": "none"}),
        (Some(value), _) => {
            // Some AI tools send nested JSON as a string.
            let parsed = value
                .as_str()
                .and_then(|text| serde_json::from_str::<Value>(text).ok())
                .filter(|value| value.is_object() || value.is_array());
            let pretty = serde_json::to_string_pretty(parsed.as_ref().unwrap_or(value))
                .map_err(|error| error.to_string())?;
            json!({"mode": "json", "text": pretty})
        }
        (_, Some(value)) => json!({"mode": "raw", "raw_type": "text", "text": scalar(value)?}),
    };
    if text(&body, "text").contains(MASK) {
        return Err(masked("the body"));
    }
    request["body"] = body;
    Ok(())
}

fn merge_tests(request: &mut Value, arguments: &Value) -> Result<(), String> {
    if arguments.get("replace_tests") == Some(&json!(true)) || !request["tests"].is_array() {
        request["tests"] = json!([]);
    }
    let Some(tests) = arguments.get("tests") else {
        return Ok(());
    };
    let tests = tests.as_array().ok_or("tests must be a list")?;
    let saved = request["tests"].as_array_mut().expect("just checked");
    for test in tests {
        let kind = text(test, "type");
        let operator = text(test, "operator");
        let Some((_, operators)) = TEST_OPERATORS.iter().find(|(name, _)| *name == kind) else {
            return Err(format!(
                "Unknown test type {kind:?}; use one of {}",
                TEST_OPERATORS.map(|(name, _)| name).join(", ")
            ));
        };
        if !operators.contains(&operator) {
            return Err(format!(
                "Operator {operator:?} does not work with {kind} tests; use one of {}",
                operators.join(", ")
            ));
        }
        let target = text(test, "target").trim();
        if target.is_empty() && (kind == "header" || operator.starts_with("jsonPath")) {
            return Err(format!(
                "{kind} test with {operator} needs a target ({})",
                if kind == "header" {
                    "the header name"
                } else {
                    "a JSON path such as $.data.id"
                }
            ));
        }
        let expected = match test.get("expected") {
            None | Some(Value::Null) => String::new(),
            Some(Value::String(text)) => text.clone(),
            Some(other) => other.to_string(),
        };
        if expected.is_empty() && !operator.ends_with("xists") {
            return Err(format!(
                "{kind} test with {operator} needs an expected value"
            ));
        }
        let name = match text(test, "name").trim() {
            "" => format!("{kind} {target} {operator} {expected}")
                .split_whitespace()
                .collect::<Vec<_>>()
                .join(" "),
            name => name.to_string(),
        };
        let position = saved.iter().position(|row| text(row, "name") == name);
        let id = match position {
            Some(index) => saved[index]["id"].clone(),
            None => json!(new_id("test")),
        };
        let row = json!({
            "id": id, "name": name, "type": kind, "target": target,
            "operator": operator, "expected": expected, "enabled": true,
        });
        match position {
            Some(index) => saved[index] = row,
            None => saved.push(row),
        }
    }
    Ok(())
}

fn merge_extract(request: &mut Value, extract: Option<&Value>) -> Result<(), String> {
    let Some(extract) = extract else {
        return Ok(());
    };
    if !request["extract"].is_array() {
        request["extract"] = json!([]);
    }
    let saved = request["extract"].as_array_mut().expect("just checked");
    for rule in extract.as_array().ok_or("extract must be a list")? {
        let (name, path) = (text(rule, "name").trim(), text(rule, "path").trim());
        let source = match text(rule, "source") {
            "" => "json",
            source => source,
        };
        if name.is_empty() || !["json", "header", "status"].contains(&source) {
            return Err("extract needs a name and a source of json, header or status".into());
        }
        if path.is_empty() && source != "status" {
            return Err(format!("extract {name:?} needs a path"));
        }
        let row = json!({
            "id": new_id("extract"), "name": name, "source": source, "path": path,
        });
        match saved.iter_mut().find(|row| text(row, "name") == name) {
            Some(existing) => *existing = row,
            None => saved.push(row),
        }
    }
    Ok(())
}

/// The item list of `path` (`Users/Admin`), creating missing folders.
fn folder_items<'a>(document: &'a mut Value, path: &str) -> Result<&'a mut Vec<Value>, String> {
    if !document["items"].is_array() {
        document["items"] = json!([]);
    }
    let mut items = document["items"].as_array_mut().expect("just checked");
    for name in path
        .split('/')
        .map(str::trim)
        .filter(|name| !name.is_empty())
    {
        let index = items
            .iter()
            .position(|item| is_folder(item) && text(item, "name").eq_ignore_ascii_case(name));
        let index = index.unwrap_or_else(|| {
            items.push(json!({
                "type": "folder", "id": new_id("fld"), "name": name, "items": [],
            }));
            items.len() - 1
        });
        items = items[index]["items"]
            .as_array_mut()
            .ok_or("the folder is not readable")?;
    }
    Ok(items)
}

/// Add variables that are missing; existing values are the user's.
pub fn add_variables(
    document: &mut Value,
    variables: Option<&Value>,
) -> Result<Vec<String>, String> {
    let Some(variables) = variables else {
        return Ok(Vec::new());
    };
    let variables = variables
        .as_object()
        .ok_or("variables must be an object of name: value")?;
    let missing: Map<String, Value> = variables
        .iter()
        .filter(|(name, value)| {
            !value.is_null()
                && !rows(document, "variables")
                    .iter()
                    .any(|row| row_name(row) == name.as_str())
        })
        .map(|(name, value)| (name.clone(), value.clone()))
        .collect();
    let added = missing.keys().cloned().collect();
    merge_rows(document, "variables", Some(&Value::Object(missing)), false)?;
    Ok(added)
}

/// The variable list of a collection or an environment.
pub fn variable_rows(document: &Value) -> &[Value] {
    match rows(document, "variables") {
        [] => rows(document, "values"),
        variables => variables,
    }
}

pub fn variable_names(document: &Value) -> Vec<&str> {
    variable_rows(document).iter().map(row_name).collect()
}

/// Change or add variables, and tell which were which. Secrets live in the
/// desktop's secret storage, which only the desktop can write.
pub fn set_variables(document: &mut Value, variables: &Value) -> Result<Value, String> {
    let variables = variables
        .as_object()
        .filter(|variables| !variables.is_empty())
        .ok_or("variables must be an object of name: value")?;
    let (mut added, mut updated) = (Vec::new(), Vec::new());
    for (name, value) in variables {
        if name.trim().is_empty() || name.trim() != name || name.contains(['{', '}']) {
            return Err(format!("{name:?} is not a variable name"));
        }
        if value.is_null() {
            return Err(format!(
                "{name} is null. Variables cannot be removed here; pass \"\" to empty one."
            ));
        }
        if scalar(value)?.contains(MASK) {
            return Err(masked(name));
        }
        let saved = variable_rows(document)
            .iter()
            .find(|row| row_name(row) == name);
        if saved.is_some_and(|row| {
            row.get("secret") == Some(&json!(true))
                || text(row, "type").eq_ignore_ascii_case("secret")
        }) {
            return Err(format!(
                "{name} is a secret, so only the user can change it, in the HTK desktop app. \
                 Nothing was changed."
            ));
        }
        if saved.is_some() {
            updated.push(name.clone());
        } else {
            added.push(name.clone());
        }
    }
    let field = if rows(document, "variables").is_empty() && !rows(document, "values").is_empty() {
        "values"
    } else {
        "variables"
    };
    merge_rows(
        document,
        field,
        Some(&Value::Object(variables.clone())),
        false,
    )?;
    for row in document[field].as_array_mut().into_iter().flatten() {
        if variables.contains_key(row_name(row)) {
            if let Some(row) = row.as_object_mut() {
                row.remove("disabled");
            }
        }
    }
    Ok(json!({"added": added, "updated": updated}))
}

/// `value` as the AI may see it: secrets masked, `{{variables}}` kept.
pub fn shown(name: &str, value: &str) -> Value {
    let mut literal = String::new();
    let mut rest = value;
    while let Some((before, after)) = rest.split_once("{{") {
        literal.push_str(before);
        rest = after.split_once("}}").map_or("", |(_, after)| after);
    }
    literal.push_str(rest);
    let literal = literal.trim();
    let harmless = literal.is_empty()
        || ["bearer", "basic", "token"].contains(&literal.to_ascii_lowercase().as_str());
    if super::tools::is_secret_name(name) && !harmless {
        json!(MASK)
    } else {
        json!(super::tools::mask_tokens(value))
    }
}

fn shown_rows(owner: &Value, field: &str) -> Value {
    let rows = rows(owner, field).iter().filter(|row| {
        row.get("enabled") != Some(&json!(false)) && row.get("disabled") != Some(&json!(true))
    });
    Value::Object(
        rows.map(|row| {
            let name = row_name(row);
            let value = if row.get("secret") == Some(&json!(true)) {
                json!(MASK)
            } else {
                shown(name, text(row, "value"))
            };
            (name.to_string(), value)
        })
        .collect(),
    )
}

pub fn outline(document: &Value) -> Value {
    let requests: Vec<Value> = requests(document)
        .into_iter()
        .map(|(folder, request)| {
            json!({
                "id": text(request, "id"),
                "name": text(request, "name"),
                "folder": folder,
                "method": text(request, "method"),
                "url": super::tools::shown_url(text(request, "url")),
                "tests": rows(request, "tests").len(),
            })
        })
        .collect();
    json!({"variables": shown_rows(document, "variables"), "requests": requests})
}

pub fn details(document: &Value, id: &str) -> Value {
    let Some((folder, request)) = requests(document)
        .into_iter()
        .find(|(_, request)| text(request, "id") == id)
    else {
        return Value::Null;
    };
    let body = &request["body"];
    let scripts = &request["scripts"];
    json!({
        "id": id,
        "name": text(request, "name"),
        "folder": folder,
        "method": text(request, "method"),
        "url": super::tools::shown_url(text(request, "url")),
        "headers": shown_rows(request, "headers"),
        "params": shown_rows(request, "params"),
        "body_type": match text(body, "mode") { "" => "none", mode => mode },
        "body": super::tools::mask_body(text(body, "text")),
        "auth": match text(&request["auth"], "type") { "" => "none", kind => kind },
        "tests": rows(request, "tests"),
        "extract": rows(request, "extract"),
        "has_scripts": !text(scripts, "preRequest").trim().is_empty()
            || !text(scripts, "postResponse").trim().is_empty(),
    })
}
