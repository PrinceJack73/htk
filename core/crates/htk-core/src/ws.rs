//! Incremental WebSocket frame parsing for capture.
//!
//! Frames are relayed byte-for-byte; this parser only observes them, so it must
//! never stall the tunnel. It keeps the 256 B preview metadata always and, while
//! budget allows, an observer copy of the payload for the frame inspector.

use std::sync::{
    atomic::{AtomicU64, Ordering},
    Arc,
};

use crate::store::WsFrameRow;

/// Bytes kept for the inline preview shown in lists.
const MAX_PREVIEW: usize = 256;
/// Hard cap on parsed frames per exchange; later frames are dropped.
const MAX_FRAMES: u64 = 10_000;

/// Largest payload retained for a single frame (1 MiB). Frames over the cap
/// keep this prefix and are marked payload-truncated; the full frame length is
/// still recorded.
pub const MAX_FRAME_PAYLOAD: usize = 1024 * 1024;

/// Total payload retained per exchange, shared by both directions (32 MiB).
/// Once exhausted, later frames keep metadata and preview but store no payload.
pub const MAX_EXCHANGE_PAYLOAD: u64 = 32 * 1024 * 1024;

/// Upper bound accepted for a configurable per-frame budget. A retained frame
/// this large is already pathological; bigger values are treated as a typo.
pub const MAX_FRAME_PAYLOAD_CEILING: usize = 64 * 1024 * 1024;

/// Upper bound accepted for a configurable per-exchange budget.
pub const MAX_EXCHANGE_PAYLOAD_CEILING: u64 = 4 * 1024 * 1024 * 1024;

/// Payload capture budgets. Both default to the historical constants; `0`
/// disables payload capture for that scope while frame metadata and the 256 B
/// preview keep flowing.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct FrameLimits {
    /// Bytes retained per frame.
    pub max_frame_payload: usize,
    /// Bytes retained per exchange, shared by both directions.
    pub max_exchange_payload: u64,
}

impl Default for FrameLimits {
    fn default() -> Self {
        Self {
            max_frame_payload: MAX_FRAME_PAYLOAD,
            max_exchange_payload: MAX_EXCHANGE_PAYLOAD,
        }
    }
}

impl FrameLimits {
    pub fn new(max_frame_payload: usize, max_exchange_payload: u64) -> Self {
        Self {
            max_frame_payload,
            max_exchange_payload,
        }
    }

    /// Reject values that would let one capture allocate unbounded memory.
    /// `0` is always valid and means "store no payloads".
    pub fn validate(&self) -> anyhow::Result<()> {
        anyhow::ensure!(
            self.max_frame_payload <= MAX_FRAME_PAYLOAD_CEILING,
            "max-frame-payload-bytes must be <= {MAX_FRAME_PAYLOAD_CEILING} (got {})",
            self.max_frame_payload
        );
        anyhow::ensure!(
            self.max_exchange_payload <= MAX_EXCHANGE_PAYLOAD_CEILING,
            "max-exchange-payload-bytes must be <= {MAX_EXCHANGE_PAYLOAD_CEILING} (got {})",
            self.max_exchange_payload
        );
        Ok(())
    }
}

/// A parsed frame: the metadata row to store plus the retained payload bytes.
/// Payloads are not part of [`WsFrameRow`], so `ws_frames()` never reads them.
#[derive(Debug, Clone)]
pub struct CapturedFrame {
    pub row: WsFrameRow,
    pub payload: Vec<u8>,
}

/// Shared capture state for one exchange: the frame sequence counter and the
/// payload budget both directions draw from.
#[derive(Clone)]
pub struct FrameObserver {
    sequence: Arc<AtomicU64>,
    budget: Arc<AtomicU64>,
    limits: FrameLimits,
}

impl FrameObserver {
    pub fn new() -> Self {
        Self::with_limits(FrameLimits::default())
    }

    /// Observer with explicit payload budgets (see [`FrameLimits`]).
    pub fn with_limits(limits: FrameLimits) -> Self {
        Self {
            sequence: Arc::new(AtomicU64::new(0)),
            budget: Arc::new(AtomicU64::new(limits.max_exchange_payload)),
            limits,
        }
    }

    /// Parser for one direction of this exchange.
    pub fn parser(&self, client_to_server: bool) -> FrameParser {
        FrameParser::new_with_limits(
            client_to_server,
            Arc::clone(&self.sequence),
            Arc::clone(&self.budget),
            self.limits.max_frame_payload,
        )
    }
}

impl Default for FrameObserver {
    fn default() -> Self {
        Self::new()
    }
}

pub struct FrameParser {
    client_to_server: bool,
    header: Vec<u8>,
    pending: Option<Pending>,
    sequence: Arc<AtomicU64>,
    budget: Arc<AtomicU64>,
    /// Largest prefix retained per frame (configurable, 0 stores no payload).
    max_frame_payload: usize,
}

