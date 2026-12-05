//! Interception rules: match an exchange and rewrite it before/after the
//! upstream round trip.
//!
//! Rules are intentionally data-driven and live in `~/.htk/rules.json`, so they
//! can be edited by the daemon RPCs or by hand. Every enabled matching rule
//! applies in file order: request header edits accumulate, the last redirect
//! wins, delays sum (capped), and the first mock (HTTP or WebSocket)
//! short-circuits the rest.

use std::{
    fs,
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicUsize, Ordering},
        Arc, Mutex,
    },
    time::{Duration, Instant, SystemTime},
};

use anyhow::{bail, Context, Result};
use regex::Regex;
use serde::{Deserialize, Serialize};

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct HeaderRule {
    #[serde(default)]
    pub name: String,
    #[serde(default)]
    pub value: String,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
pub struct MockResponse {
    #[serde(default = "default_status")]
    pub status: u16,
    #[serde(default)]
    pub headers: Vec<HeaderRule>,
    #[serde(default)]
    pub body: String,
}

fn default_status() -> u16 {
    200
}

fn default_enabled() -> bool {
    true
}

fn default_close_after() -> bool {
    true
}

/// One server-to-client frame sent by a WebSocket mock. Exactly one payload
/// field is expected; `binary_base64` wins when both are present.
#[derive(Clone, Debug, Default, Serialize, Deserialize)]
pub struct MockWsFrame {
    #[serde(default)]
    pub text: Option<String>,
    #[serde(default)]
    pub binary_base64: Option<String>,
}

/// Answer a WebSocket upgrade locally with a scripted server side.
#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct MockWebSocket {
    /// Value for `Sec-WebSocket-Protocol`, echoed on the handshake.
    #[serde(default)]
    pub subprotocol: Option<String>,
    /// Frames sent server-to-client immediately after the handshake.
    #[serde(default)]
    pub frames: Vec<MockWsFrame>,
    /// Send a normal close (1000) after the frames and half-close.
    #[serde(default = "default_close_after")]
    pub close_after: bool,
}

impl Default for MockWebSocket {
    fn default() -> Self {
        Self {
            subprotocol: None,
            frames: Vec::new(),
            close_after: default_close_after(),
        }
    }
}

impl MockWsFrame {
    /// Wire opcode and payload for this frame. Returns `None` when no payload
    /// field is set (rejected during validation).
    pub fn encode(&self) -> Result<Option<(u8, Vec<u8>)>> {
        if let Some(encoded) = &self.binary_base64 {
            return Ok(Some((0x2, decode_base64(encoded)?)));
        }
        Ok(self
            .text
            .as_ref()
            .map(|text| (0x1, text.as_bytes().to_vec())))
    }
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
pub struct Rule {
    #[serde(default)]
    pub id: String,
    #[serde(default)]
    pub name: String,
    #[serde(default = "default_enabled")]
    pub enabled: bool,
    /// Exact host, `*.suffix`, or `*`.
    #[serde(default)]
    pub host: Option<String>,
    /// Rust-regex matched against the host (no scheme, no port).
    #[serde(default)]
    pub host_regex: Option<String>,
    #[serde(default)]
    pub method: Option<String>,
    #[serde(default)]
    pub path_contains: Option<String>,
    /// Rust-regex matched against the origin-form path, including the query.
    #[serde(default)]
    pub path_regex: Option<String>,
    /// Compiled matchers, refreshed by [`Rule::compile_matchers`].
    #[serde(skip)]
    host_regex_matcher: Option<Regex>,
    #[serde(skip)]
    path_regex_matcher: Option<Regex>,
    #[serde(default)]
    pub delay_ms: u64,
    #[serde(default)]
    pub set_request_headers: Vec<HeaderRule>,
    #[serde(default)]
    pub remove_request_headers: Vec<String>,
    /// Absolute `http(s)://` URL to retarget the request to.
    #[serde(default)]
    pub redirect: Option<String>,
    #[serde(default)]
    pub mock: Option<MockResponse>,
    /// Cyclic sequence of mock responses. When non-empty it takes precedence
    /// over `mock`; the next response is returned on each match. An empty
    /// sequence is ignored, so documents written for the single-mock format
    /// keep their behaviour.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub mock_sequence: Vec<MockResponse>,
    /// Position in `mock_sequence`, shared by clones of this rule so requests
    /// handled concurrently still advance one per-rule counter. The counter is
    /// skipped by serde and therefore resets whenever the rule is reparsed
    /// (file reload or [`RuleStore::replace_json`]).
    #[serde(skip)]
    sequence_index: Arc<AtomicUsize>,
    /// Answer a WebSocket upgrade locally instead of contacting the origin.
    /// An HTTP `mock` on the same rule wins when both are set.
    #[serde(default)]
    pub mock_websocket: Option<MockWebSocket>,
    #[serde(default)]
    pub set_response_headers: Vec<HeaderRule>,
    #[serde(default)]
    pub remove_response_headers: Vec<String>,
    /// Replace the request body with UTF-8 text.
    #[serde(default)]
    pub request_body: Option<String>,
    /// Replace the request body with arbitrary bytes, base64-encoded. Takes
    /// precedence over `request_body` within one rule.
    #[serde(default)]
    pub request_body_base64: Option<String>,
    /// Replace the upstream status code (100..=599).
    #[serde(default)]
    pub response_status: Option<u16>,
    /// Replace the upstream body with UTF-8 text.
    #[serde(default)]
    pub response_body: Option<String>,
    /// Replace the upstream body with arbitrary bytes, base64-encoded. Takes
    /// precedence over `response_body`.
    #[serde(default)]
    pub response_body_base64: Option<String>,
    /// Pause the request until a client decides (breakpoint).
    #[serde(default)]
    pub pause_request: bool,
    /// Pause the buffered response until a client decides (breakpoint).
    #[serde(default)]
    pub pause_response: bool,
}

impl Rule {
    /// Compile both regex matchers, returning the first invalid pattern.
    pub fn compile_matchers(&mut self) -> Result<()> {
        self.host_regex_matcher = match &self.host_regex {
            Some(pattern) => Some(
                Regex::new(pattern).with_context(|| format!("invalid host_regex {pattern:?}"))?,
            ),
            None => None,
        };
        self.path_regex_matcher = match &self.path_regex {
            Some(pattern) => Some(
                Regex::new(pattern).with_context(|| format!("invalid path_regex {pattern:?}"))?,
            ),
            None => None,
        };
        Ok(())
    }

    /// True when this rule answers HTTP requests locally, with either a single
    /// mock or a non-empty sequence.
    pub fn has_http_mock(&self) -> bool {
        !self.mock_sequence.is_empty() || self.mock.is_some()
    }

    /// Select the response for the next match.
    ///
    /// A non-empty sequence cycles in order and wins over `mock`; otherwise
    /// the single mock (if any) is returned unchanged. The atomic load is
    /// shared through [`Arc`] so clones of one rule advance one counter.
    pub fn next_mock(&self) -> Option<MockResponse> {
        if self.mock_sequence.is_empty() {
            return self.mock.clone();
        }
        let index = self.sequence_index.fetch_add(1, Ordering::Relaxed) % self.mock_sequence.len();
        self.mock_sequence.get(index).cloned()
    }

