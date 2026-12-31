//! HTK2 core — Phase 0 spike surface.
//!
//! Everything here is spike code. Module boundaries are intended to survive
//! into Phase 1; implementations are not.

pub mod api_client;
pub mod api_cookie;
pub mod api_digest;
pub mod api_ntlm;
pub mod api_runner;
pub mod api_store;
pub(crate) mod api_timing;
pub mod bench;
pub mod ca;
pub mod capture;
pub mod h2_upstream;
pub mod h3_discovery;
pub mod h3_server;
pub mod h3_upstream;
pub mod har;
pub mod har_import;
pub mod mqtt;
pub mod pairing;
pub mod pause;
pub mod proxy;
pub mod replay;
pub mod rules;
pub mod sse;
pub mod store;
pub mod tls_passthrough;
pub mod upstream;
pub mod ws;
pub mod ws_tunnel;

pub use api_client::{
    decode_body, ApiBidiHead, ApiClient, ApiResponse, ApiStreamHead, GrpcProtocol, RequestAuth,
    RequestSettings, RequestSpec, StreamProtocol, MAX_MULTIPART_BODY_BYTES,
    MAX_MULTIPART_FILE_BYTES, MAX_RESPONSE_BYTES, MAX_TIMEOUT_MS,
};
pub use api_cookie::{CookieJar, MAX_COOKIES_PER_CONTEXT, MAX_COOKIE_BYTES};
pub use api_runner::{
    render_json as render_run_json_report, render_junit as render_run_junit_report,
    resolve_json_path as resolve_api_json_path, run_collection, run_collection_requests,
    send_request, split_api_url, AssertionResult, ExtractionReport, IterationReport,
    JsonPathResolution, KeychainCommandRunner, KeychainError, ReportCollection, ReportFormat,
    RequestReport, RunOptions, RunReport, RunResponse, RunnerError, SecretMode, SecretOptions,
    SecurityKeychain, SendOptions, SentResponse, MAX_ASSERTIONS, MAX_ASSERTION_JSON_BYTES,
};
pub use api_store::{
    atomic_write, is_sensitive_name, redact_api_url, redact_request_document, ApiStore,
    ApiStoreError, CollectionDocument, HistoryEntry, HistoryInsert, HistoryPage,
};
pub use bench::{run as run_bench, BenchConfig, BenchReport, Stats};
pub use ca::Ca;
pub use capture::{CaptureBus, CaptureSink, Exchange, SseCapture, SseEventEnvelope};
pub use har_import::{import as import_har, ImportOptions, ImportOutcome};
pub use pairing::{
    offer_host, ClaimError, DeviceInfo, DeviceStore, PairingBegin, PairingGrant, PairingSessions,
    RemoteIdentity, MAX_ACTIVE_PAIRINGS, PAIRING_MAX_ATTEMPTS, PAIRING_TTL,
};
pub use pause::{
    PauseDecision, PauseDirection, PauseError, PauseOutcome, PauseStore, PausedRequest,
};
pub use proxy::{run, ProxyConfig};
pub use rules::{Rule, RuleSet, RuleStore};
pub use sse::{is_event_stream, SseEvent, SseLimits, SseParser};
pub use store::{
    BlobRef, HostTraffic, SearchPage, SessionRow, SseEventPage, SseEventRow, Store, WsFrameRow,
};
pub use upstream::{Upstream, UpstreamKey, UpstreamPool};
pub use ws::{
    CapturedFrame, FrameLimits, FrameObserver, FrameParser, MAX_EXCHANGE_PAYLOAD,
    MAX_EXCHANGE_PAYLOAD_CEILING, MAX_FRAME_PAYLOAD, MAX_FRAME_PAYLOAD_CEILING, MAX_INJECT_PAYLOAD,
};
pub use ws_tunnel::{
    InjectError, Injection, InjectionReply, WsDirection, WsTunnelGuard, WsTunnelRegistry,
};

/// Install the process-wide rustls crypto provider exactly once.
pub fn init_crypto() {
    let _ = rustls::crypto::ring::default_provider().install_default();
}
