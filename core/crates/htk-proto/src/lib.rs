//! Generated contract for every HTK2 client (desktop, mobile, CLI, MCP).
//!
//! Source of truth: `proto/htk.proto` (ADR-0002).

#[allow(clippy::result_large_err)] // tonic's generated API
pub mod v1 {
    tonic::include_proto!("htk.v1");
}

pub use v1::*;

#[cfg(test)]
mod tests {
    use super::*;
    use prost::Message;

    #[test]
    fn api_stream_event_round_trips_stable_fields() {
        let event = ApiStreamEvent {
            kind: "trailers".to_string(),
            status: 200,
            headers: vec![Header {
                name: "x-test".to_string(),
                value: "1".to_string(),
                sensitive: false,
            }],
            data: b"chunk".to_vec(),
            trailers: vec![Header {
                name: "grpc-status".to_string(),
                value: "0".to_string(),
                sensitive: false,
            }],
            duration_ms: 42,
            final_url: "https://example.test/rpc".to_string(),
            redirect_count: 2,
            protocol: "h2".to_string(),
            error: String::new(),
        };

        let encoded = event.encode_to_vec();
        let decoded = ApiStreamEvent::decode(encoded.as_slice()).expect("decode");
        assert_eq!(decoded, event);
    }

    #[test]
    fn api_stream_client_message_round_trips_stable_fields() {
        let message = ApiStreamClientMessage {
            kind: "data".to_string(),
            document: "{\"method\":\"POST\"}".to_string(),
            data: b"chunk".to_vec(),
        };

        let encoded = message.encode_to_vec();
        let decoded = ApiStreamClientMessage::decode(encoded.as_slice()).expect("decode");
        assert_eq!(decoded, message);

        let open = ApiStreamClientMessage {
            kind: "open".to_string(),
            document: "{\"method\":\"POST\"}".to_string(),
            data: Vec::new(),
        };
        let decoded =
            ApiStreamClientMessage::decode(open.encode_to_vec().as_slice()).expect("decode");
        assert_eq!(decoded.kind, "open");
        assert!(decoded.data.is_empty());
    }
}