    pub fn matches(&self, method: &str, host: &str, path: &str) -> bool {
        self.enabled
            && self
                .host
                .as_deref()
                .is_none_or(|pattern| host_matches(host, pattern))
            && regex_matches(&self.host_regex_matcher, &self.host_regex, host)
            && self
                .method
                .as_deref()
                .is_none_or(|value| value.eq_ignore_ascii_case(method))
            && self
                .path_contains
                .as_deref()
                .is_none_or(|needle| path.contains(needle))
            && regex_matches(&self.path_regex_matcher, &self.path_regex, path)
    }

    /// Apply only the request-side actions in place (headers and redirect).
    pub fn apply_request_actions(
        &self,
        host: &mut String,
        port: &mut u16,
        tls: &mut bool,
        path: &mut String,
        headers: &mut Vec<(String, String)>,
    ) -> Result<()> {
        for header in &self.set_request_headers {
            if valid_header(&header.name, &header.value) {
                set_header(headers, &header.name, &header.value);
            }
        }
        for name in &self.remove_request_headers {
            headers.retain(|(existing, _)| !existing.eq_ignore_ascii_case(name));
        }
        if let Some(redirect) = &self.redirect {
            let (new_tls, new_host, new_port, new_path) = parse_redirect(redirect)?;
            *tls = new_tls;
            *host = new_host;
            *port = new_port;
            *path = new_path;
        }
        Ok(())
    }

    /// Apply request-side actions in place and return a mock if the request
    /// should not reach the origin.
    pub fn apply_request(
        &self,
        host: &mut String,
        port: &mut u16,
        tls: &mut bool,
        path: &mut String,
        headers: &mut Vec<(String, String)>,
    ) -> Result<Option<MockResponse>> {
        self.apply_request_actions(host, port, tls, path, headers)?;
        let mut mock = self.next_mock();
        if let Some(mock) = &mut mock {
            // Response header actions also shape a mock response.
            let mut headers: Vec<(String, String)> = mock
                .headers
                .iter()
                .map(|header| (header.name.clone(), header.value.clone()))
                .collect();
            self.apply_response_headers(&mut headers);
            mock.headers = headers
                .into_iter()
                .map(|(name, value)| HeaderRule { name, value })
                .collect();
        }
        Ok(mock)
    }

    pub fn apply_response_headers(&self, headers: &mut Vec<(String, String)>) {
        for header in &self.set_response_headers {
            if valid_header(&header.name, &header.value) {
                set_header(headers, &header.name, &header.value);
            }
        }
        for name in &self.remove_response_headers {
            headers.retain(|(existing, _)| !existing.eq_ignore_ascii_case(name));
        }
    }

