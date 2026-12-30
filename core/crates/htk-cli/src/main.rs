use std::{
    collections::BTreeMap,
    net::SocketAddr,
    path::{Path, PathBuf},
    sync::Arc,
    time::Duration,
};

use anyhow::{Context, Result};
use base64::Engine as _;
use clap::{Parser, Subcommand};
use htk_core::{
    init_crypto, run_bench, run_collection, ApiClient, BenchConfig, Ca, CaptureBus, CookieJar,
    FrameLimits, ProxyConfig, ReportFormat, RunOptions, SecretMode, SecretOptions,
    SecurityKeychain, UpstreamPool, MAX_TIMEOUT_MS,
};
use tracing_subscriber::{fmt, EnvFilter};

mod daemon;
mod mcp;
mod remote;
mod settings;
mod share_server;
mod system_proxy;

/// Default breakpoint wait, shared with `htk_core::pause::PAUSE_TIMEOUT`.
const DEFAULT_PAUSE_TIMEOUT_SECS: u64 = htk_core::pause::PAUSE_TIMEOUT.as_secs();

/// A boolean switch whose CLI spelling is `on` / `off`.
#[derive(Clone, Copy, Debug, PartialEq, Eq, clap::ValueEnum)]
enum OnOff {
    On,
    Off,
}

impl OnOff {
    fn enabled(self) -> bool {
        self == OnOff::On
    }
}

/// Secret sources for `htk api run`.
#[derive(Clone, Copy, Debug, PartialEq, Eq, clap::ValueEnum)]
enum SecretsArg {
    /// `HTK_SECRET_*` environment variables and `--secrets-file` only.
    Env,
    /// Environment/file values, then the macOS login Keychain.
    Keychain,
    /// Environment/file values, then the Keychain on macOS (default).
    Auto,
}

impl From<SecretsArg> for SecretMode {
    fn from(value: SecretsArg) -> Self {
        match value {
            SecretsArg::Env => SecretMode::Env,
            SecretsArg::Keychain => SecretMode::Keychain,
            SecretsArg::Auto => SecretMode::Auto,
        }
    }
}

#[derive(Parser)]
#[command(
    name = "htk",
    version,
    about = "HTK2 — HTTP/TLS debugging proxy (Phase 0 spike)"
)]
struct Cli {
    #[command(subcommand)]
    command: Command,
}

#[derive(Subcommand)]
enum Command {
    /// Run the MITM proxy.
    Proxy {
        /// Address to listen on.
        #[arg(long, default_value = "127.0.0.1:8081")]
        listen: SocketAddr,
        /// Directory for the generated CA (`ca.pem`).
        #[arg(long, default_value = "~/.htk/ca")]
        ca_dir: String,
        /// JSONL capture file.
        #[arg(long, default_value = "~/.htk/capture.jsonl")]
        capture: String,
        /// Upstream timeout in seconds.
        #[arg(long, default_value_t = 120)]
        timeout: u64,
    },

    /// Benchmark the proxy against a local origin.
    Bench {
        /// Total measured requests per path.
        #[arg(long, default_value_t = 1000)]
        requests: usize,
        /// Concurrent workers.
        #[arg(long, default_value_t = 16)]
        concurrency: usize,
        /// Response body size in bytes.
        #[arg(long, default_value_t = 1024)]
        payload_bytes: usize,
        /// Warm-up requests per path (not measured).
        #[arg(long, default_value_t = 100)]
        warmup: usize,
        /// Artificial origin latency in ms, to model network RTT.
        #[arg(long, default_value_t = 0)]
        origin_delay_ms: u64,
        /// Print machine-readable JSON.
        #[arg(long)]
        json: bool,
    },

    /// Turn the macOS system proxy on or off (recovery when the app is closed).
    SystemProxy {
        #[command(subcommand)]
        action: SystemProxyAction,
    },

    /// Run the capture daemon (proxy + gRPC control plane).
    Daemon {
        /// Unix domain socket for the control plane (default on Unix).
        #[arg(long, default_value = "~/.htk/htk.sock")]
        socket: String,
        /// Use TCP instead of a Unix socket (required on Windows).
        #[arg(long)]
        grpc: Option<SocketAddr>,
        /// Proxy listen address (traffic plane).
        #[arg(long, default_value = "127.0.0.1:8081")]
        proxy: SocketAddr,
        /// UDP address for the direct HTTP/3 (QUIC) listener, or `off`.
        ///
        /// This is not a system proxy: clients must point at https://<addr>
        /// explicitly and trust the generated CA. `off` disables the listener.
        #[arg(long)]
        h3_listen: Option<String>,
        /// Discover upstream HTTP/3 through HTTPS/SVCB DNS records (`on`/`off`,
        /// default `on`).
        #[arg(long, value_enum)]
        h3_svcb: Option<OnOff>,
        /// Allow 0-RTT for idempotent upstream HTTP/3 requests (`on`/`off`,
        /// default `on`). Non-idempotent requests never use 0-RTT.
        #[arg(long, value_enum)]
        h3_0rtt: Option<OnOff>,
        /// Advertise server push to h3 origins and capture pushed responses
        /// as child exchanges (`on`/`off`, default `on`, capped at 16).
        #[arg(long, value_enum)]
        h3_push: Option<OnOff>,
        /// Directory for the generated CA.
        #[arg(long, default_value = "~/.htk/ca")]
        ca_dir: String,
        /// JSONL capture file.
        #[arg(long, default_value = "~/.htk/capture.jsonl")]
        capture: String,
        /// Durable store directory (SQLite + blobs).
        #[arg(long, default_value = "~/.htk/store")]
        store_dir: String,
        /// Bearer-token file, created with 0600 if absent.
        #[arg(long, default_value = "~/.htk/daemon-token")]
        token_file: String,
        /// Persistent settings JSON. Flags override values in this file.
        #[arg(long, default_value = "~/.htk/config.json")]
        config: String,
        /// Finished sessions to keep (0 = unlimited). Older sessions and their
        /// bodies are pruned at startup and when a session stops.
        #[arg(long)]
        max_sessions: Option<usize>,
        /// Exchanges to keep per session (0 = unlimited).
        #[arg(long)]
        max_session_exchanges: Option<usize>,
        /// Extra PEM root certificate(s) trusted for upstream TLS (repeatable).
        #[arg(long = "upstream-ca")]
        upstream_cas: Vec<PathBuf>,
        /// Interception rules JSON (created empty if absent).
        #[arg(long, default_value = "~/.htk/rules.json")]
        rules: String,
        /// How long a breakpoint waits for a client decision before continuing
        /// the exchange unchanged.
        #[arg(long)]
        pause_timeout_secs: Option<u64>,
        /// Largest WebSocket frame payload retained (bytes; 0 stores none).
        #[arg(long)]
        max_frame_payload_bytes: Option<usize>,
        /// Total WebSocket payload retained per exchange, both directions
        /// (bytes; 0 stores none).
        #[arg(long)]
        max_exchange_payload_bytes: Option<u64>,
        /// Largest body buffered per exchange for rules and pauses (bytes).
        #[arg(long)]
        max_body_bytes: Option<usize>,
        /// Serve the remote TLS gRPC listener for paired companion devices
        /// (`on`/`off`, default `off`).
        #[arg(long, value_enum)]
        remote: Option<OnOff>,
        /// Address the remote listener binds (`host:port`, default
        /// `0.0.0.0:8091`).
        #[arg(long)]
        remote_listen: Option<String>,
        /// Host name or IP advertised to companions (default: primary LAN
        /// IPv4 address).
        #[arg(long)]
        remote_host: Option<String>,
    },

    /// Stream capture events from a running daemon.
    Tail {
        /// Unix domain socket of the daemon.
        #[arg(long, default_value = "~/.htk/htk.sock")]
        socket: String,
        /// Connect over TCP instead of a Unix socket.
        #[arg(long)]
        grpc: Option<SocketAddr>,
        /// Bearer-token file.
        #[arg(long, default_value = "~/.htk/daemon-token")]
        token_file: String,
        /// Only show these hosts (repeatable, suffix match).
        #[arg(long = "host")]
        hosts: Vec<String>,
        /// Hide these hosts (repeatable, suffix match).
        #[arg(long = "exclude-host")]
        exclude_hosts: Vec<String>,
        /// Only show these methods (repeatable).
        #[arg(long = "method")]
        methods: Vec<String>,
        /// Only show these status classes, e.g. --status 4 --status 5.
        #[arg(long = "status")]
        status_classes: Vec<u32>,
        /// Substring match on URL, method, status or client.
        #[arg(long, default_value = "")]
        text: String,
    },

    /// Start a recording session.
    Start {
        #[arg(long, default_value = "~/.htk/htk.sock")]
        socket: String,
        #[arg(long)]
        grpc: Option<SocketAddr>,
        #[arg(long, default_value = "~/.htk/daemon-token")]
        token_file: String,
        /// Session name.
        #[arg(long, default_value = "")]
        name: String,
    },

    /// Stop the active recording session.
    Stop {
        #[arg(long, default_value = "~/.htk/htk.sock")]
        socket: String,
        #[arg(long)]
        grpc: Option<SocketAddr>,
        #[arg(long, default_value = "~/.htk/daemon-token")]
        token_file: String,
    },

    /// Pause recording without closing the session.
    Pause {
        #[arg(long, default_value = "~/.htk/htk.sock")]
        socket: String,
        #[arg(long)]
        grpc: Option<SocketAddr>,
        #[arg(long, default_value = "~/.htk/daemon-token")]
        token_file: String,
    },

    /// Resume the paused session.
    Resume {
        #[arg(long, default_value = "~/.htk/htk.sock")]
        socket: String,
        #[arg(long)]
        grpc: Option<SocketAddr>,
        #[arg(long, default_value = "~/.htk/daemon-token")]
        token_file: String,
    },

    /// List, rename or delete recorded sessions.
    Sessions {
        #[arg(long, global = true, default_value = "~/.htk/htk.sock")]
        socket: String,
        #[arg(long, global = true)]
        grpc: Option<SocketAddr>,
        #[arg(long, global = true, default_value = "~/.htk/daemon-token")]
        token_file: String,
        #[arg(long, default_value_t = 20)]
        limit: u32,
        /// Optional action; omit to list sessions.
        #[command(subcommand)]
        action: Option<SessionsAction>,
    },

    /// Fetch a stored body by blob id.
    GetBlob {
        /// Unix domain socket of the daemon.
        #[arg(long, default_value = "~/.htk/htk.sock")]
        socket: String,
        /// Connect over TCP instead of a Unix socket.
        #[arg(long)]
        grpc: Option<SocketAddr>,
        /// Bearer-token file.
        #[arg(long, default_value = "~/.htk/daemon-token")]
        token_file: String,
        /// Blob id (sha256) from a capture event.
        #[arg(long)]
        id: String,
        /// Byte offset.
        #[arg(long, default_value_t = 0)]
        offset: u64,
        /// Byte length; 0 means "to the end".
        #[arg(long, default_value_t = 0)]
        length: u64,
        /// Write to this file instead of stdout.
        #[arg(long)]
        out: Option<PathBuf>,
    },

