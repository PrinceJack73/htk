//! Integration tests for the headless collection runner against local h1
//! origins: folder ordering, variables, iterations/data, extraction,
//! assertions, OAuth and reports.

use std::{
    collections::BTreeMap,
    net::SocketAddr,
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicUsize, Ordering},
        Arc, Mutex,
    },
    time::{SystemTime, UNIX_EPOCH},
};

use htk_core::{
    init_crypto, render_run_json_report, render_run_junit_report, run_collection, send_request,
    ApiClient, KeychainCommandRunner, KeychainError, ReportFormat, RunOptions, RunnerError,
    SecretMode, SecretOptions, SendOptions, UpstreamPool,
};
use serde_json::{json, Value};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::TcpListener,
};

#[derive(Debug, Clone, Default)]
struct Seen {
    method: String,
    path: String,
    headers: Vec<(String, String)>,
    body: Vec<u8>,
}

impl Seen {
    fn header(&self, name: &str) -> Option<&str> {
        self.headers
            .iter()
            .find(|(key, _)| key.eq_ignore_ascii_case(name))
            .map(|(_, value)| value.as_str())
    }

    fn query(&self) -> &str {
        self.path
            .split_once('?')
            .map(|(_, query)| query)
            .unwrap_or("")
    }
}

async fn read_request<S>(stream: &mut S) -> Seen
where
    S: tokio::io::AsyncRead + Unpin,
{
    let (head, leftover) = htk_core::proxy::read_head(stream)
        .await
        .expect("request head");
    let mut lines = head.lines();
    let request_line = lines.next().unwrap_or_default();
    let mut parts = request_line.split_whitespace();
    let method = parts.next().unwrap_or_default().to_string();
    let path = parts.next().unwrap_or_default().to_string();
    let headers: Vec<(String, String)> = lines
        .filter_map(|line| line.split_once(':'))
        .map(|(name, value)| (name.trim().to_string(), value.trim().to_string()))
        .collect();
    let length = headers
        .iter()
        .find(|(name, _)| name.eq_ignore_ascii_case("content-length"))
        .and_then(|(_, value)| value.parse::<usize>().ok())
        .unwrap_or(0);
    let mut body = leftover;
    while body.len() < length {
        let mut rest = vec![0u8; length - body.len()];
        stream.read_exact(&mut rest).await.expect("request body");
        body.extend_from_slice(&rest);
    }
    body.truncate(length);
    Seen {
        method,
        path,
        headers,
        body,
    }
}

fn response(status: &str, headers: &[(&str, &str)], body: &[u8]) -> Vec<u8> {
    let mut out = format!("HTTP/1.1 {status}\r\n");
    for (name, value) in headers {
        out.push_str(&format!("{name}: {value}\r\n"));
    }
    out.push_str(&format!(
        "Content-Length: {}\r\nConnection: close\r\n\r\n",
        body.len()
    ));
    let mut bytes = out.into_bytes();
    bytes.extend_from_slice(body);
    bytes
}

type SharedSeen = Arc<Mutex<Vec<Seen>>>;
type TokenCounter = Arc<AtomicUsize>;

fn start_origin() -> (SocketAddr, SharedSeen, TokenCounter) {
    let listener = std::net::TcpListener::bind("127.0.0.1:0").expect("bind");
    listener.set_nonblocking(true).expect("nonblocking");
    let addr = listener.local_addr().expect("addr");
    let listener = TcpListener::from_std(listener).expect("tokio listener");
    let seen: SharedSeen = Arc::new(Mutex::new(Vec::new()));
    let recorded = Arc::clone(&seen);
    let tokens: TokenCounter = Arc::new(AtomicUsize::new(0));
    let token_counter = Arc::clone(&tokens);
    tokio::spawn(async move {
        loop {
            let Ok((mut socket, _)) = listener.accept().await else {
                return;
            };
            let recorded = Arc::clone(&recorded);
            let token_counter = Arc::clone(&token_counter);
            tokio::spawn(async move {
                let request = read_request(&mut socket).await;
                let response = route(&request, &token_counter);
                let _ = socket.write_all(&response).await;
                let _ = socket.shutdown().await;
                recorded.lock().expect("seen").push(request);
            });
        }
    });
    (addr, seen, tokens)
}

