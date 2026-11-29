//! Scale evidence for the capture store: 50k exchanges, a 500-row session page,
//! FTS search and 10k WebSocket frame metadata rows.
//!
//! `#[ignore]`d so ordinary `cargo test` stays fast; run with:
//!
//! ```sh
//! cargo test -p htk-core --test scale -- --ignored --nocapture
//! ```
//!
//! Every test prints its wall times with `--nocapture`. The asserted bounds are
//! deliberately generous (roughly 10x the observed debug-build times) so they
//! fail only on a real regression, not on a slow CI box. Recorded numbers live
//! in `docs/phase-1/performance.md`.

use std::{
    path::PathBuf,
    time::{Duration, Instant},
};

use htk_core::{Exchange, Store, WsFrameRow};

fn temp_dir(name: &str) -> PathBuf {
    let dir = std::env::temp_dir().join(format!(
        "htk-scale-{}-{name}-{}",
        std::process::id(),
        chrono::Utc::now().timestamp_nanos_opt().unwrap_or(0)
    ));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).expect("create temp dir");
    dir
}

fn exchange(index: usize, session_id: &str) -> Exchange {
    Exchange {
        id: format!("ex_{index:06}"),
        // Fixed-width microseconds: lexicographic order == insertion order.
        started_at: format!("2026-01-01T00:00:00.{index:06}+00:00"),
        duration_ms: 12,
        tls: true,
        method: if index.is_multiple_of(2) {
            "GET"
        } else {
            "POST"
        }
        .to_string(),
        url: format!("https://api.example.com/items/{index}?page={}", index % 7),
        status: 200,
        protocol: "http/1.1".to_string(),
        request_headers: vec![
            ("accept".to_string(), "application/json".to_string()),
            ("x-trace".to_string(), format!("trace-{index}")),
        ],
        response_headers: vec![("content-type".to_string(), "application/json".to_string())],
        trailers: Vec::new(),
        request_trailers: Vec::new(),
        request_body_bytes: 128,
        response_body_bytes: 4096,
        client: "127.0.0.1:50000".to_string(),
        parent_exchange_id: None,
        session_id: Some(session_id.to_string()),
        request_body: None,
        response_body: None,
    }
}

fn frame(sequence: u64) -> WsFrameRow {
    WsFrameRow {
        sequence,
        client_to_server: sequence.is_multiple_of(2),
        opcode: 1,
        length: 64,
        timestamp_ms: 1_767_225_600_000 + sequence as i64,
        preview: b"scale frame preview".to_vec(),
        truncated: false,
        payload_blob: None,
        payload_truncated: false,
        payload_size: 0,
        payload_text: None,
        message_first_sequence: sequence,
        message_bytes: 0,
        reassembled: false,
        payload_hex: None,
        payload_hex_truncated: false,
        injected: false,
    }
}

#[test]
#[ignore = "scale evidence; run with --ignored"]
fn scale_50k_exchanges_session_page_search_and_10k_frames() {
    const EXCHANGES: usize = 50_000;
    const INSERT_CHUNK: usize = 500;
    const FRAMES: u64 = 10_000;

    let dir = temp_dir("store");
    let store = Store::open(&dir).expect("store");
    let session = store.create_session("scale").expect("session");

    // 1. Insert 50k exchanges in 500-row batches.
    let started = Instant::now();
    let mut inserted = 0;
    while inserted < EXCHANGES {
        let end = (inserted + INSERT_CHUNK).min(EXCHANGES);
        let batch: Vec<Exchange> = (inserted..end)
            .map(|index| exchange(index, &session.id))
            .collect();
        store.insert_batch(&batch).expect("insert batch");
        inserted = end;
    }
    let insert_wall = started.elapsed();
    eprintln!(
        "scale: inserted {EXCHANGES} exchanges in {:.3} s ({:.0}/s)",
        insert_wall.as_secs_f64(),
        EXCHANGES as f64 / insert_wall.as_secs_f64()
    );

    // 2. Newest-500 session page (the UI history path).
    let started = Instant::now();
    let page = store
        .session_exchanges_limited(&session.id, 500)
        .expect("session page");
    let page_wall = started.elapsed();
    assert_eq!(page.len(), 500);
    assert_eq!(page.first().expect("first").id, "ex_049500");
    assert_eq!(page.last().expect("last").id, "ex_049999");
    assert!(
        page.windows(2)
            .all(|pair| pair[0].started_at <= pair[1].started_at),
        "page stays oldest-first"
    );
    eprintln!(
        "scale: session page(500) over {EXCHANGES} rows in {:.3} ms",
        page_wall.as_secs_f64() * 1000.0
    );

    // 3. Full-text search, limited to 500 hits.
    let started = Instant::now();
    let hits = store.search("api.example.com", None, 500).expect("search");
    let search_wall = started.elapsed();
    assert_eq!(hits.len(), 500, "search returns the requested page");
    eprintln!(
        "scale: FTS search (500 hits) in {:.3} ms",
        search_wall.as_secs_f64() * 1000.0
    );

    // 4. 10k frame metadata rows, 1k per transaction.
    let started = Instant::now();
    let rows: Vec<WsFrameRow> = (0..FRAMES).map(frame).collect();
    for (chunk_index, chunk) in rows.chunks(1_000).enumerate() {
        let batches = vec![(format!("ex_ws_{chunk_index:03}"), chunk.to_vec())];
        store.insert_ws_frames_batch(&batches).expect("frame batch");
    }
    let frames_wall = started.elapsed();
    let read_back = store.ws_frames("ex_ws_009", 10_000).expect("frames");
    assert_eq!(read_back.len(), 1_000);
    assert_eq!(read_back[0].sequence, 9_000);
    eprintln!(
        "scale: inserted {FRAMES} frame metadata rows in {:.3} ms",
        frames_wall.as_secs_f64() * 1000.0
    );

    // Generous bounds: a real regression (quadratic behaviour, a lost index)
    // blows past these; a slow or debug CI box does not.
    assert!(
        insert_wall < Duration::from_secs(180),
        "50k inserts took {insert_wall:?}"
    );
    assert!(
        page_wall < Duration::from_secs(5),
        "session page took {page_wall:?}"
    );
    assert!(
        search_wall < Duration::from_secs(15),
        "search took {search_wall:?}"
    );
    assert!(
        frames_wall < Duration::from_secs(30),
        "frame inserts took {frames_wall:?}"
    );

    // Frames belong to exchanges that do not exist here, so GC would collect
    // them; delete the store rather than leaking a 50k-row fixture.
    drop(store);
    let _ = std::fs::remove_dir_all(&dir);
}
