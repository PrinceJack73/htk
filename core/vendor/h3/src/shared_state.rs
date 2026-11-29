//! This module represents the shared state of the h3 connection

use std::{
    borrow::Cow,
    collections::HashMap,
    sync::{atomic::AtomicBool, Mutex, OnceLock},
};

use futures_util::task::AtomicWaker;

use crate::{config::Settings, error::internal_error::ErrorOrigin, quic::StreamId};

/// Why a `PUSH_PROMISE` could not be recorded.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum PushPromiseError {
    /// The push ID is greater than the advertised `MAX_PUSH_ID`.
    IdTooLarge,
    /// The same push ID was promised again with different request headers.
    Mismatch,
}

/// A request promised by the server and the request stream it arrived on.
#[derive(Debug, Clone)]
pub(crate) struct PromisedPush {
    pub(crate) parent: StreamId,
    pub(crate) request: http::Request<()>,
}

/// Client-side server-push bookkeeping shared by request streams and the
/// connection driver.
#[derive(Debug, Default)]
pub(crate) struct PushState {
    /// `Some(max)` once the client advertised `MAX_PUSH_ID`.
    max_push_id: Option<u64>,
    /// Promised requests, keyed by push ID.
    promised: Mutex<HashMap<u64, PromisedPush>>,
}

impl PushState {
    pub(crate) fn new(max_push_id: Option<u64>) -> Self {
        Self {
            max_push_id,
            promised: Mutex::new(HashMap::new()),
        }
    }

    pub(crate) fn enabled(&self) -> bool {
        self.max_push_id.is_some()
    }

    pub(crate) fn max_push_id(&self) -> Option<u64> {
        self.max_push_id
    }

    pub(crate) fn promised(&self, push_id: u64) -> Option<PromisedPush> {
        self.promised
            .lock()
            .expect("push promise mutex")
            .get(&push_id)
            .cloned()
    }

    /// Number of promises seen on one parent request stream.
    pub(crate) fn promised_for(&self, parent: StreamId) -> usize {
        self.promised
            .lock()
            .expect("push promise mutex")
            .values()
            .filter(|promise| promise.parent == parent)
            .count()
    }

    /// Record a promise. A duplicate with identical headers is ignored; a
    /// duplicate with different headers is a protocol error (RFC 9114
    /// §7.2.5), as is an ID above the advertised maximum.
    pub(crate) fn record(
        &self,
        push_id: u64,
        parent: StreamId,
        request: http::Request<()>,
    ) -> Result<(), PushPromiseError> {
        if let Some(max) = self.max_push_id {
            if push_id > max {
                return Err(PushPromiseError::IdTooLarge);
            }
        }
        let mut promised = self.promised.lock().expect("push promise mutex");
        if let Some(existing) = promised.get(&push_id) {
            let same = existing.parent == parent
                && existing.request.method() == request.method()
                && existing.request.uri() == request.uri()
                && existing.request.headers() == request.headers();
            return if same {
                Ok(())
            } else {
                Err(PushPromiseError::Mismatch)
            };
        }
        promised.insert(push_id, PromisedPush { parent, request });
        Ok(())
    }
}

#[derive(Debug)]
/// This struct represents the shared state of the h3 connection and the stream structs
pub struct SharedState {
    /// The settings, sent by the peer
    settings: OnceLock<Settings>,
    /// The connection error
    connection_error: OnceLock<ErrorOrigin>,
    /// The connection is closing
    closing: AtomicBool,
    /// Waker for the connection
    waker: AtomicWaker,
    /// Client server-push state
    push: PushState,
}

impl Default for SharedState {
    fn default() -> Self {
        Self {
            settings: OnceLock::new(),
            connection_error: OnceLock::new(),
            closing: AtomicBool::new(false),
            waker: AtomicWaker::new(),
            push: PushState::default(),
        }
    }
}

impl SharedState {
    /// Shared state whose client advertises `MAX_PUSH_ID(max_push_id)`.
    pub(crate) fn with_push(max_push_id: Option<u64>) -> Self {
        Self {
            push: PushState::new(max_push_id),
            ..Self::default()
        }
    }

    pub(crate) fn push(&self) -> &PushState {
        &self.push
    }
}

impl ConnectionState for SharedState {
    fn shared_state(&self) -> &SharedState {
        self
    }
}

/// This trait can be implemented for all types which have a shared state
pub trait ConnectionState {
    /// Get the shared state
    fn shared_state(&self) -> &SharedState;
    /// Get the connection error if the connection is in error state because of another task
    ///
    /// Return the error as an Err variant if it is set in order to allow using ? in the calling function
    fn get_conn_error(&self) -> Option<ErrorOrigin> {
        self.shared_state().connection_error.get().cloned()
    }

    /// tries to set the connection error
    fn set_conn_error(&self, error: ErrorOrigin) -> ErrorOrigin {
        let err = self
            .shared_state()
            .connection_error
            .get_or_init(move || error);
        err.clone()
    }

    /// set the connection error and wake the connection
    fn set_conn_error_and_wake<T: Into<ErrorOrigin>>(&self, error: T) -> ErrorOrigin {
        let err = self.set_conn_error(error.into());
        self.waker().wake();
        err
    }

    /// Get the settings
    fn settings(&self) -> Cow<Settings> {
        //= https://www.rfc-editor.org/rfc/rfc9114#section-7.2.4.2
        //# Each endpoint SHOULD use
        //# these initial values to send messages before the peer's SETTINGS
        //# frame has arrived, as packets carrying the settings can be lost or
        //# delayed.
        self.shared_state()
            .settings
            .get()
            .map(|s| Cow::Borrowed(s))
            .unwrap_or_default()
    }
    /// Set the connection to closing
    fn set_closing(&self) {
        self.shared_state()
            .closing
            .store(true, std::sync::atomic::Ordering::Relaxed);
    }
    /// Check if the connection is closing
    fn is_closing(&self) -> bool {
        self.shared_state()
            .closing
            .load(std::sync::atomic::Ordering::Relaxed)
    }
    /// Set the settings
    fn set_settings(&self, settings: Settings) {
        let _ = self.shared_state().settings.set(settings);
    }

    /// Returns the waker for the connection
    fn waker(&self) -> &AtomicWaker {
        &self.shared_state().waker
    }
}
