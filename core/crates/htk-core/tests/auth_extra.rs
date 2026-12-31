//! Integration coverage for extended Digest options and NTLMv2 handshakes.

use std::{
    collections::BTreeMap,
    net::SocketAddr,
    sync::{Arc, Mutex},
    time::Duration,
};

use base64::Engine as _;
use htk_core::{
    api_client::{ApiClient, RequestSpec},
    init_crypto,
    upstream::UpstreamPool,
    ApiResponse,
};
use md5::{Digest as _, Md5};
use sha2::{Sha256, Sha512_256};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::{TcpListener, TcpStream},
};

fn client() -> ApiClient {
    init_crypto();
    ApiClient::new(Arc::new(UpstreamPool::default()), None)
}

#[derive(Debug, Clone)]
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
}

async fn read_http_request(stream: &mut TcpStream, buffer: &mut Vec<u8>) -> Option<Seen> {
    loop {
        if let Some(index) = buffer.windows(4).position(|window| window == b"\r\n\r\n") {
            let head_end = index + 4;
            let head = String::from_utf8_lossy(&buffer[..index]).to_string();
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
            if buffer.len() < head_end + length {
                let mut chunk = [0u8; 4096];
                let read = stream.read(&mut chunk).await.ok()?;
                if read == 0 {
                    return None;
                }
                buffer.extend_from_slice(&chunk[..read]);
                continue;
            }
            let body = buffer[head_end..head_end + length].to_vec();
            buffer.drain(..head_end + length);
            return Some(Seen {
                method,
                path,
                headers,
                body,
            });
        }
        let mut chunk = [0u8; 4096];
        let read = stream.read(&mut chunk).await.ok()?;
        if read == 0 {
            return None;
        }
        buffer.extend_from_slice(&chunk[..read]);
    }
}

fn response_keepalive(status: &str, headers: &[(&str, &str)], body: &[u8]) -> Vec<u8> {
    let mut out = format!("HTTP/1.1 {status}\r\n");
    for (name, value) in headers {
        out.push_str(&format!("{name}: {value}\r\n"));
    }
    out.push_str(&format!(
        "Content-Length: {}\r\nConnection: keep-alive\r\n\r\n",
        body.len()
    ));
    let mut bytes = out.into_bytes();
    bytes.extend_from_slice(body);
    bytes
}

// --- Digest -----------------------------------------------------------------

fn digest_hash(algorithm: &str, data: &[u8]) -> String {
    let bytes = match algorithm {
        "SHA-256" | "SHA-256-sess" => Sha256::digest(data).to_vec(),
        "SHA-512-256" | "SHA-512-256-sess" => Sha512_256::digest(data).to_vec(),
        _ => Md5::digest(data).to_vec(),
    };
    bytes.iter().map(|byte| format!("{byte:02x}")).collect()
}

fn parse_auth_params(header: &str) -> BTreeMap<String, String> {
    let rest = header
        .strip_prefix("Digest ")
        .or_else(|| header.strip_prefix("digest "))
        .expect("digest header");
    let mut params = BTreeMap::new();
    let mut key = String::new();
    let mut value = String::new();
    let mut quoted = false;
    let mut escape = false;
    let mut in_key = true;
    for character in rest.chars() {
        if escape {
            value.push(character);
            escape = false;
        } else if quoted && character == '\\' {
            escape = true;
        } else if character == '"' {
            quoted = !quoted;
        } else if !quoted && character == '=' && in_key {
            in_key = false;
        } else if !quoted && character == ',' {
            params.insert(key.trim().to_string(), value.trim().to_string());
            key.clear();
            value.clear();
            in_key = true;
        } else if in_key {
            key.push(character);
        } else {
            value.push(character);
        }
    }
    if !key.trim().is_empty() {
        params.insert(key.trim().to_string(), value.trim().to_string());
    }
    params
}

fn verify_digest_header(request: &Seen, header: &str, algorithm: &str, qop: &str) -> bool {
    let params = parse_auth_params(header);
    let Some(response) = params.get("response") else {
        return false;
    };
    if params.get("algorithm").map(String::as_str) != Some(algorithm) {
        return false;
    }
    let username = params.get("username").cloned().unwrap_or_default();
    let realm = params.get("realm").cloned().unwrap_or_default();
    let nonce = params.get("nonce").cloned().unwrap_or_default();
    let cnonce = params.get("cnonce").cloned().unwrap_or_default();
    let nc = params.get("nc").cloned().unwrap_or_default();
    let mut ha1 = digest_hash(algorithm, format!("{username}:{realm}:Password").as_bytes());
    if algorithm.ends_with("-sess") {
        ha1 = digest_hash(algorithm, format!("{ha1}:{nonce}:{cnonce}").as_bytes());
    }
    let ha2 = if qop == "auth-int" {
        let entity = digest_hash(algorithm, &request.body);
        digest_hash(
            algorithm,
            format!("{}:{}:{entity}", request.method, request.path).as_bytes(),
        )
    } else {
        digest_hash(
            algorithm,
            format!("{}:{}", request.method, request.path).as_bytes(),
        )
    };
    let expected = if params.contains_key("qop") {
        digest_hash(
            algorithm,
            format!("{ha1}:{nonce}:{nc}:{cnonce}:{qop}:{ha2}").as_bytes(),
        )
    } else {
        digest_hash(algorithm, format!("{ha1}:{nonce}:{ha2}").as_bytes())
    };
    &expected == response
}