    /// Resend a captured exchange directly to its origin.
    Replay {
        #[arg(long, default_value = "~/.htk/htk.sock")]
        socket: String,
        #[arg(long)]
        grpc: Option<SocketAddr>,
        #[arg(long, default_value = "~/.htk/daemon-token")]
        token_file: String,
        /// Exchange id to replay.
        #[arg(long)]
        id: String,
        /// Replace or add a request header (`name:value`, repeatable).
        #[arg(long = "header")]
        headers: Vec<String>,
        /// Drop a captured request header by name (repeatable).
        #[arg(long = "remove-header")]
        remove_headers: Vec<String>,
        /// Replace the request body with this file's contents.
        #[arg(long)]
        body: Option<PathBuf>,
    },

    /// Search stored captures (method, URL, host, status and headers).
    Search {
        #[arg(long, default_value = "~/.htk/htk.sock")]
        socket: String,
        #[arg(long)]
        grpc: Option<SocketAddr>,
        #[arg(long, default_value = "~/.htk/daemon-token")]
        token_file: String,
        /// Text to search for; whitespace-separated tokens are AND-ed and
        /// match by prefix.
        #[arg(required = true)]
        query: Vec<String>,
        /// Restrict results to one session.
        #[arg(long)]
        session: Option<String>,
        #[arg(long, default_value_t = 50)]
        limit: u32,
    },

    /// Read or replace the live interception rules.
    Rules {
        #[arg(long, default_value = "~/.htk/htk.sock")]
        socket: String,
        #[arg(long)]
        grpc: Option<SocketAddr>,
        #[arg(long, default_value = "~/.htk/daemon-token")]
        token_file: String,
        #[command(subcommand)]
        action: RulesAction,
    },

    /// Export a recorded session as a HAR file.
    Export {
        #[arg(long, default_value = "~/.htk/htk.sock")]
        socket: String,
        #[arg(long)]
        grpc: Option<SocketAddr>,
        #[arg(long, default_value = "~/.htk/daemon-token")]
        token_file: String,
        /// Session id to export.
        #[arg(long)]
        session: String,
        /// Destination HAR path.
        #[arg(long)]
        out: PathBuf,
    },

    /// API testing client commands (headless collection runner and single send).
    Api {
        #[command(subcommand)]
        action: ApiAction,
    },

    /// Import a HAR 1.2 document as a new closed session.
    Import {
        #[arg(long, default_value = "~/.htk/htk.sock")]
        socket: String,
        #[arg(long)]
        grpc: Option<SocketAddr>,
        #[arg(long, default_value = "~/.htk/daemon-token")]
        token_file: String,
        /// HAR document to import.
        #[arg(long)]
        file: PathBuf,
        /// Session display name (defaults to "HAR import").
        #[arg(long)]
        name: Option<String>,
    },

    /// Serve encrypted team bundles and shared team notes (self-hosted relay).
    ///
    /// Bundle payloads are client-side encrypted; shared capture annotations
    /// and API team comments are stored per workspace namespace. Terminate TLS
    /// at a reverse proxy in front of it.
    #[command(after_help = "HTTP API:
  POST   /v1/bundles        upload an envelope (bearer token when configured)
  GET    /s/{id}            download by capability link
  GET    /v1/bundles/{id}   download by id
  DELETE /v1/bundles/{id}   delete (bearer token when configured)
  GET    /v1/workspaces/{workspace}/notes
                            pull shared notes for a workspace (bearer token when configured)
  POST   /v1/workspaces/{workspace}/notes/sync
                            push/pull/merge shared notes with per-item revisions
  GET    /healthz           health check

The listener speaks plain HTTP. Run it behind a TLS-terminating reverse
proxy; bundle payloads are already encrypted by the client, so the server
never sees collection contents or the passphrase. Shared notes are sent in
plaintext only when the user enables shared notes, so protect the relay with
TLS and prefer a bearer token (HTK_SHARE_TOKEN instead of --token to keep it
out of shell history). Workspace notes persist on disk until removed.")]
    ShareServer {
        /// Address to listen on.
        #[arg(long, default_value = "0.0.0.0:8787")]
        listen: SocketAddr,
        /// Directory for stored bundles.
        #[arg(long, default_value = "~/.htk/share")]
        data: String,
        /// Days before an uploaded bundle expires.
        #[arg(long, default_value_t = 7)]
        ttl_days: u64,
        /// Bearer token required for upload and delete (GET-by-link stays
        /// capability-based). Prefer the HTK_SHARE_TOKEN environment variable
        /// to keep the token out of shell history.
        #[arg(long, env = "HTK_SHARE_TOKEN", hide_env_values = true)]
        token: Option<String>,
        /// Largest accepted envelope in bytes.
        #[arg(long, default_value_t = 4 * 1024 * 1024)]
        max_bytes: usize,
    },
    /// Let an AI coding tool work with your API collections (MCP server).
    ///
    /// The AI tool starts this itself and talks to it over stdin/stdout. Turn
    /// it on first in the desktop app under Settings > AI access.
    #[command(after_help = "Example:
  claude mcp add htk -- htk mcp")]
    Mcp,
}

#[derive(Subcommand)]
enum ApiAction {
    /// Run a saved collection headlessly and report pass/fail (CI-friendly).
    ///
    /// Variable precedence is request → run scope (iteration data + extracted
    /// values) → environment → collection → globals. Requests run
    /// depth-first in saved order; `--fail-fast` stops at the first failure.
    ///
    /// Exit status: 0 when every request/assertion passes, 1 when anything
    /// fails, 2 for usage or configuration errors.
    #[command(after_help = "Examples:
  htk api run col_8f2a1c --environment staging
  htk api run --collection ./Payments.postman.json --data rows.csv --iterations 3
  htk api run col_8f2a1c --report json:report.json --report junit:junit.xml
  htk api run col_8f2a1c --fail-fast --timeout-ms 5000")]
    Run {
        /// Collection id from ~/.htk/collections, or a path to a collection
        /// JSON file.
        collection: Option<String>,
        /// Explicit collection file (wins over the positional argument).
        #[arg(long = "collection", value_name = "PATH")]
        collection_file: Option<PathBuf>,
        /// Environment id or name as saved in the desktop app, or a path to
        /// an environment JSON file.
        #[arg(long)]
        environment: Option<String>,
        /// Globals document path (default `~/.htk/api-globals.json`).
        #[arg(long, default_value = "~/.htk/api-globals.json")]
        globals: String,
        /// Secret sources for empty/secret variables (default: env then
        /// Keychain on macOS).
        #[arg(long, value_enum, default_value_t = SecretsArg::Auto)]
        secrets: SecretsArg,
        /// JSON object mapping variable names to plaintext values. Values are
        /// never logged and take precedence over the Keychain.
        #[arg(long, value_name = "PATH")]
        secrets_file: Option<PathBuf>,
        /// Iteration count. Defaults to the data row count, else 1.
        #[arg(long)]
        iterations: Option<usize>,
        /// CSV (header row) or JSON (array of objects) data file.
        #[arg(long)]
        data: Option<PathBuf>,
        /// Stop after the first failed request/assertion.
        #[arg(long)]
        fail_fast: bool,
        /// Override every request timeout in milliseconds.
        #[arg(long)]
        timeout_ms: Option<u64>,
        /// Override every request HTTP version (auto, h1, h2, h3).
        #[arg(long)]
        http_version: Option<String>,
        /// Report destination, repeatable (`json:<path>` or `junit:<path>`).
        #[arg(long = "report", value_name = "FORMAT:PATH")]
        reports: Vec<String>,
        /// Shorthand for `--report json:<path>`.
        #[arg(long = "report-json", value_name = "PATH")]
        report_json: Option<PathBuf>,
        /// Shorthand for `--report junit:<path>`.
        #[arg(long = "report-junit", value_name = "PATH")]
        report_junit: Option<PathBuf>,
        /// Persistent API cookie jar (default `~/.htk/api-cookies.json`).
        #[arg(long, default_value = "~/.htk/api-cookies.json")]
        cookie_jar: String,
        /// Do not apply or persist cookies during the run.
        #[arg(long)]
        no_cookies: bool,
    },
    /// Send one request without running a collection or writing API history.
    ///
    /// `--request` accepts an inline JSON document or a path to one; the shape
    /// is the desktop request item (method/url/headers/body/auth/settings/
    /// variables) or a bare RequestSpec. Variables and auth resolve exactly as
    /// in `htk api run`.
    ///
    /// Exit status: 0 for any HTTP response (including 4xx/5xx), 1 when the
    /// transport failed, 2 for usage or configuration errors.
    #[command(after_help = "Examples:
  htk api send --request ./req.json
  htk api send --request '{\"method\":\"GET\",\"url\":\"https://api.test/health\"}'
  htk api send --request req.json --environment staging --json
  htk api send --request req.json --secrets env --secrets-file ci-secrets.json")]
    Send {
        /// Inline JSON request document, or a path to a JSON file.
        #[arg(long, value_name = "PATH|JSON")]
        request: String,
        /// Environment id or name as saved in the desktop app, or a path to
        /// an environment JSON file.
        #[arg(long)]
        environment: Option<String>,
        /// Globals document path (default `~/.htk/api-globals.json`).
        #[arg(long, default_value = "~/.htk/api-globals.json")]
        globals: String,
        /// Secret sources for empty/secret variables (default: env then
        /// Keychain on macOS).
        #[arg(long, value_enum, default_value_t = SecretsArg::Auto)]
        secrets: SecretsArg,
        /// JSON object mapping variable names to plaintext values. Values are
        /// never logged and take precedence over the Keychain.
        #[arg(long, value_name = "PATH")]
        secrets_file: Option<PathBuf>,
        /// Override the request timeout in milliseconds.
        #[arg(long)]
        timeout_ms: Option<u64>,
        /// Override the request HTTP version (auto, h1, h2, h3).
        #[arg(long)]
        http_version: Option<String>,
        /// Emit one machine-readable JSON object instead of headers + body.
        #[arg(long)]
        json: bool,
    },
}

#[derive(Subcommand)]
enum SessionsAction {
    /// Rename a session (active sessions included).
    Rename {
        /// Session id to rename.
        #[arg(long)]
        session: String,
        /// New display name (trimmed; must not be empty).
        #[arg(long)]
        name: String,
    },
    /// Delete a historical session, its exchanges and unreferenced bodies.
    Delete {
        /// Session id to delete.
        #[arg(long)]
        session: String,
    },
}

