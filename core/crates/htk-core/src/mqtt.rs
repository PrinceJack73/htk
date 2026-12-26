//! Incremental MQTT packet observer for plaintext raw tunnel capture.
//!
//! Raw `mqtt://` CONNECT tunnels are relayed byte-for-byte; this parser only
//! observes the stream and emits one bounded frame per MQTT control packet
//! (fixed header + variable header + payload). The frame payload is the complete
//! wire packet so the UI can decode it with the shared MQTT codec. Parsing never
//! blocks the relay: malformed/unknown headers switch that direction to a
//! bounded raw-chunk fallback instead of failing the tunnel.

use std::sync::{
    atomic::{AtomicU64, Ordering},
    Arc,
};

use crate::{
    store::WsFrameRow,
    ws::{CapturedFrame, FrameLimits},
};

/// Bytes kept for the inline preview shown in the frame list.
const MAX_PREVIEW: usize = 256;
/// Hard cap on captured MQTT packets per exchange; later packets are dropped.
const MAX_FRAMES: u64 = 10_000;
/// MQTT fixed header is at most 5 bytes (type/flags + 4 remaining-length bytes).
const MAX_FIXED_HEADER: usize = 5;
/// MQTT remaining length is a variable byte integer up to 268,435,455.
const MAX_REMAINING_LENGTH: u64 = 268_435_455;

/// Shared per-exchange sequence counter and payload budget, mirroring
/// [`crate::ws::FrameObserver`] so the store sees one ordering across both
/// directions of the tunnel.
#[derive(Clone)]
pub struct MqttObserver {
    sequence: Arc<AtomicU64>,
    budget: Arc<AtomicU64>,
    limits: FrameLimits,
}

impl MqttObserver {
    pub fn with_limits(limits: FrameLimits) -> Self {
        Self {
            sequence: Arc::new(AtomicU64::new(0)),
            budget: Arc::new(AtomicU64::new(limits.max_exchange_payload)),
            limits,
        }
    }

    pub fn parser(&self, client_to_server: bool) -> MqttParser {
        MqttParser::new(
            client_to_server,
            Arc::clone(&self.sequence),
            Arc::clone(&self.budget),
            self.limits.max_frame_payload,
        )
    }
}

impl Default for MqttObserver {
    fn default() -> Self {
        Self::with_limits(FrameLimits::default())
    }
}

struct PendingPacket {
    total_length: u64,
    remaining: u64,
    preview: Vec<u8>,
    truncated: bool,
    payload: Vec<u8>,
    /// Budget reserved for this packet (header bytes included).
    payload_limit: usize,
}

/// Parser for one direction of a plaintext MQTT tunnel.
pub struct MqttParser {
    client_to_server: bool,
    sequence: Arc<AtomicU64>,
    budget: Arc<AtomicU64>,
    max_frame_payload: usize,
    header: Vec<u8>,
    pending: Option<PendingPacket>,
    /// Set after a malformed header: subsequent bytes are emitted as bounded
    /// raw chunks so arbitrary non-MQTT traffic is still visible.
    passthrough: bool,
}

impl MqttParser {
    pub fn new(
        client_to_server: bool,
        sequence: Arc<AtomicU64>,
        budget: Arc<AtomicU64>,
        max_frame_payload: usize,
    ) -> Self {
        Self {
            client_to_server,
            sequence,
            budget,
            max_frame_payload,
            header: Vec::with_capacity(MAX_FIXED_HEADER),
            pending: None,
            passthrough: false,
        }
    }

    pub fn push(&mut self, mut bytes: &[u8], out: &mut Vec<CapturedFrame>) {
        while !bytes.is_empty() {
            if self.passthrough {
                let take = bytes.len();
                self.emit_raw(bytes, out);
                bytes = &bytes[take..];
                continue;
            }
            if let Some(pending) = self.pending.as_mut() {
                let take = (bytes.len() as u64).min(pending.remaining) as usize;
                let piece = &bytes[..take];
                let preview_room = MAX_PREVIEW.saturating_sub(pending.preview.len());
                if piece.len() > preview_room {
                    pending.truncated = true;
                }
                pending
                    .preview
                    .extend_from_slice(&piece[..preview_room.min(piece.len())]);
                let room = pending.payload_limit.saturating_sub(pending.payload.len());
                if room > 0 {
                    let kept = room.min(piece.len());
                    pending.payload.extend_from_slice(&piece[..kept]);
                }
                pending.remaining -= take as u64;
                bytes = &bytes[take..];
                if pending.remaining == 0 {
                    let pending = self.pending.take().expect("pending packet");
                    self.finish_packet(pending, out);
                }
                continue;
            }

            // Accumulate the fixed header: packet type/flags + remaining length.
            let byte = bytes[0];
            bytes = &bytes[1..];
            if self.header.is_empty() && (byte >> 4) == 0 {
                self.header.push(byte);
                self.enter_passthrough(bytes, out);
                return;
            }
            self.header.push(byte);
            let parsed = parse_remaining_length(&self.header);
            match parsed {
                RemainingLength::Incomplete => {}
                RemainingLength::Invalid => {
                    self.enter_passthrough(bytes, out);
                    return;
                }
                RemainingLength::Complete { length, header_len } => {
                    debug_assert_eq!(header_len, self.header.len());
                    let total_length = header_len as u64 + length;
                    let wanted = total_length.min(self.max_frame_payload as u64);
                    let granted = reserve_budget(&self.budget, wanted) as usize;
                    let mut payload = Vec::with_capacity(granted);
                    let header_kept = granted.min(self.header.len());
                    payload.extend_from_slice(&self.header[..header_kept]);
                    let mut preview = Vec::with_capacity(MAX_PREVIEW.min(total_length as usize));
                    let preview_header = MAX_PREVIEW.min(self.header.len());
                    preview.extend_from_slice(&self.header[..preview_header]);
                    let header = std::mem::take(&mut self.header);
                    self.header = Vec::with_capacity(MAX_FIXED_HEADER);
                    let _ = header;
                    let pending = PendingPacket {
                        total_length,
                        remaining: length,
                        preview,
                        truncated: false,
                        payload,
                        payload_limit: granted,
                    };
                    if length == 0 {
                        self.finish_packet(pending, out);
                    } else {
                        self.pending = Some(pending);
                    }
                }
            }
        }
    }

