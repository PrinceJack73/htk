//! HTTP Digest authentication (RFC 7616) for the API testing client.
//!
//! Only the pieces a direct API client needs: `MD5` and `SHA-256`, `qop=auth`
//! and the legacy no-`qop` form. `-sess` variants and `auth-int` are rejected
//! with a clear message instead of being sent half-computed.
//!
//! Challenges and credentials are never logged: [`DigestChallenge`] and the
//! returned header are only ever handed to the transport.

use std::collections::hash_map::RandomState;
use std::hash::{BuildHasher, Hasher};
use std::time::{SystemTime, UNIX_EPOCH};

use md5::{Digest as _, Md5};
use sha2::Sha256;

/// Hash used by a Digest challenge.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DigestAlgorithm {
    Md5,
    Sha256,
}

impl DigestAlgorithm {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Md5 => "MD5",
            Self::Sha256 => "SHA-256",
        }
    }

    fn hash(self, data: &[u8]) -> String {
        match self {
            Self::Md5 => hex::encode(Md5::digest(data)),
            Self::Sha256 => hex::encode(Sha256::digest(data)),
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

/// Find and parse a Digest challenge in response headers.
///
/// `Ok(None)` means the response carried no Digest challenge (a plain 401, or
/// another scheme such as Basic). `Err` explains why a Digest challenge cannot
/// be answered; the caller surfaces it inline.
pub fn find_challenge(headers: &[(String, String)]) -> Result<Option<DigestChallenge>, String> {
    for (name, value) in headers {
        if !name.eq_ignore_ascii_case("www-authenticate") {
            continue;
        }
        let lower = value.to_ascii_lowercase();
        let mut search = 0;
        while let Some(index) = lower[search..].find("digest") {
            let start = search + index;
            let scheme_end = start + "digest".len();
            // The word must be a scheme token: at the start of the header or
            // after a comma, and followed by whitespace.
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
                // A `Digest` challenge may share the header with Basic or a
                // second Digest challenge; trailing parameters from later
                // schemes are harmlessly ignored by the parser.
                return parse_challenge(value[scheme_end..].trim_start()).map(Some);
            }
            search = scheme_end;
        }
    }
    Ok(None)
}

fn parse_challenge(input: &str) -> Result<DigestChallenge, String> {
    let params = parse_params(input);
    let mut realm = String::new();
    let mut nonce = None;
    let mut qop = None;
    let mut opaque = None;
    let mut algorithm = DigestAlgorithm::Md5;
    let mut userhash = false;
    for (name, value) in params {
        match name.to_ascii_lowercase().as_str() {
            "realm" => realm = value,
            "nonce" => nonce = Some(value),
            "qop" => qop = Some(value),
            "opaque" => opaque = Some(value),
            "algorithm" => algorithm = parse_algorithm(&value)?,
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
            } else if offered.contains(&"auth") {
                // Prefer plain `auth` even when `auth-int` is also offered.
                Some("auth".to_string())
            } else {
                return Err(format!(
                    "unsupported digest qop {:?} (only auth and legacy no-qop are supported)",
                    value
                ));
            }
        }
    };
    Ok(DigestChallenge {
        realm,
        nonce,
        qop,
        opaque,
        algorithm,
    })
}

fn parse_algorithm(value: &str) -> Result<DigestAlgorithm, String> {
    let value = value.trim().trim_matches('"');
    if value.eq_ignore_ascii_case("md5") {
        Ok(DigestAlgorithm::Md5)
    } else if value.eq_ignore_ascii_case("sha-256") {
        Ok(DigestAlgorithm::Sha256)
    } else {
        Err(format!(
            "unsupported digest algorithm {value:?} (expected MD5 or SHA-256)"
        ))
    }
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
            // A bare token (some servers emit `stale` or another scheme name);
            // skip it rather than failing the whole challenge.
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

/// Build the `Authorization: Digest ...` value for one retry.
///
/// `uri` is the origin-form request target (path and query), as required by
/// RFC 7616.
pub fn authorization(
    challenge: &DigestChallenge,
    username: &str,
    password: &str,
    method: &str,
    uri: &str,
    cnonce: &str,
) -> String {
    let algorithm = challenge.algorithm;
    let ha1 = algorithm.hash(format!("{username}:{}:{password}", challenge.realm).as_bytes());
    let ha2 = algorithm.hash(format!("{method}:{uri}").as_bytes());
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

        // Several challenges may share one header.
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
            r#"Digest realm="t", nonce="n", algorithm=SHA-512-256"#.to_string(),
        )];
        assert!(find_challenge(&headers)
            .expect_err("unsupported")
            .contains("SHA-512-256"));

        let headers = vec![(
            "WWW-Authenticate".to_string(),
            r#"Digest realm="t", nonce="n", qop="auth-int""#.to_string(),
        )];
        assert!(find_challenge(&headers)
            .expect_err("unsupported")
            .contains("qop"));
    }

    #[test]
    fn computes_rfc_7616_vectors() {
        // RFC 7616 §3.9.1 (MD5) with a fixed cnonce.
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
        let challenge = DigestChallenge {
            realm: "r".to_string(),
            nonce: "n".to_string(),
            qop: None,
            opaque: None,
            algorithm: DigestAlgorithm::Md5,
        };
        let header = authorization(&challenge, "u", "p", "GET", "/", "c");
        assert!(!header.contains("qop="));
        assert!(header.contains("response=\""));
    }
}