#[derive(Subcommand)]
enum RulesAction {
    /// Print the current rules document.
    Show,
    /// Replace the rules with a JSON file.
    Set {
        #[arg(long)]
        file: PathBuf,
    },
}

#[derive(Subcommand)]
enum SystemProxyAction {
    /// Point the system proxy at the daemon.
    On {
        #[arg(long, default_value = "127.0.0.1")]
        host: String,
        #[arg(long, default_value_t = 8081)]
        port: u16,
        /// Network service name; defaults to the one behind the default route.
        #[arg(long)]
        service: Option<String>,
    },
    /// Turn the system proxy off.
    Off {
        #[arg(long)]
        service: Option<String>,
    },
}

#[tokio::main]
async fn main() -> Result<()> {
    let cli = Cli::parse();
    // For `htk mcp`, stdout carries only protocol messages.
    if !matches!(cli.command, Command::Mcp) {
        init_tracing();
    }
    init_crypto();

    match cli.command {
        Command::Proxy {
            listen,
            ca_dir,
            capture,
            timeout,
        } => {
            let ca_dir = expand(ca_dir);
            let capture = expand(capture);

            let ca = Arc::new(
                Ca::load_or_create(&ca_dir)
                    .with_context(|| format!("CA init in {}", ca_dir.display()))?,
            );
            let sink = CaptureBus::open(&capture)?;

            println!("HTK2 proxy listening on http://{listen}");
            println!("CA certificate: {}", ca_dir.join("ca.pem").display());
            println!("Capture file:   {}", capture.display());
            println!();
            println!("Try:");
            println!("  curl -x http://{listen} http://example.com/");
            println!(
                "  curl --proxy http://{listen} --cacert {}/ca.pem https://example.com/",
                ca_dir.display()
            );

            let pool = std::sync::Arc::new(htk_core::UpstreamPool::default());
            pool.h3()
                .configure(htk_core::h3_upstream::H3Options::default());
            htk_core::run(ProxyConfig {
                listen,
                ca,
                capture: sink,
                timeout: Duration::from_secs(timeout),
                max_body_bytes: 1024 * 1024,
                pool,
                upstream_tls: None,
                rules: None,
                pause: None,
            })
            .await
        }
        Command::SystemProxy { action } => {
            let (enabled, target, service) = match action {
                SystemProxyAction::On {
                    host,
                    port,
                    service,
                } => (true, system_proxy::ProxyTarget { host, port }, service),
                SystemProxyAction::Off { service } => (
                    false,
                    system_proxy::ProxyTarget {
                        host: "127.0.0.1".to_string(),
                        port: 8081,
                    },
                    service,
                ),
            };
            let service = system_proxy::set(enabled, &target, service.as_deref())?;
            if enabled {
                println!(
                    "system proxy on for {service} -> {}:{}",
                    target.host, target.port
                );
            } else {
                println!("system proxy off for {service}");
            }
            Ok(())
        }
        Command::Daemon {
            socket,
            grpc,
            proxy,
            h3_listen,
            h3_svcb,
            h3_0rtt,
            h3_push,
            ca_dir,
            capture,
            store_dir,
            token_file,
            config,
            max_sessions,
            max_session_exchanges,
            upstream_cas,
            rules,
            pause_timeout_secs,
            max_frame_payload_bytes,
            max_exchange_payload_bytes,
            max_body_bytes,
            remote,
            remote_listen,
            remote_host,
        } => {
            let config_path = expand(config);
            let settings = settings::AppSettings::from_file(&config_path).unwrap_or_else(|error| {
                tracing::warn!(
                    %error,
                    path = %config_path.display(),
                    "settings file unreadable; using defaults"
                );
                settings::AppSettings::default()
            });
            let h3_listen =
                parse_h3_listen(h3_listen.as_deref().unwrap_or(settings.h3_listen.as_str()))?;
            let h3_svcb = match h3_svcb {
                Some(value) => value.enabled(),
                None => settings::parse_switch("h3_svcb", &settings.h3_svcb)?,
            };
            let h3_0rtt = match h3_0rtt {
                Some(value) => value.enabled(),
                None => settings::parse_switch("h3_0rtt", &settings.h3_0rtt)?,
            };
            let h3_push = match h3_push {
                Some(value) => value.enabled(),
                None => settings::parse_switch("h3_push", &settings.h3_push)?,
            };
            let max_sessions = max_sessions.unwrap_or(settings.max_sessions);
            let max_session_exchanges =
                max_session_exchanges.unwrap_or(settings.max_session_exchanges);
            let pause_timeout_secs = pause_timeout_secs.unwrap_or(settings.pause_timeout_secs);
            let frame_limits = FrameLimits::new(
                max_frame_payload_bytes.unwrap_or(settings.max_frame_payload_bytes),
                max_exchange_payload_bytes.unwrap_or(settings.max_exchange_payload_bytes),
            );
            frame_limits.validate()?;
            let upstream_cas: Vec<PathBuf> = if upstream_cas.is_empty() {
                settings
                    .upstream_cas
                    .iter()
                    .map(|path| expand(path.display().to_string()))
                    .collect()
            } else {
                upstream_cas
                    .iter()
                    .map(|path| expand(path.display().to_string()))
                    .collect()
            };

            let remote_access = match remote {
                Some(value) => value.enabled(),
                None => settings::parse_switch("remote_access", &settings.remote_access)?,
            };
            let remote_listen = remote_listen
                .as_deref()
                .unwrap_or(settings.remote_listen.as_str())
                .parse::<SocketAddr>()
                .with_context(|| {
                    format!(
                        "remote listen address {:?} is not host:port",
                        remote_listen
                            .as_deref()
                            .unwrap_or(settings.remote_listen.as_str())
                    )
                })?;
            let remote_host = remote_host
                .map(|host| host.trim().to_string())
                .filter(|host| !host.is_empty())
                .or_else(|| {
                    (!settings.remote_host.trim().is_empty())
                        .then(|| settings.remote_host.trim().to_string())
                });
            if let Some(problem) =
                settings::validate_remote_host(remote_host.as_deref().unwrap_or_default())
            {
                anyhow::bail!("--remote-host {problem}");
            }

            let transport = transport(grpc, socket.clone());
            daemon::run(daemon::DaemonConfig {
                transport,
                proxy,
                h3_listen,
                h3_svcb,
                h3_0rtt,
                h3_push,
                ca_dir: expand(ca_dir),
                capture: expand(capture),
                store_dir: expand(store_dir),
                token_file: expand(token_file),
                max_sessions,
                max_session_exchanges,
                upstream_cas,
                rules: expand(rules),
                settings: config_path,
                pause_timeout_secs,
                pause_body_limit_bytes: settings.pause_body_limit_bytes,
                max_body_bytes: max_body_bytes.unwrap_or(settings.max_body_bytes),
                frame_limits,
                remote_access,
                remote_listen,
                remote_host,
            })
            .await
        }
        Command::Tail {
            socket,
            grpc,
            token_file,
            hosts,
            exclude_hosts,
            methods,
            status_classes,
            text,
        } => {
            let transport = transport(grpc, socket.clone());
            let filter = htk_proto::v1::Filter {
                include_hosts: hosts,
                exclude_hosts,
                methods,
                status_classes,
                text,
            };
            daemon::tail(transport, &expand(token_file), filter).await
        }
        Command::Rules {
            socket,
            grpc,
            token_file,
            action,
        } => {
            let transport = transport(grpc, socket);
            let set = match action {
                RulesAction::Show => None,
                RulesAction::Set { file } => Some(expand(file.display().to_string())),
            };
            daemon::rules(transport, &expand(token_file), set).await
        }
        Command::Search {
            socket,
            grpc,
            token_file,
            query,
            session,
            limit,
        } => {
            let transport = transport(grpc, socket);
            daemon::search(
                transport,
                &expand(token_file),
                query.join(" "),
                session,
                limit,
            )
            .await
        }
        Command::Start {
            socket,
            grpc,
            token_file,
            name,
        } => {
            let transport = transport(grpc, socket);
            let session = daemon::start_capture(transport, &expand(token_file), &name).await?;
            println!(
                "started {} ({}) — {} requests, {} bytes",
                session.id,
                if session.name.is_empty() {
                    "session"
                } else {
                    &session.name
                },
                session.request_count,
                session.bytes_captured
            );
            Ok(())
        }
        Command::Stop {
            socket,
            grpc,
            token_file,
        } => {
            let transport = transport(grpc, socket);
            let session = daemon::stop_capture(transport, &expand(token_file)).await?;
            println!(
                "stopped {} — {} requests, {} bytes",
                session.id, session.request_count, session.bytes_captured
            );
            Ok(())
        }
        Command::Pause {
            socket,
            grpc,
            token_file,
        } => {
            let transport = transport(grpc, socket);
            let session = daemon::pause_capture(transport, &expand(token_file)).await?;
            println!(
                "paused {} — {} requests, {} bytes",
                session.id, session.request_count, session.bytes_captured
            );
            Ok(())
        }
        Command::Resume {
            socket,
            grpc,
            token_file,
        } => {
            let transport = transport(grpc, socket);
            let session = daemon::resume_capture(transport, &expand(token_file)).await?;
            println!(
                "resumed {} — {} requests, {} bytes",
                session.id, session.request_count, session.bytes_captured
            );
            Ok(())
        }
        Command::Sessions {
            socket,
            grpc,
            token_file,
            limit,
            action,
        } => {
            let transport = transport(grpc, socket);
            let token_file = expand(token_file);
            match action {
                Some(SessionsAction::Rename { session, name }) => {
                    let renamed =
                        daemon::rename_session(transport, &token_file, &session, &name).await?;
                    println!("renamed {} — {}", renamed.id, renamed.name);
                }
                Some(SessionsAction::Delete { session }) => {
                    daemon::delete_session(transport, &token_file, &session).await?;
                    println!("deleted {session}");
                }
                None => {
                    let sessions = daemon::list_sessions(transport, &token_file, limit).await?;
                    if sessions.is_empty() {
                        println!("no sessions");
                    } else {
                        println!(
                            "{:<22}{:<12}{:>10}{:>14}  name",
                            "id", "state", "requests", "bytes"
                        );
                        for session in sessions {
                            let state = if session.ended_at_unix_ms == 0 {
                                "recording"
                            } else {
                                "closed"
                            };
                            println!(
                                "{:<22}{:<12}{:>10}{:>14}  {}",
                                session.id,
                                state,
                                session.request_count,
                                session.bytes_captured,
                                session.name
                            );
                        }
                    }
                }
            }
            Ok(())
        }
        Command::GetBlob {
            socket,
            grpc,
            token_file,
            id,
            offset,
            length,
            out,
        } => {
            let transport = transport(grpc, socket.clone());
            let bytes =
                daemon::get_blob(transport, &expand(token_file), &id, offset, length).await?;
            match out {
                Some(path) => {
                    std::fs::write(&path, &bytes)?;
                    println!("wrote {} bytes to {}", bytes.len(), path.display());
                }
                None => {
                    use std::io::Write;
                    std::io::stdout().write_all(&bytes)?;
                }
            }
            Ok(())
        }
        Command::Export {
            socket,
            grpc,
            token_file,
            session,
            out,
        } => {
            let transport = transport(grpc, socket);
            let response = daemon::export(transport, &expand(token_file), &session, &out).await?;
            println!(
                "exported {} — {} bytes -> {} (blob {})",
                session,
                response.size,
                out.display(),
                response.blob_id
            );
            Ok(())
        }
        Command::Import {
            socket,
            grpc,
            token_file,
            file,
            name,
        } => {
            let bytes = std::fs::read(&file)
                .with_context(|| format!("read HAR document {}", file.display()))?;
            let transport = transport(grpc, socket);
            let session = daemon::import_har(transport, &expand(token_file), bytes, name).await?;
            println!(
                "imported {} requests as \"{}\" ({})",
                session.request_count, session.name, session.id
            );
            Ok(())
        }
        Command::ShareServer {
            listen,
            data,
            ttl_days,
            token,
            max_bytes,
        } => {
            let config =
                share_server::ShareConfig::new(listen, expand(data), ttl_days, token, max_bytes)?;
            share_server::run(config).await
        }
        Command::Replay {
            socket,
            grpc,
            token_file,
            id,
            headers,
            remove_headers,
            body,
        } => {
            let transport = transport(grpc, socket);
            let headers = parse_headers(headers)?;
            let body = match body {
                Some(path) => Some(
                    std::fs::read(&path)
                        .with_context(|| format!("read replay body {}", path.display()))?,
                ),
                None => None,
            };
            let result = daemon::replay(
                transport,
                &expand(token_file),
                &id,
                headers,
                remove_headers,
                body,
            )
            .await?;
            let started = result.started.unwrap_or_default();
            let completed = result.completed.unwrap_or_default();
            let elapsed = completed
                .timing
                .as_ref()
                .map(|timing| timing.ttfb_ms)
                .unwrap_or(0);
            let blob = completed
                .response_body
                .as_ref()
                .map(|blob| format!(", body blob {}", blob.blob_id))
                .unwrap_or_default();
            let trailers = if result.trailers.is_empty() {
                String::new()
            } else {
                let list = result
                    .trailers
                    .iter()
                    .map(|header| format!("{}={}", header.name, header.value))
                    .collect::<Vec<_>>()
                    .join(", ");
                format!(", trailers {list}")
            };
            println!(
                "replayed {} {} -> {} ({} B, {} ms{}{})",
                started.method,
                started.url,
                completed.status_code,
                completed.response_body_bytes,
                elapsed,
                blob,
                trailers
            );
            Ok(())
        }
        Command::Mcp => mcp::serve(api_root()).await,
        Command::Api { action } => match action {
            ApiAction::Run {
                collection,
                collection_file,
                environment,
                globals,
                secrets,
                secrets_file,
                iterations,
                data,
                fail_fast,
                timeout_ms,
                http_version,
                reports,
                report_json,
                report_junit,
                cookie_jar,
                no_cookies,
            } => {
                let code = api_run(ApiRunArgs {
                    collection,
                    collection_file,
                    environment,
                    globals,
                    secrets,
                    secrets_file,
                    iterations,
                    data,
                    fail_fast,
                    timeout_ms,
                    http_version,
                    reports,
                    report_json,
                    report_junit,
                    cookie_jar,
                    no_cookies,
                })
                .await;
                if code != 0 {
                    std::process::exit(code);
                }
                Ok(())
            }
            ApiAction::Send {
                request,
                environment,
                globals,
                secrets,
                secrets_file,
                timeout_ms,
                http_version,
                json,
            } => {
                let code = api_send(ApiSendArgs {
                    request,
                    environment,
                    globals,
                    secrets,
                    secrets_file,
                    timeout_ms,
                    http_version,
                    json,
                })
                .await;
                if code != 0 {
                    std::process::exit(code);
                }
                Ok(())
            }
        },
        Command::Bench {
            requests,
            concurrency,
            payload_bytes,
            warmup,
            origin_delay_ms,
            json,
        } => {
            let report = run_bench(BenchConfig {
                requests,
                concurrency,
                payload_bytes,
                warmup,
                origin_delay_ms,
            })
            .await?;

            if json {
                println!(
                    "{{\"requests\":{},\"concurrency\":{},\"payload_bytes\":{},\"direct\":{{\"p50_ms\":{:.3},\"p95_ms\":{:.3},\"p99_ms\":{:.3},\"mean_ms\":{:.3},\"throughput_rps\":{:.1},\"errors\":{}}},\"proxied\":{{\"p50_ms\":{:.3},\"p95_ms\":{:.3},\"p99_ms\":{:.3},\"mean_ms\":{:.3},\"throughput_rps\":{:.1},\"errors\":{}}},\"overhead_p50_pct\":{:.1},\"overhead_p95_pct\":{:.1}}}",
                    report.config.requests,
                    report.config.concurrency,
                    report.config.payload_bytes,
                    report.direct.p50_ms,
                    report.direct.p95_ms,
                    report.direct.p99_ms,
                    report.direct.mean_ms,
                    report.direct.throughput_rps,
                    report.direct.errors,
                    report.proxied.p50_ms,
                    report.proxied.p95_ms,
                    report.proxied.p99_ms,
                    report.proxied.mean_ms,
                    report.proxied.throughput_rps,
                    report.proxied.errors,
                    report.overhead_p50_pct(),
                    report.overhead_p95_pct(),
                );
            } else {
                println!(
                    "HTK2 bench — {} requests/path, concurrency {}, payload {} B, warmup {}, origin delay {} ms",
                    report.config.requests,
                    report.config.concurrency,
                    report.config.payload_bytes,
                    report.config.warmup,
                    report.config.origin_delay_ms
                );
                println!();
                println!(
                    "{:<9}{:>10}{:>10}{:>10}{:>10}{:>12}{:>8}",
                    "path", "p50 ms", "p95 ms", "p99 ms", "mean ms", "req/s", "errors"
                );
                for (name, stats) in [("direct", report.direct), ("proxied", report.proxied)] {
                    println!(
                        "{:<9}{:>10.3}{:>10.3}{:>10.3}{:>10.3}{:>12.0}{:>8}",
                        name,
                        stats.p50_ms,
                        stats.p95_ms,
                        stats.p99_ms,
                        stats.mean_ms,
                        stats.throughput_rps,
                        stats.errors
                    );
                }
                println!();
                println!(
                    "overhead: p50 {:+.1}% ({:+.3} ms), p95 {:+.1}%",
                    report.overhead_p50_pct(),
                    report.proxied.p50_ms - report.direct.p50_ms,
                    report.overhead_p95_pct()
                );
            }
            Ok(())
        }
    }
}