fn route(request: &Seen, tokens: &TokenCounter) -> Vec<u8> {
    let path = request.path.split('?').next().unwrap_or("/");
    match path {
        "/ok" => response("200 OK", &[("content-type", "text/plain")], b"ok"),
        "/fail" => response(
            "500 Internal Server Error",
            &[("content-type", "application/json")],
            br#"{"error":"boom"}"#,
        ),
        "/token" => response(
            "200 OK",
            &[
                ("content-type", "application/json"),
                ("x-session", "sess-123"),
            ],
            br#"{"token":"tok-123","nested":{"code":7}}"#,
        ),
        "/json" => response(
            "200 OK",
            &[
                ("content-type", "application/json; charset=utf-8"),
                ("x-session", "abc123"),
            ],
            br#"{"user":{"id":7,"name":"Ada"},"tags":["a","b"],"ok":true}"#,
        ),
        "/oauth/token" => {
            tokens.fetch_add(1, Ordering::SeqCst);
            let body = String::from_utf8_lossy(&request.body);
            if !body.contains("grant_type=client_credentials")
                && !body.contains("grant_type=password")
            {
                return response(
                    "400 Bad Request",
                    &[("content-type", "application/json")],
                    br#"{"error":"bad_grant"}"#,
                );
            }
            response(
                "200 OK",
                &[("content-type", "application/json")],
                br#"{"access_token":"oauth-token","token_type":"Bearer","expires_in":3600}"#,
            )
        }
        "/protected" => {
            if request.header("authorization") == Some("Bearer oauth-token") {
                response(
                    "200 OK",
                    &[("content-type", "application/json")],
                    br#"{"ok":true}"#,
                )
            } else {
                response(
                    "401 Unauthorized",
                    &[("content-type", "application/json")],
                    br#"{"error":"unauthorized"}"#,
                )
            }
        }
        path if path.starts_with("/echo") => {
            let body = serde_json::to_vec(&json!({
                "path": request.path.clone(),
                "query": request.query().to_string(),
                "authorization": request.header("authorization").unwrap_or(""),
                "x-session": request.header("x-session").unwrap_or(""),
                "body": String::from_utf8_lossy(&request.body),
            }))
            .expect("json");
            response("200 OK", &[("content-type", "application/json")], &body)
        }
        _ => response(
            "404 Not Found",
            &[("content-type", "text/plain")],
            b"missing",
        ),
    }
}

fn temp_root(name: &str) -> PathBuf {
    let stamp = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .expect("time")
        .as_nanos();
    let dir = std::env::temp_dir().join(format!(
        "htk-api-runner-{name}-{}-{stamp}",
        std::process::id()
    ));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).expect("create temp");
    dir
}

fn write_json(path: &Path, value: &Value) {
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent).expect("parent");
    }
    std::fs::write(path, serde_json::to_string_pretty(value).expect("json")).expect("write");
}

fn client() -> ApiClient {
    init_crypto();
    ApiClient::new(Arc::new(UpstreamPool::default()), None)
}

fn options(collection: &Path) -> RunOptions {
    RunOptions {
        collection_path: collection.to_path_buf(),
        environment_path: None,
        environment: None,
        globals_path: None,
        iterations: None,
        data_path: None,
        fail_fast: false,
        timeout_ms: None,
        http_version: None,
        secrets: Default::default(),
    }
}

fn collection(items: Value, variables: Value) -> Value {
    json!({
        "version": 2,
        "id": "col_test",
        "name": "Runner test",
        "variables": variables,
        "auth": {"type": "none"},
        "items": items,
    })
}

fn request(name: &str, method: &str, url: String, extra: Value) -> Value {
    let mut value = json!({
        "type": "request",
        "id": format!("req_{name}"),
        "name": name,
        "method": method,
        "url": url,
        "params": [],
        "headers": [],
        "body": {"mode": "none"},
        "settings": {"timeout_ms": 5000, "cookies": false},
        "auth": {"type": "inherit"},
        "variables": [],
        "tests": [],
    });
    if let (Some(target), Some(source)) = (value.as_object_mut(), extra.as_object()) {
        for (key, item) in source {
            target.insert(key.clone(), item.clone());
        }
    }
    value
}

#[tokio::test]
async fn runs_folders_in_order_with_variable_precedence_and_escaping() {
    let (addr, seen, _) = start_origin();
    let root = temp_root("order-vars");
    let collection_path = root.join("collection.json");
    let environment_path = root.join("environment.json");
    let globals_path = root.join("globals.json");

    write_json(
        &globals_path,
        &json!({"variables": [{"key": "g", "value": "globals"}, {"key": "who", "value": "globals"}]}),
    );
    write_json(
        &environment_path,
        &json!({"version": 1, "id": "env_test", "name": "Staging",
            "variables": [{"key": "who", "value": "environment"}]}),
    );
    write_json(
        &collection_path,
        &collection(
            json!([
                {"type": "folder", "name": "First", "items": [
                    request(
                        "echo",
                        "GET",
                        format!("http://{addr}/echo"),
                        json!({"params": [
                            {"key": "from", "value": "{{who}}"},
                            {"key": "escaped", "value": r"\{{who}}"},
                            {"key": "g", "value": "{{g}}"}
                        ]})
                    )
                ]},
                {"type": "folder", "name": "Second", "items": [
                    request("ok", "GET", format!("http://{addr}/ok"), json!({}))
                ]}
            ]),
            json!([{"key": "who", "value": "collection"}]),
        ),
    );

    let mut opts = options(&collection_path);
    opts.environment_path = Some(environment_path);
    opts.globals_path = Some(globals_path);
    let report = run_collection(&client(), &opts).await.expect("run");
    assert!(report.is_success(), "{report:?}");
    assert_eq!(report.requests, 2);
    assert_eq!(report.assertions, 0);
    assert_eq!(report.passed, 2);
    assert_eq!(report.failed, 0);
    assert_eq!(report.environment.as_deref(), Some("Staging"));

    let seen = seen.lock().expect("seen");
    assert_eq!(seen.len(), 2);
    assert_eq!(seen[0].method, "GET");
    assert_eq!(seen[0].path.split('?').next(), Some("/echo"));
    assert_eq!(seen[1].path.split('?').next(), Some("/ok"));
    let query = seen[0].query();
    assert!(query.contains("from=environment"), "query: {query}");
    // The desktop preserves `{{…}}` markers verbatim in URLs.
    assert!(query.contains("escaped={{who}}"), "query: {query}");
    assert!(query.contains("g=globals"), "query: {query}");
    let _ = std::fs::remove_dir_all(root);
}

