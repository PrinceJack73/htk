//! Timing and TLS certificate helpers shared by the API client transport paths.

use std::time::Instant;

#[derive(Debug, Clone, Default)]
pub(crate) struct ConnectTimings {
    pub(crate) dns_ms: f64,
    pub(crate) tcp_ms: f64,
    pub(crate) tls_ms: f64,
    pub(crate) socket_ms: f64,
    pub(crate) certificate_cn: Option<String>,
    pub(crate) certificate_issuer_cn: Option<String>,
    pub(crate) certificate_valid_until: Option<String>,
}

impl ConnectTimings {
    pub(crate) fn add(&mut self, other: &ConnectTimings) {
        self.dns_ms += other.dns_ms;
        self.tcp_ms += other.tcp_ms;
        self.tls_ms += other.tls_ms;
        self.socket_ms += other.socket_ms;
        if other.certificate_cn.is_some() {
            self.certificate_cn = other.certificate_cn.clone();
        }
        if other.certificate_issuer_cn.is_some() {
            self.certificate_issuer_cn = other.certificate_issuer_cn.clone();
        }
        if other.certificate_valid_until.is_some() {
            self.certificate_valid_until = other.certificate_valid_until.clone();
        }
    }
}

pub(crate) fn elapsed_ms(started: Instant) -> f64 {
    started.elapsed().as_secs_f64() * 1000.0
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct CertificateInfo {
    pub(crate) common_name: Option<String>,
    pub(crate) issuer_common_name: Option<String>,
    pub(crate) valid_until: Option<String>,
}

fn read_tlv(input: &[u8]) -> Option<(u8, &[u8], &[u8])> {
    let tag = *input.first()?;
    let mut index = 1usize;
    let first_len = *input.get(index)? as usize;
    index += 1;
    let len = if first_len & 0x80 == 0 {
        first_len
    } else {
        let count = first_len & 0x7f;
        if count == 0 || count > 4 {
            return None;
        }
        let mut len = 0usize;
        for _ in 0..count {
            len = (len << 8) | (*input.get(index)? as usize);
            index += 1;
        }
        len
    };
    let end = index.checked_add(len)?;
    let content = input.get(index..end)?;
    Some((tag, content, input.get(end..)?))
}

fn children(content: &[u8]) -> Option<Vec<(u8, &[u8])>> {
    let mut out = Vec::new();
    let mut rest = content;
    while !rest.is_empty() {
        let (tag, value, next) = read_tlv(rest)?;
        out.push((tag, value));
        rest = next;
    }
    Some(out)
}

fn decode_string(tag: u8, content: &[u8]) -> Option<String> {
    match tag {
        0x0c | 0x13 | 0x16 | 0x1a | 0x14 => {
            Some(String::from_utf8_lossy(content).trim().to_string())
        }
        0x1e => {
            // BMPString: UTF-16BE.
            let units: Vec<u16> = content
                .as_chunks::<2>()
                .0
                .iter()
                .map(|pair| u16::from_be_bytes(*pair))
                .collect();
            String::from_utf16(&units).ok()
        }
        _ => None,
    }
}

fn name_common_name(name: &[u8]) -> Option<String> {
    for (_, set_content) in children(name)? {
        for (_, seq_content) in children(set_content)? {
            let Some(parts) = children(seq_content) else {
                continue;
            };
            let Some((oid_tag, oid)) = parts.first() else {
                continue;
            };
            if *oid_tag != 0x06 || *oid != [0x55, 0x04, 0x03] {
                continue;
            }
            let Some((value_tag, value)) = parts.get(1) else {
                continue;
            };
            if let Some(decoded) = decode_string(*value_tag, value) {
                return Some(decoded);
            }
        }
    }
    None
}

fn format_cert_time(tag: u8, content: &[u8]) -> Option<String> {
    let raw = std::str::from_utf8(content).ok()?.trim();
    let (year, rest) = match tag {
        0x17 => {
            // UTCTime: YYMMDDHHMMSSZ
            if raw.len() != 13 || !raw.ends_with('Z') {
                return None;
            }
            let yy: i32 = raw[0..2].parse().ok()?;
            let year = if yy >= 50 { 1900 + yy } else { 2000 + yy };
            (year, &raw[2..])
        }
        0x18 => {
            // GeneralizedTime: YYYYMMDDHHMMSSZ
            if raw.len() != 15 || !raw.ends_with('Z') {
                return None;
            }
            let year: i32 = raw[0..4].parse().ok()?;
            (year, &raw[4..])
        }
        _ => return None,
    };
    if rest.len() < 10 {
        return None;
    }
    let month: usize = rest[0..2].parse().ok()?;
    let day: u8 = rest[2..4].parse().ok()?;
    let hour: u8 = rest[4..6].parse().ok()?;
    let minute: u8 = rest[6..8].parse().ok()?;
    let second: u8 = rest[8..10].parse().ok()?;
    const MONTHS: [&str; 12] = [
        "Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec",
    ];
    let month_name = MONTHS.get(month.checked_sub(1)?)?;
    Some(format!(
        "{month_name} {day:02} {hour:02}:{minute:02}:{second:02} {year} GMT"
    ))
}

/// Extract subject CN, issuer CN and notAfter from a DER-encoded X.509 cert.
pub(crate) fn parse_certificate_info(der: &[u8]) -> Option<CertificateInfo> {
    let (tag, cert_content, _) = read_tlv(der)?;
    if tag != 0x30 {
        return None;
    }
    let (tbs_tag, tbs_content, _) = read_tlv(cert_content)?;
    if tbs_tag != 0x30 {
        return None;
    }
    let mut fields = children(tbs_content)?;
    // Optional [0] EXPLICIT version.
    if fields.first().is_some_and(|(tag, _)| *tag == 0xa0) {
        fields.remove(0);
    }
    // serialNumber, signature, issuer, validity, subject.
    let issuer = fields.get(2)?.1;
    let validity = fields.get(3)?.1;
    let subject = fields.get(4)?.1;
    let validity_children = children(validity)?;
    let (not_after_tag, not_after) = validity_children.get(1)?;
    Some(CertificateInfo {
        common_name: name_common_name(subject),
        issuer_common_name: name_common_name(issuer),
        valid_until: format_cert_time(*not_after_tag, not_after),
    })
}

pub(crate) fn certificate_der_info(der: &[u8]) -> ConnectTimings {
    let mut timings = ConnectTimings::default();
    if let Some(info) = parse_certificate_info(der) {
        timings.certificate_cn = info.common_name;
        timings.certificate_issuer_cn = info.issuer_common_name;
        timings.certificate_valid_until = info.valid_until;
    }
    timings
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_generated_certificate_metadata() {
        let mut params = rcgen::CertificateParams::new(vec!["example.test".to_string()]).unwrap();
        params.distinguished_name.push(
            rcgen::DnType::CommonName,
            rcgen::DnValue::Utf8String("example.test".to_string()),
        );
        let cert = params
            .self_signed(&rcgen::KeyPair::generate().unwrap())
            .unwrap();
        let info = parse_certificate_info(cert.der().as_ref()).expect("parse cert");
        assert_eq!(info.common_name.as_deref(), Some("example.test"));
        assert_eq!(info.issuer_common_name.as_deref(), Some("example.test"));
        assert!(info.valid_until.is_some());
        assert!(info.valid_until.unwrap().ends_with(" GMT"));
    }
}