#[derive(Clone)]
struct ApiSendArgs {
    request: String,
    environment: Option<String>,
    globals: String,
    secrets: SecretsArg,
    secrets_file: Option<PathBuf>,
    timeout_ms: Option<u64>,
    http_version: Option<String>,
    json: bool,
}

async fn api_send(args: ApiSendArgs) -> i32 {
    match api_send_inner(args).await {
        Ok(code) => code,
        Err(message) => {
            eprintln!("error: {message}");
            2
        }
    }
}

async fn api_send_inner(args: ApiSendArgs) -> Result<i32, String> {
    let document = load_send_document(&args.request)?;
    let (environment_path, environment) = match &args.environment {
        Some(value) => resolve_environment(&api_root(), value)?,
        None => (None, None),
    };
    let globals_path = {
        let path = expand(args.globals.clone());
        path.is_file().then_some(path)
    };
    let secret_options = secret_options(args.secrets, args.secrets_file.as_deref())?;
    let client = ApiClient::new(Arc::new(UpstreamPool::default()), None);
    let response = htk_core::send_request(
        &client,
        &htk_core::SendOptions {
            request: document,
            environment_path,
            environment,
            globals_path,
            timeout_ms: args.timeout_ms,
            http_version: args.http_version,
            secrets: secret_options,
        },
    )
    .await
    .map_err(|error| error.to_string())?;

    for warning in &response.warnings {
        eprintln!("warning: {warning}");
    }
    if let Some(error) = &response.error {
        eprintln!("error: {error}");
    }
    if args.json {
        print_send_json(&response)?;
    } else {
        print_send_human(&response)?;
    }
    Ok(if response.is_transport_error() { 1 } else { 0 })
}

fn load_send_document(raw: &str) -> Result<serde_json::Value, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err("--request is empty".to_string());
    }
    let (text, label) = if trimmed.starts_with('{') {
        (trimmed.to_string(), "inline request".to_string())
    } else {
        let path = expand(raw.to_string());
        let text = std::fs::read_to_string(&path)
            .map_err(|error| format!("read request {}: {error}", path.display()))?;
        (text, format!("request {}", path.display()))
    };
    let value: serde_json::Value = serde_json::from_str(text.trim_start_matches('\u{feff}'))
        .map_err(|error| format!("{label} is not valid JSON: {error}"))?;
    if !value.is_object() {
        return Err(format!("{label} must be a JSON object"));
    }
    Ok(value)
}

fn print_send_human(response: &htk_core::SentResponse) -> Result<(), String> {
    use std::io::Write;
    let stdout = std::io::stdout();
    let mut out = stdout.lock();
    writeln!(out, "status: {}", response.status).map_err(|error| error.to_string())?;
    writeln!(
        out,
        "protocol: {}",
        if response.protocol.is_empty() {
            "-"
        } else {
            &response.protocol
        }
    )
    .map_err(|error| error.to_string())?;
    writeln!(out, "duration: {} ms", response.duration_ms).map_err(|error| error.to_string())?;
    writeln!(out, "size: {} bytes", response.body.len()).map_err(|error| error.to_string())?;
    if response.redirect_count > 0 {
        writeln!(
            out,
            "redirects: {} (final {})",
            response.redirect_count,
            redact_cli_url(&response.final_url)
        )
        .map_err(|error| error.to_string())?;
    }
    for (name, value) in &response.headers {
        writeln!(out, "{name}: {value}").map_err(|error| error.to_string())?;
    }
    if !response.trailers.is_empty() {
        writeln!(out, "trailers:").map_err(|error| error.to_string())?;
        for (name, value) in &response.trailers {
            writeln!(out, "  {name}: {value}").map_err(|error| error.to_string())?;
        }
    }
    writeln!(out).map_err(|error| error.to_string())?;
    out.write_all(&response.body)
        .map_err(|error| error.to_string())?;
    out.flush().map_err(|error| error.to_string())?;
    Ok(())
}

