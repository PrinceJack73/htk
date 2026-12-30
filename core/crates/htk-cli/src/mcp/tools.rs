//! The tools an AI client can call.

use std::{path::PathBuf, sync::Arc};

use htk_core::{
    is_sensitive_name, run_collection_requests, ApiClient, ApiStore, ApiStoreError,
    CollectionDocument, CookieJar, RequestReport, RunOptions, RunResponse, UpstreamPool,
};
use serde_json::{json, Value};

use super::{
    access::{Access, OFF_MESSAGE, TRAFFIC_OFF_MESSAGE},
    collections::{self, text, MASK},
    environments,
};
use crate::SecretsArg;

/// Longest response body returned by `send_request` and per request in a run.
const SEND_BODY_CHARS: usize = 20_000;
const RUN_BODY_CHARS: usize = 2_000;
const MAX_REQUEST_TIMEOUT_MS: u64 = 60_000;

pub type ToolResult = Result<Value, String>;

pub struct Tools {
    pub(super) root: PathBuf,
    pub(super) store: ApiStore,
    pool: Arc<UpstreamPool>,
    /// Kept apart from the user's own cookies, so the AI is never signed in
    /// as them.
    cookies: Arc<CookieJar>,
    /// Two calls at once must not both create "the" missing collection.
    creating: tokio::sync::Mutex<()>,
}

