//! Live WebSocket tunnel registry and frame injection.
//!
//! The proxy registers every tunnelled WebSocket it is relaying, keyed by the
//! captured handshake exchange id. The control plane (`SendWebSocketFrame`)
//! looks the exchange up and hands a complete, already-framed message to the
//! pump that owns the destination socket, which writes it, captures it through
//! the ordinary [`crate::ws::FrameParser`] with [`crate::WsFrameRow::injected`]
//! set, and replies with the captured frame.
//!
//! Registration returns a guard: when the tunnel ends for any reason the guard
//! drops, the entry disappears and later sends fail with
//! [`InjectError::NotLive`]. Nothing is kept per RPC call, so closed sockets
//! cannot leak entries across sessions.

use std::{
    collections::HashMap,
    sync::{Arc, Mutex},
};

use tokio::sync::{mpsc, oneshot};

use crate::{
    capture::CaptureBus,
    ws::{encode_frame, encode_message, CapturedFrame, FrameParser, OutgoingFrame},
};

/// Which side of the tunnel an injected frame is written to.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum WsDirection {
    /// Written to the origin socket/stream, i.e. the client's next message.
    ClientToServer,
    /// Written to the client-facing socket/stream, i.e. a server message.
    ServerToClient,
}

/// Frames buffered per direction before the control plane is told to retry.
/// Kept small: a stalled pump must not pin many 64 MiB payloads in memory.
const INJECTION_QUEUE: usize = 4;

/// One frame or one complete fragmented message handed to a pump.
pub struct Injection {
    /// Complete encoded bytes. A fragmented message arrives as one buffer, so
    /// the pump writes every fragment together and relayed frames cannot land
    /// between them.
    pub wire: Vec<u8>,
    /// Protocol frames contained in `wire` (1 for the historical single-frame
    /// RPC).
    pub frame_count: usize,
    pub reply: oneshot::Sender<InjectionReply>,
}

impl Injection {
    /// True when this injection is a fragmented message rather than one frame.
    pub fn is_message(&self) -> bool {
        self.frame_count > 1
    }
}

/// What the pump managed to do with an injected frame or message.
#[derive(Debug)]
pub enum InjectionReply {
    /// Bytes were written and captured. `None` when the frame could not be
    /// emitted on its own (it joined an in-flight fragmented message), in which
    /// case the caller should refresh rather than append.
    Captured(Option<CapturedFrame>),
    /// A fragmented message was written and captured. Frames are in wire order;
    /// the first carries the reassembled payload. Empty when the message could
    /// not be emitted yet.
    CapturedMessage(Vec<CapturedFrame>),
    /// The write failed; the tunnel is going away.
    Failed,
}

/// Why an injection could not be queued. The daemon maps these to gRPC status
/// codes; nothing here touches the store.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum InjectError {
    /// No live tunnel for the exchange (never a WebSocket, or already closed).
    NotLive,
    /// The pump already has queued frames and has not drained them.
    Busy,
}

#[derive(Clone)]
struct TunnelSenders {
    to_server: mpsc::Sender<Injection>,
    to_client: mpsc::Sender<Injection>,
    /// The destination is an h1 WebSocket origin, which requires masked client
    /// frames. h3 origins carry unmasked WebSocket bytes inside DATA.
    mask_upstream_frames: bool,
}

/// Registry of tunnels currently relaying frames, keyed by handshake exchange.
#[derive(Default)]
pub struct WsTunnelRegistry {
    tunnels: Mutex<HashMap<String, TunnelSenders>>,
}

impl WsTunnelRegistry {
    pub fn new() -> Self {
        Self::default()
    }