fn print_send_json(response: &htk_core::SentResponse) -> Result<(), String> {
    let text = serde_json::to_string_pretty(&send_json_value(response))
        .map_err(|error| error.to_string())?;
    println!("{text}");
    Ok(())
}

fn send_json_value(response: &htk_core::SentResponse) -> serde_json::Value {
    let mut object = serde_json::Map::new();
    object.insert("status".to_string(), serde_json::json!(response.status));
    object.insert("protocol".to_string(), serde_json::json!(response.protocol));
    object.insert(
        "duration_ms".to_string(),
        serde_json::json!(response.duration_ms),
    );
    object.insert(
        "final_url".to_string(),
        serde_json::json!(redact_cli_url(&response.final_url)),
    );
    object.insert(
        "redirect_count".to_string(),
        serde_json::json!(response.redirect_count),
    );
    object.insert(
        "headers".to_string(),
        serde_json::json!(response
            .headers
            .iter()
            .map(|(name, value)| serde_json::json!({"name": name, "value": value}))
            .collect::<Vec<_>>()),
    );
    object.insert(
        "trailers".to_string(),
        serde_json::json!(response
            .trailers
            .iter()
            .map(|(name, value)| serde_json::json!({"name": name, "value": value}))
            .collect::<Vec<_>>()),
    );
    object.insert(
        "body_size".to_string(),
        serde_json::json!(response.body.len()),
    );
    match std::str::from_utf8(&response.body) {
        Ok(text) => {
            object.insert("body".to_string(), serde_json::json!(text));
            object.insert("body_base64".to_string(), serde_json::Value::Null);
        }
        Err(_) => {
            object.insert("body".to_string(), serde_json::Value::Null);
            object.insert(
                "body_base64".to_string(),
                serde_json::json!(base64::engine::general_purpose::STANDARD.encode(&response.body)),
            );
        }
    }
    if let Some(error) = &response.error {
        object.insert("error".to_string(), serde_json::json!(error));
    }
    if !response.warnings.is_empty() {
        object.insert("warnings".to_string(), serde_json::json!(response.warnings));
    }
    serde_json::Value::Object(object)
}

fn redact_cli_url(url: &str) -> String {
    htk_core::redact_api_url(url)
}

#[derive(Clone)]
struct ApiRunArgs {
    collection: Option<String>,
    collection_file: Option<PathBuf>,
    environment: Option<String>,
    globals: String,
    secrets: SecretsArg,
    secrets_file: Option<PathBuf>,
    iterations: Option<usize>,
    data: Option<PathBuf>,
    fail_fast: bool,
    timeout_ms: Option<u64>,
    http_version: Option<String>,
    reports: Vec<String>,
    report_json: Option<PathBuf>,
    report_junit: Option<PathBuf>,
    cookie_jar: String,
    no_cookies: bool,
}

async fn api_run(args: ApiRunArgs) -> i32 {
    let result = api_run_inner(args).await;
    match result {
        Ok(code) => code,
        Err(message) => {
            eprintln!("error: {message}");
            2
        }
    }
}

async fn api_run_inner(args: ApiRunArgs) -> Result<i32, String> {
    if let Some(timeout) = args.timeout_ms {
        if timeout == 0 || timeout > MAX_TIMEOUT_MS {
            return Err(format!(
                "--timeout-ms must be between 1 and {MAX_TIMEOUT_MS}"
            ));
        }
    }
    if let Some(version) = &args.http_version {
        if !matches!(
            version.trim().to_ascii_lowercase().as_str(),
            "auto" | "h1" | "h2" | "h3"
        ) {
            return Err(format!(
                "--http-version must be auto, h1, h2 or h3 (got {version:?})"
            ));
        }
    }
    let destinations = report_destinations(&args)?;
    let collection_path = resolve_collection(&args)?;
    let (environment_path, environment) = match &args.environment {
        Some(value) => resolve_environment(&api_root(), value)?,
        None => (None, None),
    };
    let globals_path = {
        let path = expand(args.globals.clone());
        path.is_file().then_some(path)
    };
    let data_path = args
        .data
        .as_ref()
        .map(|path| expand(path.display().to_string()));
    let secret_options = secret_options(args.secrets, args.secrets_file.as_deref())?;

    let pool = Arc::new(UpstreamPool::default());
    let mut client = ApiClient::new(pool, None);
    if !args.no_cookies {
        client = client.with_cookie_jar(Arc::new(CookieJar::open(expand(args.cookie_jar.clone()))));
    }

    let options = RunOptions {
        collection_path,
        environment_path,
        environment,
        globals_path,
        iterations: args.iterations,
        data_path,
        fail_fast: args.fail_fast,
        timeout_ms: args.timeout_ms,
        http_version: args.http_version,
        secrets: secret_options,
    };
    let report = match run_collection(&client, &options).await {
        Ok(report) => report,
        Err(error) => return Err(error.to_string()),
    };

    let total_iterations = report.iterations.len();
    for iteration in &report.iterations {
        println!("iteration {}/{}", iteration.index, total_iterations);
        for request in &iteration.requests {
            println!(
                "  [{}] {} {} -> {} ({} ms)",
                if request.passed { "ok" } else { "FAIL" },
                request.method,
                request.url,
                request.status,
                request.duration_ms
            );
            if let Some(error) = &request.error {
                println!("        ! {error}");
            }
            for assertion in &request.assertions {
                if !assertion.passed {
                    println!("        x {}: {}", assertion.name, assertion.description);
                }
            }
            for extraction in &request.extractions {
                if let Some(warning) = &extraction.warning {
                    println!("        ! extract {}: {warning}", extraction.name);
                }
            }
        }
    }
    for warning in &report.warnings {
        eprintln!("warning: {warning}");
    }
    println!("{}", report.summary_line());

    for (format, path) in destinations {
        let content = match format {
            ReportFormat::Json => htk_core::render_run_json_report(&report),
            ReportFormat::JUnit => htk_core::render_run_junit_report(&report),
        };
        if let Some(parent) = path.parent() {
            if !parent.as_os_str().is_empty() {
                std::fs::create_dir_all(parent).map_err(|error| {
                    format!("create report directory {}: {error}", parent.display())
                })?;
            }
        }
        if path.exists() {
            eprintln!("warning: overwriting existing report {}", path.display());
        }
        std::fs::write(&path, content)
            .map_err(|error| format!("write report {}: {error}", path.display()))?;
        println!("report written: {}", path.display());
    }

    Ok(if report.is_success() { 0 } else { 1 })
}

fn secret_options(mode: SecretsArg, file: Option<&Path>) -> Result<SecretOptions, String> {
    let mode: SecretMode = mode.into();
    let overrides = match file {
        Some(path) => load_secrets_file(&expand(path.display().to_string()))?,
        None => BTreeMap::new(),
    };
    let keychain = if mode.uses_keychain() {
        if cfg!(target_os = "macos") {
            Some(Arc::new(SecurityKeychain::default()) as Arc<dyn htk_core::KeychainCommandRunner>)
        } else {
            if matches!(mode, SecretMode::Keychain) {
                eprintln!(
                    "warning: Keychain secrets are only available on macOS; \
                     using environment and --secrets-file values"
                );
            }
            None
        }
    } else {
        None
    };
    Ok(SecretOptions {
        mode,
        overrides,
        keychain,
    })
}

fn load_secrets_file(path: &Path) -> Result<BTreeMap<String, String>, String> {
    let raw = std::fs::read_to_string(path)
        .map_err(|error| format!("read secrets file {}: {error}", path.display()))?;
    let value: serde_json::Value = serde_json::from_str(&raw)
        .map_err(|error| format!("secrets file {} is not valid JSON: {error}", path.display()))?;
    let Some(map) = value.as_object() else {
        return Err(format!(
            "secrets file {} must be a JSON object of name -> value",
            path.display()
        ));
    };
    let mut overrides = BTreeMap::new();
    for (name, value) in map {
        let text = match value {
            serde_json::Value::String(text) => text.clone(),
            serde_json::Value::Number(number) => number.to_string(),
            serde_json::Value::Bool(value) => value.to_string(),
            serde_json::Value::Null => continue,
            _ => {
                return Err(format!(
                    "secrets file {} value for {name:?} must be a string, number or boolean",
                    path.display()
                ))
            }
        };
        if !name.trim().is_empty() && !text.is_empty() {
            overrides.insert(name.trim().to_string(), text);
        }
    }
    Ok(overrides)
}

fn report_destinations(args: &ApiRunArgs) -> Result<Vec<(ReportFormat, PathBuf)>, String> {
    let mut destinations = Vec::new();
    for entry in &args.reports {
        let (format, path) = entry.split_once(':').ok_or_else(|| {
            format!("--report must be `json:<path>` or `junit:<path>`, got {entry:?}")
        })?;
        let format = ReportFormat::parse(format)
            .ok_or_else(|| format!("unknown report format {format:?} (expected json or junit)"))?;
        if path.trim().is_empty() {
            return Err(format!("--report {entry:?} has no path"));
        }
        destinations.push((format, expand(path.to_string())));
    }
    if let Some(path) = &args.report_json {
        destinations.push((ReportFormat::Json, expand(path.display().to_string())));
    }
    if let Some(path) = &args.report_junit {
        destinations.push((ReportFormat::JUnit, expand(path.display().to_string())));
    }
    Ok(destinations)
}

fn resolve_collection(args: &ApiRunArgs) -> Result<PathBuf, String> {
    if let Some(path) = &args.collection_file {
        let path = expand(path.display().to_string());
        if !path.is_file() {
            return Err(format!("collection file {} does not exist", path.display()));
        }
        return Ok(path);
    }
    let Some(value) = args.collection.as_deref() else {
        return Err(
            "pass a collection id (from ~/.htk/collections) or --collection <path>".to_string(),
        );
    };
    let candidate = expand(value.to_string());
    if candidate.is_file() {
        return Ok(candidate);
    }
    if looks_like_path(value) {
        return Err(format!(
            "collection file {} does not exist",
            candidate.display()
        ));
    }
    let id = value.trim();
    if id.is_empty() || id.contains(['/', '\\']) || id == "." || id == ".." {
        return Err(format!("invalid collection id {value:?}"));
    }
    let path = api_root().join("collections").join(format!("{id}.json"));
    if !path.is_file() {
        return Err(format!(
            "unknown collection {id:?} (looked for {})",
            path.display()
        ));
    }
    Ok(path)
}