pub fn definitions() -> Value {
    let collection = json!({"type": "string", "description": "Collection id or name."});
    let environment = json!({"type": "string", "description": "Environment id or name from list_environments. Leave out to use only the collection's variables."});
    let read = json!({"readOnlyHint": true, "openWorldHint": false});
    let write = json!({"readOnlyHint": false, "destructiveHint": false, "idempotentHint": true, "openWorldHint": false});
    let send = json!({"readOnlyHint": false, "destructiveHint": true, "openWorldHint": true});
    let method = json!({"type": "string", "enum": collections::METHODS});
    let status = json!({"type": "string", "enum": ["2xx", "3xx", "4xx", "5xx"]});
    let values = json!({"type": ["string", "number", "boolean", "null"]});
    json!([
        {
            "name": "list_collections",
            "title": "List API collections",
            "description": "List the user's saved API collections.",
            "inputSchema": {"type": "object", "additionalProperties": false},
            "annotations": read,
        },
        {
            "name": "get_collection",
            "title": "Read an API collection",
            "description": "Show a collection's variables and requests. Pass request to see one request in full, with its headers, body and tests. Secrets are shown as [redacted].",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "collection": collection,
                    "request": {"type": "string", "description": "Request id or name."},
                },
                "required": ["collection"],
                "additionalProperties": false,
            },
            "annotations": read,
        },
        {
            "name": "list_environments",
            "title": "List environments",
            "description": "List the user's environments and the names of their variables. Values are not shown.",
            "inputSchema": {"type": "object", "additionalProperties": false},
            "annotations": read,
        },
        {
            "name": "create_environment",
            "title": "Create an environment",
            "description": "Create an environment, such as Staging, with its variables. Environment variables win over collection variables of the same name.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "name": {"type": "string"},
                    "variables": {"type": "object", "additionalProperties": values, "description": "For example {\"baseUrl\": \"http://192.168.1.20:3000\"}. Do not put secrets here."},
                },
                "required": ["name"],
                "additionalProperties": false,
            },
            "annotations": write,
        },
        {
            "name": "set_variables",
            "title": "Change or add variables",
            "description": "Change the value of variables in an environment or a collection, and add the ones that are missing. Other variables stay as they are. Pass either environment or collection. Variables the user marked as secret cannot be changed.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "environment": {"type": "string", "description": "Environment id or name from list_environments."},
                    "collection": collection,
                    "variables": {"type": "object", "additionalProperties": {"type": ["string", "number", "boolean"]}, "description": "New values by name, for example {\"baseUrl\": \"http://192.168.1.20:3000\"}. Do not put secrets here."},
                },
                "required": ["variables"],
                "additionalProperties": false,
            },
            "annotations": write,
        },
        {
            "name": "create_collection",
            "title": "Create an API collection",
            "description": "Create a collection. If one with this name exists it is reused, and only missing variables are added. Set a baseUrl variable so requests can use paths such as /users.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "name": {"type": "string"},
                    "variables": {"type": "object", "additionalProperties": values, "description": "For example {\"baseUrl\": \"http://localhost:3000\"}. Do not put secrets here."},
                },
                "required": ["name"],
                "additionalProperties": false,
            },
            "annotations": write,
        },
        {
            "name": "save_request",
            "title": "Add or update an API request",
            "description": "Save an endpoint in a collection. If the same method and path is already saved, that request is updated and only the fields you pass change; otherwise it is added. To save a second case for the same endpoint (such as a wrong password), pass separate_case: true and a different name.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "collection": collection,
                    "method": method,
                    "url": {"type": "string", "description": "A path such as /users/{{userId}} (uses the baseUrl variable), or a full URL."},
                    "name": {"type": "string"},
                    "folder": {"type": "string", "description": "Folder for a new request, such as Users or Users/Admin. Created if missing."},
                    "headers": {"type": "object", "additionalProperties": values, "description": "Merged by name; null removes one. For sign-in use a variable: {\"Authorization\": \"Bearer {{token}}\"}."},
                    "params": {"type": "object", "additionalProperties": values, "description": "Query parameters, merged by name; null removes one."},
                    "json_body": {"description": "JSON request body. null removes the body."},
                    "text_body": {"type": ["string", "null"], "description": "Any other body. Set the Content-Type header too."},
                    "tests": {
                        "type": "array",
                        "description": "Checks on the response, merged by name.",
                        "items": {
                            "type": "object",
                            "properties": {
                                "name": {"type": "string"},
                                "type": {"type": "string", "enum": ["status", "duration", "header", "body", "contentType"]},
                                "operator": {"type": "string", "enum": ["equals", "inRange", "oneOf", "lessThan", "atMost", "exists", "contains", "equalsJson", "jsonPathExists", "jsonPathEquals", "jsonPathContains"], "description": "status: equals, inRange (200-299 or 2xx), oneOf (200,201). duration in ms: lessThan, atMost. header: exists, equals, contains. body: contains, equalsJson, jsonPathExists, jsonPathEquals, jsonPathContains. contentType: contains."},
                                "target": {"type": "string", "description": "Header name, or JSON path such as $.data.id."},
                                "expected": {"description": "Expected value."},
                            },
                            "required": ["type", "operator"],
                        },
                    },
                    "replace_tests": {"type": "boolean", "description": "Remove the saved tests first."},
                    "extract": {
                        "type": "array",
                        "description": "Save response values as variables for later requests in the same run, such as a token from login.",
                        "items": {
                            "type": "object",
                            "properties": {
                                "name": {"type": "string"},
                                "source": {"type": "string", "enum": ["json", "header", "status"]},
                                "path": {"type": "string", "description": "JSON path or header name."},
                            },
                            "required": ["name"],
                        },
                    },
                    "request_id": {"type": "string", "description": "Update this request instead of matching by method and path."},
                    "separate_case": {"type": "boolean"},
                },
                "required": ["collection"],
                "additionalProperties": false,
            },
            "annotations": write,
        },
        {
            "name": "send_request",
            "title": "Send one saved request",
            "description": "Send one saved request for real, check its tests and return the response. Only this computer, IPv4 addresses, private IPv6 addresses and host names the user approved can be reached. If it needs a value extracted by another request (such as a login token), use run_collection with both.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "collection": collection,
                    "request": {"type": "string", "description": "Request id or name."},
                    "environment": environment,
                },
                "required": ["collection", "request"],
                "additionalProperties": false,
            },
            "annotations": send,
        },
        {
            "name": "run_collection",
            "title": "Run a collection's tests",
            "description": "Send a collection's requests for real, in saved order, and report which tests pass. Only this computer, IPv4 addresses, private IPv6 addresses and host names the user approved can be reached. Responses are included for failed requests.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "collection": collection,
                    "requests": {"type": "array", "items": {"type": "string"}, "description": "Only these requests (ids or names). Leave out to run all."},
                    "environment": environment,
                    "stop_on_failure": {"type": "boolean"},
                },
                "required": ["collection"],
                "additionalProperties": false,
            },
            "annotations": send,
        },
        {
            "name": "search_traffic",
            "title": "Search captured traffic",
            "description": "List requests HTK captured from the user's apps, browser or phone, newest first. Covers only hosts the user shares. Use it to see what an app really sent, for example why a call failed.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "host": {"type": "string", "description": "Only this host."},
                    "url_contains": {"type": "string", "description": "Part of the address, such as /login."},
                    "method": method,
                    "status": status,
                    "limit": {"type": "integer", "minimum": 1, "maximum": 100},
                    "offset": {"type": "integer", "minimum": 0},
                },
                "additionalProperties": false,
            },
            "annotations": read,
        },
        {
            "name": "get_traffic",
            "title": "Read one captured request",
            "description": "Show a captured request and its response in full. Secrets are shown as [redacted].",
            "inputSchema": {
                "type": "object",
                "properties": {"id": {"type": "string", "description": "Id from search_traffic."}},
                "required": ["id"],
                "additionalProperties": false,
            },
            "annotations": read,
        },
        {
            "name": "import_traffic",
            "title": "Save captured traffic as requests",
            "description": "Add captured requests to a collection, one per endpoint, with tests based on the captured response. Endpoints that are already saved are left alone. Secrets become {{variables}}; a token returned by a captured login is extracted automatically. Pass ids, or a host and/or url_contains to import every successful API call that matches.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "collection": collection,
                    "ids": {"type": "array", "items": {"type": "string"}},
                    "host": {"type": "string"},
                    "url_contains": {"type": "string"},
                    "method": method,
                    "folder": {"type": "string", "description": "Folder for the new requests."},
                },
                "required": ["collection"],
                "additionalProperties": false,
            },
            "annotations": write,
        },
    ])
}

