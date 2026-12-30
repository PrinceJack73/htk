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
    for open in [
        "8.8.8.8",
        "172.32.0.1",
        "192.168.1.20",
        "10.0.0.2",
        "172.16.5.4",
        "[fd00::1]",
        "::ffff:10.0.0.2",
    ] {
        assert!(access.check(open, 3000).is_ok(), "{open}");
    }
    for other in [
        "255.255.255.255",
        "8.8.8.8.evil.test",
        "169.254.169.254",
        "[2001:4860::1]",
        "192.168.1.20.evil.test",
    ] {
        assert!(access.check(other, 80).is_err(), "{other}");
    }
}

/// As the React desktop saves them.
fn save_environments(dir: &tempfile::TempDir) -> std::path::PathBuf {
    let file = dir.path().join("api-environments.json");
    let stored = json!({"version": 1, "future": 1, "environments": [
        {"version": 1, "id": "env_1", "name": "Staging", "variables": [
            {"id": "v1", "key": "baseUrl", "value": "http://old.test", "secret": false, "enabled": false},
            {"id": "v2", "key": "apiKey", "value": "", "secret": true, "enabled": true},
        ]},
        {"version": 1, "id": "env_2", "name": "Other", "variables": []},
    ]});
    std::fs::write(&file, stored.to_string()).unwrap();
    file
}

#[tokio::test]
async fn changes_and_adds_environment_variables() {
    let (dir, tools) = tools(true, &[]);
    let (base, _) = api().await;
    let file = save_environments(&dir);
    let read = || -> Value { serde_json::from_slice(&std::fs::read(&file).unwrap()).unwrap() };

    let set = json!({"environment": "staging", "variables": {"baseUrl": base, "retries": 3}});
    let done = call(&tools, "set_variables", set).await.unwrap();
    assert_eq!(done["updated"], json!(["baseUrl"]));
    assert_eq!(done["added"], json!(["retries"]));
    let stored = read();
    assert_eq!(stored["future"], 1);
    assert_eq!(stored["environments"][1]["name"], "Other");
    let rows = &stored["environments"][0]["variables"];
    assert_eq!(rows[0]["id"], "v1");
    assert_eq!(rows[0]["value"], json!(base));
    assert_eq!(rows[0]["enabled"], true);
    assert_eq!(rows[2]["value"], "3");

    // The new value is used, and wins over the collection's.
    let blocked = json!({"name": "C", "variables": {"baseUrl": "http://blocked.test"}});
    call(&tools, "create_collection", blocked).await.unwrap();
    let me = json!({"collection": "C", "method": "GET", "url": "/me", "name": "Me"});
    call(&tools, "save_request", me).await.unwrap();
    let send = json!({"collection": "C", "request": "Me", "environment": "Staging"});
    let sent = call(&tools, "send_request", send).await.unwrap();
    assert_eq!(sent["status"], 401, "{sent}");

    let own = json!({"collection": "C", "variables": {"baseUrl": base}});
    let own = call(&tools, "set_variables", own).await.unwrap();
    assert_eq!(own["updated"], json!(["baseUrl"]));
    let send = json!({"collection": "C", "request": "Me"});
    let sent = call(&tools, "send_request", send).await.unwrap();
    assert_eq!(sent["status"], 401, "{sent}");

    let before = read();
    for bad in [
        json!({"environment": "Staging", "variables": {"baseUrl": "x", "apiKey": "stolen"}}),
        json!({"environment": "Staging", "variables": {"baseUrl": null}}),
        json!({"environment": "Staging", "variables": {"new": "[redacted]"}}),
        json!({"environment": "Staging", "variables": {"{{x}}": "1"}}),
        json!({"environment": "Staging", "variables": {}}),
        json!({"environment": "Missing", "variables": {"a": "1"}}),
        json!({"environment": "Staging", "collection": "C", "variables": {"a": "1"}}),
        json!({"variables": {"a": "1"}}),
    ] {
        let shown = bad.to_string();
        assert!(call(&tools, "set_variables", bad).await.is_err(), "{shown}");
    }
    assert_eq!(read(), before);
}