struct Pending {
    opcode: u8,
    masked: bool,
    mask: [u8; 4],
    mask_offset: usize,
    length: u64,
    remaining: u64,
    preview: Vec<u8>,
    truncated: bool,
    /// Payload bytes retained for this frame; at most `payload_limit`.
    payload: Vec<u8>,
    /// Bytes reserved from the exchange-wide budget when the frame header was
    /// parsed. Returned only if the frame is dropped.
    payload_limit: usize,
}

impl FrameParser {
    /// `budget` is the exchange-wide payload allowance shared with the parser
    /// for the opposite direction. Uses the historical [`MAX_FRAME_PAYLOAD`]
    /// per-frame cap.
    pub fn new(client_to_server: bool, sequence: Arc<AtomicU64>, budget: Arc<AtomicU64>) -> Self {
        Self::new_with_limits(client_to_server, sequence, budget, MAX_FRAME_PAYLOAD)
    }

    /// Like [`FrameParser::new`] with an explicit per-frame payload cap.
    pub fn new_with_limits(
        client_to_server: bool,
        sequence: Arc<AtomicU64>,
        budget: Arc<AtomicU64>,
        max_frame_payload: usize,
    ) -> Self {
        Self {
            client_to_server,
            header: Vec::with_capacity(14),
            pending: None,
            sequence,
            budget,
            max_frame_payload,
        }
    }

    pub fn push(&mut self, mut bytes: &[u8], out: &mut Vec<CapturedFrame>) {
        while !bytes.is_empty() {
            if self.pending.is_some() {
                let consumed = {
                    let pending = self.pending.as_mut().expect("pending");
                    let take = (bytes.len() as u64).min(pending.remaining) as usize;
                    let piece = &bytes[..take];

                    let mut offset = pending.mask_offset;
                    for &byte in piece {
                        let decoded = if pending.masked {
                            byte ^ pending.mask[offset % 4]
                        } else {
                            byte
                        };
                        offset += 1;
                        if pending.preview.len() < MAX_PREVIEW {
                            pending.preview.push(decoded);
                        } else {
                            pending.truncated = true;
                        }
                        if pending.payload.len() < pending.payload_limit {
                            pending.payload.push(decoded);
                        }
                    }
                    pending.mask_offset = offset;
                    pending.remaining -= take as u64;
                    take
                };
                bytes = &bytes[consumed..];

                if self
                    .pending
                    .as_ref()
                    .is_some_and(|pending| pending.remaining == 0)
                {
                    let pending = self.pending.take().expect("pending");
                    self.finish(pending, out);
                }
                continue;
            }

            // Accumulate the header: 2 bytes, extended length, then mask key.
            self.header.push(bytes[0]);
            bytes = &bytes[1..];
            if self.header.len() < 2 {
                continue;
            }

            let masked = self.header[1] & 0x80 != 0;
            let len7 = self.header[1] & 0x7f;
            let extended = match len7 {
                126 => 2,
                127 => 8,
                _ => 0,
            };
            let header_len = 2 + extended + if masked { 4 } else { 0 };
            if self.header.len() < header_len {
                continue;
            }

            let length = match len7 {
                126 => u16::from_be_bytes([self.header[2], self.header[3]]) as u64,
                127 => {
                    let mut raw = [0u8; 8];
                    raw.copy_from_slice(&self.header[2..10]);
                    u64::from_be_bytes(raw)
                }
                other => other as u64,
            };

            let mut mask = [0u8; 4];
            if masked {
                let start = 2 + extended;
                mask.copy_from_slice(&self.header[start..start + 4]);
            }

            // Reserve the payload allowance up front so the two directions
            // share one budget; a frame that cannot get any keeps metadata and
            // preview but no payload.
            let wanted = length.min(self.max_frame_payload as u64);
            let granted = reserve_budget(&self.budget, wanted);

            self.pending = Some(Pending {
                opcode: self.header[0] & 0x0f,
                masked,
                mask,
                mask_offset: 0,
                length,
                remaining: length,
                preview: Vec::with_capacity(MAX_PREVIEW.min(length as usize)),
                truncated: false,
                payload: Vec::with_capacity(granted as usize),
                payload_limit: granted as usize,
            });
            self.header.clear();

            if length == 0 {
                let pending = self.pending.take().expect("pending");
                self.finish(pending, out);
            }
        }
    }