    pub fn delay(&self) -> Duration {
        Duration::from_millis(self.delay_ms)
    }
}

/// Total delay from matching rules is clamped so a typo cannot stall traffic
/// for minutes.
pub const MAX_RULE_DELAY: Duration = Duration::from_secs(10);

/// Cumulative outcome of every enabled rule that matched one request.
#[derive(Clone, Debug, Default)]
pub struct RuleActions {
    /// Summed delay, clamped to [`MAX_RULE_DELAY`].
    pub delay: Duration,
    /// The first matching mock. Later rules do not apply once it is set.
    pub mock: Option<MockResponse>,
    /// Last matching rule that sets a response status.
    pub response_status: Option<u16>,
    /// Last matching rule that replaces the response body, already decoded
    /// (`response_body_base64` wins over `response_body` within one rule).
    pub response_body_bytes: Option<Vec<u8>>,
    /// Last matching rule that replaces the request body, already decoded
    /// (`request_body_base64` wins over `request_body` within one rule).
    pub request_body_bytes: Option<Vec<u8>>,
    /// The first matching WebSocket mock, when the request is an upgrade.
    pub mock_websocket: Option<MockWebSocket>,
    /// An applied rule sets a response `content-type` header explicitly.
    pub response_content_type_override: bool,
    /// Name of the first rule that pauses this request (mocks win over pauses).
    pub pause: Option<String>,
    /// Name of the first rule that pauses this response (mocks win over pauses).
    pub pause_response: Option<String>,
    /// How many leading rules' response actions apply. A mock stops the rest.
    pub applied: usize,
}

impl RuleActions {
    /// True when an upstream response must be rewritten (and therefore
    /// buffered so a too-large body can skip the override).
    pub fn has_response_override(&self) -> bool {
        self.response_status.is_some() || self.response_body_bytes.is_some()
    }
    /// Apply response header set/remove actions from every rule that applied,
    /// in file order.
    pub fn apply_response_headers(&self, rules: &[Rule], headers: &mut Vec<(String, String)>) {
        for rule in rules.iter().take(self.applied) {
            rule.apply_response_headers(headers);
        }
    }
}

/// Apply matching request actions cumulatively, in file order.
///
/// Request header edits and redirects accumulate (the last redirect wins), the
/// delay is summed and clamped, and the first mock short-circuits later rules.
pub fn apply_request_rules(
    rules: &[Rule],
    host: &mut String,
    port: &mut u16,
    tls: &mut bool,
    path: &mut String,
    headers: &mut Vec<(String, String)>,
) -> Result<RuleActions> {
    apply_request_rules_for(rules, false, host, port, tls, path, headers)
}

/// [`apply_request_rules`], aware of whether the request is a WebSocket
/// upgrade. `mock_websocket` only short-circuits upgrade requests; on ordinary
/// HTTP requests the rule behaves as if it had no WebSocket mock.
#[allow(clippy::too_many_arguments)]
pub fn apply_request_rules_for(
    rules: &[Rule],
    websocket: bool,
    host: &mut String,
    port: &mut u16,
    tls: &mut bool,
    path: &mut String,
    headers: &mut Vec<(String, String)>,
) -> Result<RuleActions> {
    let mut actions = RuleActions::default();
    let mut pause_rule: Option<String> = None;
    let mut pause_response_rule: Option<String> = None;
    for (index, rule) in rules.iter().enumerate() {
        actions.delay = (actions.delay + rule.delay()).min(MAX_RULE_DELAY);
        rule.apply_request_actions(host, port, tls, path, headers)?;
        if rule.pause_request && pause_rule.is_none() {
            pause_rule = Some(rule.name.clone());
        }
        if rule.pause_response && pause_response_rule.is_none() {
            pause_response_rule = Some(rule.name.clone());
        }
        if rule.response_status.is_some() {
            actions.response_status = rule.response_status;
        }
        if let Some(encoded) = &rule.response_body_base64 {
            actions.response_body_bytes = Some(decode_base64(encoded)?);
        } else if let Some(text) = &rule.response_body {
            actions.response_body_bytes = Some(text.as_bytes().to_vec());
        }
        if let Some(encoded) = &rule.request_body_base64 {
            actions.request_body_bytes = Some(decode_base64(encoded)?);
        } else if let Some(text) = &rule.request_body {
            actions.request_body_bytes = Some(text.as_bytes().to_vec());
        }
        if rule
            .set_response_headers
            .iter()
            .any(|header| header.name.eq_ignore_ascii_case("content-type"))
        {
            actions.response_content_type_override = true;
        }
        if let Some(mock) = rule.next_mock() {
            let mut response_headers: Vec<(String, String)> = mock
                .headers
                .iter()
                .map(|header| (header.name.clone(), header.value.clone()))
                .collect();
            for prior in &rules[..=index] {
                prior.apply_response_headers(&mut response_headers);
            }
            actions.mock = Some(MockResponse {
                status: mock.status,
                headers: response_headers
                    .into_iter()
                    .map(|(name, value)| HeaderRule { name, value })
                    .collect(),
                body: mock.body,
            });
            actions.applied = index + 1;
            return Ok(actions);
        }
        // An HTTP mock on the same rule won above; a WebSocket mock answers
        // only upgrade requests.
        if websocket {
            if let Some(mock) = &rule.mock_websocket {
                actions.mock_websocket = Some(mock.clone());
                actions.applied = index + 1;
                return Ok(actions);
            }
        }
    }
    actions.pause = pause_rule;
    actions.pause_response = pause_response_rule;
    actions.applied = rules.len();
    Ok(actions)
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
pub struct RuleSet {
    #[serde(default)]
    pub rules: Vec<Rule>,
}

/// Rules persisted on disk and reloaded when the file changes.
pub struct RuleStore {
    path: PathBuf,
    state: Mutex<State>,
}

struct State {
    rules: Vec<Rule>,
    modified: Option<SystemTime>,
    checked: Instant,
}

/// How often the rule file's metadata is polled for manual edits.
const RELOAD_INTERVAL: Duration = Duration::from_millis(500);

impl RuleStore {
    pub fn open(path: &Path) -> Result<Self> {
        if let Some(parent) = path.parent() {
            fs::create_dir_all(parent)
                .with_context(|| format!("create rules dir {}", parent.display()))?;
        }
        if !path.exists() {
            fs::write(path, "{\n  \"rules\": []\n}\n")
                .with_context(|| format!("create rules file {}", path.display()))?;
        }
        let state = load_state(path).unwrap_or_else(|error| {
            tracing::warn!(%error, path = %path.display(), "rules file unreadable; starting empty");
            State {
                rules: Vec::new(),
                modified: None,
                checked: Instant::now(),
            }
        });
        Ok(Self {
            path: path.to_path_buf(),
            state: Mutex::new(state),
        })
    }

    /// Rules for this request, after reloading the file if it changed.
    pub fn matching_rules(&self, method: &str, host: &str, path: &str) -> Vec<Rule> {
        let mut state = self.state.lock().expect("rules mutex");
        refresh(&self.path, &mut state);
        state
            .rules
            .iter()
            .filter(|rule| rule.matches(method, host, path))
            .cloned()
            .collect()
    }

    /// The first matching rule; kept for callers that only need one.
    pub fn match_request(&self, method: &str, host: &str, path: &str) -> Option<Rule> {
        self.matching_rules(method, host, path).into_iter().next()
    }

    pub fn snapshot(&self) -> Vec<Rule> {
        let mut state = self.state.lock().expect("rules mutex");
        refresh(&self.path, &mut state);
        state.rules.clone()
    }

    pub fn document(&self) -> String {
        let rules = self.snapshot();
        serde_json::to_string_pretty(&RuleSet { rules }).unwrap_or_else(|_| "{\"rules\":[]}".into())
    }

    /// Validate and persist a new rule set, returning the canonical document.
    pub fn replace_json(&self, json: &str) -> Result<String> {
        let mut set: RuleSet = serde_json::from_str(json).context("parse rules JSON")?;
        normalize_and_validate(&mut set.rules)?;
        let document = serde_json::to_string_pretty(&set)?;
        let temporary = self.path.with_extension("json.tmp");
        fs::write(&temporary, format!("{document}\n"))
            .with_context(|| format!("write rules {}", temporary.display()))?;
        fs::rename(&temporary, &self.path)
            .with_context(|| format!("replace rules {}", self.path.display()))?;

        let mut state = self.state.lock().expect("rules mutex");
        state.rules = set.rules;
        state.modified = fs::metadata(&self.path)
            .ok()
            .and_then(|meta| meta.modified().ok());
        state.checked = Instant::now();
        Ok(document)
    }
}

fn load_state(path: &Path) -> Result<State> {
    let text = fs::read_to_string(path).with_context(|| format!("read {}", path.display()))?;
    let mut set: RuleSet = serde_json::from_str(&text).context("parse rules file")?;
    normalize_and_validate(&mut set.rules)?;
    Ok(State {
        rules: set.rules,
        modified: fs::metadata(path)
            .ok()
            .and_then(|meta| meta.modified().ok()),
        checked: Instant::now(),
    })
}

fn refresh(path: &Path, state: &mut State) {
    if state.checked.elapsed() < RELOAD_INTERVAL {
        return;
    }
    state.checked = Instant::now();
    let Ok(metadata) = fs::metadata(path) else {
        return;
    };
    let modified = metadata.modified().ok();
    if modified == state.modified {
        return;
    }
    let Ok(text) = fs::read_to_string(path) else {
        return;
    };
    match serde_json::from_str::<RuleSet>(&text) {
        Ok(set) => {
            // Reload is resilient: a single invalid rule (bad regex, base64,
            // redirect) is warned about and skipped instead of discarding the
            // whole file the user just edited.
            let mut accepted = Vec::with_capacity(set.rules.len());
            for mut rule in set.rules {
                match normalize_and_validate(std::slice::from_mut(&mut rule)) {
                    Ok(()) => accepted.push(rule),
                    Err(error) => {
                        tracing::warn!(%error, name = %rule.name, "skipping invalid rule")
                    }
                }
            }
            state.rules = accepted;
            state.modified = modified;
        }
        Err(error) => tracing::warn!(%error, "ignoring unparsable rules file"),
    }
}

fn validate_mock_response(mock: &MockResponse) -> Result<()> {
    if !(100..=599).contains(&mock.status) {
        bail!("mock status {} is outside 100..=599", mock.status);
    }
    for header in &mock.headers {
        if !valid_header(&header.name, &header.value) {
            bail!("invalid mock header {:?}", header.name);
        }
    }
    Ok(())
}

fn normalize_and_validate(rules: &mut [Rule]) -> Result<()> {
    let mut counter = 0usize;
    for rule in rules.iter_mut() {
        if rule.id.is_empty() {
            counter += 1;
            rule.id = format!("rule_{}_{}", chrono::Utc::now().timestamp_millis(), counter);
        }
        if rule.name.trim().is_empty() {
            rule.name = "Untitled rule".to_string();
        }
        rule.compile_matchers()?;
        if let Some(mock) = &rule.mock {
            validate_mock_response(mock)?;
        }
        for (index, mock) in rule.mock_sequence.iter().enumerate() {
            validate_mock_response(mock)
                .with_context(|| format!("mock_sequence response {}", index + 1))?;
        }
        if let Some(mock) = &rule.mock_websocket {
            if let Some(subprotocol) = &mock.subprotocol {
                if subprotocol.contains(['\r', '\n']) {
                    bail!("invalid mock_websocket subprotocol {subprotocol:?}");
                }
            }
            for frame in &mock.frames {
                if frame.text.is_none() && frame.binary_base64.is_none() {
                    bail!("mock_websocket frame needs `text` or `binary_base64`");
                }
                if let Some(encoded) = &frame.binary_base64 {
                    decode_base64(encoded)
                        .context("mock_websocket binary_base64 is not valid base64")?;
                }
            }
        }
        if let Some(redirect) = &rule.redirect {
            parse_redirect(redirect)?;
        }
        if let Some(status) = rule.response_status {
            if !(100..=599).contains(&status) {
                bail!("response status {status} is outside 100..=599");
            }
        }
        if let Some(encoded) = &rule.response_body_base64 {
            decode_base64(encoded).context("response_body_base64 is not valid base64")?;
        }
        if let Some(encoded) = &rule.request_body_base64 {
            decode_base64(encoded).context("request_body_base64 is not valid base64")?;
        }
        for header in rule
            .set_request_headers
            .iter()
            .chain(rule.set_response_headers.iter())
        {
            if !valid_header(&header.name, &header.value) {
                bail!("invalid header {:?}", header.name);
            }
        }
        for name in rule
            .remove_request_headers
            .iter()
            .chain(rule.remove_response_headers.iter())
        {
            if name.trim().is_empty() || name.contains(['\r', '\n', ':']) {
                bail!("invalid header name {name:?}");
            }
        }
    }
    Ok(())
}

fn valid_header(name: &str, value: &str) -> bool {
    !name.trim().is_empty() && !name.contains(['\r', '\n', ':']) && !value.contains(['\r', '\n'])
}

/// Decode `response_body_base64`, tolerating wrapped lines. Standard and
/// unpadded standard alphabets are accepted; URL-safe input is not.
fn decode_base64(value: &str) -> Result<Vec<u8>> {
    use base64::Engine as _;
    let compact: String = value
        .chars()
        .filter(|character| !character.is_ascii_whitespace())
        .collect();
    base64::engine::general_purpose::STANDARD
        .decode(&compact)
        .or_else(|_| base64::engine::general_purpose::STANDARD_NO_PAD.decode(&compact))
        .map_err(|error| anyhow::anyhow!("invalid base64: {error}"))
}

fn set_header(headers: &mut Vec<(String, String)>, name: &str, value: &str) {
    headers.retain(|(existing, _)| !existing.eq_ignore_ascii_case(name));
    headers.push((name.to_string(), value.to_string()));
}

/// Apply a rule's request-body replacement: swap the bytes, drop the framing
/// headers that described the old body, and forget trailers that no longer
/// belong to it. The caller re-frames the body for its upstream.
pub fn apply_request_body_rewrite(
    headers: &mut Vec<(String, String)>,
    body: &mut Vec<u8>,
    trailers: &mut Vec<(String, String)>,
    replacement: &[u8],
) {
    *body = replacement.to_vec();
    trailers.clear();
    headers.retain(|(name, _)| {
        let lower = name.to_ascii_lowercase();
        !matches!(
            lower.as_str(),
            "content-length" | "transfer-encoding" | "content-encoding" | "trailer"
        )
    });
    if !body.is_empty() {
        headers.push(("content-length".to_string(), body.len().to_string()));
    }
}

fn regex_matches(cached: &Option<Regex>, pattern: &Option<String>, value: &str) -> bool {
    match pattern {
        None => true,
        Some(pattern) => match cached {
            Some(regex) => regex.is_match(value),
            // Rules built in memory (not through the store) have no cached
            // matcher; compile on demand and fail closed when invalid.
            None => Regex::new(pattern).is_ok_and(|regex| regex.is_match(value)),
        },
    }
}

fn host_matches(host: &str, pattern: &str) -> bool {
    let host = host.to_ascii_lowercase();
    let pattern = pattern.to_ascii_lowercase();
    if pattern == "*" {
        return true;
    }
    if let Some(suffix) = pattern.strip_prefix("*.") {
        return host == suffix || host.ends_with(&format!(".{suffix}"));
    }
    host == pattern
}

/// Split an absolute `http(s)://host[:port]/path` redirect URL.
fn parse_redirect(url: &str) -> Result<(bool, String, u16, String)> {
    let (tls, rest) = if let Some(rest) = url.strip_prefix("http://") {
        (false, rest)
    } else if let Some(rest) = url.strip_prefix("https://") {
        (true, rest)
    } else {
        bail!("redirect must be an absolute http(s) URL, got {url:?}");
    };
    let (authority, path) = match rest.find(['/', '?']) {
        Some(index) => (&rest[..index], &rest[index..]),
        None => (rest, "/"),
    };
    if authority.is_empty() {
        bail!("redirect URL has no host: {url:?}");
    }
    let (host, port) = match authority.rsplit_once(':') {
        Some((host, port)) if port.parse::<u16>().is_ok() => {
            (host.trim_matches(['[', ']']).to_string(), port.parse()?)
        }
        _ => (
            authority.trim_matches(['[', ']']).to_string(),
            if tls { 443 } else { 80 },
        ),
    };
    Ok((tls, host, port, path.to_string()))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_path(name: &str) -> PathBuf {
        std::env::temp_dir().join(format!(
            "htk-rules-{}-{name}-{}.json",
            std::process::id(),
            chrono::Utc::now().timestamp_nanos_opt().unwrap_or(0)
        ))
    }

    fn header(name: &str, value: &str) -> HeaderRule {
        HeaderRule {
            name: name.to_string(),
            value: value.to_string(),
        }
    }

    #[test]
    fn matches_host_wildcards_method_and_path() {
        let rule = Rule {
            host: Some("*.example.com".to_string()),
            method: Some("get".to_string()),
            path_contains: Some("/items".to_string()),
            enabled: true,
            ..Default::default()
        };
        assert!(rule.matches("GET", "api.example.com", "/items?q=1"));
        assert!(rule.matches("get", "example.com", "/items"));
        assert!(!rule.matches("POST", "api.example.com", "/items"));
        assert!(!rule.matches("GET", "api.example.com", "/other"));
        assert!(!rule.matches("GET", "example.org", "/items"));
        assert!(!Rule {
            enabled: false,
            ..rule
        }
        .matches("GET", "api.example.com", "/items"));
    }

    #[test]
    fn applies_headers_redirect_and_mock() {
        let rule = Rule {
            set_request_headers: vec![header("X-Debug", "1"), header("accept", "*/*")],
            remove_request_headers: vec!["cookie".to_string()],
            redirect: Some("https://other.test:8443/new?x=1".to_string()),
            mock: Some(MockResponse {
                status: 418,
                headers: vec![],
                body: "teapot".to_string(),
            }),
            ..Default::default()
        };
        let mut headers = vec![
            ("Accept".to_string(), "text/html".to_string()),
            ("Cookie".to_string(), "a=b".to_string()),
        ];
        let (mut host, mut port, mut tls, mut path) =
            ("api.example.com".to_string(), 443, true, "/old".to_string());
        let mock = rule
            .apply_request(&mut host, &mut port, &mut tls, &mut path, &mut headers)
            .expect("apply");
        assert_eq!(host, "other.test");
        assert_eq!(port, 8443);
        assert_eq!(path, "/new?x=1");
        assert_eq!(mock.expect("mock").status, 418);
        assert_eq!(
            headers,
            [
                ("X-Debug".to_string(), "1".to_string()),
                ("accept".to_string(), "*/*".to_string())
            ]
        );
    }

    #[test]
    fn response_actions_shape_a_mock() {
        let rule = Rule {
            mock: Some(MockResponse {
                status: 200,
                headers: vec![header("content-type", "text/plain")],
                body: "ok".to_string(),
            }),
            set_response_headers: vec![header("x-rule", "1")],
            remove_response_headers: vec!["content-type".to_string()],
            ..Default::default()
        };
        let mut headers = Vec::new();
        let mock = rule
            .apply_request(
                &mut "host".to_string(),
                &mut 80,
                &mut false,
                &mut "/".to_string(),
                &mut headers,
            )
            .expect("apply")
            .expect("mock");
        assert_eq!(
            mock.headers,
            [HeaderRule {
                name: "x-rule".to_string(),
                value: "1".to_string()
            }]
        );
    }

    #[test]
    fn cumulative_rules_apply_in_file_order() {
        let rules = vec![
            Rule {
                name: "first".into(),
                set_request_headers: vec![header("x-order", "1")],
                remove_request_headers: vec!["x-drop".into()],
                delay_ms: 6000,
                ..Default::default()
            },
            Rule {
                name: "second".into(),
                set_request_headers: vec![header("x-order", "2")],
                redirect: Some("http://first.test/a".into()),
                set_response_headers: vec![header("x-rule", "second")],
                delay_ms: 6000,
                ..Default::default()
            },
            Rule {
                name: "third".into(),
                redirect: Some("http://second.test/b?q=1".into()),
                set_response_headers: vec![header("x-rule", "third")],
                remove_response_headers: vec!["x-old".into()],
                ..Default::default()
            },
        ];

        let mut headers = vec![
            ("x-drop".to_string(), "1".to_string()),
            ("x-old".to_string(), "1".to_string()),
        ];
        let (mut host, mut port, mut tls, mut path) =
            ("api.test".to_string(), 80, false, "/old".to_string());
        let actions = apply_request_rules(
            &rules,
            &mut host,
            &mut port,
            &mut tls,
            &mut path,
            &mut headers,
        )
        .expect("apply");

        // Last redirect wins; delays sum and clamp at 10 s.
        assert_eq!(host, "second.test");
        assert_eq!(path, "/b?q=1");
        assert_eq!(actions.delay, MAX_RULE_DELAY);
        // Later header sets override earlier ones.
        assert_eq!(
            headers,
            [
                ("x-old".to_string(), "1".to_string()),
                ("x-order".to_string(), "2".to_string())
            ]
        );

        let mut response_headers = vec![("x-old".to_string(), "1".to_string())];
        actions.apply_response_headers(&rules, &mut response_headers);
        assert_eq!(
            response_headers,
            [("x-rule".to_string(), "third".to_string())]
        );
    }

    #[test]
    fn first_mock_short_circuits_later_rules() {
        let rules = vec![
            Rule {
                name: "before".into(),
                set_request_headers: vec![header("x-before", "1")],
                set_response_headers: vec![header("x-response", "before")],
                ..Default::default()
            },
            Rule {
                name: "mock".into(),
                set_request_headers: vec![header("x-mock-request", "1")],
                mock: Some(MockResponse {
                    status: 201,
                    headers: vec![header("x-mock", "1")],
                    body: "mocked".into(),
                }),
                set_response_headers: vec![header("x-response", "mock")],
                ..Default::default()
            },
            Rule {
                name: "after".into(),
                set_request_headers: vec![header("x-after", "1")],
                set_response_headers: vec![header("x-after-response", "1")],
                ..Default::default()
            },
        ];

        let mut headers = Vec::new();
        let actions = apply_request_rules(
            &rules,
            &mut "host".to_string(),
            &mut 80,
            &mut false,
            &mut "/".to_string(),
            &mut headers,
        )
        .expect("apply");

        assert_eq!(actions.applied, 2, "rules after the mock do not apply");
        assert_eq!(
            headers,
            [
                ("x-before".to_string(), "1".to_string()),
                ("x-mock-request".to_string(), "1".to_string())
            ]
        );
        let mock = actions.mock.expect("mock");
        assert_eq!(mock.status, 201);
        assert_eq!(
            mock.headers,
            [
                HeaderRule {
                    name: "x-mock".into(),
                    value: "1".into()
                },
                HeaderRule {
                    name: "x-response".into(),
                    value: "mock".into()
                }
            ]
        );
    }

    #[test]
    fn mock_sequence_cycles_in_order_and_wins_over_single_mock() {
        let rule = Rule {
            name: "sequence".into(),
            mock: Some(MockResponse {
                status: 500,
                body: "fallback".into(),
                headers: vec![],
            }),
            mock_sequence: vec![
                MockResponse {
                    status: 201,
                    headers: vec![header("x-step", "1")],
                    body: "one".into(),
                },
                MockResponse {
                    status: 202,
                    headers: vec![header("x-step", "2")],
                    body: "two".into(),
                },
                MockResponse {
                    status: 203,
                    headers: vec![header("x-step", "3")],
                    body: "three".into(),
                },
            ],
            ..Default::default()
        };

        let first = apply_request_rules(
            std::slice::from_ref(&rule),
            &mut "host".to_string(),
            &mut 80,
            &mut false,
            &mut "/".to_string(),
            &mut Vec::new(),
        )
        .expect("apply")
        .mock
        .expect("mock");
        assert_eq!(first.status, 201);
        assert_eq!(first.body, "one");
        assert_eq!(first.headers, [header("x-step", "1")]);

        let second = apply_request_rules(
            std::slice::from_ref(&rule),
            &mut "host".to_string(),
            &mut 80,
            &mut false,
            &mut "/".to_string(),
            &mut Vec::new(),
        )
        .expect("apply")
        .mock
        .expect("mock");
        assert_eq!(second.status, 202);

        // The sequence cycles: response 3 is followed by response 1, not the
        // single `mock` fallback.
        for _ in 0..4 {
            let _ = apply_request_rules(
                std::slice::from_ref(&rule),
                &mut "host".to_string(),
                &mut 80,
                &mut false,
                &mut "/".to_string(),
                &mut Vec::new(),
            )
            .expect("apply");
        }
        let after_wrap = apply_request_rules(
            std::slice::from_ref(&rule),
            &mut "host".to_string(),
            &mut 80,
            &mut false,
            &mut "/".to_string(),
            &mut Vec::new(),
        )
        .expect("apply")
        .mock
        .expect("mock");
        assert_eq!(
            after_wrap.status, 201,
            "seventh call into a 3-response cycle"
        );
        assert_ne!(after_wrap.status, 500);
    }

    #[test]
    fn single_mock_falls_back_when_sequence_is_empty() {
        let rule = Rule {
            mock: Some(MockResponse {
                status: 418,
                headers: vec![header("x-teapot", "1")],
                body: "teapot".into(),
            }),
            mock_sequence: Vec::new(),
            ..Default::default()
        };
        for _ in 0..3 {
            let mock = apply_request_rules(
                std::slice::from_ref(&rule),
                &mut "host".to_string(),
                &mut 80,
                &mut false,
                &mut "/".to_string(),
                &mut Vec::new(),
            )
            .expect("apply")
            .mock
            .expect("mock");
            assert_eq!(mock.status, 418);
            assert_eq!(mock.body, "teapot");
            assert_eq!(mock.headers, [header("x-teapot", "1")]);
        }

        let no_mock = Rule::default();
        assert!(!no_mock.has_http_mock());
        assert!(apply_request_rules(
            std::slice::from_ref(&no_mock),
            &mut "host".to_string(),
            &mut 80,
            &mut false,
            &mut "/".to_string(),
            &mut Vec::new(),
        )
        .expect("apply")
        .mock
        .is_none());
    }

    #[test]
    fn sequence_responses_get_response_header_actions_and_stop_pauses() {
        let rules = vec![
            Rule {
                name: "pause first".into(),
                pause_request: true,
                pause_response: true,
                ..Default::default()
            },
            Rule {
                name: "sequence".into(),
                mock_sequence: vec![
                    MockResponse {
                        status: 200,
                        headers: vec![header("content-type", "text/plain")],
                        body: "one".into(),
                    },
                    MockResponse {
                        status: 201,
                        headers: vec![header("content-type", "text/plain")],
                        body: "two".into(),
                    },
                ],
                set_response_headers: vec![header("x-rule", "yes")],
                remove_response_headers: vec!["content-type".into()],
                ..Default::default()
            },
        ];
        let actions = apply_request_rules(
            &rules,
            &mut "host".to_string(),
            &mut 80,
            &mut false,
            &mut "/".to_string(),
            &mut Vec::new(),
        )
        .expect("apply");
        assert!(actions.pause.is_none());
        assert!(actions.pause_response.is_none());
        assert_eq!(actions.applied, 2);
        let mock = actions.mock.expect("mock");
        assert_eq!(mock.status, 200);
        assert_eq!(
            mock.headers,
            [header("x-rule", "yes")],
            "sequence response headers are shaped like a single mock"
        );
    }

    #[test]
    fn mock_sequence_rejects_invalid_responses_and_allows_empty() {
        let path = temp_path("sequence-invalid");
        let store = RuleStore::open(&path).expect("open");
        assert!(store
            .replace_json(r#"{"rules":[{"mock_sequence":[{"status":42}]}]}"#)
            .is_err());
        assert!(store
            .replace_json(
                r#"{"rules":[{"mock_sequence":[{"status":200,"headers":[{"name":"bad:name","value":"1"}]}]}]}"#
            )
            .is_err());
        assert!(
            store
                .replace_json(r#"{"rules":[{"mock_sequence":[]}]}"#)
                .is_ok(),
            "an empty sequence is ignored rather than rejected"
        );
        assert!(store
            .replace_json(r#"{"rules":[{"mock_sequence":[{"status":200}]}]}"#)
            .is_ok());
        let _ = fs::remove_file(path);
    }

    #[test]
    fn replacing_or_reloading_rules_resets_sequence_state() {
        let path = temp_path("sequence-reset");
        let store = RuleStore::open(&path).expect("open");
        let json = r#"{"rules":[{
            "name":"sequence",
            "host":"api.test",
            "mock_sequence":[{"status":201,"body":"one"},{"status":202,"body":"two"}]
        }]}"#;
        store.replace_json(json).expect("save");

        let next_status = || {
            let rules = store.matching_rules("GET", "api.test", "/x");
            apply_request_rules(
                &rules,
                &mut "api.test".to_string(),
                &mut 80,
                &mut false,
                &mut "/x".to_string(),
                &mut Vec::new(),
            )
            .expect("apply")
            .mock
            .expect("mock")
            .status
        };
        assert_eq!(next_status(), 201);
        assert_eq!(next_status(), 202);
        assert_eq!(next_status(), 201);

        // Saving the same document replaces every Rule (and its counter).
        store.replace_json(json).expect("replace");
        assert_eq!(next_status(), 201);
        assert_eq!(next_status(), 202);

        // A manual file edit is reloaded and also starts at the first response.
        std::thread::sleep(RELOAD_INTERVAL + Duration::from_millis(20));
        fs::write(&path, json).expect("write");
        assert_eq!(next_status(), 201);
        let _ = fs::remove_file(path);
    }

    #[test]
    fn concurrent_matches_advance_one_shared_sequence_counter() {
        let rules = Arc::new(vec![Rule {
            name: "sequence".into(),
            mock_sequence: vec![
                MockResponse {
                    status: 201,
                    ..Default::default()
                },
                MockResponse {
                    status: 202,
                    ..Default::default()
                },
                MockResponse {
                    status: 203,
                    ..Default::default()
                },
            ],
            ..Default::default()
        }]);
        let mut handles = Vec::new();
        for _ in 0..12 {
            let rules = Arc::clone(&rules);
            handles.push(std::thread::spawn(move || {
                apply_request_rules(
                    rules.as_slice(),
                    &mut "host".to_string(),
                    &mut 80,
                    &mut false,
                    &mut "/".to_string(),
                    &mut Vec::new(),
                )
                .expect("apply")
                .mock
                .expect("mock")
                .status
            }));
        }
        let mut statuses: Vec<u16> = handles
            .into_iter()
            .map(|handle| handle.join().expect("thread"))
            .collect();
        statuses.sort_unstable();
        assert_eq!(
            statuses,
            [201, 201, 201, 201, 202, 202, 202, 202, 203, 203, 203, 203],
            "every concurrent match takes one distinct slot"
        );
    }

    #[test]
    fn separate_rule_sets_have_independent_sequence_state() {
        let make_rule = || Rule {
            name: "sequence".into(),
            mock_sequence: vec![
                MockResponse {
                    status: 201,
                    ..Default::default()
                },
                MockResponse {
                    status: 202,
                    ..Default::default()
                },
            ],
            ..Default::default()
        };
        let first_set = vec![make_rule()];
        let second_set = vec![make_rule()];

        let next = |rules: &[Rule]| {
            apply_request_rules(
                rules,
                &mut "host".to_string(),
                &mut 80,
                &mut false,
                &mut "/".to_string(),
                &mut Vec::new(),
            )
            .expect("apply")
            .mock
            .expect("mock")
            .status
        };

        assert_eq!(next(&first_set), 201);
        assert_eq!(next(&second_set), 201, "rule sets do not share a counter");
        assert_eq!(next(&first_set), 202);
        assert_eq!(next(&second_set), 202);
    }

    #[test]
    fn pause_is_reported_unless_a_mock_wins() {
        let rules = vec![
            Rule {
                name: "pause".into(),
                pause_request: true,
                ..Default::default()
            },
            Rule {
                name: "second pause".into(),
                pause_request: true,
                ..Default::default()
            },
        ];
        let actions = apply_request_rules(
            &rules,
            &mut "host".to_string(),
            &mut 80,
            &mut false,
            &mut "/".to_string(),
            &mut Vec::new(),
        )
        .expect("apply");
        assert_eq!(actions.pause.as_deref(), Some("pause"));

        let with_mock = vec![
            Rule {
                name: "pause".into(),
                pause_request: true,
                ..Default::default()
            },
            Rule {
                name: "mock".into(),
                mock: Some(MockResponse {
                    status: 200,
                    ..Default::default()
                }),
                ..Default::default()
            },
        ];
        let actions = apply_request_rules(
            &with_mock,
            &mut "host".to_string(),
            &mut 80,
            &mut false,
            &mut "/".to_string(),
            &mut Vec::new(),
        )
        .expect("apply");
        assert!(actions.pause.is_none(), "a mock answers before any pause");
    }

    #[test]
    fn last_response_override_wins() {
        let rules = vec![
            Rule {
                response_status: Some(201),
                response_body: Some("first".into()),
                ..Default::default()
            },
            Rule {
                response_status: Some(202),
                ..Default::default()
            },
            Rule {
                response_body: Some("last".into()),
                ..Default::default()
            },
        ];
        let actions = apply_request_rules(
            &rules,
            &mut "host".to_string(),
            &mut 80,
            &mut false,
            &mut "/".to_string(),
            &mut Vec::new(),
        )
        .expect("apply");
        assert_eq!(actions.response_status, Some(202));
        assert_eq!(actions.response_body_bytes.as_deref(), Some(&b"last"[..]));
        assert!(actions.has_response_override());
    }

    #[test]
    fn base64_body_wins_over_text_and_marks_content_type() {
        let rules = vec![
            Rule {
                response_body: Some("text".into()),
                ..Default::default()
            },
            Rule {
                response_body: Some("ignored".into()),
                response_body_base64: Some("AAEC/w==".into()),
                set_response_headers: vec![header("Content-Type", "image/png")],
                ..Default::default()
            },
        ];
        let actions = apply_request_rules(
            &rules,
            &mut "host".to_string(),
            &mut 80,
            &mut false,
            &mut "/".to_string(),
            &mut Vec::new(),
        )
        .expect("apply");
        assert_eq!(
            actions.response_body_bytes.as_deref(),
            Some(&[0, 1, 2, 255][..])
        );
        assert!(actions.response_content_type_override);
    }

    #[test]
    fn response_pause_is_reported_unless_a_mock_wins() {
        let rules = vec![
            Rule {
                name: "pause".into(),
                pause_response: true,
                ..Default::default()
            },
            Rule {
                name: "second pause".into(),
                pause_response: true,
                ..Default::default()
            },
        ];
        let actions = apply_request_rules(
            &rules,
            &mut "host".to_string(),
            &mut 80,
            &mut false,
            &mut "/".to_string(),
            &mut Vec::new(),
        )
        .expect("apply");
        assert_eq!(actions.pause_response.as_deref(), Some("pause"));

        let with_mock = vec![
            Rule {
                name: "pause".into(),
                pause_response: true,
                ..Default::default()
            },
            Rule {
                name: "mock".into(),
                mock: Some(MockResponse {
                    status: 200,
                    ..Default::default()
                }),
                ..Default::default()
            },
        ];
        let actions = apply_request_rules(
            &with_mock,
            &mut "host".to_string(),
            &mut 80,
            &mut false,
            &mut "/".to_string(),
            &mut Vec::new(),
        )
        .expect("apply");
        assert!(
            actions.pause_response.is_none(),
            "a mock answers before any pause"
        );
    }

    #[test]
    fn store_matching_rules_returns_enabled_matches_in_order() {
        let path = temp_path("matches");
        let store = RuleStore::open(&path).expect("open");
        store
            .replace_json(
                r#"{"rules":[
                    {"name":"one","host":"*.test","set_request_headers":[{"name":"x-order","value":"1"}]},
                    {"name":"off","host":"*.test","enabled":false},
                    {"name":"two","host":"api.test","set_request_headers":[{"name":"x-order","value":"2"}]},
                    {"name":"other","host":"other.test"}
                ]}"#,
            )
            .expect("save");
        let matched = store.matching_rules("GET", "api.test", "/x");
        assert_eq!(
            matched
                .iter()
                .map(|rule| rule.name.as_str())
                .collect::<Vec<_>>(),
            ["one", "two"]
        );
        let _ = fs::remove_file(path);
    }