    /// Finalize a partial packet/header at connection close so the prefix seen
    /// so far is still captured (marked truncated).
    pub fn flush(&mut self, out: &mut Vec<CapturedFrame>) {
        if let Some(pending) = self.pending.take() {
            self.refund(pending.payload_limit.saturating_sub(pending.payload.len()) as u64);
            let truncated =
                pending.truncated || pending.total_length > pending.preview.len() as u64;
            self.emit_frame(
                pending.total_length,
                pending.preview,
                truncated,
                pending.payload,
                out,
            );
        }
        if !self.header.is_empty() {
            let header = std::mem::take(&mut self.header);
            self.emit_raw(&header, out);
        }
    }

    fn enter_passthrough(&mut self, rest: &[u8], out: &mut Vec<CapturedFrame>) {
        self.passthrough = true;
        let header = std::mem::take(&mut self.header);
        let mut combined = Vec::with_capacity(header.len() + rest.len());
        combined.extend_from_slice(&header);
        combined.extend_from_slice(rest);
        if !combined.is_empty() {
            self.emit_raw(&combined, out);
        }
    }

    fn finish_packet(&self, pending: PendingPacket, out: &mut Vec<CapturedFrame>) {
        let truncated = pending.truncated || pending.total_length > pending.preview.len() as u64;
        self.refund(pending.payload_limit.saturating_sub(pending.payload.len()) as u64);
        self.emit_frame(
            pending.total_length,
            pending.preview,
            truncated,
            pending.payload,
            out,
        );
    }

    fn emit_frame(
        &self,
        length: u64,
        preview: Vec<u8>,
        truncated: bool,
        payload: Vec<u8>,
        out: &mut Vec<CapturedFrame>,
    ) {
        let sequence = self.sequence.fetch_add(1, Ordering::Relaxed);
        if sequence >= MAX_FRAMES {
            self.refund(payload.len() as u64);
            return;
        }
        out.push(CapturedFrame {
            row: WsFrameRow {
                sequence,
                client_to_server: self.client_to_server,
                // MQTT packets are binary protocol frames; the UI decodes the
                // MQTT packet type from the payload header for MQTT exchanges.
                opcode: 2,
                length,
                timestamp_ms: chrono::Utc::now().timestamp_millis(),
                preview,
                truncated,
                payload_blob: None,
                payload_truncated: length > payload.len() as u64,
                payload_size: payload.len() as u64,
                payload_text: None,
                message_first_sequence: sequence,
                message_bytes: length,
                reassembled: false,
                payload_hex: None,
                payload_hex_truncated: false,
                injected: false,
            },
            payload,
        });
    }

    /// Bounded raw chunk fallback for malformed/non-MQTT bytes.
    fn emit_raw(&self, bytes: &[u8], out: &mut Vec<CapturedFrame>) {
        if bytes.is_empty() {
            return;
        }
        let wanted = (bytes.len() as u64).min(self.max_frame_payload as u64);
        let granted = reserve_budget(&self.budget, wanted) as usize;
        let payload = bytes[..granted.min(bytes.len())].to_vec();
        let preview = bytes[..bytes.len().min(MAX_PREVIEW)].to_vec();
        self.emit_frame(
            bytes.len() as u64,
            preview,
            bytes.len() > MAX_PREVIEW,
            payload,
            out,
        );
    }

    fn refund(&self, bytes: u64) {
        if bytes > 0 {
            self.budget.fetch_add(bytes, Ordering::Relaxed);
        }
    }
}

enum RemainingLength {
    Incomplete,
    Invalid,
    Complete { length: u64, header_len: usize },
}

