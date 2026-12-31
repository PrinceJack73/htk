//! HTTP Digest authentication (RFC 7616) for the API testing client.
//!
//! Supports the six Requestly/Postman algorithm choices (`MD5`, `MD5-sess`,
//! `SHA-256`, `SHA-256-sess`, `SHA-512-256`, `SHA-512-256-sess`), both `auth`
//! and `auth-int` QOPs, and the legacy no-QOP form. Challenges and credentials
//! are never logged: [`DigestChallenge`] and the returned header are only ever
//! handed to the transport.

use std::collections::hash_map::RandomState;
use std::hash::{BuildHasher, Hasher};
use std::time::{SystemTime, UNIX_EPOCH};

use md5::{Digest as _, Md5};
use sha2::{Sha256, Sha512_256};

/// Hash / session variant used by a Digest challenge.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DigestAlgorithm {
    Md5,
    Md5Sess,
    Sha256,
    Sha256Sess,
    Sha512_256,
    Sha512_256Sess,
}

impl DigestAlgorithm {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Md5 => "MD5",
            Self::Md5Sess => "MD5-sess",
            Self::Sha256 => "SHA-256",
            Self::Sha256Sess => "SHA-256-sess",
            Self::Sha512_256 => "SHA-512-256",
            Self::Sha512_256Sess => "SHA-512-256-sess",
        }
    }

    pub fn parse(value: &str) -> Result<Self, String> {
        let normalized = value.trim().trim_matches('"');
        match normalized.to_ascii_lowercase().as_str() {
            "md5" => Ok(Self::Md5),
            "md5-sess" => Ok(Self::Md5Sess),
            "sha-256" | "sha256" => Ok(Self::Sha256),
            "sha-256-sess" | "sha256-sess" => Ok(Self::Sha256Sess),
            "sha-512-256" | "sha512-256" => Ok(Self::Sha512_256),
            "sha-512-256-sess" | "sha512-256-sess" => Ok(Self::Sha512_256Sess),
            _ => Err(format!(
                "unsupported digest algorithm {value:?} (expected MD5, MD5-sess, SHA-256, SHA-256-sess, SHA-512-256 or SHA-512-256-sess)"
            )),
        }
    }

    pub fn is_sess(self) -> bool {
        matches!(
            self,
            Self::Md5Sess | Self::Sha256Sess | Self::Sha512_256Sess
        )
    }

    fn hash_bytes(self, data: &[u8]) -> Vec<u8> {
        match self {
            Self::Md5 | Self::Md5Sess => Md5::digest(data).to_vec(),
            Self::Sha256 | Self::Sha256Sess => Sha256::digest(data).to_vec(),
            Self::Sha512_256 | Self::Sha512_256Sess => Sha512_256::digest(data).to_vec(),
        }
    }

    fn hash(self, data: &[u8]) -> String {
        hex::encode(self.hash_bytes(data))
    }
}

/// Default algorithm/QOP preference from the request configuration. A value
/// advertised by the server challenge wins over these defaults.
#[derive(Debug, Clone, Copy)]
pub struct DigestDefaults {
    pub algorithm: DigestAlgorithm,
    pub qop: DigestQop,
}

impl Default for DigestDefaults {
    fn default() -> Self {
        Self {
            algorithm: DigestAlgorithm::Md5,
            qop: DigestQop::Auth,
        }
    }
}

/// Quality of protection configured for Digest auth.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DigestQop {
    Auth,
    AuthInt,
}

impl DigestQop {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Auth => "auth",
            Self::AuthInt => "auth-int",
        }
    }

    pub fn parse(value: &str) -> Result<Self, String> {
        match value.trim().trim_matches('"').to_ascii_lowercase().as_str() {
            "auth" => Ok(Self::Auth),
            "auth-int" => Ok(Self::AuthInt),
            other => Err(format!(
                "unsupported digest qop {other:?} (expected auth or auth-int)"
            )),
        }
    }
}

/// The parts of a `WWW-Authenticate: Digest` challenge the response needs.
#[derive(Debug, Clone)]
pub struct DigestChallenge {
    pub realm: String,
    pub nonce: String,
    /// `None` for the legacy RFC 2069 form (no `qop` parameter).
    pub qop: Option<String>,
    pub opaque: Option<String>,
    pub algorithm: DigestAlgorithm,
}

/// Find and parse a Digest challenge in response headers using default
/// preferences (`MD5` + `auth`).
pub fn find_challenge(headers: &[(String, String)]) -> Result<Option<DigestChallenge>, String> {
    find_challenge_with_defaults(headers, DigestDefaults::default())
}

