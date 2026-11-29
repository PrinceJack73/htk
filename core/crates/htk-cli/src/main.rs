use std::{net::SocketAddr, path::PathBuf, sync::Arc, time::Duration};

use anyhow::{Context, Result};
use clap::{Parser, Subcommand};
use htk_core::{init_crypto, run_bench, BenchConfig, Ca, CaptureBus, FrameLimits, ProxyConfig};
use tracing_subscriber::{fmt, EnvFilter};

mod daemon;
mod settings;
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
    init_tracing();
    init_crypto();

    let cli = Cli::parse();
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
    if let Some(rest) = path.strip_prefix("~/") {
        if let Ok(home) = std::env::var("HOME") {
            return PathBuf::from(home).join(rest);
        }
    }
    PathBuf::from(path)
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
}
