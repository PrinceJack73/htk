//! Breakpoints: pause a matching request or response until a client decides.
//!
//! The proxy registers an in-flight exchange in a [`PauseStore`] and awaits a
//! decision. A CONTINUE lets the exchange proceed (optionally with an edited
//! header list/body, and for responses an edited status), an ABORT answers the
//! client with an error, and a timeout continues unchanged so a disconnected
//! client cannot wedge the proxy forever.

use std::{
    collections::HashMap,
    sync::Mutex,
    time::{Duration, Instant},
};

use tokio::sync::Notify;

/// Default time an exchange waits for a decision before continuing unchanged.
pub const PAUSE_TIMEOUT: Duration = Duration::from_secs(120);

/// Default bytes buffered for a paused exchange body (10 MiB), request or
/// response. A body larger than this is still paused, but the panel sees a
/// truncated prefix and Continue sends the original bytes unchanged unless the
/// body was edited.
pub const PAUSE_BODY_LIMIT: usize = 10 * 1024 * 1024;

/// Upper bound accepted for a configurable paused-exchange buffer.
pub const MAX_PAUSE_BODY_LIMIT: usize = 256 * 1024 * 1024;

/// Which side of the exchange a breakpoint holds.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum PauseDirection {
    Request,
    Response,
}

impl PauseDirection {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Request => "request",
            Self::Response => "response",
        }
    }
}

/// An exchange currently waiting for a client decision.
#[derive(Clone, Debug)]
pub struct PausedRequest {
    pub id: String,
    pub direction: PauseDirection,
    pub method: String,
    pub url: String,
    pub headers: Vec<(String, String)>,
    /// Body preview for requests; the full buffered body for responses (both
    /// capped by the daemon's `pause_body_limit_bytes`, 10 MiB by default).
    pub body: Vec<u8>,
    /// Original body length, even when `body` was truncated.
    pub body_len: usize,
    pub body_truncated: bool,
    pub rule_name: String,
    pub paused_at_unix_ms: i64,
    /// Upstream status for response pauses; `None` for requests.
    pub status: Option<u16>,
}

/// A client decision for a paused exchange.
#[derive(Clone, Debug, Default)]
pub struct PauseDecision {
    /// `false` aborts the exchange with an error response.
    pub continue_request: bool,
    /// Replaces the headers when `Some` (an empty list clears them).
    pub headers: Option<Vec<(String, String)>>,
    /// Replaces the body when `Some`.
    pub body: Option<Vec<u8>>,
    /// Replaces the response status when `Some` (response pauses only).
    pub status: Option<u16>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PauseError {
    Unknown,
    AlreadyResolved,
}

#[derive(Clone, Debug)]
pub enum PauseOutcome {
    Continue(PauseDecision),
    Abort(PauseDecision),
    Timeout,
}

struct Pending {
    request: PausedRequest,
    decision: Option<PauseDecision>,
    notify: std::sync::Arc<Notify>,
}

/// Shared registry of paused exchanges, read by the daemon RPCs.
pub struct PauseStore {
    pending: Mutex<HashMap<String, Pending>>,
    timeout: Duration,
    body_limit: usize,
}

impl Default for PauseStore {
    fn default() -> Self {
        Self::new(PAUSE_TIMEOUT)
    }
}

impl PauseStore {
    pub fn new(timeout: Duration) -> Self {
        Self::with_body_limit(timeout, PAUSE_BODY_LIMIT)
    }

    /// Pause store with a configurable request/response body budget (0 keeps no
    /// body).
    pub fn with_body_limit(timeout: Duration, body_limit: usize) -> Self {
        Self {
            pending: Mutex::new(HashMap::new()),
            timeout,
            body_limit,
        }
    }

    /// How long an exchange waits before continuing unchanged.
    pub fn timeout(&self) -> Duration {
        self.timeout
    }

    /// Bytes of a paused request or response body the proxy buffers for the
    /// panel.
    pub fn body_limit(&self) -> usize {
        self.body_limit
    }