/// Find and parse a Digest challenge. When the server advertises an algorithm
/// or QOP, the server's choice wins; when omitted, `defaults` applies.
pub fn find_challenge_with_defaults(
    headers: &[(String, String)],
    defaults: DigestDefaults,
) -> Result<Option<DigestChallenge>, String> {
    for (name, value) in headers {
        if !name.eq_ignore_ascii_case("www-authenticate") {
            continue;
        }
        let lower = value.to_ascii_lowercase();
        let mut search = 0;
        while let Some(index) = lower[search..].find("digest") {
            let start = search + index;
            let scheme_end = start + "digest".len();
            let before_is_boundary = value[..start]
                .chars()
                .rev()
                .find(|character| !character.is_whitespace())
                .is_none_or(|character| character == ',');
            let after_is_space = value[scheme_end..]
                .chars()
                .next()
                .is_none_or(|character| character.is_whitespace());
            if before_is_boundary && after_is_space {
                return parse_challenge(value[scheme_end..].trim_start(), defaults).map(Some);
            }
            search = scheme_end;
        }
    }
    Ok(None)
}

fn parse_challenge(input: &str, defaults: DigestDefaults) -> Result<DigestChallenge, String> {
    let params = parse_params(input);
    let mut realm = String::new();
    let mut nonce = None;
    let mut qop = None;
    let mut opaque = None;
    let mut algorithm = None;
    let mut userhash = false;
    for (name, value) in params {
        match name.to_ascii_lowercase().as_str() {
            "realm" => realm = value,
            "nonce" => nonce = Some(value),
            "qop" => qop = Some(value),
            "opaque" => opaque = Some(value),
            "algorithm" => algorithm = Some(DigestAlgorithm::parse(&value)?),
            "userhash" => userhash = value.eq_ignore_ascii_case("true"),
            _ => {}
        }
    }
    if userhash {
        return Err("digest userhash=true is not supported".to_string());
    }
    let nonce = nonce.ok_or_else(|| "digest challenge has no nonce".to_string())?;
    if nonce.is_empty() {
        return Err("digest challenge has an empty nonce".to_string());
    }
    let qop = match qop {
        None => None,
        Some(value) => {
            let normalised = value.to_ascii_lowercase();
            let offered: Vec<&str> = normalised
                .split(',')
                .map(|item| item.trim().trim_matches('"'))
                .filter(|item| !item.is_empty())
                .collect();
            if offered.is_empty() {
                None
            } else {
                let preferred = defaults.qop.as_str();
                if offered.contains(&preferred) {
                    Some(preferred.to_string())
                } else if offered.contains(&"auth") {
                    Some("auth".to_string())
                } else if offered.contains(&"auth-int") {
                    Some("auth-int".to_string())
                } else {
                    return Err(format!(
                        "unsupported digest qop {value:?} (only auth, auth-int and legacy no-qop are supported)"
                    ));
                }
            }
        }
    };
    Ok(DigestChallenge {
        realm,
        nonce,
        qop,
        opaque,
        algorithm: algorithm.unwrap_or(defaults.algorithm),
    })
}

/// Split `key=value, key="quoted, value"` challenge parameters.
fn parse_params(input: &str) -> Vec<(String, String)> {
    let bytes = input.as_bytes();
    let mut params = Vec::new();
    let mut index = 0;
    while index < bytes.len() {
        while index < bytes.len() && (bytes[index].is_ascii_whitespace() || bytes[index] == b',') {
            index += 1;
        }
        if index >= bytes.len() {
            break;
        }
        let name_start = index;
        while index < bytes.len() && bytes[index] != b'=' && bytes[index] != b',' {
            index += 1;
        }
        let name = input[name_start..index].trim().to_string();
        if index >= bytes.len() || bytes[index] != b'=' {
            continue;
        }
        index += 1;
        while index < bytes.len() && bytes[index].is_ascii_whitespace() {
            index += 1;
        }
        let value = if bytes.get(index) == Some(&b'"') {
            index += 1;
            let mut value = String::new();
            while index < bytes.len() {
                match bytes[index] {
                    b'\\' if index + 1 < bytes.len() => {
                        index += 1;
                        value.push(bytes[index] as char);
                    }
                    b'"' => {
                        index += 1;
                        break;
                    }
                    byte => value.push(byte as char),
                }
                index += 1;
            }
            value
        } else {
            let start = index;
            while index < bytes.len() && bytes[index] != b',' {
                index += 1;
            }
            input[start..index].trim().to_string()
        };
        if !name.is_empty() {
            params.push((name, value));
        }
    }
    params
}

/// Build the `Authorization: Digest ...` value for one retry (empty body).
pub fn authorization(
    challenge: &DigestChallenge,
    username: &str,
    password: &str,
    method: &str,
    uri: &str,
    cnonce: &str,
) -> String {
    authorization_for_body(challenge, username, password, method, uri, &[], cnonce)
}