/// A file to load, or the saved environment with this id or name.
fn resolve_environment(
    root: &Path,
    value: &str,
) -> Result<(Option<PathBuf>, Option<serde_json::Value>), String> {
    let candidate = expand(value.to_string());
    if candidate.is_file() {
        return Ok((Some(candidate), None));
    }
    if looks_like_path(value) {
        return Err(format!(
            "environment file {} does not exist",
            candidate.display()
        ));
    }
    let found = mcp::environments::find(root, value.trim())?;
    Ok((None, Some(found.document)))
}

fn looks_like_path(value: &str) -> bool {
    value.contains(['/', '\\'])
        || value.starts_with('~')
        || value.starts_with('.')
        || value.ends_with(".json")
}

fn api_root() -> PathBuf {
    let home = std::env::var("HOME")
        .or_else(|_| std::env::var("USERPROFILE"))
        .unwrap_or_else(|_| ".".to_string());
    Path::new(&home).join(".htk")
}

fn parse_h3_listen(raw: &str) -> Result<Option<SocketAddr>> {
    let value = raw.trim();
    if value.is_empty() || value.eq_ignore_ascii_case("off") || value.eq_ignore_ascii_case("none") {
        return Ok(None);
    }
    let addr = value
        .parse::<SocketAddr>()
        .with_context(|| format!("--h3-listen must be an address or `off`, got {raw:?}"))?;
    Ok(Some(addr))
}

fn parse_headers(raw: Vec<String>) -> Result<Vec<(String, String)>> {
    raw.into_iter()
        .map(|header| {
            let (name, value) = header
                .split_once(':')
                .with_context(|| format!("--header must be `name:value`, got {header:?}"))?;
            let name = name.trim();
            if name.is_empty() {
                anyhow::bail!("--header needs a name: {header:?}");
            }
            Ok((name.to_string(), value.trim().to_string()))
        })
        .collect()
}

fn init_tracing() {
    let filter = EnvFilter::try_from_env("HTK_LOG").unwrap_or_else(|_| EnvFilter::new("info"));
    let _ = fmt().with_env_filter(filter).with_target(false).try_init();
}

fn transport(grpc: Option<SocketAddr>, socket: String) -> daemon::Transport {
    match grpc {
        Some(addr) => daemon::Transport::Tcp(addr),
        None => daemon::Transport::Uds(expand(socket)),
    }
}

fn expand(path: String) -> PathBuf {
    if path == "~" {
        if let Some(home) = home_dir() {
            return home;
        }
    }
    if let Some(rest) = path.strip_prefix("~/") {
        if let Some(home) = home_dir() {
            return home.join(rest);
        }
    }
    PathBuf::from(path)
}

