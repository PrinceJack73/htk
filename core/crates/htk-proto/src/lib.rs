//! Generated contract for every HTK2 client (desktop, mobile, CLI, MCP).
//!
//! Source of truth: `proto/htk.proto` (ADR-0002).

#[allow(clippy::result_large_err)] // tonic's generated API
pub mod v1 {
    tonic::include_proto!("htk.v1");
}

pub use v1::*;