/// Build the `Authorization: Digest ...` value for one retry with a request
/// body (used by `qop=auth-int`).
pub fn authorization_for_body(
    challenge: &DigestChallenge,
    username: &str,
    password: &str,
    method: &str,
    uri: &str,
    body: &[u8],
    cnonce: &str,
) -> String {
    let algorithm = challenge.algorithm;
    let mut ha1 = algorithm.hash(format!("{username}:{}:{password}", challenge.realm).as_bytes());
    if algorithm.is_sess() {
        ha1 = algorithm.hash(format!("{ha1}:{}:{cnonce}", challenge.nonce).as_bytes());
    }
    let ha2 = match challenge.qop.as_deref() {
        Some("auth-int") => {
            let entity_hash = algorithm.hash(body);
            algorithm.hash(format!("{method}:{uri}:{entity_hash}").as_bytes())
        }
        _ => algorithm.hash(format!("{method}:{uri}").as_bytes()),
    };
    let mut header = format!(
        "Digest username={}, realm={}, nonce={}, uri={}, algorithm={}",
        quote(username),
        quote(&challenge.realm),
        quote(&challenge.nonce),
        quote(uri),
        algorithm.as_str(),
    );
    match &challenge.qop {
        Some(qop) => {
            let nc = "00000001";
            let response = algorithm
                .hash(format!("{ha1}:{}:{nc}:{cnonce}:{qop}:{ha2}", challenge.nonce).as_bytes());
            header.push_str(&format!(
                ", response={}, qop={}, nc={nc}, cnonce={}",
                quote(&response),
                qop,
                quote(cnonce),
            ));
        }
        None => {
            let response = algorithm.hash(format!("{ha1}:{}:{ha2}", challenge.nonce).as_bytes());
            header.push_str(&format!(", response={}", quote(&response)));
            if algorithm.is_sess() {
                header.push_str(&format!(", cnonce={}", quote(cnonce)));
            }
        }
    }
    if let Some(opaque) = &challenge.opaque {
        header.push_str(&format!(", opaque={}", quote(opaque)));
    }
    header
}

fn quote(value: &str) -> String {
    let mut out = String::with_capacity(value.len() + 2);
    out.push('"');
    for character in value.chars() {
        match character {
            '"' | '\\' => {
                out.push('\\');
                out.push(character);
            }
            '\r' | '\n' => {}
            other => out.push(other),
        }
    }
    out.push('"');
    out
}