pub fn invalid(message: String) -> ApiStoreError {
    ApiStoreError::InvalidArgument(message)
}

impl Tools {
    pub fn open(root: PathBuf) -> anyhow::Result<Self> {
        Ok(Self {
            store: ApiStore::open(&root)?,
            pool: Arc::new(UpstreamPool::default()),
            cookies: Arc::new(CookieJar::open(root.join("mcp-cookies.json"))),
            creating: tokio::sync::Mutex::new(()),
            root,
        })
    }

    /// `None` when there is no such tool.
    pub async fn call(&self, name: &str, arguments: &Value) -> Option<ToolResult> {
        let definitions = definitions();
        let definition = definitions
            .as_array()?
            .iter()
            .find(|tool| tool["name"] == name)?;
        let access = Access::load(&self.root);
        if !access.enabled {
            return Some(Err(OFF_MESSAGE.to_string()));
        }
        // A misspelled field must not be dropped silently.
        let known = definition["inputSchema"]["properties"].as_object();
        let unknown = arguments
            .as_object()?
            .keys()
            .find(|key| !known.is_some_and(|known| known.contains_key(*key)));
        if let Some(key) = unknown {
            return Some(Err(format!("{name} has no argument {key:?}")));
        }
        Some(match name {
            "list_collections" => self.list_collections(),
            "get_collection" => self.get_collection(arguments),
            "list_environments" => self.list_environments(),
            "create_environment" => self.create_environment(arguments),
            "set_variables" => self.set_variables(arguments),
            "create_collection" => self.create_collection(arguments).await,
            "save_request" => self.save_request(arguments),
            "search_traffic" | "get_traffic" | "import_traffic" if !access.traffic => {
                Err(TRAFFIC_OFF_MESSAGE.to_string())
            }
            "search_traffic" => self.search_traffic(arguments, &access),
            "get_traffic" => self.get_traffic(arguments, &access),
            "import_traffic" => self.import_traffic(arguments, &access),
            "send_request" => self.run(arguments, access, true).await,
            "run_collection" => self.run(arguments, access, false).await,
            _ => return None,
        })
    }

    fn stored(&self) -> Result<Vec<CollectionDocument>, String> {
        self.store
            .list_collections()
            .map_err(|error| error.to_string())
    }

    pub(super) fn collection(
        &self,
        arguments: &Value,
    ) -> Result<(CollectionDocument, Value), String> {
        let wanted = text(arguments, "collection").trim();
        if wanted.is_empty() {
            return Err("collection is required".into());
        }
        let stored = self.stored()?;
        let by_id = stored.iter().find(|collection| collection.id == wanted);
        let found = match by_id {
            Some(collection) => collection,
            None => {
                let named: Vec<_> = stored
                    .iter()
                    .filter(|collection| collection.name.trim().eq_ignore_ascii_case(wanted))
                    .collect();
                match named.as_slice() {
                    [collection] => *collection,
                    [] => {
                        return Err(format!(
                            "No collection {wanted:?}. Use list_collections, or create_collection \
                             to make it."
                        ))
                    }
                    several => {
                        return Err(format!(
                            "Several collections are named {wanted:?}; use an id: {}",
                            several
                                .iter()
                                .map(|collection| collection.id.as_str())
                                .collect::<Vec<_>>()
                                .join(", ")
                        ))
                    }
                }
            }
        };
        let document = serde_json::from_str(&found.document).map_err(|error| error.to_string())?;
        Ok((found.clone(), document))
    }