#[tokio::test]
async fn request_variables_win_over_run_environment_collection_globals() {
    let (addr, seen, _) = start_origin();
    let root = temp_root("request-wins");
    let collection_path = root.join("collection.json");
    write_json(
        &collection_path,
        &collection(
            json!([request(
                "echo",
                "GET",
                format!("http://{addr}/echo"),
                json!({
                    "params": [{"key": "who", "value": "{{who}}"}],
                    "variables": [{"key": "who", "value": "request"}]
                })
            )]),
            json!([{"key": "who", "value": "collection"}]),
        ),
    );
    let report = run_collection(&client(), &options(&collection_path))
        .await
        .expect("run");
    assert!(report.is_success(), "{report:?}");
    let seen = seen.lock().expect("seen");
    assert!(seen[0].query().contains("who=request"));
    let _ = std::fs::remove_dir_all(root);
}

#[tokio::test]
async fn csv_and_json_data_drive_iterations() {
    let (addr, seen, _) = start_origin();
    let root = temp_root("iterations");
    let collection_path = root.join("collection.json");
    write_json(
        &collection_path,
        &collection(
            json!([request(
                "echo",
                "GET",
                format!("http://{addr}/echo"),
                json!({"params": [{"key": "who", "value": "{{who}}"}]})
            )]),
            json!([]),
        ),
    );

    let csv = root.join("rows.csv");
    std::fs::write(&csv, "who,note\nA,\"first, row\"\nB,second\n").expect("csv");
    let mut opts = options(&collection_path);
    opts.data_path = Some(csv);
    let report = run_collection(&client(), &opts).await.expect("run csv");
    assert!(report.is_success(), "{report:?}");
    assert_eq!(report.iterations.len(), 2);
    assert_eq!(report.iterations[0].variables, vec!["note", "who"]);
    {
        let seen = seen.lock().expect("seen");
        assert_eq!(seen.len(), 2);
        assert!(seen[0].query().contains("who=A"));
        assert!(seen[1].query().contains("who=B"));
    }

    seen.lock().expect("seen").clear();
    let json_path = root.join("rows.json");
    write_json(
        &json_path,
        &json!([{"who": "C"}, {"who": "D"}, {"who": "E"}]),
    );
    let mut opts = options(&collection_path);
    opts.data_path = Some(json_path);
    opts.iterations = Some(2);
    let report = run_collection(&client(), &opts).await.expect("run json");
    assert!(report.is_success(), "{report:?}");
    assert_eq!(report.iterations.len(), 2);
    assert!(report
        .warnings
        .iter()
        .any(|warning| warning.contains("only the first 2")));
    let seen = seen.lock().expect("seen");
    assert_eq!(seen.len(), 2);
    assert!(seen[0].query().contains("who=C"));
    assert!(seen[1].query().contains("who=D"));
    let _ = std::fs::remove_dir_all(root);
}

#[tokio::test]
async fn fail_fast_stops_after_the_first_failure() {
    let (addr, seen, _) = start_origin();
    let root = temp_root("fail-fast");
    let collection_path = root.join("collection.json");
    write_json(
        &collection_path,
        &collection(
            json!([
                request(
                    "fail",
                    "GET",
                    format!("http://{addr}/fail"),
                    json!({
                        "tests": [{"type": "status", "operator": "equals", "expected": "200"}],
                        "extract": [{"name": "code", "source": "status"}]
                    })
                ),
                request("ok", "GET", format!("http://{addr}/ok"), json!({}))
            ]),
            json!([]),
        ),
    );

    let mut opts = options(&collection_path);
    let report = run_collection(&client(), &opts)
        .await
        .expect("run continue");
    assert!(!report.is_success());
    assert_eq!(report.requests, 2);
    assert_eq!(report.assertions, 1);
    assert_eq!(report.failed, 1);
    assert_eq!(seen.lock().expect("seen").len(), 2);

    seen.lock().expect("seen").clear();
    opts.fail_fast = true;
    let report = run_collection(&client(), &opts)
        .await
        .expect("run fail fast");
    assert!(!report.is_success());
    assert_eq!(report.requests, 1);
    assert_eq!(seen.lock().expect("seen").len(), 1);
    let _ = std::fs::remove_dir_all(root);
}

