//! Raw MQTT/MQTTS CONNECT tunnel capture through the real proxy listener.

use std::{
    net::SocketAddr,
    path::{Path, PathBuf},
    sync::Arc,
    time::{Duration, Instant},
};

use htk_core::{init_crypto, Ca, CaptureBus, ProxyConfig, Store, UpstreamPool};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::{TcpListener, TcpStream},
};

fn test_dir(name: &str) -> PathBuf {
    let dir = std::env::temp_dir().join(format!(
        "htk-mqtt-tunnel-{name}-{}-{}",
        std::process::id(),
        chrono::Utc::now().timestamp_nanos_opt().unwrap_or(0)
    ));
    let _ = std::fs::remove_dir_all(&dir);
    dir
}

async fn start_proxy(dir: &Path) -> (SocketAddr, PathBuf, CaptureBus) {
    let probe = std::net::TcpListener::bind("127.0.0.1:0").expect("reserve proxy port");
    let addr = probe.local_addr().expect("proxy addr");
    drop(probe);
    let store_dir = dir.join("store");
    let capture =
        CaptureBus::open_with_store(&dir.join("capture.jsonl"), &store_dir).expect("capture");
    let proxy_capture = capture.clone();
    let ca = Arc::new(Ca::load_or_create(&dir.join("ca")).expect("CA"));
    tokio::spawn(async move {
        let _ = htk_core::run(ProxyConfig {
            listen: addr,
            ca,
            capture: proxy_capture,
            timeout: Duration::from_secs(10),
            max_body_bytes: 0,
            pool: Arc::new(UpstreamPool::default()),
            upstream_tls: None,
            rules: None,
            pause: None,
        })
        .await;
    });
    for _ in 0..200 {
        if TcpStream::connect(addr).await.is_ok() {
            return (addr, store_dir, capture);
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    panic!("proxy did not start");
}

async fn read_head(stream: &mut TcpStream) -> String {
    let mut head = Vec::new();
    let mut byte = [0u8; 1];
    loop {
        stream.read_exact(&mut byte).await.expect("read head byte");
        head.push(byte[0]);
        if head.ends_with(b"\r\n\r\n") {
            return String::from_utf8(head).expect("utf8 head");
        }
    }
}

fn mqtt_packet(first: u8, body: &[u8]) -> Vec<u8> {
    let mut out = vec![first];
    let mut length = body.len();
    loop {
        let mut digit = (length % 128) as u8;
        length /= 128;
        if length > 0 {
            digit |= 0x80;
        }
        out.push(digit);
        if length == 0 {
            break;
        }
    }
    out.extend_from_slice(body);
    out
}

#[tokio::test]
async fn raw_mqtt_tunnel_through_proxy_captures_exchange_and_packet_frames() {
    init_crypto();
    let dir = test_dir("plain");
    let (proxy_addr, store_dir, capture) = start_proxy(&dir).await;

    let connect_packet = mqtt_packet(0x10, b"\x00\x04MQTT\x05\x02\x00\x3c\x00\x04htk5");
    let connack_packet = mqtt_packet(0x20, b"\x00\x00\x00");
    let expected_connect = connect_packet.clone();
    let reply = connack_packet.clone();
    let origin = TcpListener::bind("127.0.0.1:0").await.expect("origin bind");
    let origin_addr = origin.local_addr().expect("origin addr");
    let broker = tokio::spawn(async move {
        let (mut socket, _) = origin.accept().await.expect("origin accept");
        let mut got = vec![0u8; expected_connect.len()];
        socket
            .read_exact(&mut got)
            .await
            .expect("broker read connect");
        assert_eq!(got, expected_connect);
        socket.write_all(&reply).await.expect("broker connack");
        let mut tail = [0u8; 8];
        let _ = tokio::time::timeout(Duration::from_secs(2), socket.read(&mut tail)).await;
    });

    let mut client = TcpStream::connect(proxy_addr).await.expect("connect proxy");
    let request = format!(
        "CONNECT 127.0.0.1:{} HTTP/1.1\r\nHost: 127.0.0.1:{}\r\nX-Htk-Return-Exchange-Id: 1\r\nX-Htk-Tunnel-Protocol: mqtt\r\n\r\n",
        origin_addr.port(),
        origin_addr.port()
    );
    client
        .write_all(request.as_bytes())
        .await
        .expect("write CONNECT");
    let head = read_head(&mut client).await;
    assert!(head.starts_with("HTTP/1.1 200"), "{head}");
    let exchange_id = head
        .lines()
        .find_map(|line| {
            let (name, value) = line.split_once(':')?;
            name.trim()
                .eq_ignore_ascii_case("x-htk-exchange-id")
                .then(|| value.trim().to_string())
        })
        .expect("exchange id returned on opt-in");
    assert!(exchange_id.starts_with("ex_"));

    client
        .write_all(&connect_packet)
        .await
        .expect("write MQTT CONNECT");
    let mut got_connack = vec![0u8; connack_packet.len()];
    client
        .read_exact(&mut got_connack)
        .await
        .expect("read MQTT CONNACK");
    assert_eq!(got_connack, connack_packet);
    drop(client);
    broker.await.expect("broker task");

    let store = Store::open(&store_dir).expect("store");
    let deadline = Instant::now() + Duration::from_secs(5);
    loop {
        let exchange = store.exchange(&exchange_id).expect("exchange query");
        let frames = store.ws_frames(&exchange_id, 10).unwrap_or_default();
        if let Some(exchange) = exchange {
            if exchange.request_body_bytes == connect_packet.len()
                && exchange.response_body_bytes == connack_packet.len()
                && frames.len() == 2
            {
                assert_eq!(exchange.method, "MQTT");
                assert_eq!(exchange.protocol, "mqtt");
                assert_eq!(exchange.status, 101);
                assert!(!exchange.tls);
                assert_eq!(
                    exchange.url,
                    format!("mqtt://127.0.0.1:{}/", origin_addr.port())
                );
                assert!(exchange
                    .request_headers
                    .iter()
                    .any(|(name, value)| name == "x-htk-mqtt-capture" && value == "packets"));
                assert!(exchange.request_headers.iter().all(|(name, _)| !name
                    .eq_ignore_ascii_case("x-htk-tunnel-protocol")
                    && !name.eq_ignore_ascii_case("x-htk-return-exchange-id")));
                let first = &frames[0];
                let second = &frames[1];
                assert!(first.client_to_server);
                assert!(!second.client_to_server);
                assert_eq!(first.opcode, 2);
                assert_eq!(first.length, connect_packet.len() as u64);
                assert_eq!(first.preview, connect_packet);
                assert_eq!(second.length, connack_packet.len() as u64);
                assert_eq!(second.preview, connack_packet);
                let first_blob = first.payload_blob.as_deref().expect("connect blob");
                let second_blob = second.payload_blob.as_deref().expect("connack blob");
                assert_eq!(
                    store.get_blob(first_blob).expect("read connect blob"),
                    Some(connect_packet.clone())
                );
                assert_eq!(
                    store.get_blob(second_blob).expect("read connack blob"),
                    Some(connack_packet.clone())
                );
                break;
            }
        }
        assert!(
            Instant::now() < deadline,
            "raw MQTT exchange/frames not captured in time"
        );
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    // Let the frame writer drain before removing the temp directory.
    capture.flush().await;
    let _ = std::fs::remove_dir_all(&dir);
}
