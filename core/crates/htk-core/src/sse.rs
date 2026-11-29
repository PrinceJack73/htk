//! Incremental Server-Sent Events parser (WHATWG HTML §9.2, RFC-style fields).
//!
//! The proxy feeds every relayed response chunk into [`SseParser::push`]; the
//! parser keeps only bounded state and yields each completed event. It never
//! throws: malformed input is either ignored (unknown fields, non-numeric
//! `retry`) or surfaced as a truncated event, and the stream continues.
//!
//! Bounds:
//! * an event's joined `data` is capped at [`SseLimits::max_event_bytes`]
//!   (default 1 MiB, or the capture body cap when smaller);
//! * a single line / undelimited block is capped at
//!   [`SseLimits::max_pending_bytes`] (default 2 MiB), so an endless line
//!   cannot grow memory; the rest of that line is skipped and the event is
//!   marked truncated.
//!
//! Parsing follows the wire format: `data`, `event`, `id` and `retry` fields,
//! one optional leading space after the colon, `:` comments, blank-line
//! dispatch, CRLF and LF line endings, multi-line `data` joined with `\n`, and
//! `id`/`retry` persisting across events while the event name resets. A final
//! partial event is dispatched when the stream closes.

use std::time::{SystemTime, UNIX_EPOCH};

/// Default per-event payload cap (1 MiB).
pub const DEFAULT_MAX_EVENT_BYTES: usize = 1024 * 1024;
/// Default cap for one undelimited line / pending block (2 MiB).
pub const DEFAULT_MAX_PENDING_BYTES: usize = 2 * 1024 * 1024;
/// Events kept per exchange before new events are dropped (counted + logged).
pub const MAX_EVENTS_PER_EXCHANGE: usize = 10_000;

/// Parser budgets. Smaller values are used by tests; the daemon derives the
/// event cap from the capture body cap.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct SseLimits {
    pub max_event_bytes: usize,
    pub max_pending_bytes: usize,
    pub max_events_per_exchange: usize,
}

impl Default for SseLimits {
    fn default() -> Self {
        Self {
            max_event_bytes: DEFAULT_MAX_EVENT_BYTES,
            max_pending_bytes: DEFAULT_MAX_PENDING_BYTES,
            max_events_per_exchange: MAX_EVENTS_PER_EXCHANGE,
        }
    }
}

impl SseLimits {
    /// Derive limits from the configured HTTP body capture cap. A zero body cap
    /// (capture disabled) still allows small events through with the default.
    pub fn for_body_cap(max_body_bytes: usize) -> Self {
        let max_event_bytes = match max_body_bytes {
            0 => DEFAULT_MAX_EVENT_BYTES,
            cap => cap.clamp(1, DEFAULT_MAX_EVENT_BYTES),
        };
        Self {
            max_event_bytes,
            max_pending_bytes: DEFAULT_MAX_PENDING_BYTES.max(max_event_bytes.saturating_mul(2)),
            max_events_per_exchange: MAX_EVENTS_PER_EXCHANGE,
        }
    }

    /// True when the budgets can make progress.
    pub fn is_valid(&self) -> bool {
        self.max_event_bytes > 0 && self.max_pending_bytes > 0 && self.max_events_per_exchange > 0
    }
}

/// One dispatched SSE event.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SseEvent {
    /// Per-exchange sequence, starting at 0 in wire order.
    pub sequence: u64,
    /// Event name; `message` when the stream did not set one.
    pub name: String,
    /// Last event id seen (persists across events, per the SSE spec).
    pub id: String,
    /// Retry hint in milliseconds, when present.
    pub retry: Option<u64>,
    /// Joined `data` lines (trailing newline removed), capped.
    pub data: Vec<u8>,
    /// Total data bytes before the per-event cap.
    pub data_bytes: u64,
    /// `data` hit the per-event cap (or a line was lost to the pending cap).
    pub truncated: bool,
    /// Dispatch time, Unix milliseconds.
    pub timestamp_ms: i64,
}

impl SseEvent {
    /// Preview bytes kept inline for lists.
    pub fn preview(&self, limit: usize) -> Vec<u8> {
        self.data[..self.data.len().min(limit)].to_vec()
    }
}

/// True when a response `content-type` is an event stream, parameters and
/// surrounding whitespace allowed (e.g. `text/event-stream; charset=utf-8`).
pub fn is_event_stream(content_type: Option<&str>) -> bool {
    let Some(value) = content_type else {
        return false;
    };
    let media = value.split(';').next().unwrap_or("").trim();
    media.eq_ignore_ascii_case("text/event-stream")
}

/// Incremental parser. One instance per SSE exchange.
pub struct SseParser {
    limits: SseLimits,
    line: Vec<u8>,
    data: Vec<u8>,
    name: String,
    id: String,
    retry: Option<u64>,
    truncated: bool,
    data_bytes: u64,
    next_sequence: u64,
    /// A line outgrew `max_pending_bytes`; skip to the next line ending.
    discarding_line: bool,
    bom_checked: bool,
}

