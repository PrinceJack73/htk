//! Incremental WebSocket frame parsing for capture.
//!
//! Frames are relayed byte-for-byte; this parser only observes them, so it must
//! never stall the tunnel. It keeps the 256 B preview metadata always and, while
//! budget allows, an observer copy of the payload for the frame inspector.
//!
//! Fragmented messages (RFC 6455 §5.4) are reassembled per direction: the first
//! `text`/`binary` fragment is held together with its continuations until FIN,
//! then emitted as one message whose first frame owns the complete payload.
//! Control frames may interleave; they are held for ordering but never joined.

use std::{
    sync::{
        atomic::{AtomicU32, AtomicU64, Ordering},
        Arc,
    },
    time::Duration,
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

/// How long the tunnel may sit idle before buffered frames are flushed to the
/// store. 100 ms keeps live frames visible well inside the UI's ~150 ms budget.
pub const WS_FRAME_FLUSH_INTERVAL: Duration = Duration::from_millis(100);

/// Frames buffered for one direction before a flush is forced.
pub const WS_FRAME_FLUSH_MAX: usize = 200;

/// Flush decision for the frame relay: whichever comes first, the frame cap or
/// the idle interval. Kept separate from the clock so tests can fake time.
#[derive(Debug, Clone, Copy)]
pub struct FrameFlushPolicy {
    interval: Duration,
    max_frames: usize,
}

impl FrameFlushPolicy {
    pub const fn new(interval: Duration, max_frames: usize) -> Self {
        Self {
            interval,
            max_frames,
        }
    }

    /// The idle interval, suitable for `timeout` around the tunnel read.
    pub fn interval(&self) -> Duration {
        self.interval
    }

    /// True when `buffered` frames should be committed now.
    pub fn should_flush(&self, buffered: usize, idle: Duration) -> bool {
        buffered >= self.max_frames.max(1) || idle >= self.interval
    }
}

impl Default for FrameFlushPolicy {
    fn default() -> Self {
        Self::new(WS_FRAME_FLUSH_INTERVAL, WS_FRAME_FLUSH_MAX)
    }
}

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

/// Largest payload the composer may inject in one frame. Injection is not
/// capture: it does not consume the per-exchange payload budget, so the hard
/// parser ceiling is the only sane bound.
pub const MAX_INJECT_PAYLOAD: usize = MAX_FRAME_PAYLOAD_CEILING;

/// Largest number of fragments accepted in one injected message. The payload
/// cap already bounds the allocation; this only stops a pathological RPC full
/// of empty continuation frames.
pub const MAX_INJECT_FRAGMENTS: usize = 4096;

/// One protocol frame supplied by the control plane for injection.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct OutgoingFrame<'a> {
    pub opcode: u8,
    pub payload: &'a [u8],
    pub fin: bool,
}

/// Reject frames a WebSocket peer would treat as a protocol violation.
///
/// Only complete messages are supported (`fin` must be set): the composer sends
/// whole frames, never fragments. Returns a human-readable reason suitable for
/// gRPC `INVALID_ARGUMENT`.
pub fn validate_outgoing_frame(opcode: u8, payload: &[u8], fin: bool) -> Result<(), String> {
    if !fin {
        return Err("injected frames must set FIN (fragments are not supported)".to_string());
    }
    if payload.len() > MAX_INJECT_PAYLOAD {
        return Err(format!(
            "payload is {} bytes; the limit is {MAX_INJECT_PAYLOAD}",
            payload.len()
        ));
    }
    match opcode {
        1 => {
            if std::str::from_utf8(payload).is_err() {
                return Err("text frames must carry valid UTF-8".to_string());
            }
        }
        2 => {}
        8 => {
            if payload.len() == 1 {
                return Err("a close frame payload is 0 or at least 2 bytes".to_string());
            }
            if payload.len() > 125 {
                return Err("control frames carry at most 125 bytes".to_string());
            }
        }
        9 | 10 => {
            if payload.len() > 125 {
                return Err("control frames carry at most 125 bytes".to_string());
            }
        }
        other => {
            return Err(format!(
                "opcode {other} cannot be injected; use text (1), binary (2), close (8), ping (9) or pong (10)"
            ));
        }
    }
    Ok(())
}

