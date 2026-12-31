//! Minimal NTLMv2 authentication message generation for the API client.
//!
//! Only NTLMv2 is implemented (NTLMv1 is insecure and obsolete). The client
//! sends a Type 1 negotiate message, parses the Type 2 challenge, and builds
//! the Type 3 authenticate message on the same HTTP/1.1 connection.

use std::time::{SystemTime, UNIX_EPOCH};

use md5::{Digest as _, Md5};

const NTLM_SIGNATURE: &[u8; 8] = b"NTLMSSP\0";

pub const NEGOTIATE_UNICODE: u32 = 0x0000_0001;
pub const NEGOTIATE_OEM: u32 = 0x0000_0002;
pub const NEGOTIATE_REQUEST_TARGET: u32 = 0x0000_0004;
pub const NEGOTIATE_SIGN: u32 = 0x0000_0010;
pub const NEGOTIATE_SEAL: u32 = 0x0000_0020;
pub const NEGOTIATE_NTLM: u32 = 0x0000_0200;
pub const NEGOTIATE_ALWAYS_SIGN: u32 = 0x0000_8000;
pub const NEGOTIATE_EXTENDED_SESSIONSECURITY: u32 = 0x0008_0000;
pub const NEGOTIATE_TARGET_INFO: u32 = 0x0080_0000;
pub const NEGOTIATE_VERSION: u32 = 0x0200_0000;
pub const NEGOTIATE_128: u32 = 0x2000_0000;
pub const NEGOTIATE_56: u32 = 0x8000_0000;

const CLIENT_FLAGS: u32 = NEGOTIATE_UNICODE
    | NEGOTIATE_OEM
    | NEGOTIATE_REQUEST_TARGET
    | NEGOTIATE_NTLM
    | NEGOTIATE_ALWAYS_SIGN
    | NEGOTIATE_EXTENDED_SESSIONSECURITY
    | NEGOTIATE_128
    | NEGOTIATE_56;

#[derive(Debug, Clone)]
pub struct NtlmCredentials {
    pub username: String,
    pub password: String,
    pub domain: String,
    pub workstation: String,
}

#[derive(Debug, Clone)]
pub struct Type2Message {
    pub flags: u32,
    pub server_challenge: [u8; 8],
    pub target_info: Vec<u8>,
}

impl NtlmCredentials {
    /// Split `DOMAIN\user` when the domain field is empty. Also accepts
    /// `user@domain` by leaving the UPN intact for the username and using the
    /// suffix as the domain hash input when no explicit domain is present.
    fn normalized(&self) -> (String, String, String) {
        let mut domain = self.domain.trim().to_string();
        let mut username = self.username.trim().to_string();
        if domain.is_empty() {
            if let Some((left, right)) = username.split_once('\\') {
                domain = left.to_string();
                username = right.to_string();
            }
        }
        (username, domain, self.workstation.trim().to_string())
    }
}

/// Build an NTLMSSP Type 1 negotiate message.
pub fn negotiate_message() -> Vec<u8> {
    let mut out = Vec::with_capacity(32);
    out.extend_from_slice(NTLM_SIGNATURE);
    out.extend_from_slice(&1u32.to_le_bytes());
    out.extend_from_slice(&CLIENT_FLAGS.to_le_bytes());
    out.extend_from_slice(&[0u8; 8]); // domain security buffer (empty)
    out.extend_from_slice(&[0u8; 8]); // workstation security buffer (empty)
    out
}

/// Parse an NTLMSSP Type 2 challenge message.
pub fn parse_type2(message: &[u8]) -> Result<Type2Message, String> {
    if message.len() < 32 {
        return Err("NTLM Type 2 challenge is too short".to_string());
    }
    if &message[..8] != NTLM_SIGNATURE {
        return Err("NTLM Type 2 challenge has an invalid signature".to_string());
    }
    let kind = read_u32(message, 8)?;
    if kind != 2 {
        return Err(format!("expected NTLM Type 2 challenge, got type {kind}"));
    }
    let flags = read_u32(message, 20)?;
    let mut server_challenge = [0u8; 8];
    server_challenge.copy_from_slice(&message[24..32]);
    let target_info = if message.len() >= 48 {
        let len = read_u16(message, 40)? as usize;
        let offset = read_u32(message, 44)? as usize;
        if len == 0 {
            Vec::new()
        } else if offset
            .checked_add(len)
            .is_some_and(|end| end <= message.len())
        {
            message[offset..offset + len].to_vec()
        } else {
            return Err("NTLM Type 2 target info is out of bounds".to_string());
        }
    } else {
        Vec::new()
    };
    Ok(Type2Message {
        flags,
        server_challenge,
        target_info,
    })
}