    /// Assign the shared sequence and emit the frame, unless the frame cap is
    /// already reached. Dropped frames return their payload reservation.
    fn finish(&mut self, pending: Pending, out: &mut Vec<CapturedFrame>) {
        let sequence = self.sequence.fetch_add(1, Ordering::Relaxed);
        if sequence >= MAX_FRAMES {
            self.budget
                .fetch_add(pending.payload_limit as u64, Ordering::Relaxed);
            return;
        }

        let payload_size = pending.payload.len() as u64;
        out.push(CapturedFrame {
            row: WsFrameRow {
                sequence,
                client_to_server: self.client_to_server,
                opcode: pending.opcode,
                length: pending.length,
                timestamp_ms: chrono::Utc::now().timestamp_millis(),
                preview: pending.preview,
                truncated: pending.truncated,
                payload_blob: None,
                // A frame is payload-truncated when the retained bytes are
                // fewer than its declared length (cap, budget, or both).
                payload_truncated: pending.length > payload_size,
                payload_size,
                payload_text: None,
            },
            payload: pending.payload,
        });
    }
}

/// Take up to `wanted` bytes from the shared budget, returning what was
/// granted. Never lets the counter underflow.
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

    fn counter() -> Arc<AtomicU64> {
        Arc::new(AtomicU64::new(0))
    }

    fn budget() -> Arc<AtomicU64> {
        Arc::new(AtomicU64::new(MAX_EXCHANGE_PAYLOAD))
    }

    fn frame(opcode: u8, payload: &[u8], masked: bool) -> Vec<u8> {
        let mut out = vec![0x80 | opcode];
        let mask_bit = if masked { 0x80 } else { 0 };
        let length = payload.len();
        if length < 126 {
            out.push(mask_bit | length as u8);
        } else if length < 65_536 {
            out.push(mask_bit | 126);
            out.extend_from_slice(&(length as u16).to_be_bytes());
        } else {
            out.push(mask_bit | 127);
            out.extend_from_slice(&(length as u64).to_be_bytes());
        }
        let mask = [1u8, 2, 3, 4];
        if masked {
            out.extend_from_slice(&mask);
        }
        for (index, byte) in payload.iter().enumerate() {
            out.push(if masked {
                byte ^ mask[index % 4]
            } else {
                *byte
            });
        }
        out
    }

    #[test]
    fn parses_unmasked_server_text() {
        let mut parser = FrameParser::new(false, counter(), budget());
        let mut frames = Vec::new();
        parser.push(&frame(1, b"hello", false), &mut frames);
        assert_eq!(frames.len(), 1);
        assert_eq!(frames[0].row.preview, b"hello");
        assert_eq!(frames[0].payload, b"hello");
        assert!(!frames[0].row.client_to_server);
        assert!(!frames[0].row.truncated);
        assert!(!frames[0].row.payload_truncated);
        assert_eq!(frames[0].row.payload_size, 5);
    }

    #[test]
    fn unmasks_client_frames() {
        let mut parser = FrameParser::new(true, counter(), budget());
        let mut frames = Vec::new();
        parser.push(&frame(1, b"ping", true), &mut frames);
        assert_eq!(frames.len(), 1);
        assert_eq!(frames[0].row.preview, b"ping");
        assert_eq!(frames[0].payload, b"ping");
        assert_eq!(frames[0].row.length, 4);
    }

    #[test]
    fn handles_split_delivery_and_multiple_frames() {
        let mut parser = FrameParser::new(false, counter(), budget());
        let mut frames = Vec::new();
        let bytes = frame(1, b"one", false);
        parser.push(&bytes[..3], &mut frames);
        parser.push(&bytes[3..], &mut frames);
        parser.push(&frame(9, b"", false), &mut frames);
        assert_eq!(frames.len(), 2);
        assert_eq!(frames[0].row.preview, b"one");
        assert_eq!(frames[0].payload, b"one");
        assert_eq!(frames[1].row.opcode, 9);
        assert_eq!(frames[1].row.length, 0);
        assert!(frames[1].payload.is_empty());
        assert!(!frames[1].row.payload_truncated);
        assert_eq!(frames[1].row.payload_size, 0);
    }

    #[test]
    fn truncated_preview_for_large_frames() {
        let payload = vec![b'x'; 1024];
        let mut parser = FrameParser::new(false, counter(), budget());
        let mut frames = Vec::new();
        parser.push(&frame(2, &payload, false), &mut frames);
        assert_eq!(frames.len(), 1);
        assert_eq!(frames[0].row.length, 1024);
        assert_eq!(frames[0].row.preview.len(), MAX_PREVIEW);
        assert!(frames[0].row.truncated);
        assert_eq!(frames[0].payload, payload);
        assert!(!frames[0].row.payload_truncated);
    }

    #[test]
    fn caps_payload_at_one_mebibyte() {
        let length = MAX_FRAME_PAYLOAD + 1024;
        let payload = vec![b'y'; length];
        let mut parser = FrameParser::new(false, counter(), budget());
        let mut frames = Vec::new();
        parser.push(&frame(2, &payload, false), &mut frames);
        assert_eq!(frames.len(), 1);
        assert_eq!(frames[0].row.length, length as u64);
        assert_eq!(frames[0].payload.len(), MAX_FRAME_PAYLOAD);
        assert!(frames[0].row.payload_truncated);
        assert_eq!(frames[0].row.payload_size, MAX_FRAME_PAYLOAD as u64);
    }

    #[test]
    fn budget_is_shared_between_directions_and_exhausts() {
        let shared = Arc::new(AtomicU64::new(6));
        let mut to_server = FrameParser::new(true, counter(), Arc::clone(&shared));
        let mut to_client = FrameParser::new(false, counter(), Arc::clone(&shared));
        let mut frames = Vec::new();

        to_server.push(&frame(1, b"abc", false), &mut frames);
        to_client.push(&frame(1, b"def", false), &mut frames);
        assert_eq!(frames.len(), 2);
        assert!(frames.iter().all(|frame| !frame.row.payload_truncated));
        assert_eq!(shared.load(Ordering::Relaxed), 0);

        // No budget left: metadata and preview survive, payload does not.
        to_server.push(&frame(1, b"ghi", false), &mut frames);
        let starved = frames.last().expect("frame");
        assert!(starved.payload.is_empty());
        assert!(starved.row.payload_truncated);
        assert_eq!(starved.row.payload_size, 0);
        assert_eq!(starved.row.preview, b"ghi");
        assert_eq!(starved.row.length, 3);
    }

    #[test]
    fn partial_budget_keeps_a_prefix() {
        let shared = Arc::new(AtomicU64::new(2));
        let mut parser = FrameParser::new(false, counter(), Arc::clone(&shared));
        let mut frames = Vec::new();
        parser.push(&frame(1, b"abcd", false), &mut frames);
        assert_eq!(frames[0].payload, b"ab");
        assert_eq!(frames[0].row.payload_size, 2);
        assert!(frames[0].row.payload_truncated);
        assert_eq!(frames[0].row.length, 4);
        assert_eq!(frames[0].row.preview, b"abcd");
    }

    #[test]
    fn configurable_frame_cap_truncates_at_the_limit() {
        let observer = FrameObserver::with_limits(FrameLimits::new(4, 1024));
        let mut parser = observer.parser(false);
        let mut frames = Vec::new();
        parser.push(&frame(1, b"abcdefgh", false), &mut frames);

        assert_eq!(frames[0].payload, b"abcd");
        assert_eq!(frames[0].row.payload_size, 4);
        assert!(frames[0].row.payload_truncated);
        assert_eq!(frames[0].row.length, 8);
        // Metadata and preview are unaffected by the budget.
        assert_eq!(frames[0].row.preview, b"abcdefgh");
        assert!(!frames[0].row.truncated);
    }

    #[test]
    fn zero_frame_budget_stores_metadata_only() {
        let observer = FrameObserver::with_limits(FrameLimits::new(0, 1024));
        let mut parser = observer.parser(true);
        let mut frames = Vec::new();
        parser.push(&frame(1, b"payload", true), &mut frames);

        assert_eq!(frames.len(), 1);
        assert!(frames[0].payload.is_empty());
        assert_eq!(frames[0].row.payload_size, 0);
        assert!(frames[0].row.payload_truncated);
        assert_eq!(frames[0].row.preview, b"payload");
        assert_eq!(frames[0].row.length, 7);
    }

    #[test]
    fn zero_exchange_budget_stores_no_payloads() {
        let observer = FrameObserver::with_limits(FrameLimits::new(1024, 0));
        let mut parser = observer.parser(false);
        let mut frames = Vec::new();
        parser.push(&frame(1, b"payload", false), &mut frames);
        parser.push(&frame(1, b"again", false), &mut frames);

        assert_eq!(frames.len(), 2);
        for frame in &frames {
            assert!(frame.payload.is_empty());
            assert_eq!(frame.row.payload_size, 0);
            assert!(frame.row.payload_truncated);
        }
        assert_eq!(frames[0].row.preview, b"payload");
        assert_eq!(frames[1].row.preview, b"again");
    }

    #[test]
    fn limits_validate_against_ceilings() {
        assert!(FrameLimits::default().validate().is_ok());
        assert!(FrameLimits::new(0, 0).validate().is_ok());
        assert!(
            FrameLimits::new(MAX_FRAME_PAYLOAD_CEILING, MAX_EXCHANGE_PAYLOAD_CEILING)
                .validate()
                .is_ok()
        );
        assert!(FrameLimits::new(MAX_FRAME_PAYLOAD_CEILING + 1, 0)
            .validate()
            .is_err());
        assert!(FrameLimits::new(0, MAX_EXCHANGE_PAYLOAD_CEILING + 1)
            .validate()
            .is_err());
    }
}