async fn digest_origin(
    algorithm: &'static str,
    qop: &'static str,
    challenge_algorithm: &'static str,
    challenge_qop: Option<&'static str>,
) -> (SocketAddr, Arc<Mutex<Vec<Seen>>>) {
    let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
    let addr = listener.local_addr().expect("addr");
    let seen = Arc::new(Mutex::new(Vec::new()));
    let recorded = Arc::clone(&seen);
    tokio::spawn(async move {
        loop {
            let Ok((mut socket, _)) = listener.accept().await else {
                return;
            };
            let recorded = Arc::clone(&recorded);
            tokio::spawn(async move {
                let mut buffer = Vec::new();
                let Some(request) = read_http_request(&mut socket, &mut buffer).await else {
                    return;
                };
                let challenge = match challenge_qop {
                    Some(_) => format!(
                        r#"Digest realm="test", nonce="nonce123", qop="{}", algorithm={challenge_algorithm}, opaque="opaque""#,
                        challenge_qop.unwrap()
                    ),
                    None => format!(
                        r#"Digest realm="test", nonce="nonce123", algorithm={challenge_algorithm}"#
                    ),
                };
                let authorized = request
                    .header("authorization")
                    .is_some_and(|header| verify_digest_header(&request, header, algorithm, qop));
                let reply = if authorized {
                    response_keepalive("200 OK", &[], b"digest-ok")
                } else {
                    response_keepalive(
                        "401 Unauthorized",
                        &[("WWW-Authenticate", &challenge)],
                        b"auth required",
                    )
                };
                let _ = socket.write_all(&reply).await;
                let _ = socket.shutdown().await;
                recorded.lock().expect("seen").push(request);
            });
        }
    });
    (addr, seen)
}

async fn send_digest(addr: SocketAddr, auth: serde_json::Value) -> ApiResponse {
    let spec = RequestSpec::parse(&format!(
        r#"{{"method":"POST","url":"http://{addr}/sess","body":{{"mode":"raw","text":"payload"}},"auth":{auth}}}"#
    ))
    .expect("spec");
    client().send(&spec).await
}

#[tokio::test]
async fn digest_supports_sha512_256_sess_auth_int_and_server_algorithm_override() {
    let (addr, seen) = digest_origin(
        "SHA-512-256-sess",
        "auth-int",
        "SHA-512-256-sess",
        Some("auth-int"),
    )
    .await;
    let result = send_digest(
        addr,
        serde_json::json!({
            "type": "digest",
            "username": "u",
            "password": "Password",
            "algorithm": "SHA-512-256-sess",
            "qop": "auth-int"
        }),
    )
    .await;
    assert_eq!(result.status, 200, "{:?}", result.error);
    assert!(result.error.is_none());
    assert_eq!(result.body, b"digest-ok");
    let seen = seen.lock().expect("seen").clone();
    assert_eq!(seen.len(), 2);
    assert!(seen[0].header("authorization").is_none());
    assert!(seen[1]
        .header("authorization")
        .is_some_and(|header| header.starts_with("Digest ")));
    assert_eq!(seen[1].body, b"payload");

    // The server's advertised algorithm/QOP wins over the request defaults.
    let (addr, _) = digest_origin("SHA-256", "auth-int", "SHA-256", Some("auth-int")).await;
    let result = send_digest(
        addr,
        serde_json::json!({
            "type": "digest",
            "username": "u",
            "password": "Password",
            "algorithm": "MD5",
            "qop": "auth"
        }),
    )
    .await;
    assert_eq!(result.status, 200, "{:?}", result.error);
    assert!(result.error.is_none());

    // Legacy no-qop challenge with MD5-sess.
    let (addr, _) = digest_origin("MD5-sess", "auth", "MD5-sess", None).await;
    let result = send_digest(
        addr,
        serde_json::json!({
            "type": "digest",
            "username": "u",
            "password": "Password",
            "algorithm": "MD5-sess",
            "qop": "auth"
        }),
    )
    .await;
    assert_eq!(result.status, 200, "{:?}", result.error);
    assert!(result.error.is_none());
}