fn home_dir() -> Option<PathBuf> {
    std::env::var("HOME")
        .or_else(|_| std::env::var("USERPROFILE"))
        .ok()
        .map(PathBuf::from)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn daemon_pause_timeout(args: &[&str]) -> u64 {
        let cli = Cli::try_parse_from(args).expect("parse");
        match cli.command {
            Command::Daemon {
                pause_timeout_secs, ..
            } => pause_timeout_secs.unwrap_or(DEFAULT_PAUSE_TIMEOUT_SECS),
            _ => panic!("expected a daemon command"),
        }
    }

    #[test]
    fn daemon_pause_timeout_defaults_to_120_seconds() {
        assert_eq!(DEFAULT_PAUSE_TIMEOUT_SECS, 120);
        assert_eq!(daemon_pause_timeout(&["htk", "daemon"]), 120);
    }

    #[test]
    fn daemon_accepts_a_pause_timeout() {
        assert_eq!(
            daemon_pause_timeout(&["htk", "daemon", "--pause-timeout-secs", "5"]),
            5
        );
    }

    fn daemon_frame_limits(args: &[&str]) -> (usize, u64) {
        let cli = Cli::try_parse_from(args).expect("parse");
        match cli.command {
            Command::Daemon {
                max_frame_payload_bytes,
                max_exchange_payload_bytes,
                ..
            } => (
                max_frame_payload_bytes.unwrap_or(htk_core::MAX_FRAME_PAYLOAD),
                max_exchange_payload_bytes.unwrap_or(htk_core::MAX_EXCHANGE_PAYLOAD),
            ),
            _ => panic!("expected a daemon command"),
        }
    }

    #[test]
    fn daemon_frame_budgets_default_to_frame_history() {
        assert_eq!(
            daemon_frame_limits(&["htk", "daemon"]),
            (htk_core::MAX_FRAME_PAYLOAD, htk_core::MAX_EXCHANGE_PAYLOAD)
        );
        assert_eq!(
            daemon_frame_limits(&["htk", "daemon"]),
            (1_048_576, 33_554_432)
        );
    }

    #[test]
    fn daemon_accepts_frame_budget_flags() {
        assert_eq!(
            daemon_frame_limits(&[
                "htk",
                "daemon",
                "--max-frame-payload-bytes",
                "4096",
                "--max-exchange-payload-bytes",
                "65536",
            ]),
            (4096, 65_536)
        );
        assert_eq!(
            daemon_frame_limits(&[
                "htk",
                "daemon",
                "--max-frame-payload-bytes",
                "0",
                "--max-exchange-payload-bytes",
                "0",
            ]),
            (0, 0),
            "0 disables payload capture"
        );
    }

    #[test]
    fn api_run_accepts_collection_data_and_reports() {
        let cli = Cli::try_parse_from([
            "htk",
            "api",
            "run",
            "col_abc",
            "--environment",
            "staging",
            "--secrets",
            "env",
            "--secrets-file",
            "/tmp/secrets.json",
            "--data",
            "/tmp/rows.csv",
            "--iterations",
            "3",
            "--fail-fast",
            "--timeout-ms",
            "2500",
            "--http-version",
            "h2",
            "--report",
            "json:/tmp/report.json",
            "--report-junit",
            "/tmp/junit.xml",
        ])
        .expect("parse");
        match cli.command {
            Command::Api {
                action:
                    ApiAction::Run {
                        collection,
                        environment,
                        data,
                        iterations,
                        fail_fast,
                        timeout_ms,
                        http_version,
                        reports,
                        report_junit,
                        secrets,
                        secrets_file,
                        ..
                    },
            } => {
                assert_eq!(collection.as_deref(), Some("col_abc"));
                assert_eq!(environment.as_deref(), Some("staging"));
                assert_eq!(secrets, SecretsArg::Env);
                assert_eq!(secrets_file, Some(PathBuf::from("/tmp/secrets.json")));
                assert_eq!(data, Some(PathBuf::from("/tmp/rows.csv")));
                assert_eq!(iterations, Some(3));
                assert!(fail_fast);
                assert_eq!(timeout_ms, Some(2500));
                assert_eq!(http_version.as_deref(), Some("h2"));
                assert_eq!(reports, vec!["json:/tmp/report.json"]);
                assert_eq!(report_junit, Some(PathBuf::from("/tmp/junit.xml")));
            }
            _ => panic!("expected an api run command"),
        }
    }

    #[test]
    fn api_run_accepts_an_explicit_collection_path() {
        let cli = Cli::try_parse_from(["htk", "api", "run", "--collection", "/tmp/Payments.json"])
            .expect("parse");
        match cli.command {
            Command::Api {
                action:
                    ApiAction::Run {
                        collection,
                        collection_file,
                        ..
                    },
            } => {
                assert!(collection.is_none());
                assert_eq!(collection_file, Some(PathBuf::from("/tmp/Payments.json")));
            }
            _ => panic!("expected an api run command"),
        }
    }

    #[test]
    fn api_run_requires_a_subcommand() {
        assert!(Cli::try_parse_from(["htk", "api"]).is_err());
        assert!(Cli::try_parse_from(["htk", "api", "send"]).is_err());
    }

    fn start_test_origin(requests: usize) -> SocketAddr {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").expect("bind");
        let addr = listener.local_addr().expect("addr");
        std::thread::spawn(move || {
            for _ in 0..requests {
                let Ok((mut socket, _)) = listener.accept() else {
                    return;
                };
                use std::io::{Read, Write};
                let mut buffer = [0u8; 8192];
                let mut request = Vec::new();
                loop {
                    match socket.read(&mut buffer) {
                        Ok(0) => break,
                        Ok(read) => {
                            request.extend_from_slice(&buffer[..read]);
                            if request.windows(4).any(|window| window == b"\r\n\r\n") {
                                break;
                            }
                        }
                        Err(_) => break,
                    }
                }
                let _ = socket.write_all(
                    b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\nok",
                );
            }
        });
        addr
    }

    #[tokio::test]
    async fn api_run_writes_reports_and_maps_exit_codes() {
        let addr = start_test_origin(2);
        let root = std::env::temp_dir().join(format!(
            "htk-cli-api-run-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .expect("time")
                .as_nanos()
        ));
        std::fs::create_dir_all(&root).expect("temp");
        let collection = root.join("collection.json");
        let document = serde_json::json!({
            "version": 2,
            "id": "col_cli",
            "name": "CLI",
            "variables": [{"key": "base", "value": format!("http://{addr}")}],
            "auth": {"type": "none"},
            "items": [{
                "type": "request",
                "name": "root",
                "method": "GET",
                "url": "{{base}}/",
                "params": [],
                "headers": [],
                "body": {"mode": "none"},
                "settings": {"timeout_ms": 5000, "cookies": false},
                "auth": {"type": "inherit"},
                "variables": [],
                "tests": [{"type": "status", "operator": "equals", "expected": "200"}]
            }]
        });
        std::fs::write(&collection, serde_json::to_string(&document).expect("json"))
            .expect("collection");
        let report_json = root.join("report.json");
        let report_junit = root.join("junit.xml");
        let args = ApiRunArgs {
            collection: None,
            collection_file: Some(collection.clone()),
            environment: None,
            globals: root.join("globals.json").display().to_string(),
            secrets: SecretsArg::Env,
            secrets_file: None,
            iterations: None,
            data: None,
            fail_fast: false,
            timeout_ms: Some(5000),
            http_version: None,
            reports: Vec::new(),
            report_json: Some(report_json.clone()),
            report_junit: Some(report_junit.clone()),
            cookie_jar: root.join("cookies.json").display().to_string(),
            no_cookies: true,
        };
        assert_eq!(api_run(args.clone()).await, 0);
        assert!(report_json.is_file());
        assert!(report_junit.is_file());
        let json = std::fs::read_to_string(&report_json).expect("report");
        let decoded: serde_json::Value = serde_json::from_str(&json).expect("report json");
        assert_eq!(decoded["passed"], 1);
        assert!(std::fs::read_to_string(&report_junit)
            .expect("junit")
            .contains("<testcase"));

        let mut failing = document.clone();
        failing["items"][0]["tests"][0]["expected"] = serde_json::json!("201");
        let failing_path = root.join("failing.json");
        std::fs::write(
            &failing_path,
            serde_json::to_string(&failing).expect("json"),
        )
        .expect("failing collection");
        let mut failing_args = args.clone();
        failing_args.collection_file = Some(failing_path);
        failing_args.report_json = None;
        failing_args.report_junit = None;
        assert_eq!(api_run(failing_args).await, 1);

        let missing = ApiRunArgs {
            collection: Some("col_does_not_exist".to_string()),
            collection_file: None,
            environment: None,
            globals: root.join("globals.json").display().to_string(),
            secrets: SecretsArg::Env,
            secrets_file: None,
            iterations: None,
            data: None,
            fail_fast: false,
            timeout_ms: None,
            http_version: None,
            reports: Vec::new(),
            report_json: None,
            report_junit: None,
            cookie_jar: root.join("cookies.json").display().to_string(),
            no_cookies: true,
        };
        assert_eq!(api_run(missing).await, 2);
        let _ = std::fs::remove_dir_all(root);
    }

    fn api_args(collection: Option<&str>, collection_file: Option<PathBuf>) -> ApiRunArgs {
        ApiRunArgs {
            collection: collection.map(str::to_string),
            collection_file,
            environment: None,
            globals: "~/.htk/api-globals.json".to_string(),
            secrets: SecretsArg::Env,
            secrets_file: None,
            iterations: None,
            data: None,
            fail_fast: false,
            timeout_ms: None,
            http_version: None,
            reports: Vec::new(),
            report_json: None,
            report_junit: None,
            cookie_jar: "~/.htk/api-cookies.json".to_string(),
            no_cookies: true,
        }
    }

    #[test]
    fn api_report_destinations_parse_formats() {
        let mut args = api_args(Some("col_abc"), None);
        args.reports = vec![
            "json:/tmp/a.json".to_string(),
            "junit:/tmp/b.xml".to_string(),
        ];
        let destinations = report_destinations(&args).expect("destinations");
        assert_eq!(destinations.len(), 2);
        assert_eq!(destinations[0].0, ReportFormat::Json);
        assert_eq!(destinations[1].0, ReportFormat::JUnit);

        let mut bad = args.clone();
        bad.reports = vec!["html:/tmp/a.html".to_string()];
        assert!(report_destinations(&bad).is_err());
        bad.reports = vec!["json".to_string()];
        assert!(report_destinations(&bad).is_err());
    }

    #[test]
    fn paths_expand_a_leading_tilde() {
        let home = home_dir().expect("home directory");
        assert_eq!(expand("~".to_string()), home);
        assert_eq!(
            expand("~/report.json".to_string()),
            home.join("report.json")
        );
        assert_eq!(
            expand("~other/file".to_string()),
            PathBuf::from("~other/file"),
            "only a bare ~ or ~/ is expanded"
        );
    }

    #[test]
    fn collection_arguments_accept_paths_and_ids() {
        let root = std::env::temp_dir().join(format!(
            "htk-cli-collection-path-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .expect("time")
                .as_nanos()
        ));
        std::fs::create_dir_all(&root).expect("temp");
        let collection = root.join("Payments.json");
        std::fs::write(&collection, "{}").expect("collection");

        let by_flag = api_args(None, Some(collection.clone()));
        assert_eq!(resolve_collection(&by_flag).expect("flag"), collection);

        let by_position = api_args(Some(collection.to_str().expect("path")), None);
        assert_eq!(
            resolve_collection(&by_position).expect("positional"),
            collection
        );

        let missing = api_args(
            Some(root.join("missing.json").to_str().expect("path")),
            None,
        );
        assert!(resolve_collection(&missing).is_err());

        let invalid = api_args(Some("../not-an-id"), None);
        assert!(resolve_collection(&invalid).is_err());
        let _ = std::fs::remove_dir_all(root);
    }

    #[test]
    fn secrets_file_reads_a_json_map() {
        let root = std::env::temp_dir().join(format!(
            "htk-cli-secrets-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .expect("time")
                .as_nanos()
        ));
        std::fs::create_dir_all(&root).expect("temp");
        let path = root.join("secrets.json");
        std::fs::write(
            &path,
            r#"{"token":"abc","count":2,"enabled":true,"skip":null,"  ":"ignored"}"#,
        )
        .expect("secrets");
        let secrets = load_secrets_file(&path).expect("parse");
        assert_eq!(secrets.get("token").map(String::as_str), Some("abc"));
        assert_eq!(secrets.get("count").map(String::as_str), Some("2"));
        assert_eq!(secrets.get("enabled").map(String::as_str), Some("true"));
        assert!(!secrets.contains_key("skip"));

        let options = secret_options(SecretsArg::Env, Some(&path)).expect("options");
        assert_eq!(options.mode, SecretMode::Env);
        assert!(options.keychain.is_none());
        assert_eq!(
            options.overrides.get("token").map(String::as_str),
            Some("abc")
        );

        std::fs::write(root.join("array.json"), "[]").expect("array");
        assert!(load_secrets_file(&root.join("array.json")).is_err());
        assert!(load_secrets_file(&root.join("missing.json")).is_err());
        let _ = std::fs::remove_dir_all(root);
    }

    #[test]
    fn import_requires_a_file_and_accepts_a_name() {
        let cli = Cli::try_parse_from([
            "htk",
            "import",
            "--file",
            "/tmp/session.har",
            "--name",
            "browser export",
        ])
        .expect("parse");
        match cli.command {
            Command::Import { file, name, .. } => {
                assert_eq!(file, std::path::PathBuf::from("/tmp/session.har"));
                assert_eq!(name.as_deref(), Some("browser export"));
            }
            _ => panic!("expected an import command"),
        }
        assert!(Cli::try_parse_from(["htk", "import"]).is_err());
    }

    #[test]
    fn daemon_accepts_remote_companion_flags() {
        let cli = Cli::try_parse_from([
            "htk",
            "daemon",
            "--remote",
            "on",
            "--remote-listen",
            "0.0.0.0:9091",
            "--remote-host",
            "192.168.1.20",
        ])
        .expect("parse");
        match cli.command {
            Command::Daemon {
                remote,
                remote_listen,
                remote_host,
                ..
            } => {
                assert_eq!(remote, Some(OnOff::On));
                assert_eq!(remote_listen.as_deref(), Some("0.0.0.0:9091"));
                assert_eq!(remote_host.as_deref(), Some("192.168.1.20"));
            }
            _ => panic!("expected a daemon command"),
        }
        let cli = Cli::try_parse_from(["htk", "daemon"]).expect("parse");
        match cli.command {
            Command::Daemon {
                remote,
                remote_listen,
                remote_host,
                ..
            } => {
                assert_eq!(remote, None, "remote access defaults to settings/off");
                assert_eq!(remote_listen, None);
                assert_eq!(remote_host, None);
            }
            _ => panic!("expected a daemon command"),
        }
        assert!(Cli::try_parse_from(["htk", "daemon", "--remote", "maybe"]).is_err());
        assert!(settings::validate_remote_host("http://host").is_some());
        assert!(settings::validate_remote_host("host.local").is_none());
        assert!(settings::validate_remote_host("192.168.1.2").is_none());
        assert!(settings::validate_remote_host("0.0.0.0").is_some());
        assert!(settings::validate_remote_host("::").is_some());
        assert!(settings::validate_remote_host("255.255.255.255").is_some());
        assert!(settings::validate_remote_host("224.0.0.1").is_some());
        assert!(settings::validate_remote_host("127.0.0.1").is_none());
    }

    #[test]
    fn daemon_accepts_h3_switches() {
        let cli = Cli::try_parse_from([
            "htk",
            "daemon",
            "--h3-svcb",
            "off",
            "--h3-0rtt",
            "on",
            "--h3-push",
            "off",
        ])
        .expect("parse");
        match cli.command {
            Command::Daemon {
                h3_svcb,
                h3_0rtt,
                h3_push,
                ..
            } => {
                assert_eq!(h3_svcb, Some(OnOff::Off));
                assert_eq!(h3_0rtt, Some(OnOff::On));
                assert_eq!(h3_push, Some(OnOff::Off));
            }
            _ => panic!("expected a daemon command"),
        }
        assert!(Cli::try_parse_from(["htk", "daemon", "--h3-svcb", "maybe"]).is_err());
    }

    fn daemon_h3_listen(args: &[&str]) -> Option<std::net::SocketAddr> {
        let cli = Cli::try_parse_from(args).expect("parse");
        match cli.command {
            Command::Daemon { h3_listen, .. } => {
                parse_h3_listen(h3_listen.as_deref().unwrap_or("127.0.0.1:8443"))
                    .expect("h3 listen")
            }
            _ => panic!("expected a daemon command"),
        }
    }

    #[test]
    fn daemon_h3_listener_defaults_to_loopback_8443() {
        assert_eq!(
            daemon_h3_listen(&["htk", "daemon"]),
            Some("127.0.0.1:8443".parse().expect("addr"))
        );
    }

    #[test]
    fn daemon_h3_listener_accepts_an_address_or_off() {
        assert_eq!(
            daemon_h3_listen(&["htk", "daemon", "--h3-listen", "0.0.0.0:9443"]),
            Some("0.0.0.0:9443".parse().expect("addr"))
        );
        assert_eq!(
            daemon_h3_listen(&["htk", "daemon", "--h3-listen", "off"]),
            None
        );
        let cli = Cli::try_parse_from(["htk", "daemon", "--h3-listen", "nope"])
            .expect("clap only stores the string");
        match cli.command {
            Command::Daemon { h3_listen, .. } => {
                assert!(parse_h3_listen(h3_listen.as_deref().unwrap_or_default()).is_err());
            }
            _ => panic!("expected a daemon command"),
        }
    }

    // -- htk api send -------------------------------------------------------

    fn start_echo_origin(requests: usize) -> (SocketAddr, Arc<std::sync::Mutex<Vec<String>>>) {
        use std::io::{Read, Write};
        let listener = std::net::TcpListener::bind("127.0.0.1:0").expect("bind");
        let addr = listener.local_addr().expect("addr");
        let seen = Arc::new(std::sync::Mutex::new(Vec::new()));
        let recorded = Arc::clone(&seen);
        std::thread::spawn(move || {
            for _ in 0..requests {
                let Ok((mut socket, _)) = listener.accept() else {
                    return;
                };
                let mut buffer = [0u8; 16384];
                let mut request = Vec::new();
                loop {
                    match socket.read(&mut buffer) {
                        Ok(0) => break,
                        Ok(read) => {
                            request.extend_from_slice(&buffer[..read]);
                            if request.windows(4).any(|window| window == b"\r\n\r\n") {
                                break;
                            }
                        }
                        Err(_) => break,
                    }
                }
                let text = String::from_utf8_lossy(&request).to_string();
                let missing = text.starts_with("GET /missing ");
                recorded.lock().expect("seen").push(text);
                let response: &[u8] = if missing {
                    b"HTTP/1.1 404 Not Found\r\nContent-Length: 7\r\nConnection: close\r\n\r\nmissing"
                } else {
                    b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\nok"
                };
                let _ = socket.write_all(response);
            }
        });
        (addr, seen)
    }

    fn send_args(request: String, root: &Path) -> ApiSendArgs {
        ApiSendArgs {
            request,
            environment: None,
            globals: root.join("globals.json").display().to_string(),
            secrets: SecretsArg::Env,
            secrets_file: None,
            timeout_ms: Some(5000),
            http_version: None,
            json: false,
        }
    }

    fn send_root() -> PathBuf {
        let root = std::env::temp_dir().join(format!(
            "htk-cli-api-send-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .expect("time")
                .as_nanos()
        ));
        std::fs::create_dir_all(&root).expect("temp");
        root
    }

    #[test]
    fn api_send_accepts_a_file_or_inline_request() {
        let cli = Cli::try_parse_from([
            "htk",
            "api",
            "send",
            "--request",
            "/tmp/req.json",
            "--environment",
            "staging",
            "--secrets",
            "env",
            "--secrets-file",
            "/tmp/secrets.json",
            "--json",
        ])
        .expect("parse");
        match cli.command {
            Command::Api {
                action:
                    ApiAction::Send {
                        request,
                        environment,
                        secrets,
                        secrets_file,
                        json,
                        ..
                    },
            } => {
                assert_eq!(request, "/tmp/req.json");
                assert_eq!(environment.as_deref(), Some("staging"));
                assert_eq!(secrets, SecretsArg::Env);
                assert_eq!(secrets_file, Some(PathBuf::from("/tmp/secrets.json")));
                assert!(json);
            }
            _ => panic!("expected an api send command"),
        }
        assert!(Cli::try_parse_from(["htk", "api", "send"]).is_err());
    }

    #[tokio::test]
    async fn api_send_reads_a_file_and_an_inline_request() {
        let (addr, seen) = start_echo_origin(2);
        let root = send_root();
        let path = root.join("req.json");
        std::fs::write(
            &path,
            format!(r#"{{"method":"GET","url":"http://{addr}/hello"}}"#),
        )
        .expect("request");

        assert_eq!(
            api_send(send_args(path.display().to_string(), &root)).await,
            0
        );
        let inline = format!(r#"{{"method":"GET","url":"http://{addr}/inline"}}"#);
        assert_eq!(api_send(send_args(inline, &root)).await, 0);

        assert_eq!(
            api_send(send_args(
                root.join("missing.json").display().to_string(),
                &root
            ))
            .await,
            2,
            "a missing request file is a configuration error"
        );
        std::fs::write(root.join("array.json"), "[]").expect("array");
        assert_eq!(
            api_send(send_args(
                root.join("array.json").display().to_string(),
                &root
            ))
            .await,
            2
        );
        {
            let seen = seen.lock().expect("seen");
            assert_eq!(seen.len(), 2);
            assert!(seen[0].starts_with("GET /hello "));
            assert!(seen[1].starts_with("GET /inline "));
        }
        let _ = std::fs::remove_dir_all(root);
    }

    #[tokio::test]
    async fn api_send_resolves_environment_globals_and_secrets() {
        let (addr, seen) = start_echo_origin(1);
        let root = send_root();
        let environment = root.join("environment.json");
        std::fs::write(
            &environment,
            serde_json::json!({
                "version": 1,
                "id": "env_send",
                "name": "Send",
                "variables": [
                    {"key": "base", "value": format!("http://{addr}")},
                    {"key": "token", "value": "", "secret": true}
                ]
            })
            .to_string(),
        )
        .expect("environment");
        std::fs::write(
            root.join("globals.json"),
            r#"{"variables":[{"key":"who","value":"globals"}]}"#,
        )
        .expect("globals");
        let secrets = root.join("secrets.json");
        std::fs::write(&secrets, r#"{"token":"s3cret"}"#).expect("secrets");
        let request = serde_json::json!({
            "method": "GET",
            "url": "{{base}}/echo?who={{who}}",
            "headers": [{"name": "X-Token", "value": "{{token}}"}],
            "auth": {"type": "bearer", "token": "{{token}}"}
        });
        let mut args = send_args(request.to_string(), &root);
        args.environment = Some(environment.display().to_string());
        args.secrets_file = Some(secrets);

        assert_eq!(api_send(args).await, 0);
        let seen = seen.lock().expect("seen");
        assert!(seen[0].starts_with("GET /echo?who=globals "));
        assert!(seen[0].contains("x-token: s3cret"));
        assert!(seen[0].contains("authorization: Bearer s3cret"));
        let _ = std::fs::remove_dir_all(root);
    }

    #[test]
    fn environments_resolve_by_id_name_or_path() {
        let root = send_root();
        std::fs::create_dir_all(root.join("api-environments")).expect("folder");
        std::fs::write(
            root.join("api-environments.json"),
            r#"{"version":1,"environments":[{"id":"env_1","name":"Staging","variables":[]}]}"#,
        )
        .expect("environments");
        let flutter = root.join("api-environments").join("env_2.json");
        std::fs::write(&flutter, r#"{"name":"Old","variables":[]}"#).expect("environment");

        for (value, id) in [("env_1", "env_1"), ("staging", "env_1"), ("env_2", "env_2")] {
            let (path, document) = resolve_environment(&root, value).expect(value);
            assert!(path.is_none());
            assert_eq!(document.expect("document")["id"], id);
        }
        let by_path = resolve_environment(&root, &flutter.display().to_string());
        assert_eq!(by_path, Ok((Some(flutter), None)));
        let unknown = resolve_environment(&root, "nope").unwrap_err();
        assert!(
            unknown.contains("Staging") && unknown.contains("Old"),
            "{unknown}"
        );
        let _ = std::fs::remove_dir_all(root);
    }

    #[tokio::test]
    async fn api_send_exit_codes_follow_response_and_transport() {
        let (addr, _seen) = start_echo_origin(2);
        let root = send_root();
        assert_eq!(
            api_send(send_args(
                format!(r#"{{"method":"GET","url":"http://{addr}/missing"}}"#),
                &root
            ))
            .await,
            0,
            "4xx is still a response"
        );

        let mut transport = send_args(
            r#"{"method":"GET","url":"http://127.0.0.1:1/"}"#.to_string(),
            &root,
        );
        transport.timeout_ms = Some(1000);
        assert_eq!(api_send(transport).await, 1);

        let config = send_args(r#"{"method":"GET"}"#.to_string(), &root);
        assert_eq!(api_send(config).await, 2);
        let _ = std::fs::remove_dir_all(root);
    }

    #[test]
    fn api_send_json_output_has_bodies_and_errors() {
        let response = htk_core::SentResponse {
            status: 200,
            headers: vec![("content-type".to_string(), "text/plain".to_string())],
            trailers: vec![("grpc-status".to_string(), "0".to_string())],
            protocol: "h1".to_string(),
            duration_ms: 4,
            final_url: "https://api.test/a?token=hidden".to_string(),
            redirect_count: 1,
            body: b"ok".to_vec(),
            error: None,
            warnings: vec![],
        };
        let value = send_json_value(&response);
        assert_eq!(value["status"], 200);
        assert_eq!(value["protocol"], "h1");
        assert_eq!(value["body"], "ok");
        assert_eq!(value["body_size"], 2);
        assert_eq!(value["headers"][0]["name"], "content-type");
        assert_eq!(value["trailers"][0]["value"], "0");
        assert_eq!(value["final_url"], "https://api.test/a?token=[redacted]");
        assert!(value.get("error").is_none());

        let binary = htk_core::SentResponse {
            body: vec![0xff, 0xfe],
            ..response
        };
        let value = send_json_value(&binary);
        assert!(value["body"].is_null());
        assert_eq!(value["body_base64"], "//4=");
        assert_eq!(value["body_size"], 2);

        let failed = htk_core::SentResponse {
            status: 0,
            body: Vec::new(),
            error: Some("request timed out".to_string()),
            ..binary
        };
        let value = send_json_value(&failed);
        assert_eq!(value["status"], 0);
        assert_eq!(value["error"], "request timed out");
        assert!(failed.is_transport_error());
    }

    // -- htk share-server ---------------------------------------------------

    fn share_config(args: &[&str]) -> Result<share_server::ShareConfig> {
        let cli = Cli::try_parse_from(args).expect("parse");
        match cli.command {
            Command::ShareServer {
                listen,
                data,
                ttl_days,
                token,
                max_bytes,
            } => share_server::ShareConfig::new(listen, expand(data), ttl_days, token, max_bytes),
            _ => panic!("expected a share-server command"),
        }
    }

    #[test]
    fn share_server_defaults_are_safe() {
        let config = share_config(&["htk", "share-server"]).expect("config");
        assert_eq!(config.listen, "0.0.0.0:8787".parse().expect("listen"));
        assert_eq!(
            config.data_dir,
            home_dir().expect("home").join(".htk/share")
        );
        assert_eq!(config.ttl, Duration::from_secs(7 * 86_400));
        assert_eq!(config.token, None);
        assert_eq!(config.max_bytes, 4 * 1024 * 1024);
    }

    #[test]
    fn share_server_accepts_flags() {
        let config = share_config(&[
            "htk",
            "share-server",
            "--listen",
            "127.0.0.1:9000",
            "--data",
            "/tmp/htk-share",
            "--ttl-days",
            "30",
            "--token",
            "  relay-secret  ",
            "--max-bytes",
            "1024",
        ])
        .expect("config");
        assert_eq!(config.listen, "127.0.0.1:9000".parse().expect("listen"));
        assert_eq!(config.data_dir, PathBuf::from("/tmp/htk-share"));
        assert_eq!(config.ttl, Duration::from_secs(30 * 86_400));
        assert_eq!(config.token.as_deref(), Some("relay-secret"));
        assert_eq!(config.max_bytes, 1024);
    }

    #[test]
    fn share_server_rejects_unusable_values() {
        assert!(share_config(&["htk", "share-server", "--ttl-days", "0"]).is_err());
        assert!(share_config(&["htk", "share-server", "--max-bytes", "0"]).is_err());
        assert!(share_config(&["htk", "share-server", "--token", "   "]).is_err());
        assert!(
            share_config(&["htk", "share-server", "--ttl-days", "18446744073709551615"]).is_err()
        );
        assert!(
            Cli::try_parse_from(["htk", "share-server", "--listen", "not-an-address"]).is_err()
        );
        assert!(Cli::try_parse_from(["htk", "share-server", "--ttl-days", "nope"]).is_err());
        assert!(Cli::try_parse_from(["htk", "share-server", "--max-bytes"]).is_err());
    }
}