#[tokio::test]
async fn extracts_json_header_and_status_into_later_requests() {
    let (addr, seen, _) = start_origin();
    let root = temp_root("extract");
    let collection_path = root.join("collection.json");
    write_json(
        &collection_path,
        &collection(
            json!([
                request(
                    "token",
                    "GET",
                    format!("http://{addr}/token"),
                    json!({
                        "extract": [
                            {"name": "token", "source": "json", "path": "$.token"},
                            {"name": "code", "source": "json", "path": "$.nested.code"},
                            {"name": "session", "source": "header", "path": "x-session"},
                            {"name": "status", "source": "status"}
                        ]
                    })
                ),
                request(
                    "echo",
                    "GET",
                    format!("http://{addr}/echo"),
                    json!({
                        "params": [
                            {"key": "token", "value": "{{token}}"},
                            {"key": "code", "value": "{{code}}"},
                            {"key": "session", "value": "{{session}}"},
                            {"key": "status", "value": "{{status}}"}
                        ]
                    })
                )
            ]),
            json!([]),
        ),
    );
    let report = run_collection(&client(), &options(&collection_path))
        .await
        .expect("run");
    assert!(report.is_success(), "{report:?}");
    assert_eq!(report.requests, 2);
    let first = &report.iterations[0].requests[0];
    assert_eq!(first.extractions.len(), 4);
    assert!(first.extractions.iter().all(|extraction| extraction.ok));
    assert!(report
        .iterations
        .iter()
        .flat_map(|iteration| &iteration.requests)
        .flat_map(|request| &request.warnings)
        .all(|warning| !warning.contains("extract")));

    let seen = seen.lock().expect("seen");
    let query = seen[1].query();
    assert!(query.contains("token=tok-123"), "query: {query}");
    assert!(query.contains("code=7"), "query: {query}");
    assert!(query.contains("session=sess-123"), "query: {query}");
    assert!(query.contains("status=200"), "query: {query}");
    let _ = std::fs::remove_dir_all(root);
}

#[tokio::test]
async fn extraction_values_persist_across_iterations() {
    let (addr, seen, _) = start_origin();
    let root = temp_root("extract-iterations");
    let collection_path = root.join("collection.json");
    write_json(
        &collection_path,
        &collection(
            json!([
                request(
                    "token",
                    "GET",
                    format!("http://{addr}/token"),
                    json!({
                        "extract": [
                            {"name": "token", "source": "json", "path": "$.token"},
                            {"name": "fresh", "source": "json", "path": "$.nested.code"}
                        ]
                    })
                ),
                request(
                    "echo",
                    "GET",
                    format!("http://{addr}/echo"),
                    json!({
                        "params": [{"key": "token", "value": "{{token}}"}]
                    })
                )
            ]),
            json!([]),
        ),
    );
    let data = root.join("rows.csv");
    std::fs::write(&data, "fresh\n1\n2\n").expect("csv");
    let mut opts = options(&collection_path);
    opts.data_path = Some(data);
    let report = run_collection(&client(), &opts).await.expect("run");
    assert!(report.is_success(), "{report:?}");
    assert_eq!(report.iterations.len(), 2);
    let seen = seen.lock().expect("seen");
    assert_eq!(seen.len(), 4);
    assert!(seen[1].query().contains("token=tok-123"));
    assert!(seen[3].query().contains("token=tok-123"));
    let _ = std::fs::remove_dir_all(root);
}

#[tokio::test]
async fn assertion_failures_are_reported_and_do_not_stop_the_run_by_default() {
    let (addr, seen, _) = start_origin();
    let root = temp_root("assertions");
    let collection_path = root.join("collection.json");
    write_json(
        &collection_path,
        &collection(
            json!([
                request(
                    "json",
                    "GET",
                    format!("http://{addr}/json"),
                    json!({
                        "tests": [
                            {"type": "status", "operator": "equals", "expected": "200"},
                            {"type": "status", "operator": "inRange", "target": "2xx"},
                            {"type": "status", "operator": "oneOf", "expected": "[200, 201]"},
                            {"type": "duration", "operator": "atMost", "expected": "5000"},
                            {"type": "header", "target": "X-Session", "operator": "equals", "expected": "abc123"},
                            {"type": "header", "target": "content-type", "operator": "contains", "expected": "json"},
                            {"type": "body", "operator": "contains", "expected": "Ada"},
                            {"type": "body", "operator": "equalsJson", "expected": "{\"ok\":true,\"tags\":[\"a\",\"b\"],\"user\":{\"name\":\"Ada\",\"id\":7}}"},
                            {"type": "body", "operator": "jsonPathExists", "target": "$.user.name"},
                            {"type": "body", "operator": "jsonPathEquals", "target": "$.user.id", "expected": "7"},
                            {"type": "body", "operator": "jsonPathContains", "target": "$.tags", "expected": "\"b\""},
                            {"type": "contentType", "operator": "contains", "expected": "APPLICATION/JSON"},
                            {"type": "status", "operator": "equals", "expected": "201"},
                            {"type": "body", "operator": "contains", "expected": "missing text"}
                        ]
                    })
                ),
                request("ok", "GET", format!("http://{addr}/ok"), json!({}))
            ]),
            json!([]),
        ),
    );
    let report = run_collection(&client(), &options(&collection_path))
        .await
        .expect("run");
    assert!(!report.is_success());
    assert_eq!(report.requests, 2);
    assert_eq!(report.assertions, 14);
    assert_eq!(report.failed, 2);
    assert_eq!(seen.lock().expect("seen").len(), 2);
    let request = &report.iterations[0].requests[0];
    let failed: Vec<_> = request
        .assertions
        .iter()
        .filter(|assertion| !assertion.passed)
        .collect();
    assert_eq!(failed.len(), 2);
    assert!(failed
        .iter()
        .any(|assertion| assertion.description.contains("not 201")));
    assert!(failed
        .iter()
        .any(|assertion| assertion.description.contains("missing text")));
    let _ = std::fs::remove_dir_all(root);
}