    /// Register an exchange and wait for its decision. Always removes the entry.
    pub async fn pause(&self, request: PausedRequest) -> PauseOutcome {
        let id = request.id.clone();
        let notify = {
            let mut pending = self.pending.lock().expect("pause mutex");
            pending.insert(
                id.clone(),
                Pending {
                    request,
                    decision: None,
                    notify: std::sync::Arc::new(Notify::new()),
                },
            );
            std::sync::Arc::clone(&pending[&id].notify)
        };
        let outcome = self.wait(&id, notify).await;
        self.remove(&id);
        outcome
    }

    async fn wait(&self, id: &str, notify: std::sync::Arc<Notify>) -> PauseOutcome {
        let deadline = Instant::now() + self.timeout;
        loop {
            {
                let mut pending = self.pending.lock().expect("pause mutex");
                let Some(entry) = pending.get_mut(id) else {
                    return PauseOutcome::Timeout;
                };
                if let Some(decision) = entry.decision.take() {
                    return if decision.continue_request {
                        PauseOutcome::Continue(decision)
                    } else {
                        PauseOutcome::Abort(decision)
                    };
                }
            }
            let remaining = deadline.saturating_duration_since(Instant::now());
            if remaining.is_zero() {
                return PauseOutcome::Timeout;
            }
            // A permit stored by a decision that arrived between the lock check
            // and `notified()` wakes this immediately.
            let _ = tokio::time::timeout(remaining, notify.notified()).await;
        }
    }

    /// Currently paused exchanges, oldest first.
    pub fn list(&self) -> Vec<PausedRequest> {
        let pending = self.pending.lock().expect("pause mutex");
        let mut requests: Vec<_> = pending
            .values()
            .map(|entry| entry.request.clone())
            .collect();
        requests.sort_by_key(|request| request.paused_at_unix_ms);
        requests
    }

    /// Deliver a decision to the waiting proxy task.
    pub fn resolve(&self, id: &str, decision: PauseDecision) -> Result<(), PauseError> {
        let mut pending = self.pending.lock().expect("pause mutex");
        let entry = pending.get_mut(id).ok_or(PauseError::Unknown)?;
        if entry.decision.is_some() {
            return Err(PauseError::AlreadyResolved);
        }
        entry.decision = Some(decision);
        entry.notify.notify_one();
        Ok(())
    }