impl SseParser {
    pub fn new(limits: SseLimits) -> Self {
        debug_assert!(limits.is_valid());
        Self {
            limits,
            line: Vec::new(),
            data: Vec::new(),
            name: String::new(),
            id: String::new(),
            retry: None,
            truncated: false,
            data_bytes: 0,
            next_sequence: 0,
            discarding_line: false,
            bom_checked: false,
        }
    }

    /// Last sequence number handed out (`None` before the first event).
    pub fn last_sequence(&self) -> Option<u64> {
        self.next_sequence.checked_sub(1)
    }

    /// Feed arbitrary bytes. Completed events are appended to `out`.
    pub fn push(&mut self, chunk: &[u8], out: &mut Vec<SseEvent>) {
        for &byte in chunk {
            if byte == b'\n' {
                self.finish_line(out);
            } else if self.discarding_line {
                // Still waiting for the line ending that resets the parser.
            } else if self.line.len() >= self.limits.max_pending_bytes {
                // Bound a malformed endless line. The current event is partial.
                self.discarding_line = true;
                self.line.clear();
                self.truncated = true;
            } else {
                self.line.push(byte);
            }
        }
    }

    /// Flush at stream close: process a trailing unterminated line and emit a
    /// final partial event (if it has data).
    pub fn finish(&mut self, out: &mut Vec<SseEvent>) {
        if self.discarding_line {
            self.discarding_line = false;
            self.line.clear();
            self.truncated = true;
        } else if !self.line.is_empty() {
            self.finish_line(out);
        }
        // A final block without its blank line still counts as an event.
        self.dispatch(out);
    }

    fn finish_line(&mut self, out: &mut Vec<SseEvent>) {
        if self.discarding_line {
            self.discarding_line = false;
            self.line.clear();
            return;
        }
        let mut line = std::mem::take(&mut self.line);
        if line.last() == Some(&b'\r') {
            line.pop();
        }
        if !self.bom_checked {
            self.bom_checked = true;
            if line.starts_with(&[0xEF, 0xBB, 0xBF]) {
                line.drain(..3);
            }
        }
        if line.is_empty() {
            self.dispatch(out);
            return;
        }
        if line[0] == b':' {
            // Comment / keep-alive.
            return;
        }

        let (field, value) = match line.iter().position(|byte| *byte == b':') {
            Some(index) => {
                let mut value = &line[index + 1..];
                if value.first() == Some(&b' ') {
                    value = &value[1..];
                }
                (&line[..index], value)
            }
            None => (&line[..], &[][..]),
        };

        match field {
            b"data" => self.append_data(value),
            b"event" => {
                self.name = String::from_utf8_lossy(value).into_owned();
            }
            b"id" => {
                // The spec ignores ids containing NUL.
                if !value.contains(&0) {
                    self.id = String::from_utf8_lossy(value).into_owned();
                }
            }
            b"retry" if !value.is_empty() && value.iter().all(u8::is_ascii_digit) => {
                if let Ok(text) = std::str::from_utf8(value) {
                    if let Ok(retry) = text.parse::<u64>() {
                        self.retry = Some(retry);
                    }
                }
            }
            // Unknown fields are ignored.
            _ => {}
        }
    }

    fn append_data(&mut self, value: &[u8]) {
        self.data_bytes = self.data_bytes.saturating_add(value.len() as u64);
        if self.data.len() < self.limits.max_event_bytes {
            let room = self.limits.max_event_bytes - self.data.len();
            let take = value.len().min(room);
            self.data.extend_from_slice(&value[..take]);
            if take < value.len() {
                self.truncated = true;
            }
        } else if !value.is_empty() {
            self.truncated = true;
        }
        // Join multiple data lines with `\n`. When the cap is already reached
        // the separator is unnecessary: the event is flagged truncated.
        if self.data.len() < self.limits.max_event_bytes {
            self.data.push(b'\n');
        } else if !value.is_empty() {
            self.truncated = true;
        }
    }

    fn dispatch(&mut self, out: &mut Vec<SseEvent>) {
        // A block with no data line is not dispatched, even with event/id.
        if self.data.is_empty() {
            self.name.clear();
            self.truncated = false;
            self.data_bytes = 0;
            return;
        }

        let mut data = std::mem::take(&mut self.data);
        if data.last() == Some(&b'\n') {
            data.pop();
        }
        let name = if self.name.is_empty() {
            "message".to_string()
        } else {
            std::mem::take(&mut self.name)
        };
        let timestamp_ms = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|duration| duration.as_millis().min(i64::MAX as u128) as i64)
            .unwrap_or(0);

        out.push(SseEvent {
            sequence: self.next_sequence,
            name,
            id: self.id.clone(),
            retry: self.retry,
            data,
            data_bytes: self.data_bytes,
            truncated: self.truncated,
            timestamp_ms,
        });
        self.next_sequence = self.next_sequence.saturating_add(1);
        // `id` and `retry` persist; name and per-event data do not.
        self.truncated = false;
        self.data_bytes = 0;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn parse_chunks(chunks: &[&[u8]]) -> Vec<SseEvent> {
        let mut parser = SseParser::new(SseLimits::default());
        let mut out = Vec::new();
        for chunk in chunks {
            parser.push(chunk, &mut out);
        }
        parser.finish(&mut out);
        out
    }