#[tokio::test]
async fn reports_contain_results_but_never_secrets() {
    let (addr, _, _) = start_origin();
    let root = temp_root("reports");
    let collection_path = root.join("collection.json");
    write_json(
        &collection_path,
        &collection(
            json!([request(
                "echo",
                "GET",
                format!("http://{addr}/echo"),
                json!({
                    "headers": [
                        {"key": "Authorization", "value": "Bearer report-secret-token"},
                        {"key": "X-Api-Key", "value": "report-secret-key"},
                        {"key": "Cookie", "value": "session=report-secret-cookie"}
                    ],
                    "extract": [{"name": "session", "source": "header", "path": "x-session"}],
                    "tests": [{"type": "status", "operator": "equals", "expected": "200"}]
                })
            )]),
            json!([{"key": "secretVar", "value": "report-secret-variable", "secret": true}]),
        ),
    );
    let mut opts = options(&collection_path);
    opts.environment_path = None;
    let report = run_collection(&client(), &opts).await.expect("run");
    let json_report = render_run_json_report(&report);
    let junit = render_run_junit_report(&report);
    for secret in [
        "report-secret-token",
        "report-secret-key",
        "report-secret-cookie",
        "report-secret-variable",
    ] {
        assert!(!json_report.contains(secret), "JSON leaked {secret}");
        assert!(!junit.contains(secret), "JUnit leaked {secret}");
    }
    let decoded: Value = serde_json::from_str(&json_report).expect("report json");
    assert_eq!(decoded["schema_version"], 1);
    assert_eq!(decoded["collection"]["id"], "col_test");
    assert_eq!(decoded["requests"], 1);
    assert_eq!(decoded["assertions"], 1);
    assert_eq!(decoded["passed"], 1);
    assert_eq!(decoded["iterations"][0]["requests"][0]["status"], 200);
    assert!(junit.contains("<testsuites"));
    assert!(junit.contains("<testsuite name=\"iteration 1\""));
    assert!(junit.contains("<testcase"));
    let _ = std::fs::remove_dir_all(root);
}

#[tokio::test]
async fn oauth_client_credentials_token_is_cached_for_the_run() {
    let (addr, seen, tokens) = start_origin();
    let root = temp_root("oauth");
    let collection_path = root.join("collection.json");
    write_json(
        &collection_path,
        &json!({
            "version": 2,
            "id": "col_oauth",
            "name": "OAuth",
            "variables": [],
            "auth": {
                "type": "oauth2",
                "oauth_token_url": format!("http://{addr}/oauth/token"),
                "oauth_client_id": "client",
                "oauth_client_secret": "client-secret",
                "oauth_scope": "read",
                "oauth_grant": "client_credentials"
            },
            "items": [
                request("one", "GET", format!("http://{addr}/protected"), json!({})),
                request("two", "GET", format!("http://{addr}/protected"), json!({}))
            ]
        }),
    );
    let report = run_collection(&client(), &options(&collection_path))
        .await
        .expect("run");
    assert!(report.is_success(), "{report:?}");
    assert_eq!(tokens.load(Ordering::SeqCst), 1);
    let seen = seen.lock().expect("seen");
    let protected: Vec<&Seen> = seen
        .iter()
        .filter(|request| request.path.starts_with("/protected"))
        .collect();
    assert_eq!(protected.len(), 2);
    assert!(protected
        .iter()
        .all(|request| request.header("authorization") == Some("Bearer oauth-token")));
    let report_json = render_run_json_report(&report);
    assert!(!report_json.contains("oauth-token"));
    assert!(!report_json.contains("client-secret"));
    let _ = std::fs::remove_dir_all(root);
}

#[tokio::test]
async fn password_grant_with_username_and_password() {
    let (addr, seen, tokens) = start_origin();
    let root = temp_root("oauth-password");
    let collection_path = root.join("collection.json");
    write_json(
        &collection_path,
        &json!({
            "version": 2,
            "id": "col_oauth_password",
            "name": "OAuth password",
            "variables": [],
            "auth": {
                "type": "oauth2",
                "oauth_token_url": format!("http://{addr}/oauth/token"),
                "oauth_client_id": "client",
                "oauth_client_secret": "client-secret",
                "oauth_grant": "password",
                "username": "user",
                "password": "pass"
            },
            "items": [request("one", "GET", format!("http://{addr}/protected"), json!({}))]
        }),
    );
    let report = run_collection(&client(), &options(&collection_path))
        .await
        .expect("run");
    assert!(report.is_success(), "{report:?}");
    assert_eq!(tokens.load(Ordering::SeqCst), 1);
    let seen = seen.lock().expect("seen");
    let protected = seen
        .iter()
        .find(|request| request.path.starts_with("/protected"))
        .expect("protected request");
    assert_eq!(
        protected.header("authorization"),
        Some("Bearer oauth-token")
    );
    let _ = std::fs::remove_dir_all(root);
}

#[derive(Default)]
struct FakeKeychain {
    values: BTreeMap<String, String>,
    failures: BTreeMap<String, String>,
    calls: Mutex<Vec<String>>,
}

impl KeychainCommandRunner for FakeKeychain {
    fn find_generic_password(&self, account: &str) -> Result<String, KeychainError> {
        self.calls.lock().expect("calls").push(account.to_string());
        if let Some(value) = self.values.get(account) {
            return Ok(value.clone());
        }
        if let Some(message) = self.failures.get(account) {
            return Err(KeychainError::Failed(message.clone()));
        }
        Err(KeychainError::NotFound)
    }
}

struct EnvGuard {
    name: &'static str,
}