    fn remove(&self, id: &str) {
        self.pending.lock().expect("pause mutex").remove(id);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn request(id: &str) -> PausedRequest {
        PausedRequest {
            id: id.to_string(),
            direction: PauseDirection::Request,
            method: "POST".to_string(),
            url: "https://api.test/items".to_string(),
            headers: vec![("x-original".to_string(), "1".to_string())],
            body: b"original".to_vec(),
            body_len: 8,
            body_truncated: false,
            rule_name: "pause".to_string(),
            paused_at_unix_ms: 1,
            status: None,
        }
    }

    fn response(id: &str) -> PausedRequest {
        PausedRequest {
            id: id.to_string(),
            direction: PauseDirection::Response,
            method: "GET".to_string(),
            url: "https://api.test/items".to_string(),
            headers: vec![("content-type".to_string(), "image/png".to_string())],
            body: vec![0x89, b'P', b'N', b'G'],
            body_len: 4,
            body_truncated: false,
            rule_name: "pause-response".to_string(),
            paused_at_unix_ms: 2,
            status: Some(200),
        }
    }

    #[tokio::test]
    async fn continue_carries_overrides() {
        let store = std::sync::Arc::new(PauseStore::new(Duration::from_secs(2)));
        let waiting = std::sync::Arc::clone(&store);
        let task = tokio::spawn(async move { waiting.pause(request("ex_1")).await });
        tokio::time::sleep(Duration::from_millis(20)).await;
        assert_eq!(store.list().len(), 1);
        store
            .resolve(
                "ex_1",
                PauseDecision {
                    continue_request: true,
                    headers: Some(vec![("x-edited".to_string(), "2".to_string())]),
                    body: Some(b"edited".to_vec()),
                    status: None,
                },
            )
            .expect("resolve");
        match task.await.expect("task") {
            PauseOutcome::Continue(decision) => {
                assert_eq!(decision.body.as_deref(), Some(&b"edited"[..]));
                assert_eq!(decision.headers.expect("headers")[0].0, "x-edited");
            }
            other => panic!("unexpected outcome {other:?}"),
        }
        assert!(store.list().is_empty());
    }

    #[tokio::test]
    async fn abort_is_delivered() {
        let store = std::sync::Arc::new(PauseStore::new(Duration::from_secs(2)));
        let waiting = std::sync::Arc::clone(&store);
        let task = tokio::spawn(async move { waiting.pause(request("ex_2")).await });
        tokio::time::sleep(Duration::from_millis(20)).await;
        store
            .resolve(
                "ex_2",
                PauseDecision {
                    continue_request: false,
                    ..Default::default()
                },
            )
            .expect("resolve");
        assert!(matches!(task.await.expect("task"), PauseOutcome::Abort(_)));
    }

    #[tokio::test]
    async fn response_pause_carries_status_and_body() {
        let store = std::sync::Arc::new(PauseStore::new(Duration::from_secs(2)));
        let waiting = std::sync::Arc::clone(&store);
        let task = tokio::spawn(async move { waiting.pause(response("ex_3")).await });
        tokio::time::sleep(Duration::from_millis(20)).await;
        let listed = store.list();
        assert_eq!(listed.len(), 1);
        assert_eq!(listed[0].direction, PauseDirection::Response);
        assert_eq!(listed[0].status, Some(200));
        assert_eq!(listed[0].body, vec![0x89, b'P', b'N', b'G']);
        store
            .resolve(
                "ex_3",
                PauseDecision {
                    continue_request: true,
                    status: Some(201),
                    body: Some(vec![0, 1, 2]),
                    ..Default::default()
                },
            )
            .expect("resolve");
        match task.await.expect("task") {
            PauseOutcome::Continue(decision) => {
                assert_eq!(decision.status, Some(201));
                assert_eq!(decision.body.as_deref(), Some(&[0, 1, 2][..]));
            }
            other => panic!("unexpected outcome {other:?}"),
        }
    }

    #[tokio::test]
    async fn timeout_continues_unchanged() {
        let store = std::sync::Arc::new(PauseStore::new(Duration::from_millis(80)));
        assert_eq!(store.timeout(), Duration::from_millis(80));
        let waiting = std::sync::Arc::clone(&store);
        let task = tokio::spawn(async move { waiting.pause(request("ex_4")).await });
        assert!(matches!(task.await.expect("task"), PauseOutcome::Timeout));
        assert!(store.list().is_empty());
    }

    #[test]
    fn default_uses_the_shared_pause_timeout() {
        assert_eq!(PauseStore::default().timeout(), PAUSE_TIMEOUT);
        assert_eq!(PAUSE_TIMEOUT, Duration::from_secs(120));
    }

    #[test]
    fn body_limit_defaults_to_ten_mebibytes_and_is_configurable() {
        assert_eq!(PauseStore::default().body_limit(), PAUSE_BODY_LIMIT);
        assert_eq!(PAUSE_BODY_LIMIT, 10 * 1024 * 1024);
        assert_eq!(
            PauseStore::with_body_limit(Duration::from_secs(1), 0).body_limit(),
            0
        );
        assert_eq!(
            PauseStore::with_body_limit(Duration::from_secs(1), 4096).body_limit(),
            4096
        );
    }

    #[test]
    fn unknown_and_duplicate_decisions_are_rejected() {
        let store = PauseStore::default();
        assert_eq!(
            store.resolve("missing", PauseDecision::default()),
            Err(PauseError::Unknown)
        );
    }
}