    #[test]
    fn store_round_trips_and_hot_reloads() {
        let path = temp_path("store");
        let store = RuleStore::open(&path).expect("open");
        assert!(store.snapshot().is_empty());

        let json =
            r#"{"rules":[{"name":"block","host":"ads.test","mock":{"status":403,"body":"no"}}]}"#;
        let document = store.replace_json(json).expect("save");
        assert!(document.contains("\"id\""));
        let loaded = store.snapshot();
        assert_eq!(loaded.len(), 1);
        assert_eq!(loaded[0].name, "block");

        // Manual edits are picked up after the reload interval.
        std::thread::sleep(RELOAD_INTERVAL + Duration::from_millis(20));
        fs::write(&path, r#"{"rules":[]}"#).expect("write");
        assert!(store.snapshot().is_empty());
        let _ = fs::remove_file(path);
    }

    #[test]
    fn reload_skips_invalid_rules_and_keeps_valid_ones() {
        let path = temp_path("reload-invalid");
        let store = RuleStore::open(&path).expect("open");
        store
            .replace_json(r#"{"rules":[{"name":"good","host":"good.test"}]}"#)
            .expect("save");

        std::thread::sleep(RELOAD_INTERVAL + Duration::from_millis(20));
        fs::write(
            &path,
            r#"{"rules":[
                {"name":"good","host":"good.test"},
                {"name":"bad","host_regex":"("},
                {"name":"also-good","path_regex":"^/ok$"}
            ]}"#,
        )
        .expect("write");
        let rules = store.snapshot();
        assert_eq!(
            rules
                .iter()
                .map(|rule| rule.name.as_str())
                .collect::<Vec<_>>(),
            ["good", "also-good"],
            "invalid regex must be skipped on reload, not drop the file"
        );
        let _ = fs::remove_file(path);
    }