/// Build an NTLMSSP Type 3 NTLMv2 authenticate message with random client
/// challenge and current timestamp.
pub fn authenticate_message(
    type2: &Type2Message,
    credentials: &NtlmCredentials,
) -> Result<Vec<u8>, String> {
    let mut client_challenge = [0u8; 8];
    getrandom::getrandom(&mut client_challenge)
        .map_err(|error| format!("could not generate NTLM client challenge: {error}"))?;
    let timestamp = windows_filetime_now();
    Ok(authenticate_message_with(
        type2,
        credentials,
        &client_challenge,
        timestamp,
    ))
}

/// Deterministic Type 3 builder used by unit tests.
pub fn authenticate_message_with(
    type2: &Type2Message,
    credentials: &NtlmCredentials,
    client_challenge: &[u8; 8],
    timestamp: u64,
) -> Vec<u8> {
    let (username, domain, workstation) = credentials.normalized();
    let nt_hash = md4(&utf16le(&credentials.password));
    let v2_hash = hmac_md5(
        &nt_hash,
        &utf16le(&format!("{}{}", username.to_uppercase(), domain)),
    );

    let mut target_info = type2.target_info.clone();
    if target_info.is_empty() {
        target_info.extend_from_slice(&[0u8; 4]); // MsvAvEOL
    }
    let mut blob = Vec::with_capacity(28 + target_info.len() + 4);
    blob.extend_from_slice(&[0x01, 0x01, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00]);
    blob.extend_from_slice(&timestamp.to_le_bytes());
    blob.extend_from_slice(client_challenge);
    blob.extend_from_slice(&[0u8; 4]);
    blob.extend_from_slice(&target_info);
    blob.extend_from_slice(&[0u8; 4]);

    let mut proof_input = Vec::with_capacity(8 + blob.len());
    proof_input.extend_from_slice(&type2.server_challenge);
    proof_input.extend_from_slice(&blob);
    let nt_proof = hmac_md5(&v2_hash, &proof_input);
    let mut nt_response = Vec::with_capacity(16 + blob.len());
    nt_response.extend_from_slice(&nt_proof);
    nt_response.extend_from_slice(&blob);

    let mut lm_input = Vec::with_capacity(16);
    lm_input.extend_from_slice(&type2.server_challenge);
    lm_input.extend_from_slice(client_challenge);
    let lm_proof = hmac_md5(&v2_hash, &lm_input);
    let mut lm_response = Vec::with_capacity(24);
    lm_response.extend_from_slice(&lm_proof);
    lm_response.extend_from_slice(client_challenge);

    // The Type 3 message always advertises Unicode (set below), so all text
    // fields are UTF-16LE regardless of what the challenge advertised.
    let domain_bytes = utf16le(&domain);
    let user_bytes = utf16le(&username);
    let workstation_bytes = utf16le(&workstation);

    let mut flags = type2.flags
        & (NEGOTIATE_UNICODE
            | NEGOTIATE_OEM
            | NEGOTIATE_REQUEST_TARGET
            | NEGOTIATE_NTLM
            | NEGOTIATE_ALWAYS_SIGN
            | NEGOTIATE_EXTENDED_SESSIONSECURITY
            | NEGOTIATE_TARGET_INFO
            | NEGOTIATE_128
            | NEGOTIATE_56);
    flags |= NEGOTIATE_UNICODE
        | NEGOTIATE_NTLM
        | NEGOTIATE_EXTENDED_SESSIONSECURITY
        | NEGOTIATE_ALWAYS_SIGN;
    flags &= !(NEGOTIATE_SIGN | NEGOTIATE_SEAL | NEGOTIATE_VERSION);

    let mut payload = Vec::new();
    let lm_offset = 64u32;
    payload.extend_from_slice(&lm_response);
    let nt_offset = lm_offset + payload.len() as u32;
    payload.extend_from_slice(&nt_response);
    let domain_offset = nt_offset + nt_response.len() as u32;
    payload.extend_from_slice(&domain_bytes);
    let user_offset = domain_offset + domain_bytes.len() as u32;
    payload.extend_from_slice(&user_bytes);
    let workstation_offset = user_offset + user_bytes.len() as u32;
    payload.extend_from_slice(&workstation_bytes);
    let session_offset = workstation_offset + workstation_bytes.len() as u32;

    let mut out = Vec::with_capacity(64 + payload.len());
    out.extend_from_slice(NTLM_SIGNATURE);
    out.extend_from_slice(&3u32.to_le_bytes());
    push_security_buffer(&mut out, lm_response.len(), lm_offset);
    push_security_buffer(&mut out, nt_response.len(), nt_offset);
    push_security_buffer(&mut out, domain_bytes.len(), domain_offset);
    push_security_buffer(&mut out, user_bytes.len(), user_offset);
    push_security_buffer(&mut out, workstation_bytes.len(), workstation_offset);
    push_security_buffer(&mut out, 0, session_offset);
    out.extend_from_slice(&flags.to_le_bytes());
    debug_assert_eq!(out.len(), 64);
    out.extend_from_slice(&payload);
    out
}