    /// Register a tunnel and return its removal guard plus the receiver each
    /// pump polls for injections. `mask_upstream_frames` is true when the
    /// client→server destination is an h1 origin socket.
    pub fn register(
        self: &Arc<Self>,
        exchange_id: impl Into<String>,
        mask_upstream_frames: bool,
    ) -> (
        WsTunnelGuard,
        mpsc::Receiver<Injection>,
        mpsc::Receiver<Injection>,
    ) {
        let exchange_id = exchange_id.into();
        let (to_server, to_server_rx) = mpsc::channel(INJECTION_QUEUE);
        let (to_client, to_client_rx) = mpsc::channel(INJECTION_QUEUE);
        self.tunnels.lock().expect("ws tunnel registry").insert(
            exchange_id.clone(),
            TunnelSenders {
                to_server,
                to_client,
                mask_upstream_frames,
            },
        );
        (
            WsTunnelGuard {
                registry: Arc::clone(self),
                exchange_id,
            },
            to_server_rx,
            to_client_rx,
        )
    }

    /// True while the tunnel for `exchange_id` is registered.
    pub fn is_live(&self, exchange_id: &str) -> bool {
        self.tunnels
            .lock()
            .expect("ws tunnel registry")
            .contains_key(exchange_id)
    }

    /// Number of live tunnels, for tests and diagnostics.
    pub fn len(&self) -> usize {
        self.tunnels.lock().expect("ws tunnel registry").len()
    }

    pub fn is_empty(&self) -> bool {
        self.len() == 0
    }

    /// Frame and queue one frame for the pump that owns `direction`.
    ///
    /// Encoding happens here because the transport decides masking; the caller
    /// supplies only the protocol frame. The returned receiver resolves once
    /// the pump has written (or failed to write) the bytes.
    pub fn send(
        &self,
        exchange_id: &str,
        direction: WsDirection,
        opcode: u8,
        payload: &[u8],
        fin: bool,
    ) -> Result<oneshot::Receiver<InjectionReply>, InjectError> {
        let (sender, mask_upstream_frames) = self.sender(exchange_id, direction)?;
        let masked = direction == WsDirection::ClientToServer && mask_upstream_frames;
        let wire = encode_frame(opcode, payload, fin, masked);
        self.enqueue(sender, wire, 1)
    }

    /// Frame and queue one complete fragmented message.
    ///
    /// The whole message is encoded into a single [`Injection`] and queued
    /// once. The pump's writer is the only task that touches the destination,
    /// and it writes the buffer in one operation, so a relayed frame can never
    /// be spliced between fragments.
    ///
    /// `frames` must already be validated with
    /// [`crate::ws::validate_outgoing_message`]; the registry cannot report a
    /// protocol error through [`InjectError`].
    pub fn send_message(
        &self,
        exchange_id: &str,
        direction: WsDirection,
        frames: &[OutgoingFrame<'_>],
    ) -> Result<oneshot::Receiver<InjectionReply>, InjectError> {
        let (sender, mask_upstream_frames) = self.sender(exchange_id, direction)?;
        let masked = direction == WsDirection::ClientToServer && mask_upstream_frames;
        let wire = encode_message(frames, masked);
        self.enqueue(sender, wire, frames.len())
    }

    /// Look up the queue for one direction while holding the registry lock.
    fn sender(
        &self,
        exchange_id: &str,
        direction: WsDirection,
    ) -> Result<(mpsc::Sender<Injection>, bool), InjectError> {
        let tunnels = self.tunnels.lock().expect("ws tunnel registry");
        let tunnel = tunnels.get(exchange_id).ok_or(InjectError::NotLive)?;
        let sender = match direction {
            WsDirection::ClientToServer => tunnel.to_server.clone(),
            WsDirection::ServerToClient => tunnel.to_client.clone(),
        };
        Ok((sender, tunnel.mask_upstream_frames))
    }

    fn enqueue(
        &self,
        sender: mpsc::Sender<Injection>,
        wire: Vec<u8>,
        frame_count: usize,
    ) -> Result<oneshot::Receiver<InjectionReply>, InjectError> {
        let (reply, receiver) = oneshot::channel();
        sender
            .try_send(Injection {
                wire,
                frame_count,
                reply,
            })
            .map_err(|error| match error {
                mpsc::error::TrySendError::Full(_) => InjectError::Busy,
                mpsc::error::TrySendError::Closed(_) => InjectError::NotLive,
            })?;
        Ok(receiver)
    }
}

impl std::fmt::Debug for WsTunnelRegistry {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter
            .debug_struct("WsTunnelRegistry")
            .field("live", &self.len())
            .finish()
    }
}