    fn list_collections(&self) -> ToolResult {
        let collections: Vec<Value> = self
            .stored()?
            .iter()
            .map(|collection| {
                let document: Value =
                    serde_json::from_str(&collection.document).unwrap_or_default();
                json!({
                    "id": collection.id,
                    "name": collection.name,
                    "requests": collections::requests(&document).len(),
                })
            })
            .collect();
        Ok(json!({ "collections": collections }))
    }

    fn get_collection(&self, arguments: &Value) -> ToolResult {
        let (collection, document) = self.collection(arguments)?;
        let request = text(arguments, "request");
        if !request.is_empty() {
            let id = collections::find_request(&document, request)?;
            return Ok(collections::details(&document, &id));
        }
        let mut outline = collections::outline(&document);
        outline["id"] = json!(collection.id);
        outline["name"] = json!(collection.name);
        Ok(outline)
    }

    fn list_environments(&self) -> ToolResult {
        let environments: Vec<Value> = environments::load(&self.root)?
            .iter()
            .map(|environment| {
                json!({
                    "id": environment.id,
                    "name": environment.name,
                    "variables": collections::variable_names(&environment.document),
                })
            })
            .collect();
        Ok(json!({ "environments": environments }))
    }

    fn create_environment(&self, arguments: &Value) -> ToolResult {
        let name = text(arguments, "name").trim();
        if name.is_empty() {
            return Err("name is required".into());
        }
        environments::create(&self.root, name, arguments.get("variables"))
    }

    fn set_variables(&self, arguments: &Value) -> ToolResult {
        let variables = arguments.get("variables").ok_or("variables is required")?;
        let environment = text(arguments, "environment").trim();
        let in_collection = !text(arguments, "collection").trim().is_empty();
        if in_collection != environment.is_empty() {
            return Err("pass either environment or collection".into());
        }
        if !in_collection {
            return environments::set_variables(&self.root, environment, variables);
        }
        let (collection, _) = self.collection(arguments)?;
        let (_, mut result) = self
            .store
            .update_collection(&collection.id, |document| {
                collections::set_variables(document, variables).map_err(invalid)
            })
            .map_err(|error| error.to_string())?;
        result["collection"] = json!(collection.name);
        result["id"] = json!(collection.id);
        Ok(result)
    }

    async fn create_collection(&self, arguments: &Value) -> ToolResult {
        let name = text(arguments, "name").trim();
        if name.is_empty() {
            return Err("name is required".into());
        }
        let _creating = self.creating.lock().await;
        let variables = arguments.get("variables");
        let existing = self
            .stored()?
            .into_iter()
            .find(|collection| collection.name.trim().eq_ignore_ascii_case(name));
        if let Some(existing) = existing {
            let mut preview =
                serde_json::from_str(&existing.document).map_err(|error| error.to_string())?;
            let mut added = collections::add_variables(&mut preview, variables)?;
            if !added.is_empty() {
                added = self
                    .store
                    .update_collection(&existing.id, |document| {
                        collections::add_variables(document, variables).map_err(invalid)
                    })
                    .map_err(|error| error.to_string())?
                    .1;
            }
            return Ok(json!({
                "action": "already existed",
                "id": existing.id,
                "name": existing.name,
                "variables_added": added,
            }));
        }
        let mut document = json!({
            "version": 3,
            "id": collections::new_id("col"),
            "name": name,
            "variables": [],
            "auth": {"type": "none"},
            "items": [],
        });
        let added = collections::add_variables(&mut document, variables)?;
        let saved = self
            .store
            .save_collection(CollectionDocument {
                id: String::new(),
                name: name.to_string(),
                document: document.to_string(),
                updated_at_unix_ms: 0,
            })
            .map_err(|error| error.to_string())?;
        Ok(json!({
            "action": "created", "id": saved.id, "name": saved.name, "variables_added": added,
        }))
    }