#[tokio::test]
async fn digest_disable_retry_returns_the_first_401() {
    let (addr, seen) = digest_origin("MD5", "auth", "MD5", Some("auth")).await;
    let result = send_digest(
        addr,
        serde_json::json!({
            "type": "digest",
            "username": "u",
            "password": "Password",
            "disable_retry": true
        }),
    )
    .await;
    assert_eq!(result.status, 401);
    assert!(result.error.is_none());
    assert_eq!(seen.lock().expect("seen").len(), 1);
}

// --- NTLM -------------------------------------------------------------------

fn ntlm_type2_message() -> Vec<u8> {
    let mut out = Vec::new();
    out.extend_from_slice(b"NTLMSSP\0");
    out.extend_from_slice(&2u32.to_le_bytes());
    out.extend_from_slice(&[0u8; 8]); // target name security buffer
    let flags: u32 = 0x0000_0001 | 0x0000_0200 | 0x0008_0000 | 0x0080_0000;
    out.extend_from_slice(&flags.to_le_bytes());
    out.extend_from_slice(&[1, 2, 3, 4, 5, 6, 7, 8]); // server challenge
    out.extend_from_slice(&[0u8; 8]); // context
    let target_info = [0u8; 4]; // MsvAvEOL
    out.extend_from_slice(&(target_info.len() as u16).to_le_bytes());
    out.extend_from_slice(&(target_info.len() as u16).to_le_bytes());
    out.extend_from_slice(&48u32.to_le_bytes());
    out.extend_from_slice(&target_info);
    out
}

fn hmac_md5(key: &[u8], data: &[u8]) -> [u8; 16] {
    let mut key_block = [0u8; 64];
    if key.len() > 64 {
        key_block[..16].copy_from_slice(&Md5::digest(key));
    } else {
        key_block[..key.len()].copy_from_slice(key);
    }
    let mut ipad = [0u8; 64];
    let mut opad = [0u8; 64];
    for index in 0..64 {
        ipad[index] = key_block[index] ^ 0x36;
        opad[index] = key_block[index] ^ 0x5c;
    }
    let mut inner = Md5::new();
    inner.update(ipad);
    inner.update(data);
    let inner = inner.finalize();
    let mut outer = Md5::new();
    outer.update(opad);
    outer.update(inner);
    let out = outer.finalize();
    let mut bytes = [0u8; 16];
    bytes.copy_from_slice(&out);
    bytes
}

fn utf16(text: &str) -> Vec<u8> {
    let mut out = Vec::new();
    for unit in text.encode_utf16() {
        out.extend_from_slice(&unit.to_le_bytes());
    }
    out
}

fn verify_type3(message: &[u8]) -> bool {
    if message.len() < 64 || &message[..8] != b"NTLMSSP\0" {
        return false;
    }
    if u32::from_le_bytes(message[8..12].try_into().unwrap()) != 3 {
        return false;
    }
    let read_buf = |offset: usize| -> (usize, usize) {
        let len = u16::from_le_bytes(message[offset..offset + 2].try_into().unwrap()) as usize;
        let start =
            u32::from_le_bytes(message[offset + 4..offset + 8].try_into().unwrap()) as usize;
        (start, len)
    };
    let (nt_offset, nt_len) = read_buf(20);
    if nt_offset + nt_len > message.len() || nt_len < 16 {
        return false;
    }
    let nt_response = &message[nt_offset..nt_offset + nt_len];
    let proof = &nt_response[..16];
    let blob = &nt_response[16..];
    // Known NT hash for "Password".
    let nt_hash = [
        0x88, 0x46, 0xf7, 0xea, 0xee, 0x8f, 0xb1, 0x17, 0xad, 0x06, 0xbd, 0xd8, 0x30, 0xb7, 0x58,
        0x6c,
    ];
    let v2_hash = hmac_md5(&nt_hash, &utf16("USERDomain"));
    let mut proof_input = vec![1, 2, 3, 4, 5, 6, 7, 8];
    proof_input.extend_from_slice(blob);
    let expected = hmac_md5(&v2_hash, &proof_input);
    proof == expected
}