/// Removes the tunnel entry when the relay ends.
pub struct WsTunnelGuard {
    registry: Arc<WsTunnelRegistry>,
    exchange_id: String,
}

impl Drop for WsTunnelGuard {
    fn drop(&mut self) {
        self.registry
            .tunnels
            .lock()
            .expect("ws tunnel registry")
            .remove(&self.exchange_id);
    }
}

/// Capture an injected frame after its bytes were written to the peer.
///
/// Uses the direction's own parser so reassembly, sequence order and the search
/// index behave exactly like relayed frames. `pending` is flushed immediately:
/// an injected frame is a user action, so waiting for the idle policy would
/// make the UI feel broken. Returns the frame that was emitted by this push, if
/// any (a control frame queued behind an in-flight fragmented message has to
/// wait for that message).
pub fn record_injection(
    parser: &mut FrameParser,
    wire: &[u8],
    capture: &CaptureBus,
    exchange_id: &str,
    pending: &mut Vec<CapturedFrame>,
) -> Option<CapturedFrame> {
    record_injection_frames(parser, wire, capture, exchange_id, pending)
        .last()
        .cloned()
}

/// Like [`record_injection`] but returns every frame the push produced, in wire
/// order. A fragmented message yields all of its frames; the first owns the
/// reassembled payload. The frames are also handed to the capture writer.
pub fn record_injection_frames(
    parser: &mut FrameParser,
    wire: &[u8],
    capture: &CaptureBus,
    exchange_id: &str,
    pending: &mut Vec<CapturedFrame>,
) -> Vec<CapturedFrame> {
    let mut produced = Vec::new();
    parser.push_injected(wire, &mut produced);
    pending.extend(produced.iter().cloned());
    if !pending.is_empty() {
        capture.record_frames(exchange_id, pending);
    }
    produced
}

#[cfg(test)]
mod tests {
    use crate::ws::{FrameLimits, FrameObserver, OutgoingFrame};

    use super::*;

    fn registry() -> Arc<WsTunnelRegistry> {
        Arc::new(WsTunnelRegistry::new())
    }

    #[tokio::test]
    async fn send_reaches_the_registered_pump_and_captures() {
        let registry = registry();
        let (guard, mut to_server, _to_client) = registry.register("ex_ws", true);
        assert!(registry.is_live("ex_ws"));

        let receiver = registry
            .send("ex_ws", WsDirection::ClientToServer, 1, b"hi", true)
            .expect("queued");
        let injection = to_server.recv().await.expect("injection");
        assert_eq!(injection.wire[0], 0x81);
        assert_eq!(
            injection.wire[1] & 0x80,
            0x80,
            "h1 client frames are masked"
        );

        // Pretend the pump wrote it: capture through a parser for the direction.
        let capture = CaptureBus::open(
            &std::env::temp_dir().join(format!("htk-ws-tunnel-{}.jsonl", std::process::id())),
        )
        .expect("capture bus");
        let observer = FrameObserver::with_limits(FrameLimits::default());
        let mut parser = observer.parser(true);
        let mut pending = Vec::new();
        let frame = record_injection(
            &mut parser,
            &injection.wire,
            &capture,
            "ex_ws",
            &mut pending,
        )
        .expect("captured");
        assert!(frame.row.injected);
        assert_eq!(frame.payload, b"hi");
        assert!(pending.is_empty(), "the injection flush drained the buffer");
        injection
            .reply
            .send(InjectionReply::Captured(Some(frame)))
            .expect("reply");
        assert!(matches!(
            receiver.await,
            Ok(InjectionReply::Captured(Some(_)))
        ));

        drop(guard);
        assert!(!registry.is_live("ex_ws"));
        assert!(matches!(
            registry.send("ex_ws", WsDirection::ServerToClient, 1, b"x", true),
            Err(InjectError::NotLive)
        ));
    }