impl EnvGuard {
    fn set(name: &'static str, value: &str) -> Self {
        std::env::set_var(name, value);
        Self { name }
    }
}

impl Drop for EnvGuard {
    fn drop(&mut self) {
        std::env::remove_var(self.name);
    }
}

#[tokio::test]
async fn env_secret_resolves_empty_secret_and_stays_out_of_reports() {
    const VALUE: &str = "env-probe-value-7f3";
    let _guard = EnvGuard::set("HTK_SECRET_ENV_PROBE_TOKEN", VALUE);
    let (addr, seen, _) = start_origin();
    let root = temp_root("secrets-env");
    let collection_path = root.join("collection.json");
    let url = format!("http://{addr}/echo/") + "{{envProbeToken}}";
    write_json(
        &collection_path,
        &collection(
            json!([request("echo", "GET", url, json!({}))]),
            json!([{"key": "envProbeToken", "value": "", "secret": true}]),
        ),
    );
    let mut opts = options(&collection_path);
    opts.secrets = SecretOptions {
        mode: SecretMode::Env,
        ..SecretOptions::default()
    };
    let report = run_collection(&client(), &opts).await.expect("run");
    assert!(report.is_success(), "{:?}", report.warnings);
    let seen = seen.lock().expect("seen");
    assert_eq!(seen[0].path, format!("/echo/{VALUE}"));
    let json = render_run_json_report(&report);
    let junit = render_run_junit_report(&report);
    assert!(!json.contains(VALUE), "JSON report leaked the secret");
    assert!(!junit.contains(VALUE), "JUnit report leaked the secret");
    assert!(
        !report
            .warnings
            .iter()
            .any(|warning| warning.contains("envProbeToken")),
        "resolved secrets must not warn: {:?}",
        report.warnings
    );
    let _ = std::fs::remove_dir_all(root);
}

#[tokio::test]
async fn env_secret_wins_over_the_keychain_and_keychain_resolves_otherwise() {
    const ENV_VALUE: &str = "env-wins-value-4c1";
    let _guard = EnvGuard::set("HTK_SECRET_KEY_PROBE", ENV_VALUE);
    let (addr, seen, _) = start_origin();
    let root = temp_root("secrets-precedence");
    let collection_path = root.join("collection.json");
    let url = format!("http://{addr}/echo/") + "{{keyProbe}}";
    write_json(
        &collection_path,
        &collection(
            json!([request("echo", "GET", url, json!({}))]),
            json!([{"key": "keyProbe", "value": "", "secret": true}]),
        ),
    );
    let keychain = Arc::new(FakeKeychain {
        values: BTreeMap::from([(
            "api.globals.keyProbe".to_string(),
            "keychain-value-9e2".to_string(),
        )]),
        ..FakeKeychain::default()
    });
    let mut opts = options(&collection_path);
    opts.secrets = SecretOptions {
        mode: SecretMode::Keychain,
        keychain: Some(keychain.clone()),
        ..SecretOptions::default()
    };
    let report = run_collection(&client(), &opts).await.expect("run");
    assert!(report.is_success(), "{:?}", report.warnings);
    assert_eq!(
        seen.lock().expect("seen")[0].path,
        format!("/echo/{ENV_VALUE}")
    );
    assert!(
        keychain.calls.lock().expect("calls").is_empty(),
        "env values must be used before the Keychain"
    );
    assert!(!render_run_json_report(&report).contains(ENV_VALUE));
    drop(_guard);

    write_json(
        &collection_path,
        &collection(
            json!([request(
                "echo",
                "GET",
                format!("http://{addr}/echo/") + "{{keyProbe}}",
                json!({})
            )]),
            json!([{"key": "keyProbe", "value": "", "secret": true}]),
        ),
    );
    let report = run_collection(&client(), &opts).await.expect("run");
    assert!(report.is_success(), "{:?}", report.warnings);
    assert_eq!(
        seen.lock().expect("seen")[1].path,
        "/echo/keychain-value-9e2"
    );
    assert!(keychain
        .calls
        .lock()
        .expect("calls")
        .iter()
        .any(|account| account == "api.globals.keyProbe"));
    assert!(!render_run_json_report(&report).contains("keychain-value-9e2"));
    let _ = std::fs::remove_dir_all(root);
}

#[tokio::test]
async fn secrets_file_values_resolve_and_env_wins_over_the_file() {
    const FILE_VALUE: &str = "file-secret-value-5a4";
    const ENV_VALUE: &str = "env-beats-file-8b6";
    let _guard = EnvGuard::set("HTK_SECRET_FILE_PROBE", ENV_VALUE);
    let (addr, seen, _) = start_origin();
    let root = temp_root("secrets-file");
    let collection_path = root.join("collection.json");
    write_json(
        &collection_path,
        &collection(
            json!([request(
                "echo",
                "GET",
                format!("http://{addr}/echo/") + "{{fileProbe}}",
                json!({})
            )]),
            json!([{"key": "fileProbe", "value": "", "secret": true}]),
        ),
    );
    let mut overrides = BTreeMap::new();
    overrides.insert("fileProbe".to_string(), FILE_VALUE.to_string());
    let mut opts = options(&collection_path);
    opts.secrets = SecretOptions {
        mode: SecretMode::Env,
        overrides,
        keychain: None,
    };
    let report = run_collection(&client(), &opts).await.expect("run");
    assert!(report.is_success(), "{:?}", report.warnings);
    assert_eq!(
        seen.lock().expect("seen")[0].path,
        format!("/echo/{ENV_VALUE}")
    );
    assert!(!render_run_json_report(&report).contains(ENV_VALUE));
    assert!(!render_run_json_report(&report).contains(FILE_VALUE));
    drop(_guard);

    let report = run_collection(&client(), &opts).await.expect("run");
    assert!(report.is_success(), "{:?}", report.warnings);
    assert_eq!(
        seen.lock().expect("seen")[1].path,
        format!("/echo/{FILE_VALUE}")
    );
    let _ = std::fs::remove_dir_all(root);
}