    #[test]
    fn dispatches_simple_event() {
        let events = parse_chunks(&[b"data: hello\n\n"]);
        assert_eq!(events.len(), 1);
        assert_eq!(events[0].sequence, 0);
        assert_eq!(events[0].name, "message");
        assert_eq!(events[0].data, b"hello");
    }

    #[test]
    fn joins_multiline_data_and_strips_one_space() {
        let events = parse_chunks(&[b"data: one\ndata:two\ndata:  three\n\n"]);
        assert_eq!(events[0].data, b"one\ntwo\n three");
    }

    #[test]
    fn handles_crlf_and_fields() {
        let events = parse_chunks(&[b"event: update\r\nid: 42\r\nretry: 1500\r\ndata: x\r\n\r\n"]);
        assert_eq!(events.len(), 1);
        let event = &events[0];
        assert_eq!(event.name, "update");
        assert_eq!(event.id, "42");
        assert_eq!(event.retry, Some(1500));
        assert_eq!(event.data, b"x");
    }

    #[test]
    fn id_and_retry_persist_but_name_resets() {
        let events = parse_chunks(&[
            b"id: 7\nretry: 10\nevent: first\ndata: a\n\n",
            b"data: b\n\n",
        ]);
        assert_eq!(events.len(), 2);
        assert_eq!(events[1].name, "message");
        assert_eq!(events[1].id, "7");
        assert_eq!(events[1].retry, Some(10));
    }

    #[test]
    fn ignores_comments_and_unknown_fields() {
        let events = parse_chunks(&[b": keepalive\nfoo: bar\ndata: ok\n\n"]);
        assert_eq!(events.len(), 1);
        assert_eq!(events[0].data, b"ok");
    }

    #[test]
    fn empty_data_line_dispatches_empty_event() {
        let events = parse_chunks(&[b"data:\n\n"]);
        assert_eq!(events.len(), 1);
        assert!(events[0].data.is_empty());
    }

    #[test]
    fn blank_block_without_data_emits_nothing() {
        let events = parse_chunks(&[b"event: empty\n\nid: 1\n\n"]);
        assert!(events.is_empty());
    }

    #[test]
    fn handles_split_chunk_boundaries() {
        let events = parse_chunks(&[b"da", b"ta: hel", b"lo\n\nevent: x\ndata: y", b"\n\n"]);
        assert_eq!(events.len(), 2);
        assert_eq!(events[0].data, b"hello");
        assert_eq!(events[1].name, "x");
        assert_eq!(events[1].data, b"y");
        assert_eq!(events[1].sequence, 1);
    }

    #[test]
    fn final_partial_event_flushes_on_close() {
        let events = parse_chunks(&[b"event: last\ndata: tail"]);
        assert_eq!(events.len(), 1);
        assert_eq!(events[0].name, "last");
        assert_eq!(events[0].data, b"tail");
    }

    #[test]
    fn non_numeric_retry_is_ignored() {
        let events = parse_chunks(&[b"retry: nope\ndata: x\n\n"]);
        assert_eq!(events[0].retry, None);
    }

    #[test]
    fn oversized_event_is_truncated_and_stream_continues() {
        let limits = SseLimits {
            max_event_bytes: 8,
            ..SseLimits::default()
        };
        let mut parser = SseParser::new(limits);
        let mut out = Vec::new();
        parser.push(b"data: 0123456789\n\ndata: next\n\n", &mut out);
        assert_eq!(out.len(), 2);
        assert_eq!(out[0].data, b"01234567");
        assert!(out[0].truncated);
        assert_eq!(out[0].data_bytes, 10);
        assert!(!out[1].truncated);
        assert_eq!(out[1].data, b"next");
    }

    #[test]
    fn endless_line_is_bounded() {
        let limits = SseLimits {
            max_event_bytes: 8,
            max_pending_bytes: 16,
            ..SseLimits::default()
        };
        let mut parser = SseParser::new(limits);
        let mut out = Vec::new();
        parser.push(b"data: ", &mut out);
        parser.push(&[b'a'; 100], &mut out);
        parser.push(b"\n\ndata: ok\n\n", &mut out);
        assert_eq!(out.len(), 1);
        assert_eq!(out[0].data, b"ok");
    }

    #[test]
    fn content_type_detection_allows_parameters() {
        assert!(is_event_stream(Some("text/event-stream; charset=utf-8")));
        assert!(is_event_stream(Some("TEXT/EVENT-STREAM")));
        assert!(is_event_stream(Some(" text/event-stream ;charset=utf-8")));
        assert!(!is_event_stream(Some("text/plain")));
        assert!(!is_event_stream(None));
    }
}