    fn save_request(&self, arguments: &Value) -> ToolResult {
        let (collection, _) = self.collection(arguments)?;
        let (_, (request, id, created)) = self
            .store
            .update_collection(&collection.id, |document| {
                let (id, created) =
                    collections::save_request(document, arguments).map_err(invalid)?;
                Ok((collections::details(document, &id), id, created))
            })
            .map_err(|error| error.to_string())?;
        Ok(json!({
            "action": if created { "added" } else { "updated" },
            "collection": collection.name,
            "request_id": id,
            "request": request,
        }))
    }

    async fn run(&self, arguments: &Value, access: Access, single: bool) -> ToolResult {
        let (collection, document) = self.collection(arguments)?;
        let mut only = Vec::new();
        if single {
            only.push(collections::find_request(
                &document,
                text(arguments, "request"),
            )?);
        } else if let Some(requests) = arguments.get("requests") {
            for request in requests.as_array().ok_or("requests must be a list")? {
                let request = request.as_str().ok_or("requests must be ids or names")?;
                only.push(collections::find_request(&document, request)?);
            }
        }
        let environment = match text(arguments, "environment").trim() {
            "" => None,
            wanted => Some(environments::find(&self.root, wanted)?.document),
        };
        let scripted = collections::requests(&document)
            .iter()
            .filter(|(_, request)| {
                only.is_empty() || only.iter().any(|id| id == text(request, "id"))
            })
            .any(|(_, request)| {
                ["preRequest", "postResponse"]
                    .iter()
                    .any(|phase| !text(&request["scripts"], phase).trim().is_empty())
            });

        let globals = self.root.join("api-globals.json");
        let options = RunOptions {
            collection_path: self
                .store
                .collections_dir()
                .join(format!("{}.json", collection.id)),
            environment_path: None,
            environment,
            globals_path: globals.is_file().then_some(globals),
            iterations: None,
            data_path: None,
            fail_fast: arguments.get("stop_on_failure") == Some(&json!(true)),
            timeout_ms: single.then_some(MAX_REQUEST_TIMEOUT_MS),
            http_version: None,
            secrets: crate::secret_options(SecretsArg::Auto, None)?,
        };
        let client = ApiClient::new(Arc::clone(&self.pool), None)
            .with_cookie_jar(Arc::clone(&self.cookies))
            .with_host_policy(Arc::new(move |host, port| access.check(host, port)));
        let (report, responses) = run_collection_requests(&client, &options, &only)
            .await
            .map_err(|error| error.to_string())?;

        let requests: Vec<Value> = report
            .iterations
            .iter()
            .flat_map(|iteration| &iteration.requests)
            .zip(&responses)
            .map(|(request, response)| request_result(request, response.as_ref(), single))
            .collect();
        let mut warnings: Vec<String> = report
            .warnings
            .iter()
            .chain(
                report
                    .iterations
                    .iter()
                    .flat_map(|iteration| &iteration.requests)
                    .flat_map(|request| &request.warnings),
            )
            .map(|warning| mask_tokens(warning))
            .collect();
        warnings.sort();
        warnings.dedup();
        if scripted {
            warnings.push(
                "Some of these requests have scripts. Scripts only run inside the HTK app, so \
                 results here can differ."
                    .into(),
            );
        }
        let mut result = if single {
            requests.into_iter().next().unwrap_or_default()
        } else {
            json!({
                "passed": report.is_success(),
                "requests_run": report.requests,
                "checks_passed": report.passed,
                "checks_failed": report.failed,
                "requests": requests,
            })
        };
        if !warnings.is_empty() {
            result["warnings"] = json!(warnings);
        }
        Ok(result)
    }
}

fn request_result(request: &RequestReport, response: Option<&RunResponse>, single: bool) -> Value {
    let failed_tests: Vec<Value> = request
        .assertions
        .iter()
        .filter(|test| !test.passed)
        .map(|test| {
            // The text quotes the value that was found.
            if is_secret_name(&test.description) || is_secret_name(&test.name) {
                json!({"name": test.name, "result": "failed (value hidden)"})
            } else {
                json!({"name": test.name, "result": mask_tokens(&test.description)})
            }
        })
        .collect();
    let mut result = json!({
        "name": request.name,
        "method": request.method,
        "url": mask_tokens(&request.url),
        "status": request.status,
        "duration_ms": request.duration_ms,
        "passed": request.passed,
        "tests": request.assertions.len(),
        "failed_tests": failed_tests,
    });
    if let Some(error) = &request.error {
        result["error"] = json!(mask_tokens(error));
    }
    if let Some(response) = response.filter(|_| single || !request.passed) {
        let limit = if single {
            SEND_BODY_CHARS
        } else {
            RUN_BODY_CHARS
        };
        if single {
            result["response_headers"] = response
                .headers
                .iter()
                .map(|(name, value)| {
                    let value = if is_secret_name(name) {
                        MASK.to_string()
                    } else {
                        mask_tokens(value)
                    };
                    json!(format!("{name}: {value}"))
                })
                .collect();
        }
        match &response.body {
            Some(body) => {
                let body = mask_body(body);
                let cut: String = body.chars().take(limit).collect();
                if cut.len() < body.len() {
                    result["response_body_cut_short"] = json!(true);
                }
                result["response_body"] = json!(cut);
            }
            None => {
                result["response_body"] = json!(format!("(binary, {} bytes)", response.body_bytes));
            }
        }
    }
    result
}