#[tokio::test]
async fn missing_secret_and_keychain_failure_warn_without_values() {
    let (addr, seen, _) = start_origin();
    let root = temp_root("secrets-missing");
    let collection_path = root.join("collection.json");
    write_json(
        &collection_path,
        &collection(
            json!([
                request(
                    "missing",
                    "GET",
                    format!("http://{addr}/echo/") + "{{missingProbe}}",
                    json!({})
                ),
                request(
                    "failed",
                    "GET",
                    format!("http://{addr}/echo/") + "{{failProbe}}",
                    json!({})
                )
            ]),
            json!([
                {"key": "missingProbe", "value": "", "secret": true},
                {"key": "failProbe", "value": "", "secret": true}
            ]),
        ),
    );
    let keychain = Arc::new(FakeKeychain {
        failures: BTreeMap::from([(
            "api.globals.failProbe".to_string(),
            "security exited with status 1".to_string(),
        )]),
        ..FakeKeychain::default()
    });
    let mut opts = options(&collection_path);
    opts.secrets = SecretOptions {
        mode: SecretMode::Keychain,
        keychain: Some(keychain),
        ..SecretOptions::default()
    };
    let report = run_collection(&client(), &opts).await.expect("run");
    assert!(report.is_success(), "transport failures only");
    let warnings = report.warnings.join("\n");
    assert!(
        warnings.contains("Secret variable \"missingProbe\" has no value"),
        "{warnings}"
    );
    assert!(
        warnings.contains("Keychain lookup for account api.globals.failProbe failed"),
        "{warnings}"
    );
    let seen = seen.lock().expect("seen");
    assert_eq!(seen[0].path, "/echo/{{missingProbe}}");
    assert_eq!(seen[1].path, "/echo/{{failProbe}}");
    let _ = std::fs::remove_dir_all(root);
}

#[tokio::test]
async fn config_errors_are_reported() {
    let root = temp_root("config");
    let client = client();

    let missing = root.join("missing.json");
    let error = run_collection(&client, &options(&missing))
        .await
        .expect_err("missing collection");
    assert!(matches!(error, RunnerError::Io(_)));

    let empty = root.join("empty.json");
    write_json(&empty, &collection(json!([]), json!([])));
    let error = run_collection(&client, &options(&empty))
        .await
        .expect_err("no requests");
    assert!(matches!(error, RunnerError::Config(_)));

    let collection_path = root.join("collection.json");
    write_json(
        &collection_path,
        &collection(
            json!([request(
                "ok",
                "GET",
                "http://127.0.0.1:9/ok".to_string(),
                json!({})
            )]),
            json!([]),
        ),
    );
    let mut opts = options(&collection_path);
    opts.data_path = Some(root.join("rows.csv"));
    std::fs::write(root.join("rows.csv"), "").expect("empty csv");
    let error = run_collection(&client, &opts)
        .await
        .expect_err("empty data");
    assert!(matches!(error, RunnerError::Config(_)));

    let mut opts = options(&collection_path);
    opts.iterations = Some(0);
    let error = run_collection(&client, &opts)
        .await
        .expect_err("zero iterations");
    assert!(matches!(error, RunnerError::Config(_)));

    let mut opts = options(&collection_path);
    opts.http_version = Some("h9".to_string());
    let error = run_collection(&client, &opts)
        .await
        .expect_err("bad version");
    assert!(matches!(error, RunnerError::Config(_)));

    let mut opts = options(&collection_path);
    opts.data_path = Some(root.join("broken.json"));
    std::fs::write(root.join("broken.json"), "{\"a\":1}").expect("bad json data");
    let error = run_collection(&client, &opts).await.expect_err("bad data");
    assert!(matches!(error, RunnerError::Config(_)));
    let _ = std::fs::remove_dir_all(root);
}

#[test]
fn report_formats_parse() {
    assert_eq!(ReportFormat::parse("json"), Some(ReportFormat::Json));
    assert_eq!(ReportFormat::parse("JUnit"), Some(ReportFormat::JUnit));
    assert_eq!(ReportFormat::parse("xml"), Some(ReportFormat::JUnit));
    assert_eq!(ReportFormat::parse("html"), None);
}

fn send_options(request: Value) -> SendOptions {
    SendOptions {
        request,
        environment_path: None,
        environment: None,
        globals_path: None,
        timeout_ms: Some(5000),
        http_version: None,
        secrets: SecretOptions {
            mode: SecretMode::Env,
            overrides: BTreeMap::new(),
            keychain: None,
        },
    }
}