fn parse_remaining_length(header: &[u8]) -> RemainingLength {
    if header.len() < 2 {
        return RemainingLength::Incomplete;
    }
    let mut value: u64 = 0;
    let mut multiplier: u64 = 1;
    let mut digits = 0usize;
    for &byte in &header[1..] {
        if digits >= 4 {
            return RemainingLength::Invalid;
        }
        value = value.saturating_add(((byte & 0x7f) as u64).saturating_mul(multiplier));
        if (byte & 0x80) == 0 {
            if value > MAX_REMAINING_LENGTH {
                return RemainingLength::Invalid;
            }
            return RemainingLength::Complete {
                length: value,
                header_len: digits + 2,
            };
        }
        digits += 1;
        multiplier = multiplier.saturating_mul(128);
    }
    if digits >= 4 {
        RemainingLength::Invalid
    } else {
        RemainingLength::Incomplete
    }
}

fn reserve_budget(budget: &AtomicU64, wanted: u64) -> u64 {
    if wanted == 0 {
        return 0;
    }
    let mut current = budget.load(Ordering::Relaxed);
    loop {
        let granted = wanted.min(current);
        if granted == 0 {
            return 0;
        }
        match budget.compare_exchange_weak(
            current,
            current - granted,
            Ordering::Relaxed,
            Ordering::Relaxed,
        ) {
            Ok(_) => return granted,
            Err(actual) => current = actual,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn encode_remaining(mut length: usize) -> Vec<u8> {
        let mut out = Vec::new();
        loop {
            let mut digit = (length % 128) as u8;
            length /= 128;
            if length > 0 {
                digit |= 0x80;
            }
            out.push(digit);
            if length == 0 {
                return out;
            }
        }
    }

    fn packet(first: u8, body: &[u8]) -> Vec<u8> {
        let mut out = vec![first];
        out.extend(encode_remaining(body.len()));
        out.extend_from_slice(body);
        out
    }

    #[test]
    fn captures_complete_packets_and_limits_preview_and_payload() {
        let observer = MqttObserver::with_limits(FrameLimits::new(16, 1024));
        let mut parser = observer.parser(true);
        let mut out = Vec::new();
        let connect = packet(0x10, b"mqtt-connect-body");
        let publish = packet(0x32, b"\x00\x04testpayload-abcdef");
        let mut stream = connect.clone();
        stream.extend_from_slice(&publish);
        // Feed in small chunks to exercise incremental header/body parsing.
        for chunk in stream.chunks(3) {
            parser.push(chunk, &mut out);
        }
        assert_eq!(out.len(), 2);
        assert_eq!(out[0].row.length as usize, connect.len());
        assert_eq!(out[0].payload, connect[..16].to_vec());
        assert!(out[0].row.payload_truncated);
        assert_eq!(out[0].row.preview.len(), connect.len());
        assert!(out[0].row.client_to_server);
        assert_eq!(out[0].row.opcode, 2);
        assert_eq!(out[1].row.length as usize, publish.len());
        assert!(!out[1].row.truncated);
        assert!(out[1].row.payload_truncated);
        assert_eq!(out[1].row.preview.len(), MAX_PREVIEW.min(publish.len()));
        assert_eq!(out[1].row.sequence, 1);
    }

    #[test]
    fn enforces_exchange_budget_and_packet_cap() {
        let observer = MqttObserver::with_limits(FrameLimits::new(1024, 8));
        let mut parser = observer.parser(false);
        let mut out = Vec::new();
        parser.push(&packet(0x20, b"payload-one"), &mut out);
        parser.push(&packet(0x20, b"payload-two"), &mut out);
        assert_eq!(out.len(), 2);
        assert_eq!(out[0].row.payload_size, 8);
        assert_eq!(out[1].row.payload_size, 0);
        assert!(out[1].row.payload_truncated);
        assert!(!out[1].row.preview.is_empty());
        assert!(!out[1].row.client_to_server);
    }

    #[test]
    fn flushes_partial_packet_and_malformed_headers_as_raw_frames() {
        let observer = MqttObserver::default();
        let mut parser = observer.parser(true);
        let mut out = Vec::new();
        let full = packet(0x30, b"topicpayload");
        parser.push(&full[..full.len() - 2], &mut out);
        assert!(out.is_empty());
        parser.flush(&mut out);
        assert_eq!(out.len(), 1);
        assert_eq!(out[0].row.length as usize, full.len());
        assert!(out[0].row.payload_truncated);
        assert!(out[0].row.truncated);

        let mut raw_parser = observer.parser(false);
        let mut raw_out = Vec::new();
        raw_parser.push(b"\x00not-mqtt", &mut raw_out);
        raw_parser.push(b"more-bytes", &mut raw_out);
        assert_eq!(raw_out.len(), 2);
        assert_eq!(raw_out[0].row.length, 9);
        assert_eq!(raw_out[1].row.length, 10);
    }

    #[test]
    fn rejects_five_byte_remaining_length_variable_integers() {
        let observer = MqttObserver::default();
        let mut parser = observer.parser(true);
        let mut out = Vec::new();
        parser.push(&[0x10, 0xff, 0xff, 0xff, 0xff, 0x7f], &mut out);
        assert_eq!(out.len(), 1, "invalid header falls back to a raw frame");
        assert_eq!(out[0].row.length, 6);
        assert!(!out[0].row.truncated);
    }
}