/// A fresh client nonce: 16 hex characters of process-local entropy.
pub fn new_cnonce() -> String {
    let mut hasher = RandomState::new().build_hasher();
    hasher.write_u128(
        SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|duration| duration.as_nanos())
            .unwrap_or(0),
    );
    hasher.write_u32(std::process::id());
    format!("{:016x}", hasher.finish())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn challenge(algorithm: DigestAlgorithm, qop: Option<&str>) -> DigestChallenge {
        DigestChallenge {
            realm: "test".to_string(),
            nonce: "nonce123".to_string(),
            qop: qop.map(str::to_string),
            opaque: Some("opaque".to_string()),
            algorithm,
        }
    }

    #[test]
    fn parses_challenges_and_ignores_other_schemes() {
        let headers = vec![(
            "WWW-Authenticate".to_string(),
            r#"Digest realm="test", nonce="abc", qop="auth,auth-int", algorithm=SHA-256, opaque="x""#
                .to_string(),
        )];
        let challenge = find_challenge(&headers).expect("parse").expect("digest");
        assert_eq!(challenge.realm, "test");
        assert_eq!(challenge.nonce, "abc");
        assert_eq!(challenge.qop.as_deref(), Some("auth"));
        assert_eq!(challenge.algorithm, DigestAlgorithm::Sha256);
        assert_eq!(challenge.opaque.as_deref(), Some("x"));

        let basic = vec![(
            "WWW-Authenticate".to_string(),
            r#"Basic realm="test""#.to_string(),
        )];
        assert!(find_challenge(&basic).expect("no digest").is_none());

        let combined = vec![(
            "WWW-Authenticate".to_string(),
            r#"Basic realm="test", Digest realm="d", nonce="n""#.to_string(),
        )];
        let challenge = find_challenge(&combined)
            .expect("parse")
            .expect("digest among schemes");
        assert_eq!(challenge.nonce, "n");
    }

    #[test]
    fn rejects_unsupported_algorithms_and_qop() {
        let headers = vec![(
            "WWW-Authenticate".to_string(),
            r#"Digest realm="t", nonce="n", algorithm=SHA-384"#.to_string(),
        )];
        assert!(find_challenge(&headers)
            .expect_err("unsupported")
            .contains("SHA-384"));

        let headers = vec![(
            "WWW-Authenticate".to_string(),
            r#"Digest realm="t", nonce="n", qop="auth-conf""#.to_string(),
        )];
        assert!(find_challenge(&headers)
            .expect_err("unsupported")
            .contains("qop"));
    }

    #[test]
    fn server_algorithm_and_qop_win_while_defaults_apply_when_omitted() {
        let headers = vec![(
            "WWW-Authenticate".to_string(),
            r#"Digest realm="t", nonce="n", qop="auth,auth-int""#.to_string(),
        )];
        let defaults = DigestDefaults {
            algorithm: DigestAlgorithm::Sha512_256Sess,
            qop: DigestQop::AuthInt,
        };
        let parsed = find_challenge_with_defaults(&headers, defaults)
            .expect("parse")
            .expect("digest");
        assert_eq!(parsed.algorithm, DigestAlgorithm::Sha512_256Sess);
        assert_eq!(parsed.qop.as_deref(), Some("auth-int"));

        let headers = vec![(
            "WWW-Authenticate".to_string(),
            r#"Digest realm="t", nonce="n", algorithm=SHA-256, qop="auth,auth-int""#.to_string(),
        )];
        let parsed = find_challenge_with_defaults(&headers, defaults)
            .expect("parse")
            .expect("digest");
        assert_eq!(parsed.algorithm, DigestAlgorithm::Sha256);
        assert_eq!(parsed.qop.as_deref(), Some("auth-int"));
    }

    #[test]
    fn computes_all_digest_algorithms_and_qops() {
        let cases = [
            (DigestAlgorithm::Md5, "7092e73f80e7a3b02473ac383d5ed205"),
            (DigestAlgorithm::Md5Sess, "99ec49225b196612aeb107a4de6421d9"),
            (
                DigestAlgorithm::Sha256,
                "5394e40a71c2c88b7988a41d5377774fe03e5d9e7f8359f2ecf43251836818c5",
            ),
            (
                DigestAlgorithm::Sha256Sess,
                "9fbed8b020458930034f061c4a640ee0b5133cdf4969da8d2c92e1cad0864163",
            ),
            (
                DigestAlgorithm::Sha512_256,
                "347043e03f2b02ab75114a898da538e46d7c62513f936000a62473a450895be1",
            ),
            (
                DigestAlgorithm::Sha512_256Sess,
                "0d45f00da2dc5dfd5e4fb235d4d17aa88c1dd0f9968dce709b10ef5f21e88d29",
            ),
        ];
        for (algorithm, expected) in cases {
            let header = authorization(
                &challenge(algorithm, Some("auth")),
                "u",
                "p",
                "POST",
                "/x?y=1",
                "cnonce1",
            );
            assert!(
                header.contains(&format!("response=\"{expected}\"")),
                "{}: {header}",
                algorithm.as_str()
            );
            assert!(header.contains(&format!("algorithm={}", algorithm.as_str())));
        }
        let header = authorization_for_body(
            &challenge(DigestAlgorithm::Sha256, Some("auth-int")),
            "u",
            "p",
            "POST",
            "/x?y=1",
            b"hello",
            "cnonce1",
        );
        assert!(
            header.contains(
                "response=\"539eac4aa7fb5925c6652ad8015637bbad6ba39313de87afb6360b31c42c988b\""
            ),
            "{header}"
        );
        assert!(header.contains("qop=auth-int"));
    }

    #[test]
    fn computes_rfc_7616_vectors() {
        let challenge = DigestChallenge {
            realm: "http-auth@example.org".to_string(),
            nonce: "7ypf/xlj9XXwfDPEoM4URrv/xwf94BcCAzFZH4GiTo0v".to_string(),
            qop: Some("auth".to_string()),
            opaque: Some("FQhe/qaU925kfnzjCev0ciny7QMkPqMAFRtzCUYo5tdS".to_string()),
            algorithm: DigestAlgorithm::Md5,
        };
        let header = authorization(
            &challenge,
            "Mufasa",
            "Circle of Life",
            "GET",
            "/dir/index.html",
            "f2/wE4q74E6zIJEtWaHKaf5wv/H5QzzpXusqGemxURZJ",
        );
        assert!(
            header.contains("response=\"8ca523f5e9506fed4657c9700eebdbec\""),
            "{header}"
        );
    }

    #[test]
    fn supports_legacy_no_qop() {
        let header = authorization(
            &challenge(DigestAlgorithm::Md5, None),
            "u",
            "p",
            "GET",
            "/",
            "c",
        );
        assert!(!header.contains("qop="));
        assert!(header.contains("response=\"97383d3b9e9fa6c0d6364a4782d334f8\""));
    }
}