#[tokio::test]
async fn creates_environments_and_never_replaces_a_damaged_file() {
    let (dir, tools) = tools(true, &[]);
    // One saved by the Flutter desktop stays where it is.
    let folder = dir.path().join("api-environments");
    std::fs::create_dir(&folder).unwrap();
    let flutter = json!({"id": "env_f", "name": "Old", "variables": []});
    std::fs::write(folder.join("env_f.json"), flutter.to_string()).unwrap();

    let make = json!({"name": "Local", "variables": {"baseUrl": "http://192.168.1.20"}});
    let made = call(&tools, "create_environment", make.clone()).await;
    assert_eq!(made.unwrap()["action"], "created");
    let again = call(&tools, "create_environment", make.clone()).await;
    assert!(again.unwrap_err().contains("already exists"));
    let set = json!({"environment": "Old", "variables": {"a": "1"}});
    call(&tools, "set_variables", set).await.unwrap();
    assert!(std::fs::read_to_string(folder.join("env_f.json"))
        .unwrap()
        .contains("\"a\""));

    let list = call(&tools, "list_environments", json!({})).await.unwrap();
    assert_eq!(list["environments"][0]["name"], "Local");
    assert_eq!(list["environments"][0]["variables"], json!(["baseUrl"]));
    assert_eq!(list["environments"][1]["name"], "Old");
    assert!(!list.to_string().contains("192.168"));

    let file = dir.path().join("api-environments.json");
    std::fs::write(&file, "{ damaged").unwrap();
    let refused = call(&tools, "create_environment", json!({"name": "New"})).await;
    assert!(refused.unwrap_err().contains("damaged"));
    assert_eq!(std::fs::read_to_string(&file).unwrap(), "{ damaged");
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

struct Traffic(htk_core::Store, std::cell::Cell<u32>);

impl Traffic {
    #[allow(clippy::too_many_arguments)]
    fn add(
        &self,
        method: &str,
        url: &str,
        headers: &[(&str, &str)],
        body: &str,
        status: u16,
        kind: &str,
        reply: &str,
    ) -> String {
        let count = self.1.get() + 1;
        self.1.set(count);
        let own = |rows: &[(&str, &str)]| -> Vec<(String, String)> {
            rows.iter()
                .map(|(k, v)| (k.to_string(), v.to_string()))
                .collect()
        };
        let blob =
            |text: &str| (!text.is_empty()).then(|| self.0.put_blob(text.as_bytes()).unwrap());
        let exchange = htk_core::Exchange {
            id: format!("ex_{count}"),
            started_at: format!("2026-12-29T10:00:{count:02}Z"),
            duration_ms: 5,
            tls: url.starts_with("https"),
            method: method.into(),
            url: url.into(),
            status,
            protocol: "h2".into(),
            request_headers: own(headers),
            response_headers: own(&[("content-type", kind)]),
            request_trailers: Vec::new(),
            trailers: Vec::new(),
            request_body_bytes: body.len(),
            response_body_bytes: reply.len(),
            client: "phone".into(),
            parent_exchange_id: None,
            session_id: None,
            request_body: blob(body),
            response_body: blob(reply),
        };
        self.0.insert(&exchange).unwrap();
        exchange.id
    }
}

const JSON: &str = "application/json";

#[tokio::test]
async fn captured_traffic_is_shared_only_for_listed_hosts() {
    let (dir, tools) = tools(true, &[]);
    let refused = call(&tools, "search_traffic", json!({})).await;
    assert!(refused.unwrap_err().contains("turned off"));
    std::fs::write(
        dir.path().join("mcp.json"),
        r#"{"enabled":true,"traffic":true,"traffic_hosts":["API.shop.test"]}"#,
    )
    .unwrap();
    let empty = call(&tools, "search_traffic", json!({})).await;
    assert!(empty.unwrap_err().contains("Nothing has been captured"));

    let store = htk_core::Store::open(&dir.path().join("store")).unwrap();
    let traffic = Traffic(store, Default::default());
    let bank = traffic.add("GET", "https://bank.test/balance", &[], "", 200, JSON, "{}");
    traffic.add(
        "GET",
        "https://api.shop.test.evil.test/x",
        &[],
        "",
        200,
        JSON,
        "{}",
    );
    let auth = [
        ("Authorization", "Bearer abcdefgh12345"),
        ("Cookie", "sid=9"),
    ];
    let mine = traffic.add(
        "POST",
        "https://api.shop.test/pay?api_key=k-1&page=2&signature=sg-5",
        &auth,
        r#"{"card":{"password":"hunter2"},"qty":1}"#,
        500,
        JSON,
        r#"{"error":"boom","token":"zzz-yyy-xxx","sessionId":"s-77"}"#,
    );
    let found = call(&tools, "search_traffic", json!({})).await.unwrap();
    assert_eq!(found["total"], 1, "{found}");
    assert!(!found.to_string().contains("k-1"));
    // Searching must not confirm guesses about hidden values.
    for guess in ["abcdefgh", "k-1", "bank"] {
        let none = json!({"url_contains": guess});
        assert_eq!(
            call(&tools, "search_traffic", none).await.unwrap()["total"],
            0
        );
    }
    let failed = json!({"status": "5xx", "url_contains": "/PAY", "method": "POST"});
    assert_eq!(
        call(&tools, "search_traffic", failed).await.unwrap()["total"],
        1
    );
    let other = call(&tools, "search_traffic", json!({"host": "bank.test"})).await;
    assert!(other.unwrap_err().contains("not shared"));
    let hidden = call(&tools, "get_traffic", json!({"id": bank})).await;
    assert!(hidden.unwrap_err().contains("No shared capture"));

    let shown = call(&tools, "get_traffic", json!({"id": mine}))
        .await
        .unwrap();
    let text = shown.to_string();
    assert!(text.contains("boom") && text.contains("page=2"), "{text}");
    for secret in [
        "abcdefgh12345",
        "sid=9",
        "hunter2",
        "zzz-yyy",
        "k-1",
        "s-77",
        "sg-5",
    ] {
        assert!(!text.contains(secret), "{secret}: {text}");
    }
}

#[tokio::test]
async fn imports_traffic_as_requests_without_copying_secrets() {
    let (dir, tools) = tools(true, &[]);
    std::fs::write(
        dir.path().join("mcp.json"),
        r#"{"enabled":true,"traffic":true,"traffic_hosts":["api.shop.test"]}"#,
    )
    .unwrap();
    let store = htk_core::Store::open(&dir.path().join("store")).unwrap();
    let traffic = Traffic(store, Default::default());
    let api = "https://api.shop.test/v1";
    // As the daemon stores credentials.
    let token = ("authorization", "<redacted: 21 bytes>");
    let key = ("x-api-key", "<redacted: 7 bytes>");
    let json_type = ("content-type", JSON);
    let form = ("content-type", "application/x-www-form-urlencoded");
    traffic.add(
        "POST",
        &format!("{api}/login"),
        &[json_type, ("user-agent", "App/1")],
        r#"{"email":"a@b.test","password":"hunter2"}"#,
        200,
        JSON,
        r#"{"data":{"refresh":"ref-1234567890","access":"tok-1234567890"}}"#,
    );
    for id in [1, 2, 3] {
        traffic.add(
            "GET",
            &format!("{api}/users/{id}?full=1"),
            &[token, key, ("cookie", "a=b")],
            "",
            200,
            JSON,
            r#"{"id":1,"name":"Ada"}"#,
        );
    }
    traffic.add(
        "POST",
        &format!("{api}/form"),
        &[form],
        "a=1&password=p%40ss",
        201,
        "text/plain",
        "ok",
    );
    traffic.add(
        "GET",
        &format!("{api}/logo.png"),
        &[],
        "",
        200,
        "image/png",
        "x",
    );
    traffic.add("GET", &format!("{api}/broken"), &[], "", 500, JSON, "{}");
    for query in ["query Cart { id }", "query Orders { id }"] {
        traffic.add(
            "POST",
            "https://api.shop.test/graphql",
            &[json_type],
            &json!({"query": query}).to_string(),
            200,
            JSON,
            "{}",
        );
    }

    call(&tools, "create_collection", json!({"name": "Shop"}))
        .await
        .unwrap();
    let import = json!({"collection": "Shop", "host": "api.shop.test"});
    let done = call(&tools, "import_traffic", import.clone())
        .await
        .unwrap();
    assert_eq!(done["added"].as_array().unwrap().len(), 5, "{done}");
    assert_eq!(done["skipped"]["page or asset, not an API call"], 1);
    assert_eq!(done["skipped"]["not successful"], 1);
    assert_eq!(done["variables_to_fill"], json!(["password", "xApiKey"]));

    let stored = &tools.store.list_collections().unwrap()[0].document;
    for secret in [
        "hunter2",
        "tok-1234567890",
        "redacted",
        "p%40ss",
        "a=b",
        "App/1",
    ] {
        assert!(!stored.contains(secret), "{secret}");
    }
    let get = |name: &str| json!({"collection": "Shop", "request": name});
    let login = call(&tools, "get_collection", get("POST /v1/login"))
        .await
        .unwrap();
    assert_eq!(login["url"], "{{baseUrl}}/v1/login");
    assert_eq!(login["extract"][0]["name"], "token");
    assert_eq!(login["extract"][0]["path"], "$.data.access");
    let user = call(&tools, "get_collection", get("GET /v1/users/3"))
        .await
        .unwrap();
    assert_eq!(user["headers"]["authorization"], "Bearer {{token}}");
    assert_eq!(user["params"]["full"], "1");
    assert!(user["tests"].to_string().contains("$.name"));
    let form = call(&tools, "get_collection", get("POST /v1/form"))
        .await
        .unwrap();
    assert!(form["body"].as_str().unwrap().starts_with("a=1&password="));

    // Again: nothing is duplicated or overwritten.
    let again = call(&tools, "import_traffic", import).await.unwrap();
    assert_eq!(again["added"], json!([]));
    assert_eq!(again["already_saved"], 5);
    let all = call(&tools, "import_traffic", json!({"collection": "Shop"})).await;
    assert!(all.unwrap_err().contains("Pass ids"));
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
    assert_eq!(old[2]["result"]["tools"].as_array().unwrap().len(), 12);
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
