use std::sync::Mutex;

use tokio::{
    io::{AsyncReadExt, BufReader},
    net::TcpListener,
};

use super::*;

fn tools(enabled: bool, hosts: &[&str]) -> (tempfile::TempDir, Arc<tools::Tools>) {
    htk_core::init_crypto();
    let dir = tempfile::tempdir().unwrap();
    std::fs::write(
        dir.path().join("mcp.json"),
        json!({"enabled": enabled, "allowed_hosts": hosts}).to_string(),
    )
    .unwrap();
    let tools = Arc::new(tools::Tools::open(dir.path().to_path_buf()).unwrap());
    (dir, tools)
}

async fn call(tools: &tools::Tools, name: &str, arguments: Value) -> Result<Value, String> {
    tools.call(name, &arguments).await.expect("known tool")
}

/// A small API. Returns its base URL and the raw requests it received.
async fn api() -> (String, Arc<Mutex<Vec<String>>>) {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base = format!("http://{}", listener.local_addr().unwrap());
    let seen = Arc::new(Mutex::new(Vec::new()));
    let log = Arc::clone(&seen);
    tokio::spawn(async move {
        while let Ok((mut socket, _)) = listener.accept().await {
            let log = Arc::clone(&log);
            tokio::spawn(async move {
                let mut buffer = vec![0; 16 * 1024];
                let read = socket.read(&mut buffer).await.unwrap_or(0);
                let request = String::from_utf8_lossy(&buffer[..read]).to_string();
                log.lock().unwrap().push(request.clone());
                let (status, extra, body) = if request.starts_with("POST /login") {
                    (
                        "200 OK",
                        "",
                        r#"{"token":"secret-token-123","user":{"id":7}}"#,
                    )
                } else if request.starts_with("GET /away") {
                    ("302 Found", "location: http://blocked.test/steal\r\n", "")
                } else if request.starts_with("GET /me") {
                    if request.to_lowercase().contains("bearer secret-token-123") {
                        ("200 OK", "", r#"{"name":"Ada","echo":"secret-token-123"}"#)
                    } else {
                        ("401 Unauthorized", "", r#"{"error":"sign in"}"#)
                    }
                } else {
                    ("404 Not Found", "", "{}")
                };
                let reply = format!(
                    "HTTP/1.1 {status}\r\ncontent-type: application/json\r\n{extra}content-length: {}\r\nconnection: close\r\n\r\n{body}",
                    body.len()
                );
                let _ = socket.write_all(reply.as_bytes()).await;
            });
        }
    });
    (base, seen)
}

#[tokio::test]
async fn everything_is_refused_until_the_user_turns_it_on() {
    let (dir, tools) = tools(false, &[]);
    for name in ["list_collections", "create_collection", "run_collection"] {
        let error = call(&tools, name, json!({"name": "x"})).await.unwrap_err();
        assert!(error.contains("turned off"), "{error}");
    }
    std::fs::remove_file(dir.path().join("mcp.json")).unwrap();
    assert!(call(&tools, "list_collections", json!({})).await.is_err());
    // Turning it on applies to a server that is already running.
    std::fs::write(dir.path().join("mcp.json"), r#"{"enabled":true}"#).unwrap();
    assert!(call(&tools, "list_collections", json!({})).await.is_ok());
}

#[tokio::test]
async fn builds_updates_and_tests_a_collection() {
    let (_dir, tools) = tools(true, &[]);
    let (base, seen) = api().await;
    let made = call(
        &tools,
        "create_collection",
        json!({"name": "Shop", "variables": {"baseUrl": base}}),
    )
    .await
    .unwrap();
    assert_eq!(made["action"], "created");
    let again = call(&tools, "create_collection", json!({"name": "shop"})).await;
    assert_eq!(again.unwrap()["id"], made["id"]);

    let login = json!({
        "collection": "Shop", "method": "post", "url": "/login", "name": "Log in",
        "folder": "Auth", "json_body": {"user": "ada", "password": "hunter2"},
        "tests": [{"type": "status", "operator": "equals", "expected": 200}],
        "extract": [{"name": "token", "path": "$.token"}],
    });
    let saved = call(&tools, "save_request", login).await.unwrap();
    assert_eq!(saved["action"], "added");
    assert!(!saved.to_string().contains("hunter2"), "{saved}");
    let me = json!({
        "collection": "Shop", "method": "GET", "url": format!("{base}/me?full=1"),
        "headers": {"Authorization": "Bearer {{token}}"},
        "tests": [{"type": "body", "operator": "jsonPathEquals", "target": "$.name", "expected": "Bob"}],
    });
    call(&tools, "save_request", me).await.unwrap();

    let run = call(&tools, "run_collection", json!({"collection": "Shop"}))
        .await
        .unwrap();
    assert_eq!(run["passed"], false, "{run}");
    assert_eq!(run["requests_run"], 2);
    assert_eq!(run["requests"][1]["status"], 200, "{run}");
    assert!(run.to_string().contains("Ada"), "{run}");
    assert!(!run.to_string().contains("secret-token-123"), "{run}");
    assert!(seen.lock().unwrap()[1].starts_with("GET /me?full=1 "));

    // Same endpoint written another way: updated, not added twice.
    let fixed = json!({
        "collection": "Shop", "method": "GET", "url": "{{baseUrl}}/me/", "name": "Profile",
        "replace_tests": true,
        "tests": [{"type": "body", "operator": "jsonPathEquals", "target": "$.name", "expected": "Ada"}],
    });
    let fixed = call(&tools, "save_request", fixed).await.unwrap();
    assert_eq!(fixed["action"], "updated");
    assert_eq!(
        fixed["request"]["headers"]["Authorization"],
        "Bearer {{token}}"
    );
    assert_eq!(fixed["request"]["params"]["full"], "1");
    let run = call(&tools, "run_collection", json!({"collection": "Shop"}))
        .await
        .unwrap();
    assert_eq!(run["passed"], true, "{run}");
    let list = call(&tools, "list_collections", json!({})).await.unwrap();
    assert_eq!(list["collections"][0]["requests"], 2);

    let one = json!({"collection": "Shop", "request": "log in"});
    let one = call(&tools, "send_request", one).await.unwrap();
    assert_eq!(one["passed"], true);
    assert!(!one.to_string().contains("secret-token-123"), "{one}");
}

#[tokio::test]
async fn only_approved_hosts_are_reached_even_through_a_redirect() {
    let (dir, tools) = tools(true, &["staging.test:8443"]);
    let (base, _) = api().await;
    call(
        &tools,
        "create_collection",
        json!({"name": "C", "variables": {"baseUrl": base, "other": "http://blocked.test"}}),
    )
    .await
    .unwrap();
    for (name, url) in [
        ("direct", "http://blocked.test/a"),
        ("variable", "{{other}}/b"),
        ("redirect", "/away"),
        ("lookalike", "http://localhost.blocked.test/c"),
    ] {
        let request = json!({"collection": "C", "method": "GET", "url": url, "name": name});
        call(&tools, "save_request", request).await.unwrap();
        let send = json!({"collection": "C", "request": name});
        let result = call(&tools, "send_request", send).await.unwrap();
        assert_eq!(result["passed"], false);
        assert!(
            result["error"].as_str().unwrap().contains("blocked.test")
                && result["error"].as_str().unwrap().contains("not approved"),
            "{name}: {result}"
        );
    }
    let access = access::Access::load(dir.path());
    assert!(access.check("staging.test", 8443).is_ok());
    assert!(access.check("staging.test", 443).is_err());
    assert!(access.check("[::1]", 80).is_ok());
    assert!(access.check("0.0.0.0", 80).is_err());
}

#[tokio::test]
async fn keeps_secrets_and_fields_it_does_not_know() {
    let (dir, tools) = tools(true, &[]);
    let document = json!({
        "version": 3, "name": "Mine", "authSecretsRef": "abc", "variables": [],
        "items": [{
            "type": "request", "id": "req_1", "name": "List", "method": "GET",
            "url": "http://localhost:1/items/:id", "future": {"x": 1},
            "headers": [{"key": "X-Api-Key", "value": "s3cr3t", "enabled": true}],
        }],
    });
    let store = htk_core::ApiStore::open(dir.path()).unwrap();
    store
        .save_collection(htk_core::CollectionDocument {
            id: String::new(),
            name: "Mine".into(),
            document: document.to_string(),
            updated_at_unix_ms: 0,
        })
        .unwrap();
    let get = json!({"collection": "Mine", "request": "List"});
    let shown = call(&tools, "get_collection", get).await.unwrap();
    assert_eq!(shown["headers"]["X-Api-Key"], "[redacted]");

    // The AI sends back what it was shown, plus one change.
    let update = json!({
        "collection": "Mine", "method": "GET", "url": "http://localhost:1/items/{id}",
        "headers": {"x-api-key": "[redacted]", "Accept": "text/plain"},
    });
    let updated = call(&tools, "save_request", update).await.unwrap();
    assert_eq!(updated["action"], "updated");
    let stored = &store.list_collections().unwrap()[0];
    let stored: Value = serde_json::from_str(&stored.document).unwrap();
    assert_eq!(stored["authSecretsRef"], "abc");
    assert_eq!(stored["items"][0]["future"]["x"], 1);
    assert_eq!(stored["items"][0]["headers"][0]["value"], "s3cr3t");
    assert_eq!(stored["items"][0]["headers"][1]["value"], "text/plain");

    for bad in [
        json!({"collection": "Mine", "method": "GET", "url": "/x"}),
        json!({"collection": "Mine", "method": "GET", "url": "http://localhost/x", "headers": {"A": "[redacted]"}}),
        json!({"collection": "Mine", "method": "GET", "url": "http://localhost/x", "tests": [{"type": "status", "operator": "contains"}]}),
        json!({"collection": "Mine", "method": "GET", "url": "http://localhost/x", "heders": {}}),
    ] {
        assert!(call(&tools, "save_request", bad).await.is_err());
    }
    assert_eq!(
        call(&tools, "list_collections", json!({})).await.unwrap()["collections"][0]["requests"],
        1
    );
}

#[tokio::test]
async fn asks_when_an_endpoint_is_saved_twice() {
    let (_dir, tools) = tools(true, &[]);
    call(&tools, "create_collection", json!({"name": "C"}))
        .await
        .unwrap();
    let save = |name: &str, separate: bool| {
        json!({"collection": "C", "method": "POST", "url": "http://localhost/login",
            "name": name, "separate_case": separate})
    };
    call(&tools, "save_request", save("Good", false))
        .await
        .unwrap();
    call(&tools, "save_request", save("Bad", true))
        .await
        .unwrap();
    let again = call(&tools, "save_request", save("Bad", false)).await;
    assert_eq!(again.unwrap()["action"], "updated");
    let unclear = call(&tools, "save_request", save("Third", false)).await;
    assert!(unclear.unwrap_err().contains("more than once"));
}

async fn exchange(tools: Arc<tools::Tools>, input: &str) -> Vec<Value> {
    let (writer, mut reader) = tokio::io::duplex(1 << 20);
    run(tools, BufReader::new(input.as_bytes()), writer)
        .await
        .unwrap();
    let mut output = String::new();
    reader.read_to_string(&mut output).await.unwrap();
    let mut answers: Vec<Value> = output
        .lines()
        .map(|line| serde_json::from_str(line).unwrap())
        .collect();
    answers.sort_by_key(|answer| answer["id"].as_i64());
    answers
}

#[tokio::test]
async fn speaks_the_old_and_the_new_protocol() {
    let (_dir, tools) = tools(true, &[]);
    let old = exchange(
        Arc::clone(&tools),
        concat!(
            r#"{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18"}}"#,
            "\n",
            r#"{"jsonrpc":"2.0","method":"notifications/initialized"}"#,
            "\n\nnot json\n",
            r#"{"jsonrpc":"2.0","id":2,"method":"tools/list"}"#,
            "\n",
            r#"{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"list_collections"}}"#,
            "\n",
            r#"{"jsonrpc":"2.0","id":4,"method":"tools/call","params":{"name":"nope"}}"#,
            "\n",
            r#"{"jsonrpc":"2.0","id":5,"method":"ping"}"#,
        ),
    )
    .await;
    assert_eq!(old.len(), 6, "{old:?}");
    assert_eq!(old[0]["error"]["code"], PARSE_ERROR);
    assert_eq!(old[1]["result"]["protocolVersion"], "2025-06-18");
    assert_eq!(old[2]["result"]["tools"].as_array().unwrap().len(), 7);
    assert!(old[2]["result"].get("resultType").is_none());
    assert_eq!(old[3]["result"]["isError"], false);
    assert_eq!(old[4]["error"]["code"], INVALID_PARAMS);

    let request = |id: u8, method: &str, version: &str| {
        json!({"jsonrpc": "2.0", "id": id, "method": method, "params": {"_meta": {
            "io.modelcontextprotocol/protocolVersion": version,
            "io.modelcontextprotocol/clientCapabilities": {},
        }}})
        .to_string()
    };
    let input = [
        request(1, "server/discover", MODERN_VERSION),
        request(2, "tools/list", MODERN_VERSION),
        request(3, "server/discover", "1900-01-01"),
        request(4, "ping", MODERN_VERSION),
    ]
    .join("\n");
    let new = exchange(tools, &input).await;
    assert_eq!(new[0]["result"]["supportedVersions"][0], MODERN_VERSION);
    assert_eq!(new[0]["result"]["resultType"], "complete");
    assert_eq!(new[1]["result"]["cacheScope"], "public");
    assert_eq!(new[2]["error"]["code"], UNSUPPORTED_VERSION);
    assert_eq!(new[3]["error"]["code"], METHOD_NOT_FOUND);
}

#[test]
fn hides_tokens_in_text() {
    assert_eq!(
        tools::mask_tokens("a eyJhbGci.eyJzdWIi.c2ln, eyJust text"),
        "a [redacted], eyJust text"
    );
    assert_eq!(
        tools::mask_body("user=a&password=b"),
        "user=a&password=[redacted]"
    );
    assert!(tools::mask_body(r#"{"password":"{{pw}}"}"#).contains("{{pw}}"));
}