#[tokio::test]
async fn sends_one_request_with_environment_globals_and_secrets() {
    let (addr, seen, _) = start_origin();
    let root = temp_root("send");
    let environment_path = root.join("environment.json");
    let globals_path = root.join("globals.json");
    write_json(
        &globals_path,
        &json!({"variables": [{"key": "who", "value": "globals"}]}),
    );
    write_json(
        &environment_path,
        &json!({"version": 1, "id": "env_send", "name": "Send",
        "variables": [
            {"key": "base", "value": format!("http://{addr}")},
            {"key": "token", "value": "", "secret": true}
        ]}),
    );

    let mut options = send_options(json!({
        "method": "POST",
        "url": "{{base}}/echo?who={{who}}",
        "headers": [{"name": "X-Session", "value": "{{token}}"}],
        "body": {"mode": "json", "text": "{\"password\":\"{{token}}\"}"},
        "auth": {"type": "bearer", "token": "{{token}}"},
    }));
    options.environment_path = Some(environment_path);
    options.globals_path = Some(globals_path);
    options
        .secrets
        .overrides
        .insert("token".into(), "s3cret".into());

    let response = send_request(&client(), &options).await.expect("send");
    assert_eq!(response.status, 200);
    assert_eq!(response.protocol, "http/1.1");
    assert!(response.error.is_none());
    assert!(!response.is_transport_error());
    assert!(String::from_utf8_lossy(&response.body).contains("\"query\":\"who=globals\""));
    assert!(!response.warnings.iter().any(|w| w.contains("s3cret")));

    let seen = seen.lock().expect("seen");
    let request = seen.last().expect("request");
    assert_eq!(request.header("x-session"), Some("s3cret"));
    assert_eq!(request.header("authorization"), Some("Bearer s3cret"));
    assert_eq!(request.query(), "who=globals");
    let body = String::from_utf8_lossy(&request.body);
    assert!(body.contains("\"password\":\"s3cret\""));
    let _ = std::fs::remove_dir_all(root);
}

#[tokio::test]
async fn send_reports_transport_failures_and_config_errors() {
    let mut options = send_options(json!({
        "method": "GET",
        "url": "http://127.0.0.1:1/",
    }));
    options.timeout_ms = Some(1000);
    let response = send_request(&client(), &options).await.expect("response");
    assert_eq!(response.status, 0);
    assert!(response.is_transport_error());
    assert!(response.error.is_some());

    let options = send_options(json!({"method": "GET"}));
    let error = send_request(&client(), &options)
        .await
        .expect_err("missing url");
    assert!(matches!(error, RunnerError::Config(_)));

    let options = send_options(json!({"url": "http://127.0.0.1:1/"}));
    let error = send_request(&client(), &options)
        .await
        .expect_err("missing method");
    assert!(matches!(error, RunnerError::Config(_)));

    let mut options = send_options(json!({
        "method": "GET",
        "url": "http://127.0.0.1:1/",
    }));
    options.http_version = Some("h9".to_string());
    let error = send_request(&client(), &options)
        .await
        .expect_err("bad version");
    assert!(matches!(error, RunnerError::Config(_)));
}

#[tokio::test]
async fn send_accepts_a_bare_request_spec_headers_object() {
    let (addr, seen, _) = start_origin();
    let options = send_options(json!({
        "method": "GET",
        "url": format!("http://{addr}/echo"),
        "headers": {"X-Session": "plain"},
    }));
    let response = send_request(&client(), &options).await.expect("send");
    assert_eq!(response.status, 200);
    let seen = seen.lock().expect("seen");
    assert_eq!(seen[0].header("x-session"), Some("plain"));
}

#[tokio::test]
async fn auth_placeholders_resolve_from_env_and_missing_ones_are_named() {
    const VALUE: &str = "auth-placeholder-value-2d8";
    let _guard = EnvGuard::set("HTK_SECRET_HTK_AUTH_AB12_R1_TOKEN", VALUE);
    let (addr, seen, _) = start_origin();
    let root = temp_root("secrets-auth");
    let path = root.join("collection.json");
    let auth = |token: &str| json!({"auth": {"type": "bearer", "token": token}});
    let url = format!("http://{addr}/echo/x");
    write_json(
        &path,
        &collection(
            json!([
                request(
                    "set",
                    "GET",
                    url.clone(),
                    auth("{{htk_auth_ab12_r1_token}}")
                ),
                request("unset", "GET", url, auth("{{htk_auth_ab12_r2_token}}")),
            ]),
            json!([]),
        ),
    );
    let mut opts = options(&path);
    opts.secrets = SecretOptions {
        mode: SecretMode::Env,
        ..SecretOptions::default()
    };
    let report = run_collection(&client(), &opts).await.expect("run");
    assert!(!report.is_success());
    assert_eq!(seen.lock().expect("seen").len(), 1, "unset auth was sent");
    let error = report.iterations[0].requests[1].error.clone();
    assert!(error.unwrap().contains("HTK_SECRET_HTK_AUTH_AB12_R2_TOKEN"));
    let sent = format!("{:?}", seen.lock().expect("seen")[0].headers);
    assert!(sent.contains(VALUE), "{sent}");
    assert!(!render_run_json_report(&report).contains(VALUE));
    let warnings = report.warnings.join("\n");
    assert!(
        warnings.contains("HTK_SECRET_HTK_AUTH_AB12_R2_TOKEN"),
        "{warnings}"
    );
    assert!(!warnings.contains("R1_TOKEN"), "{warnings}");
    let _ = std::fs::remove_dir_all(root);
}