#[tokio::test]
async fn ntlm_v2_completes_three_message_handshake_on_one_connection() {
    let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
    let addr = listener.local_addr().expect("addr");
    let seen = Arc::new(Mutex::new(Vec::new()));
    let recorded = Arc::clone(&seen);
    tokio::spawn(async move {
        let Ok((mut socket, _)) = listener.accept().await else {
            return;
        };
        let mut buffer = Vec::new();
        let type2 = base64::engine::general_purpose::STANDARD.encode(ntlm_type2_message());
        let mut authenticated = false;
        for step in 0..3 {
            let Some(request) = read_http_request(&mut socket, &mut buffer).await else {
                break;
            };
            recorded.lock().expect("seen").push(request.clone());
            let reply = match step {
                0 => response_keepalive(
                    "401 Unauthorized",
                    &[("WWW-Authenticate", "NTLM")],
                    b"need ntlm",
                ),
                1 => {
                    let header = request.header("authorization").unwrap_or_default();
                    assert!(header.starts_with("NTLM "), "got {header}");
                    let bytes = base64::engine::general_purpose::STANDARD
                        .decode(header.trim_start_matches("NTLM "))
                        .expect("type1 base64");
                    assert_eq!(&bytes[..8], b"NTLMSSP\0");
                    assert_eq!(u32::from_le_bytes(bytes[8..12].try_into().unwrap()), 1);
                    response_keepalive(
                        "401 Unauthorized",
                        &[("WWW-Authenticate", &format!("NTLM {type2}"))],
                        b"challenge",
                    )
                }
                _ => {
                    let header = request.header("authorization").unwrap_or_default();
                    assert!(header.starts_with("NTLM "), "got {header}");
                    let bytes = base64::engine::general_purpose::STANDARD
                        .decode(header.trim_start_matches("NTLM "))
                        .expect("type3 base64");
                    assert!(verify_type3(&bytes), "Type 3 proof did not verify");
                    assert_eq!(request.body, b"hello");
                    authenticated = true;
                    response_keepalive("200 OK", &[], b"ntlm-ok")
                }
            };
            if socket.write_all(&reply).await.is_err() {
                break;
            }
        }
        assert!(authenticated, "handshake did not reach Type 3");
        let _ = socket.shutdown().await;
    });

    let spec = RequestSpec::parse(&format!(
        r#"{{"method":"POST","url":"http://{addr}/protected","body":{{"mode":"raw","text":"hello"}},"auth":{{"type":"ntlm","username":"User","password":"password","domain":"Domain","workstation":"WS"}}}}"#
    ))
    .expect("spec");
    let result = tokio::time::timeout(Duration::from_secs(5), client().send(&spec))
        .await
        .expect("timeout");
    assert_eq!(result.status, 200, "{:?}", result.error);
    assert!(result.error.is_none(), "{:?}", result.error);
    assert_eq!(result.body, b"ntlm-ok");
    let seen = seen.lock().expect("seen").clone();
    assert_eq!(seen.len(), 3);
    assert!(seen[0].header("authorization").is_none());
    assert!(seen[0].body.is_empty());
    assert!(seen[1]
        .header("authorization")
        .is_some_and(|h| h.starts_with("NTLM ")));
    assert!(seen[1].body.is_empty());
    assert!(seen[2]
        .header("authorization")
        .is_some_and(|h| h.starts_with("NTLM ")));
    assert_eq!(seen[2].body, b"hello");
}

#[test]
fn parses_digest_options_ntlm_and_rejects_invalid_values() {
    let digest = RequestSpec::parse(
        r#"{"method":"GET","url":"https://example.test/x","auth":{"type":"digest","username":"u","password":"p","algorithm":"SHA-512-256-sess","qop":"auth-int","disable_retry":true}}"#,
    )
    .expect("digest");
    assert_eq!(
        digest.auth,
        htk_core::RequestAuth::Digest {
            username: "u".to_string(),
            password: "p".to_string(),
            algorithm: "SHA-512-256-sess".to_string(),
            qop: "auth-int".to_string(),
            disable_retry: true,
        }
    );
    let ntlm = RequestSpec::parse(
        r#"{"method":"GET","url":"https://example.test/x","auth":{"type":"ntlm","username":"u","password":"top-secret","domain":"CORP","workstation":"WS"}}"#,
    )
    .expect("ntlm");
    assert_eq!(
        ntlm.auth,
        htk_core::RequestAuth::Ntlm {
            username: "u".to_string(),
            password: "top-secret".to_string(),
            domain: "CORP".to_string(),
            workstation: "WS".to_string(),
        }
    );
    let debug = format!("{:?}", ntlm);
    assert!(!debug.contains("top-secret"), "{debug}");
    assert!(debug.contains("[redacted]"), "{debug}");
    assert!(RequestSpec::parse(
        r#"{"method":"GET","url":"https://example.test/x","auth":{"type":"digest","username":"u","algorithm":"SHA-384"}}"#
    )
    .is_err());
    assert!(RequestSpec::parse(
        r#"{"method":"GET","url":"https://example.test/x","auth":{"type":"digest","username":"u","qop":"auth-conf"}}"#
    )
    .is_err());
    assert!(RequestSpec::parse(
        r#"{"method":"GET","url":"https://example.test/x","auth":{"type":"ntlm","password":"p"}}"#
    )
    .is_err());
}