/// Validate a sequence of frames as exactly one WebSocket message.
///
/// A single frame is validated like [`validate_outgoing_frame`], so the
/// existing text/binary/control convenience still works. Multiple frames must
/// be one fragmented data message: a text (1) or binary (2) frame with FIN=0,
/// zero or more continuation (0) frames with FIN=0, and a final continuation
/// with FIN=1. Text is validated across fragment boundaries. The assembled
/// payload is held to [`MAX_INJECT_PAYLOAD`].
pub fn validate_outgoing_message(frames: &[OutgoingFrame<'_>]) -> Result<(), String> {
    if frames.is_empty() {
        return Err("a message needs at least one frame".to_string());
    }
    if frames.len() > MAX_INJECT_FRAGMENTS {
        return Err(format!(
            "a message has {} fragments; the limit is {MAX_INJECT_FRAGMENTS}",
            frames.len()
        ));
    }
    if frames.len() == 1 {
        let frame = frames[0];
        return validate_outgoing_frame(frame.opcode, frame.payload, frame.fin);
    }

    let first = frames[0];
    if first.fin {
        return Err("only the last frame of a fragmented message may set FIN".to_string());
    }
    if !matches!(first.opcode, 1 | 2) {
        return Err(
            "a fragmented message must start with a text (1) or binary (2) frame".to_string(),
        );
    }
    let last_index = frames.len() - 1;
    for (index, frame) in frames.iter().enumerate().skip(1) {
        if frame.opcode != 0 {
            return Err(format!(
                "frame {index} of a fragmented message must be a continuation (opcode 0), got {}",
                frame.opcode
            ));
        }
        let expected = index == last_index;
        if frame.fin != expected {
            return Err(if expected {
                "the last frame of a fragmented message must set FIN".to_string()
            } else {
                format!("frame {index} must not set FIN before the message ends")
            });
        }
    }

    let total = frames
        .iter()
        .try_fold(0usize, |total, frame| {
            total.checked_add(frame.payload.len())
        })
        .ok_or_else(|| "message payload length overflowed".to_string())?;
    if total > MAX_INJECT_PAYLOAD {
        return Err(format!(
            "message payload is {total} bytes; the limit is {MAX_INJECT_PAYLOAD}"
        ));
    }
    if first.opcode == 1 {
        let mut assembled = Vec::with_capacity(total);
        for frame in frames {
            assembled.extend_from_slice(frame.payload);
        }
        if std::str::from_utf8(&assembled).is_err() {
            return Err("text frames must carry valid UTF-8".to_string());
        }
    }
    Ok(())
}

/// Encode one complete frame for the wire. `masked` must follow the transport:
/// h1 client→server frames are masked, everything else is not.
pub fn encode_frame(opcode: u8, payload: &[u8], fin: bool, masked: bool) -> Vec<u8> {
    let mut out = Vec::with_capacity(payload.len() + 14);
    out.push(if fin { 0x80 } else { 0 } | (opcode & 0x0f));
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
    if masked {
        let key = mask_key();
        out.extend_from_slice(&key);
        for (index, byte) in payload.iter().enumerate() {
            out.push(byte ^ key[index % 4]);
        }
    } else {
        out.extend_from_slice(payload);
    }
    out
}

/// Encode a validated frame sequence as one contiguous wire buffer. Keeping the
/// whole message in one buffer is what makes injection atomic: the tunnel pump
/// writes it in one operation, so relayed bytes cannot land between fragments.
pub fn encode_message(frames: &[OutgoingFrame<'_>], masked: bool) -> Vec<u8> {
    let capacity = frames
        .iter()
        .map(|frame| frame.payload.len() + 14)
        .sum::<usize>();
    let mut wire = Vec::with_capacity(capacity);
    for frame in frames {
        wire.extend_from_slice(&encode_frame(
            frame.opcode,
            frame.payload,
            frame.fin,
            masked,
        ));
    }
    wire
}

/// A per-frame mask key. RFC 6455 only requires unpredictability from the
/// client; a monotonic counter mixed with the clock is enough here and avoids
/// pulling in a random number generator for four bytes.
fn mask_key() -> [u8; 4] {
    static COUNTER: AtomicU32 = AtomicU32::new(0);
    let nanos = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|elapsed| elapsed.as_nanos() as u64)
        .unwrap_or(0);
    let mut value = nanos
        ^ (COUNTER.fetch_add(1, Ordering::Relaxed) as u64).wrapping_mul(0x9e37_79b9_7f4a_7c15);
    value ^= value >> 33;
    value = value.wrapping_mul(0xff51_afd7_ed55_8ccd);
    value ^= value >> 33;
    (value as u32).to_le_bytes()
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
    /// Frames finalized during [`FrameParser::push_injected`] are marked
    /// injected. The flag spans the whole push rather than one frame, so every
    /// fragment of an injected message carries the tag.
    injected: bool,
    /// Fragmented message currently being assembled, if any. Its frames are
    /// held until FIN so the first frame can own the complete payload.
    message: Option<MessageAssembly>,
}

struct Pending {
    opcode: u8,
    fin: bool,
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
    /// parsed. Unused bytes are returned when the frame is absorbed or dropped.
    payload_limit: usize,
}

/// Frames of one incomplete message plus the reassembled payload prefix.
struct MessageAssembly {
    declared: u64,
    payload: Vec<u8>,
    /// First [`MAX_PREVIEW`] bytes of the message, across fragments, so the
    /// message start is shown even when the first fragment is tiny.
    preview: Vec<u8>,
    frames: Vec<CapturedFrame>,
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
            injected: false,
            message: None,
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
                    self.finish_frame(pending, out);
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
                fin: self.header[0] & 0x80 != 0,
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
                self.finish_frame(pending, out);
            }
        }
    }

    /// Finalize an incomplete message at connection close. Its frames are
    /// emitted with the prefix received so far, marked reassembled/truncated.
    pub fn flush(&mut self, out: &mut Vec<CapturedFrame>) {
        if let Some(message) = self.message.take() {
            self.finish_message(message, true, false, out);
        }
    }

    /// True while a frame header or payload is still incomplete, i.e. writing
    /// unrelated bytes now would corrupt the peer's frame stream. Injection
    /// waits for the boundary.
    pub fn is_mid_frame(&self) -> bool {
        self.pending.is_some() || !self.header.is_empty()
    }

    /// Parse bytes the proxy wrote *on behalf of the user* rather than relayed
    /// from a peer. One frame or one complete fragmented message is expected;
    /// every frame it produces is captured with [`WsFrameRow::injected`] set so
    /// the UI can tag the whole message.
    pub fn push_injected(&mut self, bytes: &[u8], out: &mut Vec<CapturedFrame>) {
        self.injected = true;
        self.push(bytes, out);
        self.injected = false;
    }

    /// Assign the shared sequence and emit the frame, unless the frame cap is
    /// already reached. Dropped frames return their payload reservation.
    fn finish_frame(&mut self, pending: Pending, out: &mut Vec<CapturedFrame>) {
        let sequence = self.sequence.fetch_add(1, Ordering::Relaxed);
        let payload_limit = pending.payload_limit as u64;
        let opcode = pending.opcode;
        let length = pending.length;
        let fin = pending.fin;
        let injected = self.injected;

        if sequence >= MAX_FRAMES {
            self.refund(payload_limit);
            return;
        }

        let mut frame = CapturedFrame {
            row: WsFrameRow {
                sequence,
                client_to_server: self.client_to_server,
                opcode,
                length,
                timestamp_ms: chrono::Utc::now().timestamp_millis(),
                preview: pending.preview,
                truncated: pending.truncated,
                payload_blob: None,
                // A frame is payload-truncated when the retained bytes are
                // fewer than its declared length (cap, budget, or both).
                payload_truncated: length > pending.payload.len() as u64,
                payload_size: pending.payload.len() as u64,
                payload_text: None,
                message_first_sequence: sequence,
                message_bytes: length,
                reassembled: false,
                payload_hex: None,
                payload_hex_truncated: false,
                injected,
            },
            payload: pending.payload,
        };
        // Any reservation the frame could not use goes back to the shared
        // exchange budget.
        self.refund(payload_limit.saturating_sub(frame.payload.len() as u64));

        // Control frames never join a message, but while one is assembling
        // they are held with it so sequences stay in wire order.
        if opcode >= 8 {
            match self.message.as_mut() {
                Some(message) => message.frames.push(frame),
                None => out.push(frame),
            }
            return;
        }

        // A continuation joins the open message; without one it is a protocol
        // violation, kept as an ordinary metadata row.
        if opcode == 0 {
            match self.message.take() {
                Some(mut message) => {
                    message.declared = message.declared.saturating_add(length);
                    self.absorb(&mut message, &mut frame);
                    message.frames.push(frame);
                    if fin {
                        self.finish_message(message, true, true, out);
                    } else {
                        self.message = Some(message);
                    }
                }
                None => out.push(frame),
            }
            return;
        }

        // A new data message. FIN=1 is a complete single-frame message.
        if fin {
            let payload = std::mem::take(&mut frame.payload);
            let preview = std::mem::take(&mut frame.row.preview);
            self.finish_message(
                MessageAssembly {
                    declared: length,
                    payload,
                    preview,
                    frames: vec![frame],
                },
                false,
                true,
                out,
            );
            return;
        }

        // An unterminated previous message is abandoned (protocol violation)
        // and emitted truncated before the new one starts.
        if let Some(previous) = self.message.take() {
            self.finish_message(previous, true, false, out);
        }
        let mut message = MessageAssembly {
            declared: length,
            payload: Vec::new(),
            preview: Vec::new(),
            frames: Vec::new(),
        };
        self.absorb(&mut message, &mut frame);
        message.frames.push(frame);
        self.message = Some(message);
    }

    /// Move as much of the frame payload as the message budget allows into the
    /// assembly, and clear the per-frame copy. Unused reservation is refunded.
    fn absorb(&mut self, message: &mut MessageAssembly, frame: &mut CapturedFrame) {
        // The preview follows the message, not the payload budget, so a small
        // first fragment still shows the start of the reassembled text.
        let room = MAX_PREVIEW.saturating_sub(message.preview.len());
        let take_preview = room.min(frame.row.preview.len());
        message
            .preview
            .extend_from_slice(&frame.row.preview[..take_preview]);

        let payload = std::mem::take(&mut frame.payload);
        let room = self.max_frame_payload.saturating_sub(message.payload.len());
        let take = room.min(payload.len());
        message.payload.extend_from_slice(&payload[..take]);
        frame.row.payload_size = 0;
        frame.row.payload_truncated = false;
        self.refund((payload.len() - take) as u64);
    }

    /// Emit a message's frames in order. The first data frame owns the complete
    /// reassembled payload; continuations stay metadata/preview only.
    ///
    /// `reassembled` is true for every message that started with FIN=0;
    /// `complete` is false when the connection closed before FIN.
    fn finish_message(
        &mut self,
        mut message: MessageAssembly,
        reassembled: bool,
        complete: bool,
        out: &mut Vec<CapturedFrame>,
    ) {
        let first_sequence = message
            .frames
            .first()
            .map(|frame| frame.row.sequence)
            .unwrap_or(0);
        let declared = message.declared;
        let stored = message.payload.len() as u64;
        let mut payload = std::mem::take(&mut message.payload);
        let mut preview = std::mem::take(&mut message.preview);
        let preview_len = preview.len() as u64;

        for (index, frame) in message.frames.iter_mut().enumerate() {
            if frame.row.opcode >= 8 {
                continue;
            }
            frame.row.reassembled = reassembled;
            frame.row.message_first_sequence = first_sequence;
            frame.row.message_bytes = declared;
            if index == 0 {
                frame.payload = std::mem::take(&mut payload);
                frame.row.preview = std::mem::take(&mut preview);
                frame.row.truncated = !complete || declared > preview_len;
                frame.row.payload_size = stored;
                frame.row.payload_truncated = !complete || declared > stored;
            } else {
                frame.row.payload_size = 0;
                frame.row.payload_truncated = false;
            }
        }
        out.extend(message.frames);
    }

    fn refund(&self, bytes: u64) {
        if bytes > 0 {
            self.budget.fetch_add(bytes, Ordering::Relaxed);
        }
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
        frame_with_fin(opcode, payload, masked, true)
    }

    fn frame_with_fin(opcode: u8, payload: &[u8], masked: bool, fin: bool) -> Vec<u8> {
        let mut out = vec![if fin { 0x80 } else { 0 } | opcode];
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
    fn fragmented_text_message_reassembles_once_on_the_first_frame() {
        let mut parser = FrameParser::new(false, counter(), budget());
        let mut frames = Vec::new();
        let mut wire = frame_with_fin(1, b"hel", false, false);
        wire.extend_from_slice(&frame_with_fin(0, b"lo ", false, false));
        wire.extend_from_slice(&frame(0, b"world", false));
        parser.push(&wire, &mut frames);

        assert_eq!(frames.len(), 3, "all fragments are emitted at completion");
        assert_eq!(frames[0].payload, b"hello world");
        assert_eq!(frames[0].row.preview, b"hello world");
        assert!(!frames[0].row.truncated);
        assert_eq!(frames[0].row.message_bytes, 11);
        assert_eq!(frames[0].row.message_first_sequence, frames[0].row.sequence);
        assert!(frames[0].row.reassembled);
        assert_eq!(frames[0].row.payload_size, 11);
        assert!(!frames[0].row.payload_truncated);
        // Fragments keep metadata/preview only and point at the message start.
        for frame in &frames[1..] {
            assert_eq!(frame.row.opcode, 0);
            assert!(frame.payload.is_empty());
            assert_eq!(frame.row.payload_size, 0);
            assert!(frame.row.reassembled);
            assert_eq!(frame.row.message_first_sequence, frames[0].row.sequence);
            assert_eq!(frame.row.message_bytes, 11);
        }
        assert_eq!(frames[1].row.preview, b"lo ");
        assert_eq!(frames[2].row.preview, b"world");
    }

    #[test]
    fn fragmented_binary_message_reassembles_for_hex_search() {
        let mut parser = FrameParser::new(true, counter(), budget());
        let mut frames = Vec::new();
        let mut wire = frame_with_fin(2, &[0xde, 0xad], true, false);
        wire.extend_from_slice(&frame(0, &[0xbe, 0xef], true));
        parser.push(&wire, &mut frames);

        assert_eq!(frames.len(), 2);
        assert_eq!(frames[0].row.opcode, 2);
        assert_eq!(frames[0].payload, [0xde, 0xad, 0xbe, 0xef]);
        assert_eq!(frames[0].row.message_bytes, 4);
        assert!(frames[0].row.reassembled);
        assert_eq!(frames[1].payload, Vec::<u8>::new());
    }

    #[test]
    fn interleaved_control_frame_is_not_joined_to_the_message() {
        let mut parser = FrameParser::new(false, counter(), budget());
        let mut frames = Vec::new();
        let mut wire = frame_with_fin(1, b"one", false, false);
        wire.extend_from_slice(&frame(9, b"hb", false));
        wire.extend_from_slice(&frame_with_fin(0, b"two", false, false));
        wire.extend_from_slice(&frame(0, b"!", false));
        parser.push(&wire, &mut frames);

        assert_eq!(frames.len(), 4);
        assert_eq!(frames[0].payload, b"onetwo!");
        assert_eq!(frames[0].row.message_bytes, 7);
        let ping = &frames[1];
        assert_eq!(ping.row.opcode, 9);
        assert_eq!(ping.payload, b"hb");
        assert!(!ping.row.reassembled);
        assert_eq!(ping.row.message_bytes, 2);
        assert_eq!(ping.row.message_first_sequence, ping.row.sequence);
        // Wire order and sequences survive the interleave.
        let sequences: Vec<u64> = frames.iter().map(|frame| frame.row.sequence).collect();
        assert_eq!(sequences, vec![0, 1, 2, 3]);
        assert_eq!(frames[2].row.opcode, 0);
        assert!(frames[2].payload.is_empty());
    }

    #[test]
    fn over_budget_message_keeps_a_truncated_prefix() {
        let observer = FrameObserver::with_limits(FrameLimits::new(4, 1024));
        let mut parser = observer.parser(false);
        let mut frames = Vec::new();
        let mut wire = frame_with_fin(1, b"abcd", false, false);
        wire.extend_from_slice(&frame(0, b"efgh", false));
        parser.push(&wire, &mut frames);

        assert_eq!(frames.len(), 2);
        assert_eq!(frames[0].payload, b"abcd");
        assert_eq!(frames[0].row.payload_size, 4);
        assert_eq!(frames[0].row.message_bytes, 8);
        assert!(frames[0].row.payload_truncated);
        assert!(frames[0].row.reassembled);
    }

    #[test]
    fn flush_emits_an_unterminated_message_as_truncated() {
        let mut parser = FrameParser::new(false, counter(), budget());
        let mut frames = Vec::new();
        parser.push(&frame_with_fin(1, b"partial", false, false), &mut frames);
        assert!(frames.is_empty(), "frames wait for the message to finish");

        parser.flush(&mut frames);
        assert_eq!(frames.len(), 1);
        assert_eq!(frames[0].payload, b"partial");
        assert!(frames[0].row.reassembled);
        assert!(frames[0].row.payload_truncated);
        assert_eq!(frames[0].row.message_bytes, 7);
    }

    #[test]
    fn flush_interval_is_well_under_the_live_budget() {
        assert!(WS_FRAME_FLUSH_INTERVAL <= Duration::from_millis(150));
        assert_eq!(WS_FRAME_FLUSH_MAX, 200);
    }

    #[test]
    fn encoded_frames_round_trip_through_the_parser() {
        let mut parser = FrameParser::new(true, counter(), budget());
        let mut frames = Vec::new();
        let wire = encode_frame(1, b"composed", true, true);
        assert_eq!(wire[1] & 0x80, 0x80, "client frames are masked");
        parser.push_injected(&wire, &mut frames);

        assert_eq!(frames.len(), 1);
        assert_eq!(frames[0].row.opcode, 1);
        assert_eq!(frames[0].payload, b"composed");
        assert!(frames[0].row.injected);
        assert!(frames[0].row.client_to_server);
        assert!(!parser.is_mid_frame());
    }

    #[test]
    fn unmasked_encoded_frames_round_trip() {
        let mut parser = FrameParser::new(false, counter(), budget());
        let mut frames = Vec::new();
        parser.push_injected(&encode_frame(2, &[0, 1, 2, 3], true, false), &mut frames);
        assert_eq!(frames[0].payload, [0, 1, 2, 3]);
        assert!(frames[0].row.injected);
    }

    #[test]
    fn relayed_frames_are_not_marked_injected() {
        let mut parser = FrameParser::new(false, counter(), budget());
        let mut frames = Vec::new();
        parser.push(&frame(1, b"relayed", false), &mut frames);
        parser.push_injected(&encode_frame(1, b"composed", true, false), &mut frames);
        parser.push(&frame(1, b"again", false), &mut frames);
        assert_eq!(frames.len(), 3);
        assert!(!frames[0].row.injected);
        assert!(frames[1].row.injected);
        assert!(!frames[2].row.injected);
    }

    #[test]
    fn mid_frame_detection_tracks_header_and_payload() {
        let mut parser = FrameParser::new(true, counter(), budget());
        let mut frames = Vec::new();
        let wire = frame(1, b"split", true);
        parser.push(&wire[..1], &mut frames);
        assert!(parser.is_mid_frame(), "partial header");
        parser.push(&wire[1..5], &mut frames);
        assert!(parser.is_mid_frame(), "partial payload");
        parser.push(&wire[5..], &mut frames);
        assert!(!parser.is_mid_frame());
        assert_eq!(frames.len(), 1);
    }

    #[test]
    fn fragmented_outgoing_message_validation() {
        let text = [
            OutgoingFrame {
                opcode: 1,
                payload: b"hel",
                fin: false,
            },
            OutgoingFrame {
                opcode: 0,
                payload: b"lo",
                fin: true,
            },
        ];
        assert!(validate_outgoing_message(&text).is_ok());
        // Binary may split a multi-byte scalar across fragments.
        let binary = [
            OutgoingFrame {
                opcode: 2,
                payload: &[0xde, 0xad],
                fin: false,
            },
            OutgoingFrame {
                opcode: 0,
                payload: &[0xbe, 0xef],
                fin: true,
            },
        ];
        assert!(validate_outgoing_message(&binary).is_ok());

        let invalid: [&[OutgoingFrame<'_>]; 7] = [
            &[],
            // first frame is not a data message
            &[
                OutgoingFrame {
                    opcode: 9,
                    payload: b"",
                    fin: false,
                },
                OutgoingFrame {
                    opcode: 0,
                    payload: b"",
                    fin: true,
                },
            ],
            // a continuation is missing its FIN
            &[
                OutgoingFrame {
                    opcode: 1,
                    payload: b"a",
                    fin: false,
                },
                OutgoingFrame {
                    opcode: 0,
                    payload: b"b",
                    fin: false,
                },
            ],
            // a middle frame sets FIN too early
            &[
                OutgoingFrame {
                    opcode: 1,
                    payload: b"a",
                    fin: false,
                },
                OutgoingFrame {
                    opcode: 0,
                    payload: b"b",
                    fin: true,
                },
                OutgoingFrame {
                    opcode: 0,
                    payload: b"c",
                    fin: true,
                },
            ],
            // a non-continuation joins the message
            &[
                OutgoingFrame {
                    opcode: 1,
                    payload: b"a",
                    fin: false,
                },
                OutgoingFrame {
                    opcode: 1,
                    payload: b"b",
                    fin: true,
                },
            ],
            // invalid UTF-8 across the fragment boundary
            &[
                OutgoingFrame {
                    opcode: 1,
                    payload: &[0xe2],
                    fin: false,
                },
                OutgoingFrame {
                    opcode: 0,
                    payload: &[0x28, 0xa1],
                    fin: true,
                },
            ],
            // control frames cannot be fragmented
            &[
                OutgoingFrame {
                    opcode: 8,
                    payload: &[],
                    fin: false,
                },
                OutgoingFrame {
                    opcode: 0,
                    payload: &[],
                    fin: true,
                },
            ],
        ];
        for (index, frames) in invalid.iter().enumerate() {
            assert!(
                validate_outgoing_message(frames).is_err(),
                "case {index} should be rejected"
            );
        }
        // A single complete data frame remains valid and maps to the legacy
        // single-frame semantics.
        assert!(validate_outgoing_message(&[OutgoingFrame {
            opcode: 1,
            payload: b"a",
            fin: true,
        }])
        .is_ok());
        let huge = vec![0u8; MAX_INJECT_PAYLOAD + 1];
        assert!(validate_outgoing_message(&[OutgoingFrame {
            opcode: 2,
            payload: &huge,
            fin: true,
        }])
        .is_err());
    }

    #[test]
    fn encoded_message_round_trips_and_marks_every_fragment_injected() {
        let frames = [
            OutgoingFrame {
                opcode: 1,
                payload: b"hel",
                fin: false,
            },
            OutgoingFrame {
                opcode: 0,
                payload: b"lo ",
                fin: false,
            },
            OutgoingFrame {
                opcode: 0,
                payload: b"world",
                fin: true,
            },
        ];
        let wire = encode_message(&frames, true);
        let mut parser = FrameParser::new(true, counter(), budget());
        let mut captured = Vec::new();
        parser.push_injected(&wire, &mut captured);
        assert_eq!(captured.len(), 3);
        assert!(captured.iter().all(|frame| frame.row.injected));
        assert_eq!(captured[0].payload, b"hello world");
        assert!(captured[0].row.reassembled);
        assert_eq!(captured[0].row.message_bytes, 11);
        assert_eq!(
            captured
                .iter()
                .map(|frame| (frame.row.sequence, frame.payload.len()))
                .collect::<Vec<_>>(),
            vec![(0, 11), (1, 0), (2, 0)]
        );
    }

    #[test]
    fn outgoing_validation_rejects_bad_frames() {
        assert!(validate_outgoing_frame(1, b"ok", true).is_ok());
        assert!(validate_outgoing_frame(2, &[0xff, 0x00], true).is_ok());
        assert!(validate_outgoing_frame(9, b"", true).is_ok());
        assert!(validate_outgoing_frame(10, &[0; 125], true).is_ok());
        assert!(validate_outgoing_frame(8, &1000u16.to_be_bytes(), true).is_ok());

        // Fragments, unknown opcodes, invalid text, oversized control payloads.
        assert!(validate_outgoing_frame(1, b"partial", false).is_err());
        assert!(validate_outgoing_frame(0, b"", true).is_err());
        assert!(validate_outgoing_frame(3, b"", true).is_err());
        assert!(validate_outgoing_frame(1, &[0xff, 0xfe], true).is_err());
        assert!(validate_outgoing_frame(9, &[0; 126], true).is_err());
        assert!(validate_outgoing_frame(8, &[0], true).is_err());
        assert!(validate_outgoing_frame(2, &[0; MAX_INJECT_PAYLOAD + 1], true).is_err());
    }

    #[test]
    fn encoded_control_frame_is_short() {
        let wire = encode_frame(9, b"hb", true, false);
        assert_eq!(wire, vec![0x89, 2, b'h', b'b']);
        let wire = encode_frame(8, &1000u16.to_be_bytes(), true, false);
        assert_eq!(wire, vec![0x88, 2, 0x03, 0xe8]);
    }

    #[test]
    fn encoded_large_frame_uses_extended_length() {
        let payload = vec![7u8; 300];
        let wire = encode_frame(2, &payload, true, false);
        assert_eq!(wire[0], 0x82);
        assert_eq!(wire[1], 126);
        assert_eq!(u16::from_be_bytes([wire[2], wire[3]]), 300);
        assert_eq!(wire.len(), 4 + 300);

        let payload = vec![7u8; 70_000];
        let wire = encode_frame(2, &payload, true, false);
        assert_eq!(wire[1], 127);
        assert_eq!(u64::from_be_bytes(wire[2..10].try_into().unwrap()), 70_000);
    }

    #[test]
    fn flush_policy_uses_a_fake_clock() {
        let policy = FrameFlushPolicy::new(Duration::from_millis(100), 200);
        // Not yet idle enough, and below the frame cap.
        assert!(!policy.should_flush(0, Duration::from_millis(99)));
        assert!(!policy.should_flush(199, Duration::ZERO));
        // Idle interval elapses.
        assert!(policy.should_flush(0, Duration::from_millis(100)));
        // Frame cap reached even with no idle time.
        assert!(policy.should_flush(200, Duration::ZERO));
        // A zero cap still flushes eventually instead of never.
        assert!(!FrameFlushPolicy::new(Duration::from_millis(100), 0)
            .should_flush(0, Duration::from_millis(1)));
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