    #[test]
    fn rejects_invalid_mocks_and_redirects() {
        let path = temp_path("invalid");
        let store = RuleStore::open(&path).expect("open");
        assert!(store
            .replace_json(r#"{"rules":[{"mock":{"status":42}}]}"#)
            .is_err());
        assert!(store
            .replace_json(r#"{"rules":[{"redirect":"ftp://x"}]}"#)
            .is_err());
        assert!(store
            .replace_json(r#"{"rules":[{"response_status":99}]}"#)
            .is_err());
        assert!(store
            .replace_json(r#"{"rules":[{"response_status":600}]}"#)
            .is_err());
        assert!(store
            .replace_json(r#"{"rules":[{"response_body_base64":"not base64!"}]}"#)
            .is_err());
        assert!(store
            .replace_json(r#"{"rules":[{"response_body_base64":"AAEC"}]}"#)
            .is_ok());
        let _ = fs::remove_file(path);
    }

    #[test]
    fn regex_criteria_are_additive() {
        let rule = Rule {
            host_regex: Some(r"^api\d+\.test$".to_string()),
            path_regex: Some(r"^/items/\d+\?q=1$".to_string()),
            method: Some("GET".to_string()),
            enabled: true,
            ..Default::default()
        };
        assert!(rule.matches("GET", "api12.test", "/items/42?q=1"));
        assert!(!rule.matches("GET", "api.test", "/items/42?q=1"));
        assert!(!rule.matches("GET", "api12.test", "/items/x?q=1"));
        assert!(!rule.matches("POST", "api12.test", "/items/42?q=1"));

        // Combined with the existing exact/wildcard and substring criteria.
        let combined = Rule {
            host: Some("*.test".to_string()),
            host_regex: Some("^api".to_string()),
            path_contains: Some("/items".to_string()),
            path_regex: Some(r"\?q=\d$".to_string()),
            enabled: true,
            ..Default::default()
        };
        assert!(combined.matches("GET", "api.example.test", "/items?q=2"));
        assert!(!combined.matches("GET", "www.example.test", "/items?q=2"));
        assert!(!combined.matches("GET", "api.example.test", "/other?q=2"));
        assert!(!combined.matches("GET", "api.example.test", "/items?page=2"));
    }

    #[test]
    fn store_rejects_invalid_regexes() {
        let path = temp_path("regex-invalid");
        let store = RuleStore::open(&path).expect("open");
        assert!(store
            .replace_json(r#"{"rules":[{"host_regex":"("}]}"#)
            .is_err());
        assert!(store
            .replace_json(r#"{"rules":[{"path_regex":"[a-"}]}"#)
            .is_err());
        assert!(store
            .replace_json(r#"{"rules":[{"host_regex":"^api\\.","path_regex":"^/v\\d+/"}]}"#)
            .is_ok());
        let _ = fs::remove_file(path);
    }

    #[test]
    fn request_body_rewrite_is_last_wins_with_base64_precedence() {
        let rules = vec![
            Rule {
                request_body: Some("first".into()),
                ..Default::default()
            },
            Rule {
                request_body: Some("ignored".into()),
                request_body_base64: Some("AAEC/w==".into()),
                ..Default::default()
            },
        ];
        let actions = apply_request_rules_for(
            &rules,
            false,
            &mut "host".to_string(),
            &mut 80,
            &mut false,
            &mut "/".to_string(),
            &mut Vec::new(),
        )
        .expect("apply");
        assert_eq!(
            actions.request_body_bytes.as_deref(),
            Some(&[0, 1, 2, 255][..])
        );
    }

    #[test]
    fn request_body_rewrite_updates_length_and_drops_trailers() {
        let mut headers = vec![
            ("Content-Length".to_string(), "4".to_string()),
            ("Content-Encoding".to_string(), "gzip".to_string()),
            ("x-keep".to_string(), "1".to_string()),
        ];
        let mut body = b"old!".to_vec();
        let mut trailers = vec![("grpc-status".to_string(), "0".to_string())];
        apply_request_body_rewrite(&mut headers, &mut body, &mut trailers, b"new body");
        assert_eq!(body, b"new body");
        assert!(trailers.is_empty());
        assert_eq!(
            headers,
            [
                ("x-keep".to_string(), "1".to_string()),
                ("content-length".to_string(), "8".to_string())
            ]
        );

        apply_request_body_rewrite(&mut headers, &mut body, &mut trailers, b"");
        assert!(body.is_empty());
        assert_eq!(
            headers,
            [("x-keep".to_string(), "1".to_string())],
            "an empty replacement leaves no content-length"
        );
    }

    #[test]
    fn websocket_mock_defaults_and_validation() {
        let set: RuleSet = serde_json::from_str(
            r#"{"rules":[{
                "mock_websocket": {
                    "subprotocol": "chat",
                    "frames": [{"text": "hello"}, {"binary_base64": "AAEC"}]
                }
            }]}"#,
        )
        .expect("parse");
        let mock = set.rules[0].mock_websocket.as_ref().expect("mock");
        assert_eq!(mock.subprotocol.as_deref(), Some("chat"));
        assert!(mock.close_after, "close_after defaults to true");
        assert!(
            MockWebSocket::default().close_after,
            "programmatic defaults match the JSON default"
        );
        assert_eq!(
            mock.frames[0].encode().unwrap(),
            Some((0x1, b"hello".to_vec()))
        );
        assert_eq!(mock.frames[1].encode().unwrap(), Some((0x2, vec![0, 1, 2])));

        let path = temp_path("ws-invalid");
        let store = RuleStore::open(&path).expect("open");
        assert!(store
            .replace_json(r#"{"rules":[{"mock_websocket":{"frames":[{"binary_base64":"!"}]}}]}"#)
            .is_err());
        assert!(store
            .replace_json(r#"{"rules":[{"mock_websocket":{"frames":[{}]}}]}"#)
            .is_err());
        assert!(store
            .replace_json(r#"{"rules":[{"mock_websocket":{"subprotocol":"a\nb","frames":[]}}]}"#)
            .is_err());
        assert!(store
            .replace_json(r#"{"rules":[{"mock_websocket":{"frames":[],"close_after":false}}]}"#)
            .is_ok());
        let _ = fs::remove_file(path);
    }

    #[test]
    fn websocket_mock_only_answers_upgrades_and_http_mock_wins() {
        let ws_rule = Rule {
            name: "ws".into(),
            mock_websocket: Some(MockWebSocket {
                frames: vec![MockWsFrame {
                    text: Some("hi".into()),
                    binary_base64: None,
                }],
                ..Default::default()
            }),
            ..Default::default()
        };
        let actions = apply_request_rules_for(
            std::slice::from_ref(&ws_rule),
            true,
            &mut "host".to_string(),
            &mut 80,
            &mut false,
            &mut "/".to_string(),
            &mut Vec::new(),
        )
        .expect("apply");
        assert!(actions.mock_websocket.is_some());
        assert_eq!(actions.applied, 1);

        // A plain HTTP request ignores the WebSocket mock.
        let actions = apply_request_rules(
            std::slice::from_ref(&ws_rule),
            &mut "host".to_string(),
            &mut 80,
            &mut false,
            &mut "/".to_string(),
            &mut Vec::new(),
        )
        .expect("apply");
        assert!(actions.mock_websocket.is_none());
        assert_eq!(actions.applied, 1);

        // Both mocks on one rule: the HTTP mock wins.
        let both = Rule {
            mock: Some(MockResponse {
                status: 200,
                ..Default::default()
            }),
            mock_websocket: ws_rule.mock_websocket.clone(),
            ..Default::default()
        };
        let actions = apply_request_rules_for(
            std::slice::from_ref(&both),
            true,
            &mut "host".to_string(),
            &mut 80,
            &mut false,
            &mut "/".to_string(),
            &mut Vec::new(),
        )
        .expect("apply");
        assert!(actions.mock.is_some());
        assert!(actions.mock_websocket.is_none());

        // The first mock rule wins in file order.
        let http_after = Rule {
            mock: Some(MockResponse {
                status: 418,
                ..Default::default()
            }),
            ..Default::default()
        };
        let actions = apply_request_rules_for(
            &[ws_rule, http_after],
            true,
            &mut "host".to_string(),
            &mut 80,
            &mut false,
            &mut "/".to_string(),
            &mut Vec::new(),
        )
        .expect("apply");
        assert!(actions.mock_websocket.is_some());
        assert!(actions.mock.is_none());
        assert_eq!(actions.applied, 1);
    }
}