    #[tokio::test]
    async fn send_message_queues_one_atomic_fragmented_injection() {
        let registry = registry();
        let (_guard, mut to_server, _to_client) = registry.register("ex_msg", true);
        let frames = [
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
        let receiver = registry
            .send_message("ex_msg", WsDirection::ClientToServer, &frames)
            .expect("queued");
        let injection = to_server.recv().await.expect("injection");
        assert_eq!(injection.frame_count, 2);
        assert!(injection.is_message());
        // One masked 0x01 FIN=0 frame followed by a masked 0x00 FIN=1 frame,
        // delivered as one buffer so the pump writes them together.
        assert_eq!(injection.wire[0], 0x01);
        assert_eq!(injection.wire[1] & 0x80, 0x80);
        assert_eq!(injection.wire[9], 0x80, "the continuation sets FIN");

        let capture = CaptureBus::open(
            &std::env::temp_dir().join(format!("htk-ws-msg-{}.jsonl", std::process::id())),
        )
        .expect("capture bus");
        let observer = FrameObserver::with_limits(FrameLimits::default());
        let mut parser = observer.parser(true);
        let mut pending = Vec::new();
        let captured = record_injection_frames(
            &mut parser,
            &injection.wire,
            &capture,
            "ex_msg",
            &mut pending,
        );
        assert_eq!(captured.len(), 2);
        assert!(captured.iter().all(|frame| frame.row.injected));
        assert_eq!(captured[0].payload, b"hello");
        assert!(captured[0].row.reassembled);
        assert!(pending.is_empty(), "the injection flush drained the buffer");
        let _ = injection
            .reply
            .send(InjectionReply::CapturedMessage(captured));
        assert!(matches!(
            receiver.await,
            Ok(InjectionReply::CapturedMessage(frames)) if frames.len() == 2
        ));
    }

    #[tokio::test]
    async fn h3_origin_tunnels_leave_client_frames_unmasked() {
        let registry = registry();
        let (_guard, mut to_server, mut to_client) = registry.register("ex_h3", false);
        registry
            .send("ex_h3", WsDirection::ClientToServer, 2, &[1, 2], true)
            .expect("queued");
        let injection = to_server.recv().await.expect("injection");
        assert_eq!(injection.wire[1] & 0x80, 0, "DATA frames are not masked");
        assert_eq!(&injection.wire[2..], &[1, 2]);

        // Server→client is never masked, even for an h1 origin.
        registry
            .send("ex_h3", WsDirection::ServerToClient, 1, b"x", true)
            .expect("queued");
        let injection = to_client.recv().await.expect("injection");
        assert_eq!(injection.wire[1] & 0x80, 0);
    }

    #[tokio::test]
    async fn unknown_exchange_is_not_live_and_full_queue_is_busy() {
        let registry = registry();
        assert!(matches!(
            registry.send("missing", WsDirection::ServerToClient, 1, b"x", true),
            Err(InjectError::NotLive)
        ));

        let (_guard, _to_server, mut to_client) = registry.register("ex_busy", false);
        for _ in 0..INJECTION_QUEUE {
            registry
                .send("ex_busy", WsDirection::ServerToClient, 1, b"x", true)
                .expect("queued");
        }
        assert!(matches!(
            registry.send("ex_busy", WsDirection::ServerToClient, 1, b"x", true),
            Err(InjectError::Busy)
        ));
        // Draining one slot makes room again.
        assert!(to_client.recv().await.is_some());
        assert!(registry
            .send("ex_busy", WsDirection::ServerToClient, 1, b"x", true)
            .is_ok());
    }

    #[tokio::test]
    async fn dropped_pump_is_reported_as_not_live() {
        let registry = registry();
        let (_guard, to_server, _to_client) = registry.register("ex_gone", true);
        drop(to_server);
        assert!(matches!(
            registry.send("ex_gone", WsDirection::ClientToServer, 1, b"x", true),
            Err(InjectError::NotLive)
        ));
    }
}