/// Hide values under secret-looking keys in JSON, and tokens anywhere.
pub fn mask_body(body: &str) -> String {
    fn walk(value: &mut Value) {
        match value {
            Value::Object(map) => {
                for (key, entry) in map {
                    let variable = entry
                        .as_str()
                        .is_some_and(|text| text.starts_with("{{") && text.ends_with("}}"));
                    if is_secret_name(key) && !entry.is_object() && !entry.is_array() {
                        if !variable && !entry.is_null() {
                            *entry = json!(MASK);
                        }
                    } else {
                        walk(entry);
                    }
                }
            }
            Value::Array(items) => items.iter_mut().for_each(walk),
            _ => {}
        }
    }
    match serde_json::from_str::<Value>(body) {
        Ok(mut value) if value.is_object() || value.is_array() => {
            walk(&mut value);
            mask_tokens(&serde_json::to_string_pretty(&value).unwrap_or_default())
        }
        // A form body reads like a query string.
        _ if body.contains('=') && !body.contains(char::is_whitespace) => {
            shown_url(&format!("?{body}"))[1..].to_string()
        }
        _ => mask_tokens(body),
    }
}

/// Wider than the names HTK hides from its own history, because this text leaves
/// the computer.
pub fn is_secret_name(name: &str) -> bool {
    const WORDS: [&str; 20] = [
        "access",
        "auth",
        "credentials",
        "csrf",
        "cvc",
        "cvv",
        "iban",
        "jwt",
        "otp",
        "passcode",
        "passphrase",
        "pin",
        "pwd",
        "refresh",
        "sess",
        "session",
        "sessionid",
        "sid",
        "signature",
        "xsrf",
    ];
    // `sessionId`, `session_id` and `X-Session-ID` all hold the word session.
    let mut words = String::new();
    let mut lower = false;
    for c in name.chars() {
        if lower && c.is_ascii_uppercase() {
            words.push(' ');
        }
        lower = c.is_ascii_lowercase();
        words.push(if c.is_ascii_alphanumeric() {
            c.to_ascii_lowercase()
        } else {
            ' '
        });
    }
    is_sensitive_name(name)
        || words.contains("card number")
        || words.contains("cardnumber")
        || words.split(' ').any(|word| WORDS.contains(&word))
}

/// An address as the AI may see it.
pub fn shown_url(url: &str) -> String {
    let url = htk_core::redact_api_url(url);
    let Some((address, query)) = url.split_once('?') else {
        return mask_tokens(&url);
    };
    let (_, names) = htk_core::split_api_url(&url);
    let pairs: Vec<String> = query
        .split('&')
        .zip(names)
        .map(|(pair, (name, value))| match pair.split_once('=') {
            Some((raw, _)) if is_secret_name(&name) && !value.starts_with("{{") => {
                format!("{raw}={MASK}")
            }
            _ => pair.to_string(),
        })
        .collect();
    mask_tokens(&format!("{address}?{}", pairs.join("&")))
}

/// Hide JSON Web Tokens, whatever surrounds them.
pub fn mask_tokens(value: &str) -> String {
    let word = |c: char| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.');
    let mut out = String::with_capacity(value.len());
    let mut rest = value;
    while let Some(start) = rest.find("eyJ") {
        let end = rest[start..]
            .find(|c| !word(c))
            .map_or(rest.len(), |length| start + length);
        let token = &rest[start..end];
        out.push_str(&rest[..start]);
        out.push_str(if token.matches('.').count() >= 2 {
            MASK
        } else {
            token
        });
        rest = &rest[end..];
    }
    out.push_str(rest);
    out
}