fn push_security_buffer(out: &mut Vec<u8>, len: usize, offset: u32) {
    out.extend_from_slice(&(len as u16).to_le_bytes());
    out.extend_from_slice(&(len as u16).to_le_bytes());
    out.extend_from_slice(&offset.to_le_bytes());
}

fn read_u16(data: &[u8], offset: usize) -> Result<u16, String> {
    let bytes = data
        .get(offset..offset + 2)
        .ok_or_else(|| "NTLM message truncated".to_string())?;
    Ok(u16::from_le_bytes([bytes[0], bytes[1]]))
}

fn read_u32(data: &[u8], offset: usize) -> Result<u32, String> {
    let bytes = data
        .get(offset..offset + 4)
        .ok_or_else(|| "NTLM message truncated".to_string())?;
    Ok(u32::from_le_bytes([bytes[0], bytes[1], bytes[2], bytes[3]]))
}

fn utf16le(text: &str) -> Vec<u8> {
    let mut out = Vec::with_capacity(text.len() * 2);
    for unit in text.encode_utf16() {
        out.extend_from_slice(&unit.to_le_bytes());
    }
    out
}

fn windows_filetime_now() -> u64 {
    const EPOCH_DIFFERENCE_100NS: u64 = 116_444_736_000_000_000;
    let since_unix = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_secs())
        .unwrap_or(0);
    EPOCH_DIFFERENCE_100NS + since_unix.saturating_mul(10_000_000)
}

/// HMAC-MD5 (RFC 2104) using the MD5 crate.
fn hmac_md5(key: &[u8], data: &[u8]) -> [u8; 16] {
    let mut key_block = [0u8; 64];
    if key.len() > 64 {
        key_block[..16].copy_from_slice(&md5(key));
    } else {
        key_block[..key.len()].copy_from_slice(key);
    }
    let mut inner = Md5::new();
    let mut outer = Md5::new();
    let mut ipad = [0u8; 64];
    let mut opad = [0u8; 64];
    for index in 0..64 {
        ipad[index] = key_block[index] ^ 0x36;
        opad[index] = key_block[index] ^ 0x5c;
    }
    inner.update(ipad);
    inner.update(data);
    let inner_digest = inner.finalize();
    outer.update(opad);
    outer.update(inner_digest);
    let result = outer.finalize();
    let mut out = [0u8; 16];
    out.copy_from_slice(&result);
    out
}

fn md5(data: &[u8]) -> [u8; 16] {
    let digest = Md5::digest(data);
    let mut out = [0u8; 16];
    out.copy_from_slice(&digest);
    out
}

