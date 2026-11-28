use std::{net::SocketAddr, path::PathBuf, sync::Arc, time::Duration};

use anyhow::{Context, Result};
use clap::{Parser, Subcommand};
use htk_core::{init_crypto, Ca, CaptureSink, ProxyConfig};
use tracing_subscriber::{fmt, EnvFilter};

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
                Ca::create(&ca_dir).with_context(|| format!("CA init in {}", ca_dir.display()))?,
            );
            let sink = CaptureSink::open(&capture)?;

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

            htk_core::run(ProxyConfig {
                listen,
                ca,
                capture: sink,
                timeout: Duration::from_secs(timeout),
            })
            .await
        }
    }
}

fn init_tracing() {
    let filter = EnvFilter::try_from_env("HTK_LOG").unwrap_or_else(|_| EnvFilter::new("info"));
    let _ = fmt().with_env_filter(filter).with_target(false).try_init();
}

fn expand(path: String) -> PathBuf {
    if let Some(rest) = path.strip_prefix("~/") {
        if let Ok(home) = std::env::var("HOME") {
            return PathBuf::from(home).join(rest);
        }
    }
    PathBuf::from(path)
}
