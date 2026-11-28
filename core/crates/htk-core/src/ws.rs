//! Incremental WebSocket frame parsing for capture.
//!
//! Frames are relayed byte-for-byte; this parser only observes them, so it must
//! never buffer whole payloads. It keeps a small preview and counts the rest.

use std::sync::{
    atomic::{AtomicU64, Ordering},
    Arc,
};

use crate::store::WsFrameRow;

const MAX_PREVIEW: usize = 256;
const MAX_FRAMES: u64 = 10_000;

pub struct FrameParser {
    client_to_server: bool,
    header: Vec<u8>,
    pending: Option<Pending>,
    sequence: Arc<AtomicU64>,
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
}

impl FrameParser {
    pub fn new(client_to_server: bool, sequence: Arc<AtomicU64>) -> Self {
        Self {
            client_to_server,
            header: Vec::with_capacity(14),
            pending: None,
            sequence,
        }
    }

    pub fn push(&mut self, mut bytes: &[u8], out: &mut Vec<WsFrameRow>) {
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
                    let sequence = self.sequence.fetch_add(1, Ordering::Relaxed);
                    if sequence < MAX_FRAMES {
                        out.push(WsFrameRow {
                            sequence,
                            client_to_server: self.client_to_server,
                            opcode: pending.opcode,
                            length: pending.length,
                            timestamp_ms: chrono::Utc::now().timestamp_millis(),
                            preview: pending.preview,
                            truncated: pending.truncated,
                        });
                    }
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

            self.pending = Some(Pending {
                opcode: self.header[0] & 0x0f,
                masked,
                mask,
                mask_offset: 0,
                length,
                remaining: length,
                preview: Vec::with_capacity(MAX_PREVIEW.min(length as usize)),
                truncated: false,
            });
            self.header.clear();

            if length == 0 {
                let pending = self.pending.take().expect("pending");
                let sequence = self.sequence.fetch_add(1, Ordering::Relaxed);
                if sequence < MAX_FRAMES {
                    out.push(WsFrameRow {
                        sequence,
                        client_to_server: self.client_to_server,
                        opcode: pending.opcode,
                        length: 0,
                        timestamp_ms: chrono::Utc::now().timestamp_millis(),
                        preview: Vec::new(),
                        truncated: false,
                    });
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn counter() -> Arc<AtomicU64> {
        Arc::new(AtomicU64::new(0))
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
        let mut parser = FrameParser::new(false, counter());
        let mut frames = Vec::new();
        parser.push(&frame(1, b"hello", false), &mut frames);
        assert_eq!(frames.len(), 1);
        assert_eq!(frames[0].preview, b"hello");
        assert!(!frames[0].client_to_server);
        assert!(!frames[0].truncated);
    }

    #[test]
    fn unmasks_client_frames() {
        let mut parser = FrameParser::new(true, counter());
        let mut frames = Vec::new();
        parser.push(&frame(1, b"ping", true), &mut frames);
        assert_eq!(frames.len(), 1);
        assert_eq!(frames[0].preview, b"ping");
        assert_eq!(frames[0].length, 4);
    }

    #[test]
    fn handles_split_delivery_and_multiple_frames() {
        let mut parser = FrameParser::new(false, counter());
        let mut frames = Vec::new();
        let bytes = frame(1, b"one", false);
        parser.push(&bytes[..3], &mut frames);
        parser.push(&bytes[3..], &mut frames);
        parser.push(&frame(9, b"", false), &mut frames);
        assert_eq!(frames.len(), 2);
        assert_eq!(frames[0].preview, b"one");
        assert_eq!(frames[1].opcode, 9);
        assert_eq!(frames[1].length, 0);
    }

    #[test]
    fn truncated_preview_for_large_frames() {
        let payload = vec![b'x'; 1024];
        let mut parser = FrameParser::new(false, counter());
        let mut frames = Vec::new();
        parser.push(&frame(2, &payload, false), &mut frames);
        assert_eq!(frames.len(), 1);
        assert_eq!(frames[0].length, 1024);
        assert_eq!(frames[0].preview.len(), MAX_PREVIEW);
        assert!(frames[0].truncated);
    }
}