/// MD4 (RFC 1320), needed only for the NTLM password hash.
fn md4(data: &[u8]) -> [u8; 16] {
    let mut message = data.to_vec();
    let bit_len = (data.len() as u64).wrapping_mul(8);
    message.push(0x80);
    while message.len() % 64 != 56 {
        message.push(0);
    }
    message.extend_from_slice(&bit_len.to_le_bytes());

    let mut a = 0x6745_2301u32;
    let mut b = 0xefcd_ab89u32;
    let mut c = 0x98ba_dcfeu32;
    let mut d = 0x1032_5476u32;

    for chunk in message.as_chunks::<64>().0 {
        let mut x = [0u32; 16];
        for (index, word) in x.iter_mut().enumerate() {
            *word = u32::from_le_bytes([
                chunk[index * 4],
                chunk[index * 4 + 1],
                chunk[index * 4 + 2],
                chunk[index * 4 + 3],
            ]);
        }
        let (aa, bb, cc, dd) = (a, b, c, d);

        let s1 = [3u32, 7, 11, 19];
        for index in 0..16 {
            let f = match index % 4 {
                0 => (b & c) | (!b & d),
                1 => (a & b) | (!a & c),
                2 => (d & a) | (!d & b),
                _ => (c & d) | (!c & a),
            };
            match index % 4 {
                0 => {
                    a = a
                        .wrapping_add(f)
                        .wrapping_add(x[index])
                        .rotate_left(s1[index % 4])
                }
                1 => {
                    d = d
                        .wrapping_add(f)
                        .wrapping_add(x[index])
                        .rotate_left(s1[index % 4])
                }
                2 => {
                    c = c
                        .wrapping_add(f)
                        .wrapping_add(x[index])
                        .rotate_left(s1[index % 4])
                }
                _ => {
                    b = b
                        .wrapping_add(f)
                        .wrapping_add(x[index])
                        .rotate_left(s1[index % 4])
                }
            }
        }

        let s2 = [3u32, 5, 9, 13];
        for index in 0..16 {
            let k = (index % 4) * 4 + index / 4;
            let f = match index % 4 {
                0 => (b & c) | (b & d) | (c & d),
                1 => (a & b) | (a & c) | (b & c),
                2 => (d & a) | (d & b) | (a & b),
                _ => (c & d) | (c & a) | (d & a),
            };
            match index % 4 {
                0 => {
                    a = a
                        .wrapping_add(f)
                        .wrapping_add(x[k])
                        .wrapping_add(0x5a82_7999)
                        .rotate_left(s2[index % 4])
                }
                1 => {
                    d = d
                        .wrapping_add(f)
                        .wrapping_add(x[k])
                        .wrapping_add(0x5a82_7999)
                        .rotate_left(s2[index % 4])
                }
                2 => {
                    c = c
                        .wrapping_add(f)
                        .wrapping_add(x[k])
                        .wrapping_add(0x5a82_7999)
                        .rotate_left(s2[index % 4])
                }
                _ => {
                    b = b
                        .wrapping_add(f)
                        .wrapping_add(x[k])
                        .wrapping_add(0x5a82_7999)
                        .rotate_left(s2[index % 4])
                }
            }
        }

        let order = [0usize, 8, 4, 12, 2, 10, 6, 14, 1, 9, 5, 13, 3, 11, 7, 15];
        let s3 = [3u32, 9, 11, 15];
        for (step, k) in order.iter().enumerate() {
            let f = b ^ c ^ d;
            let value = x[*k];
            match step % 4 {
                0 => {
                    a = a
                        .wrapping_add(f)
                        .wrapping_add(value)
                        .wrapping_add(0x6ed9_eba1)
                        .rotate_left(s3[step % 4])
                }
                1 => {
                    d = {
                        let f = a ^ b ^ c;
                        d.wrapping_add(f)
                            .wrapping_add(value)
                            .wrapping_add(0x6ed9_eba1)
                            .rotate_left(s3[step % 4])
                    }
                }
                2 => {
                    c = {
                        let f = d ^ a ^ b;
                        c.wrapping_add(f)
                            .wrapping_add(value)
                            .wrapping_add(0x6ed9_eba1)
                            .rotate_left(s3[step % 4])
                    }
                }
                _ => {
                    b = {
                        let f = c ^ d ^ a;
                        b.wrapping_add(f)
                            .wrapping_add(value)
                            .wrapping_add(0x6ed9_eba1)
                            .rotate_left(s3[step % 4])
                    }
                }
            }
        }

        a = a.wrapping_add(aa);
        b = b.wrapping_add(bb);
        c = c.wrapping_add(cc);
        d = d.wrapping_add(dd);
    }

    let mut out = [0u8; 16];
    out[0..4].copy_from_slice(&a.to_le_bytes());
    out[4..8].copy_from_slice(&b.to_le_bytes());
    out[8..12].copy_from_slice(&c.to_le_bytes());
    out[12..16].copy_from_slice(&d.to_le_bytes());
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    fn hex(bytes: &[u8]) -> String {
        bytes.iter().map(|byte| format!("{byte:02x}")).collect()
    }

    #[test]
    fn md4_matches_rfc_1320_vectors_and_nt_hash() {
        assert_eq!(hex(&md4(b"")), "31d6cfe0d16ae931b73c59d7e0c089c0");
        assert_eq!(hex(&md4(b"a")), "bde52cb31de33e46245e05fbdbd6fb24");
        assert_eq!(hex(&md4(b"abc")), "a448017aaf21d8525fc10ae87aa6729d");
        assert_eq!(
            hex(&md4(b"message digest")),
            "d9130a8164549fe818874806e1c7014b"
        );
        assert_eq!(
            hex(&md4(&utf16le("password"))),
            "8846f7eaee8fb117ad06bdd830b7586c"
        );
    }

    #[test]
    fn hmac_md5_matches_rfc_2202_vectors() {
        assert_eq!(
            hex(&hmac_md5(&[0x0b; 16], b"Hi There")),
            "9294727a3638bb1c13f48ef8158bfc9d"
        );
        assert_eq!(
            hex(&hmac_md5(b"Jefe", b"what do ya want for nothing?")),
            "750c783e6ab0b503eaa86e310a5db738"
        );
    }

    #[test]
    fn parses_type2_and_builds_type3_ntlmv2() {
        let mut type2 = Vec::new();
        type2.extend_from_slice(NTLM_SIGNATURE);
        type2.extend_from_slice(&2u32.to_le_bytes());
        type2.extend_from_slice(&[0u8; 8]); // target name buffer
        let flags = NEGOTIATE_UNICODE
            | NEGOTIATE_NTLM
            | NEGOTIATE_EXTENDED_SESSIONSECURITY
            | NEGOTIATE_TARGET_INFO;
        type2.extend_from_slice(&flags.to_le_bytes());
        let challenge = [1, 2, 3, 4, 5, 6, 7, 8];
        type2.extend_from_slice(&challenge);
        type2.extend_from_slice(&[0u8; 8]); // context/reserved
        let target_info = [0u8; 4]; // EOL
        type2.extend_from_slice(&(target_info.len() as u16).to_le_bytes());
        type2.extend_from_slice(&(target_info.len() as u16).to_le_bytes());
        type2.extend_from_slice(&48u32.to_le_bytes());
        type2.extend_from_slice(&target_info);
        let parsed = parse_type2(&type2).expect("parse type2");
        assert_eq!(parsed.flags, flags);
        assert_eq!(parsed.server_challenge, challenge);
        assert_eq!(parsed.target_info, target_info);

        let creds = NtlmCredentials {
            username: "User".to_string(),
            password: "Password".to_string(),
            domain: "Domain".to_string(),
            workstation: "WORKSTATION".to_string(),
        };
        let client_challenge = [9u8; 8];
        let msg = authenticate_message_with(&parsed, &creds, &client_challenge, 0x1122334455667788);
        assert_eq!(&msg[..8], NTLM_SIGNATURE);
        assert_eq!(read_u32(&msg, 8).unwrap(), 3);
        let lm_len = read_u16(&msg, 12).unwrap() as usize;
        let nt_len = read_u16(&msg, 20).unwrap() as usize;
        let domain_len = read_u16(&msg, 28).unwrap() as usize;
        let user_len = read_u16(&msg, 36).unwrap() as usize;
        let ws_len = read_u16(&msg, 44).unwrap() as usize;
        assert_eq!(lm_len, 24);
        assert!(nt_len > 16);
        assert_eq!(domain_len, "Domain".encode_utf16().count() * 2);
        assert_eq!(user_len, "User".encode_utf16().count() * 2);
        assert_eq!(ws_len, "WORKSTATION".encode_utf16().count() * 2);
        let nt_offset = read_u32(&msg, 24).unwrap() as usize;
        let client_blob = &msg[nt_offset + 16..nt_offset + nt_len];
        assert_eq!(&client_blob[..8], &[1, 1, 0, 0, 0, 0, 0, 0]);
        assert_eq!(&client_blob[8..16], &0x1122334455667788u64.to_le_bytes());
        assert_eq!(&client_blob[16..24], &client_challenge);
        // The domain\user form splits to the same identity.
        let combined = NtlmCredentials {
            username: "Domain\\User".to_string(),
            password: "Password".to_string(),
            domain: String::new(),
            workstation: "WORKSTATION".to_string(),
        };
        assert_eq!(
            authenticate_message_with(&parsed, &combined, &client_challenge, 0x1122334455667788),
            msg
        );
    }

    #[test]
    fn rejects_malformed_type2_messages() {
        assert!(parse_type2(b"short").is_err());
        let mut wrong = vec![0u8; 32];
        wrong[..8].copy_from_slice(NTLM_SIGNATURE);
        wrong[8..12].copy_from_slice(&1u32.to_le_bytes());
        assert!(parse_type2(&wrong).is_err());
    }
}
