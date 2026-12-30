//! Headless collection runner for the API testing client.
//!
//! `htk api run` loads a saved collection document (the same JSON the desktop
//! writes under `~/.htk/collections`), flattens folders in saved order and
//! executes every request sequentially with [`ApiClient`].
//!
//! Variable precedence matches the desktop resolver:
//!
//! ```text
//! request  ->  run scope (iteration data + extracted values)
//!          ->  environment  ->  collection  ->  globals
//! ```
//!
//! Later scopes are applied first and earlier scopes overwrite them. `{{name}}`
//! is recursive (depth 5, cycle-safe) and `\{{name}}` emits a literal
//! `{{name}}`. Unresolved names stay literal and are reported as warnings.
//!
//! ## Run semantics
//!
//! - Requests run depth-first in document order, including requests nested in
//!   folders.
//! - A request fails when the transport fails or any enabled assertion fails.
//!   `--fail-fast` stops after the first failed request (and its iteration).
//! - `extract` entries write run-scoped variables after a successful response:
//!   `{"name":"token","source":"json","path":"$.token"}`,
//!   `{"name":"session","source":"header","path":"x-session"}` or
//!   `{"name":"code","source":"status"}`. Extracted values persist across
//!   iterations; the next iteration's data values overwrite same-named
//!   extracts when that iteration starts.
//! - Data rows are applied to the run scope at the start of each iteration.
//!   They override environment/collection/globals but not request variables,
//!   and an extract from an earlier request in the same iteration overwrites
//!   them for later requests.
//! - Exit status is the caller's job: [`RunReport::failed`] is zero only when
//!   every executed request and assertion passed.
//!
//! Reports never contain resolved `Authorization`/`Cookie` header values or
//! secret variable values: every string written to a report is scrubbed.

use std::{
    collections::{BTreeMap, BTreeSet, HashMap},
    fmt,
    path::{Path, PathBuf},
    process::Command,
    sync::Arc,
    time::{Duration, Instant},
};

use base64::Engine as _;
use regex::Regex;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tracing::warn;

use crate::{
    api_client::{ApiClient, ApiResponse, RequestSpec, MAX_TIMEOUT_MS},
    api_store::redact_api_url,
};

/// Maximum enabled assertions evaluated per request (matches the desktop).
pub const MAX_ASSERTIONS: usize = 100;
/// Largest response body parsed as JSON for assertions (matches the desktop).
pub const MAX_ASSERTION_JSON_BYTES: usize = 2 * 1024 * 1024;
/// Maximum recursive substitutions for one variable reference.
pub const VARIABLE_MAX_DEPTH: usize = 5;
/// Largest accepted `--iterations` value.
pub const MAX_ITERATIONS: usize = 10_000;
/// OAuth 2.0 tokens are refreshed this many seconds before `expires_in`.
const OAUTH_CACHE_SKEW_SECS: u64 = 30;

/// A usage/configuration/IO error before or around the run. Request failures
/// are reported in [`RunReport`] instead.
#[derive(Debug)]
pub enum RunnerError {
    /// Bad arguments, missing files, malformed collections/data, etc.
    Config(String),
    /// Reading/writing a required file failed.
    Io(String),
}

impl std::fmt::Display for RunnerError {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Config(message) | Self::Io(message) => formatter.write_str(message),
        }
    }
}

impl std::error::Error for RunnerError {}

/// Options for one headless run. Paths must already be expanded; the CLI owns
/// `~` handling and id-to-path resolution.
#[derive(Debug, Clone)]
pub struct RunOptions {
    /// Collection file: either a raw collection document or a stored wrapper
    /// (`{"id":…,"document":"<json>"}`).
    pub collection_path: PathBuf,
    /// Optional environment document. A malformed file is a warning, not an
    /// error (the run continues with globals/collection variables).
    pub environment_path: Option<PathBuf>,
    /// An environment document that is already loaded. Wins over the path.
    pub environment: Option<Value>,
    /// Optional globals document (`~/.htk/api-globals.json`).
    pub globals_path: Option<PathBuf>,
    /// Explicit iteration count. Defaults to the number of data rows, else 1.
    pub iterations: Option<usize>,
    /// CSV (header row + rows) or JSON (array of objects) data file.
    pub data_path: Option<PathBuf>,
    /// Stop after the first failed request/assertion.
    pub fail_fast: bool,
    /// Override every request's timeout.
    pub timeout_ms: Option<u64>,
    /// Override every request's HTTP version (`auto`, `h1`, `h2`, `h3`).
    pub http_version: Option<String>,
    /// Secret sources for empty/secret variables. Reports never contain values.
    pub secrets: SecretOptions,
}

/// Which stores the headless runner may read secret variable values from.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum SecretMode {
    /// Explicit `HTK_SECRET_<NAME>` environment variables and `--secrets-file`
    /// values only.
    Env,
    /// Environment/file values first, then the macOS login Keychain.
    Keychain,
    /// Environment/file values, then the Keychain on macOS (the CLI default).
    #[default]
    Auto,
}

impl SecretMode {
    /// Parse a `--secrets` argument.
    pub fn parse(value: &str) -> Option<Self> {
        match value.trim().to_ascii_lowercase().as_str() {
            "env" => Some(Self::Env),
            "keychain" => Some(Self::Keychain),
            "auto" => Some(Self::Auto),
            _ => None,
        }
    }

    /// True when this mode may consult the Keychain (subject to a configured
    /// runner and platform support).
    pub fn uses_keychain(self) -> bool {
        matches!(self, Self::Keychain | Self::Auto)
    }
}

/// One diagnostic from a Keychain command. Errors never contain secret values.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum KeychainError {
    /// `security` reported that the item does not exist.
    NotFound,
    /// The command could not run, or failed for another reason.
    Failed(String),
}

/// Injectable `security find-generic-password` runner (the default reads the
/// login Keychain through the `security` CLI).
pub trait KeychainCommandRunner: Send + Sync {
    fn find_generic_password(&self, account: &str) -> Result<String, KeychainError>;
}

/// macOS login Keychain lookup via `security find-generic-password`.
#[derive(Debug, Clone)]
pub struct SecurityKeychain {
    service: String,
}

impl Default for SecurityKeychain {
    fn default() -> Self {
        Self {
            service: "tools.htk.htkDesktop".to_string(),
        }
    }
}

impl SecurityKeychain {
    /// Use a different Keychain service (bundle id), mainly for tests.
    pub fn with_service(service: impl Into<String>) -> Self {
        Self {
            service: service.into(),
        }
    }
}

impl KeychainCommandRunner for SecurityKeychain {
    fn find_generic_password(&self, account: &str) -> Result<String, KeychainError> {
        let output = Command::new("security")
            .args([
                "find-generic-password",
                "-s",
                &self.service,
                "-a",
                account,
                "-w",
            ])
            .output()
            .map_err(|error| KeychainError::Failed(format!("could not run security: {error}")))?;
        if !output.status.success() {
            let stderr = String::from_utf8_lossy(&output.stderr);
            if output.status.code() == Some(44)
                || stderr.to_ascii_lowercase().contains("could not be found")
            {
                return Err(KeychainError::NotFound);
            }
            return Err(KeychainError::Failed(format!(
                "security exited with status {}",
                output
                    .status
                    .code()
                    .map(|code| code.to_string())
                    .unwrap_or_else(|| "signal".to_string())
            )));
        }
        let mut value = String::from_utf8(output.stdout)
            .map_err(|_| KeychainError::Failed("security output was not UTF-8".to_string()))?;
        while value.ends_with('\n') || value.ends_with('\r') {
            value.pop();
        }
        Ok(value)
    }
}

/// Secret lookup configuration for one run.
///
/// Precedence per variable name: `HTK_SECRET_<UPPER_SNAKE(name)`, then
/// `--secrets-file`, then the Keychain account for the declaring scope
/// (request → environment → globals, plus globals as a fallback).
#[derive(Default, Clone)]
pub struct SecretOptions {
    pub mode: SecretMode,
    /// Plaintext values loaded from `--secrets-file` (keyed by variable name).
    /// Debug output lists names only, never values.
    pub overrides: BTreeMap<String, String>,
    /// `None` disables Keychain access even in `keychain`/`auto` mode.
    pub keychain: Option<Arc<dyn KeychainCommandRunner>>,
}

impl fmt::Debug for SecretOptions {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("SecretOptions")
            .field("mode", &self.mode)
            .field("override_names", &self.overrides.keys().collect::<Vec<_>>())
            .field("keychain", &self.keychain.is_some())
            .finish()
    }
}

/// One rendered report destination.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ReportFormat {
    Json,
    JUnit,
}

impl ReportFormat {
    pub fn parse(value: &str) -> Option<Self> {
        match value.trim().to_ascii_lowercase().as_str() {
            "json" => Some(Self::Json),
            "junit" | "xml" => Some(Self::JUnit),
            _ => None,
        }
    }
}

/// Machine-readable run result, also the input to the JUnit renderer.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RunReport {
    pub schema_version: u32,
    pub collection: ReportCollection,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub environment: Option<String>,
    pub iterations: Vec<IterationReport>,
    pub requests: usize,
    pub assertions: usize,
    pub passed: usize,
    pub failed: usize,
    pub duration_ms: u64,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub warnings: Vec<String>,
}

impl RunReport {
    /// True when every executed request and assertion passed.
    pub fn is_success(&self) -> bool {
        self.failed == 0
    }

    /// `N requests, M assertions, P passed, F failed`.
    pub fn summary_line(&self) -> String {
        format!(
            "{} requests, {} assertions, {} passed, {} failed",
            self.requests, self.assertions, self.passed, self.failed
        )
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ReportCollection {
    pub id: String,
    pub name: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct IterationReport {
    pub index: usize,
    /// Data column names applied to this iteration (values omitted so secrets
    /// can never leak through the report).
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub variables: Vec<String>,
    pub passed: bool,
    pub duration_ms: u64,
    pub requests: Vec<RequestReport>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub warnings: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RequestReport {
    pub name: String,
    pub method: String,
    /// Redacted URL (sensitive query values masked, secrets scrubbed).
    pub url: String,
    pub status: u16,
    pub duration_ms: u64,
    pub passed: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub assertions: Vec<AssertionResult>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub extractions: Vec<ExtractionReport>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub warnings: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ExtractionReport {
    pub name: String,
    pub source: String,
    #[serde(skip_serializing_if = "String::is_empty")]
    pub path: String,
    pub ok: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub warning: Option<String>,
}

/// One assertion result. Mirrors the desktop `ApiTestResult`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct AssertionResult {
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub id: String,
    pub name: String,
    pub passed: bool,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub expected: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub actual: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub description: String,
}

// ---------------------------------------------------------------------------
// Public entry point
// ---------------------------------------------------------------------------

/// Load the collection + variables/data, execute every request and return the
/// report. Transport/assertion failures are report entries; only setup
/// problems return [`RunnerError`].
pub async fn run_collection(
    client: &ApiClient,
    options: &RunOptions,
) -> Result<RunReport, RunnerError> {
    run_collection_requests(client, options, &[])
        .await
        .map(|(report, _)| report)
}

/// What one request in a run got back, with known secret values scrubbed.
#[derive(Debug, Clone)]
pub struct RunResponse {
    pub headers: Vec<(String, String)>,
    /// `None` when the body is not UTF-8 text.
    pub body: Option<String>,
    pub body_bytes: usize,
}

/// [`run_collection`] limited to the request ids in `only` (empty runs all),
/// also returning each response in the order the requests ran.
pub async fn run_collection_requests(
    client: &ApiClient,
    options: &RunOptions,
    only: &[String],
) -> Result<(RunReport, Vec<Option<RunResponse>>), RunnerError> {
    let started = Instant::now();
    let mut warnings = Vec::new();

    let mut collection = load_collection(&options.collection_path, &mut warnings)?;
    if collection.requests.is_empty() {
        return Err(RunnerError::Config(format!(
            "collection {} contains no requests",
            collection.name
        )));
    }
    if !only.is_empty() {
        collection
            .requests
            .retain(|request| only.contains(&request.id));
        if collection.requests.is_empty() {
            return Err(RunnerError::Config(
                "none of the selected requests are in this collection".to_string(),
            ));
        }
    }
    let mut responses = Vec::new();
    validate_overrides(options)?;

    let mut environment = chosen_environment(
        options.environment.as_ref(),
        options.environment_path.as_deref(),
        &mut warnings,
    );
    let mut globals = match &options.globals_path {
        Some(path) => load_globals(path, &mut warnings),
        None => Vec::new(),
    };
    let data = match &options.data_path {
        Some(path) => Some(load_data(path)?),
        None => None,
    };

    add_auth_placeholders(&collection, &mut globals);

    // Resolve secrets once, before any request runs. The resolved values stay
    // in memory and are never written to a report or the collection document.
    let environment_id = environment
        .as_ref()
        .map(|environment| environment.id.clone())
        .filter(|id| !id.is_empty());
    {
        let mut resolver = SecretResolver::new(&options.secrets);
        resolver.resolve_variables(
            &mut globals,
            SecretScope::Globals,
            environment_id.as_deref(),
            None,
        );
        if let Some(environment) = environment.as_mut() {
            resolver.resolve_variables(
                &mut environment.variables,
                SecretScope::Environment,
                environment_id.as_deref(),
                None,
            );
        }
        resolver.resolve_variables(
            &mut collection.variables,
            SecretScope::Collection,
            environment_id.as_deref(),
            None,
        );
        for request in &mut collection.requests {
            resolver.resolve_variables(
                &mut request.variables,
                SecretScope::Request,
                environment_id.as_deref(),
                Some(&request.id),
            );
        }
        warnings.extend(resolver.take_warnings());
    }

    let iterations = resolve_iterations(options, data.as_deref(), &mut warnings)?;

    let mut report = RunReport {
        schema_version: 1,
        collection: ReportCollection {
            id: collection.id.clone(),
            name: collection.name.clone(),
        },
        environment: environment
            .as_ref()
            .map(|environment| environment.name.clone()),
        iterations: Vec::new(),
        requests: 0,
        assertions: 0,
        passed: 0,
        failed: 0,
        duration_ms: 0,
        warnings: Vec::new(),
    };

    let mut run_scope: BTreeMap<String, String> = BTreeMap::new();
    let mut redactor = SecretRedactor::default();
    // Register every resolved secret up front so even a request that fails
    // before it is built cannot leak a value through a report.
    for variable in globals
        .iter()
        .chain(collection.variables.iter())
        .chain(
            environment
                .as_ref()
                .map(|environment| environment.variables.iter())
                .into_iter()
                .flatten(),
        )
        .chain(
            collection
                .requests
                .iter()
                .flat_map(|request| request.variables.iter()),
        )
    {
        if variable.secret && !variable.value.is_empty() {
            redactor.add(&variable.value);
        }
    }
    let mut oauth = OAuthCache::new();
    let mut stopped = false;

    for index in 0..iterations {
        if stopped {
            break;
        }
        let iteration_warnings_start = warnings.len();
        let row = data
            .as_ref()
            .and_then(|rows| rows.get(index))
            .cloned()
            .unwrap_or_default();
        for (name, value) in &row {
            run_scope.insert(name.clone(), value.clone());
        }
        let iteration_started = Instant::now();
        let mut iteration = IterationReport {
            index: index + 1,
            variables: row.keys().cloned().collect(),
            passed: true,
            duration_ms: 0,
            requests: Vec::new(),
            warnings: Vec::new(),
        };
        let mut iteration_failed = false;

        for request in &collection.requests {
            if stopped {
                break;
            }
            let outcome = execute_request(
                client,
                request,
                &collection,
                environment.as_ref(),
                &globals,
                &run_scope,
                options,
                &mut oauth,
                &mut redactor,
                &mut warnings,
            )
            .await;

            run_scope.extend(outcome.extracted.clone());
            // Values taken from a response (tokens, mostly) are later sent as
            // credentials, so hide them here as well.
            for value in outcome.extracted.values().filter(|value| value.len() >= 8) {
                redactor.add(value);
            }
            responses.push(outcome.response.map(|response| RunResponse {
                headers: response.headers,
                body_bytes: response.body.len(),
                body: String::from_utf8(response.body).ok(),
            }));
            report.requests += 1;
            report.assertions += outcome.assertions.len();
            let failed_assertions = outcome
                .assertions
                .iter()
                .filter(|result| !result.passed)
                .count();
            report.passed += outcome.assertions.len() - failed_assertions;
            report.failed += failed_assertions;
            if !outcome.passed {
                iteration_failed = true;
                if failed_assertions == 0 {
                    // Transport/spec failures are still one failed check.
                    report.failed += 1;
                }
            } else if outcome.assertions.is_empty() {
                // A request without assertions is one passing check.
                report.passed += 1;
            }
            iteration.requests.push(outcome.report);
            if options.fail_fast && !outcome.passed {
                stopped = true;
            }
        }

        iteration.duration_ms = iteration_started.elapsed().as_millis() as u64;
        iteration.passed = !iteration_failed;
        iteration.warnings = warnings[iteration_warnings_start..].to_vec();
        if stopped && (index + 1) < iterations {
            iteration
                .warnings
                .push("fail-fast stopped the run after this iteration".to_string());
        }
        report.iterations.push(iteration);
        if options.fail_fast && iteration_failed {
            stopped = true;
        }
    }

    report.duration_ms = started.elapsed().as_millis() as u64;
    report.warnings = warnings;
    redactor.scrub_report(&mut report);
    for response in responses.iter_mut().flatten() {
        for (_, value) in &mut response.headers {
            *value = redactor.scrub(value);
        }
        if let Some(body) = &mut response.body {
            *body = redactor.scrub(body);
        }
    }
    Ok((report, responses))
}

/// One single-shot `htk api send`.
///
/// Unlike a collection run this never writes API history: the caller owns the
/// response and decides what to display. Variables resolve with the same
/// precedence as [`run_collection`] (request -> environment -> globals) and
/// secrets are resolved exactly once.
pub struct SendOptions {
    /// A request document (`RequestSpec`-shaped, or a desktop request item).
    pub request: Value,
    /// Optional environment document (id/path resolution is the CLI's job).
    pub environment_path: Option<PathBuf>,
    /// An environment document that is already loaded. Wins over the path.
    pub environment: Option<Value>,
    /// Optional globals document (`~/.htk/api-globals.json`).
    pub globals_path: Option<PathBuf>,
    /// Override the request timeout in milliseconds.
    pub timeout_ms: Option<u64>,
    /// Override the request HTTP version (`auto`, `h1`, `h2`, `h3`).
    pub http_version: Option<String>,
    /// Secret sources for empty/secret variables. Values are never reported.
    pub secrets: SecretOptions,
}

/// A completed single request, including the raw response body.
#[derive(Debug, Clone)]
pub struct SentResponse {
    pub status: u16,
    pub headers: Vec<(String, String)>,
    pub trailers: Vec<(String, String)>,
    pub protocol: String,
    pub duration_ms: u64,
    pub final_url: String,
    pub redirect_count: u32,
    pub body: Vec<u8>,
    /// Transport/timeout/redirect/truncation note; empty on a clean response.
    pub error: Option<String>,
    /// Resolution/warning text (scrubbed of secret values).
    pub warnings: Vec<String>,
}

impl SentResponse {
    /// True when the request never produced an HTTP response.
    pub fn is_transport_error(&self) -> bool {
        self.status == 0 && self.error.is_some()
    }
}

/// Send one request document and return the response without recording
/// history. Configuration problems (bad request document) return
/// [`RunnerError::Config`]; transport failures are reported in
/// [`SentResponse::error`].
pub async fn send_request(
    client: &ApiClient,
    options: &SendOptions,
) -> Result<SentResponse, RunnerError> {
    validate_send_overrides(options.timeout_ms, options.http_version.as_deref())?;

    let mut warnings = Vec::new();
    let mut environment = chosen_environment(
        options.environment.as_ref(),
        options.environment_path.as_deref(),
        &mut warnings,
    );
    let mut globals = match &options.globals_path {
        Some(path) => load_globals(path, &mut warnings),
        None => Vec::new(),
    };
    let mut request = parse_request(&options.request, &mut warnings)
        .ok_or_else(|| RunnerError::Config("request document must be a JSON object".to_string()))?;
    // A single send is explicit: unlike a collection item, it must name both a
    // method and a URL.
    if options
        .request
        .get("method")
        .and_then(Value::as_str)
        .map(str::trim)
        .is_none_or(str::is_empty)
    {
        return Err(RunnerError::Config(
            "request method is required".to_string(),
        ));
    }
    if options
        .request
        .get("url")
        .and_then(Value::as_str)
        .map(str::trim)
        .is_none_or(str::is_empty)
    {
        return Err(RunnerError::Config("request url is required".to_string()));
    }

    let environment_id = environment
        .as_ref()
        .map(|environment| environment.id.clone())
        .filter(|id| !id.is_empty());
    {
        let mut resolver = SecretResolver::new(&options.secrets);
        resolver.resolve_variables(
            &mut globals,
            SecretScope::Globals,
            environment_id.as_deref(),
            None,
        );
        if let Some(environment) = environment.as_mut() {
            resolver.resolve_variables(
                &mut environment.variables,
                SecretScope::Environment,
                environment_id.as_deref(),
                None,
            );
        }
        resolver.resolve_variables(
            &mut request.variables,
            SecretScope::Request,
            environment_id.as_deref(),
            Some(&request.id),
        );
        warnings.extend(resolver.take_warnings());
    }

    let collection = LoadedCollection {
        id: "api-send".to_string(),
        name: "API send".to_string(),
        ..LoadedCollection::default()
    };
    let run_scope = BTreeMap::new();
    let mut redactor = SecretRedactor::default();
    for variable in globals.iter().chain(
        environment
            .as_ref()
            .map(|environment| environment.variables.iter())
            .into_iter()
            .flatten(),
    ) {
        if variable.secret && !variable.value.is_empty() {
            redactor.add(&variable.value);
        }
    }
    for variable in &request.variables {
        if variable.secret && !variable.value.is_empty() {
            redactor.add(&variable.value);
        }
    }

    let mut oauth = OAuthCache::new();
    let options = RunOptions {
        collection_path: PathBuf::new(),
        environment_path: None,
        environment: None,
        globals_path: None,
        iterations: None,
        data_path: None,
        fail_fast: false,
        timeout_ms: options.timeout_ms,
        http_version: options.http_version.clone(),
        secrets: SecretOptions {
            mode: SecretMode::Env,
            overrides: BTreeMap::new(),
            keychain: None,
        },
    };
    let outcome = execute_request(
        client,
        &request,
        &collection,
        environment.as_ref(),
        &globals,
        &run_scope,
        &options,
        &mut oauth,
        &mut redactor,
        &mut warnings,
    )
    .await;

    if outcome.config_error {
        let message = outcome
            .report
            .error
            .unwrap_or_else(|| "invalid request".to_string());
        return Err(RunnerError::Config(redactor.scrub(&message)));
    }
    let response = outcome.response;
    let mut error = response
        .as_ref()
        .and_then(|response| response.error.clone())
        .or(if response.is_none() {
            outcome.report.error.clone()
        } else {
            None
        })
        .map(|value| redactor.scrub(&value));
    if response.is_none() && error.is_none() {
        error = Some("request did not produce a response".to_string());
    }
    let (status, headers, trailers, protocol, duration_ms, final_url, redirect_count, body) =
        match response {
            Some(response) => (
                response.status,
                response.headers,
                response.trailers,
                response.protocol,
                response.duration_ms,
                redact_api_url(&response.final_url),
                response.redirect_count,
                response.body,
            ),
            None => (
                0,
                Vec::new(),
                Vec::new(),
                String::new(),
                0,
                String::new(),
                0,
                Vec::new(),
            ),
        };
    Ok(SentResponse {
        status,
        headers,
        trailers,
        protocol,
        duration_ms,
        final_url,
        redirect_count,
        body,
        error,
        warnings: warnings
            .iter()
            .map(|warning| redactor.scrub(warning))
            .collect(),
    })
}

fn validate_send_overrides(
    timeout_ms: Option<u64>,
    http_version: Option<&str>,
) -> Result<(), RunnerError> {
    if let Some(timeout) = timeout_ms {
        if timeout == 0 || timeout > MAX_TIMEOUT_MS {
            return Err(RunnerError::Config(format!(
                "--timeout-ms must be between 1 and {MAX_TIMEOUT_MS}"
            )));
        }
    }
    if let Some(version) = http_version {
        if !matches!(
            version.trim().to_ascii_lowercase().as_str(),
            "auto" | "h1" | "h2" | "h3"
        ) {
            return Err(RunnerError::Config(format!(
                "--http-version must be auto, h1, h2 or h3 (got {version:?})"
            )));
        }
    }
    Ok(())
}

fn validate_overrides(options: &RunOptions) -> Result<(), RunnerError> {
    if let Some(timeout) = options.timeout_ms {
        if timeout == 0 || timeout > MAX_TIMEOUT_MS {
            return Err(RunnerError::Config(format!(
                "--timeout-ms must be between 1 and {MAX_TIMEOUT_MS}"
            )));
        }
    }
    if let Some(version) = &options.http_version {
        if !matches!(
            version.trim().to_ascii_lowercase().as_str(),
            "auto" | "h1" | "h2" | "h3"
        ) {
            return Err(RunnerError::Config(format!(
                "--http-version must be auto, h1, h2 or h3 (got {version:?})"
            )));
        }
    }
    Ok(())
}

fn resolve_iterations(
    options: &RunOptions,
    data: Option<&[BTreeMap<String, String>]>,
    warnings: &mut Vec<String>,
) -> Result<usize, RunnerError> {
    let count = match (options.iterations, data) {
        (Some(count), _) => count,
        (None, Some(rows)) => rows.len(),
        (None, None) => 1,
    };
    if count == 0 {
        return Err(RunnerError::Config(
            "iterations must be at least 1 (the data file has no rows)".to_string(),
        ));
    }
    if count > MAX_ITERATIONS {
        return Err(RunnerError::Config(format!(
            "iterations must be at most {MAX_ITERATIONS} (got {count})"
        )));
    }
    if let Some(rows) = data {
        if count > rows.len() {
            warnings.push(format!(
                "{count} iterations requested but the data file has {} row(s); \
                 extra iterations run without data",
                rows.len()
            ));
        } else if count < rows.len() {
            warnings.push(format!(
                "only the first {count} of {} data row(s) will be used",
                rows.len()
            ));
        }
    }
    Ok(count)
}

// ---------------------------------------------------------------------------
// Collection / environment / globals / data loading
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Default)]
struct LoadedCollection {
    id: String,
    name: String,
    variables: Vec<Variable>,
    auth: Auth,
    requests: Vec<RequestNode>,
}

#[derive(Debug, Clone, Default)]
struct LoadedEnvironment {
    id: String,
    name: String,
    variables: Vec<Variable>,
}

#[derive(Debug, Clone, Default)]
struct Variable {
    key: String,
    value: String,
    enabled: bool,
    secret: bool,
}

#[derive(Debug, Clone, Default)]
struct KeyValue {
    key: String,
    value: String,
    enabled: bool,
}

#[derive(Debug, Clone, Default)]
struct RequestNode {
    id: String,
    name: String,
    method: String,
    url: String,
    params: Vec<KeyValue>,
    headers: Vec<KeyValue>,
    body: Body,
    settings: Settings,
    auth: Auth,
    variables: Vec<Variable>,
    tests: Vec<Assertion>,
    extract: Vec<ExtractSpec>,
}

#[derive(Debug, Clone, Default)]
struct Settings {
    timeout_ms: u64,
    follow_redirects: bool,
    max_redirects: usize,
    http_version: String,
    verify_tls: bool,
    cookies: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
enum BodyMode {
    #[default]
    None,
    Raw,
    Json,
    Base64,
    Multipart,
    Graphql,
}

#[derive(Debug, Clone, Default)]
struct Body {
    mode: BodyMode,
    text: String,
    base64: String,
    graphql_variables: String,
    multipart: Vec<MultipartField>,
}

#[derive(Debug, Clone, Default)]
struct MultipartField {
    name: String,
    value: String,
    path: String,
    filename: String,
    content_type: String,
    is_file: bool,
    enabled: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
enum AuthType {
    #[default]
    Inherit,
    None,
    Basic,
    Bearer,
    ApiKey,
    OAuth2,
    Digest,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
enum OAuthGrant {
    #[default]
    ClientCredentials,
    Password,
}

#[derive(Debug, Clone, Default)]
struct Auth {
    kind: AuthType,
    username: String,
    password: String,
    token: String,
    api_key_name: String,
    api_key_value: String,
    api_key_in_header: bool,
    oauth_token_url: String,
    oauth_client_id: String,
    oauth_client_secret: String,
    oauth_scope: String,
    oauth_grant: OAuthGrant,
}

impl Auth {
    fn effective(&self, collection: &Auth) -> Auth {
        if self.kind != AuthType::Inherit {
            return self.clone();
        }
        if collection.kind == AuthType::Inherit {
            return Auth {
                kind: AuthType::None,
                ..Auth::default()
            };
        }
        collection.clone()
    }

    fn resolved(&self, scope: &mut VariableScope) -> Auth {
        Auth {
            kind: self.kind,
            username: scope.resolve(&self.username),
            password: scope.resolve(&self.password),
            token: scope.resolve(&self.token),
            api_key_name: scope.resolve(&self.api_key_name),
            api_key_value: scope.resolve(&self.api_key_value),
            api_key_in_header: self.api_key_in_header,
            oauth_token_url: scope.resolve(&self.oauth_token_url),
            oauth_client_id: scope.resolve(&self.oauth_client_id),
            oauth_client_secret: scope.resolve(&self.oauth_client_secret),
            oauth_scope: scope.resolve(&self.oauth_scope),
            oauth_grant: self.oauth_grant,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum ExtractSource {
    Json,
    Header,
    Status,
}

#[derive(Debug, Clone)]
struct ExtractSpec {
    name: String,
    source: ExtractSource,
    path: String,
}

// -- tolerant JSON helpers --------------------------------------------------

fn as_string(value: Option<&Value>) -> Option<String> {
    match value {
        Some(Value::String(text)) if !text.is_empty() => Some(text.clone()),
        Some(Value::Null) | None => None,
        Some(other) => Some(other.to_string()),
    }
}

fn text(value: Option<&Value>) -> String {
    match value {
        Some(Value::String(text)) => text.clone(),
        Some(Value::Null) | None => String::new(),
        Some(other) => other.to_string(),
    }
}

fn bool_value(value: Option<&Value>, fallback: bool) -> bool {
    match value {
        Some(Value::Bool(value)) => *value,
        Some(Value::Number(number)) => number.as_f64().unwrap_or(0.0) != 0.0,
        Some(Value::String(text)) => match text.to_ascii_lowercase().as_str() {
            "true" | "1" => true,
            "false" | "0" => false,
            _ => fallback,
        },
        _ => fallback,
    }
}

fn int_value(value: Option<&Value>, fallback: i64) -> i64 {
    match value {
        Some(Value::Number(number)) => number.as_i64().unwrap_or(fallback),
        Some(Value::String(text)) => text.trim().parse().unwrap_or(fallback),
        _ => fallback,
    }
}

fn list_value(value: Option<&Value>) -> &[Value] {
    value
        .and_then(Value::as_array)
        .map(Vec::as_slice)
        .unwrap_or(&[])
}

fn key_value_rows(value: Option<&Value>) -> Vec<KeyValue> {
    let Some(value) = value else {
        return Vec::new();
    };
    // RequestSpec allows `headers` to be an object of name -> value.
    if let Some(map) = value.as_object() {
        return map
            .iter()
            .map(|(key, value)| KeyValue {
                key: key.clone(),
                value: as_string(Some(value)).unwrap_or_default(),
                enabled: true,
            })
            .collect();
    }
    list_value(Some(value))
        .iter()
        .filter_map(|item| item.as_object())
        .map(|map| {
            let key = as_string(map.get("key"))
                .or_else(|| as_string(map.get("name")))
                .unwrap_or_default();
            let value = as_string(map.get("value"))
                .or_else(|| as_string(map.get("val")))
                .unwrap_or_default();
            KeyValue {
                key,
                value,
                enabled: !bool_value(map.get("disabled"), false)
                    && bool_value(map.get("enabled"), true),
            }
        })
        .collect()
}

fn variable_rows(value: Option<&Value>) -> Vec<Variable> {
    list_value(value)
        .iter()
        .filter_map(|item| item.as_object())
        .map(|map| {
            let key = as_string(map.get("key"))
                .or_else(|| as_string(map.get("name")))
                .unwrap_or_default();
            Variable {
                key,
                value: text(map.get("value")),
                enabled: !bool_value(map.get("disabled"), false)
                    && bool_value(map.get("enabled"), true),
                secret: bool_value(map.get("secret"), false)
                    || text(map.get("type")).eq_ignore_ascii_case("secret"),
            }
        })
        .collect()
}

fn parse_auth(value: Option<&Value>, warnings: &mut Vec<String>) -> Auth {
    let Some(map) = value.and_then(Value::as_object) else {
        return Auth::default();
    };
    let raw_type = text(map.get("type")).to_ascii_lowercase().replace('_', "");
    let kind = match raw_type.as_str() {
        "" | "none" | "noauth" => AuthType::None,
        "inherit" | "inherited" => AuthType::Inherit,
        "basic" => AuthType::Basic,
        "bearer" => AuthType::Bearer,
        "apikey" => AuthType::ApiKey,
        "oauth2" | "oauth" => AuthType::OAuth2,
        "digest" => AuthType::Digest,
        other => {
            warnings.push(format!("Unsupported auth type \"{other}\"; kept as none."));
            AuthType::None
        }
    };
    // Postman stores fields as [{key, value}] under the auth type key.
    let postman_rows = list_value(map.get(raw_type.as_str()));
    let field = |name: &str| -> String {
        if let Some(value) = map.get(name) {
            let text = text(Some(value));
            if !text.is_empty() {
                return text;
            }
        }
        postman_rows
            .iter()
            .filter_map(Value::as_object)
            .find(|row| text(row.get("key")) == name)
            .map(|row| text(row.get("value")))
            .unwrap_or_default()
    };
    // Stored documents use snake_case names (`oauth_token_url`), while
    // Postman envelopes use camelCase (`accessTokenUrl`). Accept both.
    let storage_or = |storage: &str, field_name: &str| -> String {
        let direct = text(map.get(storage));
        if direct.is_empty() {
            field(field_name)
        } else {
            direct
        }
    };
    let key_location = if field("in").is_empty() {
        text(map.get("api_key_in"))
    } else {
        field("in")
    };
    let grant = storage_or("oauth_grant", "grant_type");
    let mut api_key_in_header = map
        .get("api_key_in")
        .map(|value| !text(Some(value)).eq_ignore_ascii_case("query"))
        .unwrap_or(true);
    if !key_location.trim().is_empty() {
        api_key_in_header = !key_location.eq_ignore_ascii_case("query");
    }
    let token = if field("token").is_empty() {
        field("accessToken")
    } else {
        field("token")
    };
    let token_url = storage_or("oauth_token_url", "accessTokenUrl");
    let token_url = if token_url.is_empty() {
        field("authUrl")
    } else {
        token_url
    };
    Auth {
        kind,
        username: field("username"),
        password: field("password"),
        token,
        api_key_name: storage_or("api_key_name", "key"),
        api_key_value: storage_or("api_key_value", "value"),
        api_key_in_header,
        oauth_token_url: token_url,
        oauth_client_id: storage_or("oauth_client_id", "clientId"),
        oauth_client_secret: storage_or("oauth_client_secret", "clientSecret"),
        oauth_scope: storage_or("oauth_scope", "scope"),
        oauth_grant: if grant.eq_ignore_ascii_case("password") {
            OAuthGrant::Password
        } else {
            OAuthGrant::ClientCredentials
        },
    }
}

fn parse_settings(value: Option<&Value>, warnings: &mut Vec<String>) -> Settings {
    let map = value.and_then(Value::as_object);
    let get = |name: &str, alias: &str| -> Option<&Value> {
        map.and_then(|map| map.get(name).or_else(|| map.get(alias)))
    };
    let timeout = int_value(get("timeout_ms", "timeoutMs"), 30_000).clamp(1, 600_000);
    let max_redirects = int_value(get("max_redirects", "maxRedirects"), 5).clamp(0, 50);
    let version = text(get("http_version", "httpVersion")).to_ascii_lowercase();
    let http_version = if version.is_empty() {
        "auto".to_string()
    } else if matches!(version.as_str(), "auto" | "h1" | "h2" | "h3") {
        version
    } else {
        warnings.push(format!(
            "Unsupported HTTP version \"{version}\"; using auto."
        ));
        "auto".to_string()
    };
    Settings {
        timeout_ms: timeout as u64,
        follow_redirects: bool_value(get("follow_redirects", "followRedirects"), true),
        max_redirects: max_redirects as usize,
        http_version,
        verify_tls: bool_value(get("verify_tls", "verifyTls"), true),
        cookies: bool_value(get("cookies", "cookies"), true),
    }
}

fn parse_body(value: Option<&Value>, warnings: &mut Vec<String>) -> Body {
    let Some(map) = value.and_then(Value::as_object) else {
        return Body::default();
    };
    let mode_text = text(map.get("mode")).to_ascii_lowercase();
    let mode = match mode_text.as_str() {
        "" | "none" => BodyMode::None,
        "raw" => BodyMode::Raw,
        "json" => BodyMode::Json,
        "base64" => BodyMode::Base64,
        "multipart" | "formdata" => BodyMode::Multipart,
        "graphql" => BodyMode::Graphql,
        other => {
            warnings.push(format!("Unsupported body mode \"{other}\"; kept as raw."));
            BodyMode::Raw
        }
    };
    let mut body_text = as_string(map.get("text"))
        .or_else(|| as_string(map.get("raw")))
        .unwrap_or_default();
    let mut graphql_variables = text(map.get("graphql_variables"));
    if mode == BodyMode::Graphql {
        if let Ok(Value::Object(decoded)) = serde_json::from_str::<Value>(&body_text) {
            if let Some(Value::String(query)) = decoded.get("query") {
                body_text = query.clone();
                if graphql_variables.is_empty() {
                    if let Some(variables) = decoded.get("variables") {
                        graphql_variables = match variables {
                            Value::String(text) => text.clone(),
                            other => serde_json::to_string_pretty(other).unwrap_or_default(),
                        };
                    }
                }
            }
        }
    }
    let multipart = map
        .get("multipart")
        .and_then(Value::as_object)
        .map(|multipart| {
            list_value(multipart.get("fields"))
                .iter()
                .filter_map(Value::as_object)
                .map(|field| {
                    let path = as_string(field.get("path"))
                        .or_else(|| as_string(field.get("src")))
                        .unwrap_or_default();
                    let value = text(field.get("value"));
                    let field_type = text(field.get("type")).to_ascii_lowercase();
                    MultipartField {
                        name: as_string(field.get("name"))
                            .or_else(|| as_string(field.get("key")))
                            .unwrap_or_default(),
                        value: value.clone(),
                        is_file: bool_value(field.get("is_file"), false)
                            || field_type == "file"
                            || (!path.is_empty() && value.is_empty()),
                        path,
                        filename: text(field.get("filename")),
                        content_type: as_string(field.get("content_type"))
                            .or_else(|| as_string(field.get("contentType")))
                            .unwrap_or_default(),
                        enabled: !bool_value(field.get("disabled"), false)
                            && bool_value(field.get("enabled"), true),
                    }
                })
                .collect()
        })
        .unwrap_or_default();
    Body {
        mode,
        text: body_text,
        base64: text(map.get("base64")),
        graphql_variables,
        multipart,
    }
}

fn parse_extract(value: Option<&Value>, warnings: &mut Vec<String>) -> Vec<ExtractSpec> {
    let mut result = Vec::new();
    for (index, item) in list_value(value).iter().enumerate() {
        let Some(map) = item.as_object() else {
            warnings.push(format!(
                "Skipped extract entry {} (not an object).",
                index + 1
            ));
            continue;
        };
        let name = text(map.get("name")).trim().to_string();
        if name.is_empty() {
            warnings.push(format!("Skipped extract entry {} (empty name).", index + 1));
            continue;
        }
        let source = match text(map.get("source")).trim().to_ascii_lowercase().as_str() {
            "" | "json" => ExtractSource::Json,
            "header" => ExtractSource::Header,
            "status" => ExtractSource::Status,
            other => {
                warnings.push(format!(
                    "Skipped extract \"{name}\": unsupported source \"{other}\" \
                     (expected json, header or status)."
                ));
                continue;
            }
        };
        let path = text(map.get("path"));
        if source != ExtractSource::Status && path.trim().is_empty() {
            warnings.push(format!(
                "Skipped extract \"{name}\": a path is required for {} extraction.",
                if source == ExtractSource::Json {
                    "JSON"
                } else {
                    "header"
                }
            ));
            continue;
        }
        result.push(ExtractSpec { name, source, path });
    }
    result
}

fn parse_request(value: &Value, warnings: &mut Vec<String>) -> Option<RequestNode> {
    let map = value.as_object()?;
    if map.is_empty() {
        warnings.push("Skipped an empty collection item.".to_string());
        return None;
    }
    let raw_url = text(map.get("url").or_else(|| map.get("raw")));
    let (base_url, imported_query) = split_url_query(&raw_url);
    let headers = key_value_rows(map.get("headers").or_else(|| map.get("header")));
    let params = if map.get("params").is_some_and(Value::is_array) {
        key_value_rows(map.get("params"))
    } else {
        imported_query
    };
    let name = as_string(map.get("name")).unwrap_or_else(|| default_request_name(&raw_url));
    Some(RequestNode {
        id: text(map.get("id")),
        name,
        method: {
            let method = text(map.get("method"));
            if method.trim().is_empty() {
                "GET".to_string()
            } else {
                method.to_ascii_uppercase()
            }
        },
        url: base_url,
        params,
        headers,
        body: parse_body(map.get("body"), warnings),
        settings: parse_settings(map.get("settings"), warnings),
        auth: parse_auth(map.get("auth"), warnings),
        variables: variable_rows(map.get("variables")),
        tests: list_value(map.get("tests"))
            .iter()
            .filter_map(|item| item.as_object())
            .filter_map(|item| parse_assertion(item, warnings))
            .collect(),
        extract: parse_extract(map.get("extract"), warnings),
    })
}

fn default_request_name(url: &str) -> String {
    let trimmed = url.trim();
    if trimmed.is_empty() {
        return "New request".to_string();
    }
    let without_scheme = trimmed
        .split_once("://")
        .map(|(_, rest)| rest)
        .unwrap_or(trimmed);
    let authority = without_scheme
        .split(['/', '?', '#'])
        .next()
        .unwrap_or_default();
    let path = without_scheme[authority.len()..]
        .split(['?', '#'])
        .next()
        .unwrap_or_default();
    let last = path
        .split('/')
        .rfind(|part| !part.is_empty())
        .unwrap_or_default();
    if last.is_empty() {
        if authority.is_empty() {
            trimmed.to_string()
        } else {
            authority.to_string()
        }
    } else {
        last.to_string()
    }
}

fn flatten_items(items: &[Value], requests: &mut Vec<RequestNode>, warnings: &mut Vec<String>) {
    for item in items {
        let Some(map) = item.as_object() else {
            warnings.push("Skipped an unreadable collection item.".to_string());
            continue;
        };
        let item_type = text(map.get("type")).to_ascii_lowercase();
        if item_type == "folder" || map.get("items").is_some_and(Value::is_array) {
            flatten_items(list_value(map.get("items")), requests, warnings);
        } else if let Some(request) = parse_request(item, warnings) {
            requests.push(request);
        }
    }
}

/// Unwrap a stored collection file (`{id,name,document}`) when present.
fn collection_document(value: Value) -> Value {
    if let Some(Value::String(document)) = value.get("document") {
        if let Ok(inner) = serde_json::from_str::<Value>(document) {
            return inner;
        }
    }
    value
}

fn load_collection(
    path: &Path,
    warnings: &mut Vec<String>,
) -> Result<LoadedCollection, RunnerError> {
    let raw = std::fs::read_to_string(path)
        .map_err(|error| RunnerError::Io(format!("read collection {}: {error}", path.display())))?;
    let value: Value = serde_json::from_str(&raw).map_err(|error| {
        RunnerError::Config(format!(
            "collection {} is not valid JSON: {error}",
            path.display()
        ))
    })?;
    let document = collection_document(value);
    let Some(map) = document.as_object() else {
        return Err(RunnerError::Config(format!(
            "collection {} is not a JSON object",
            path.display()
        )));
    };
    let id = text(map.get("id"));
    let id = if id.trim().is_empty() {
        path.file_stem()
            .and_then(std::ffi::OsStr::to_str)
            .unwrap_or_default()
            .to_string()
    } else {
        id
    };
    let version = int_value(map.get("version"), 1);
    if version > 3 {
        warnings.push(format!(
            "Collection version {version} is newer than this runner; \
             unknown fields were ignored."
        ));
    }
    let mut requests = Vec::new();
    let items = map.get("items");
    if items.is_some_and(|items| !items.is_array()) {
        warnings.push("Collection items were not a list; using an empty tree.".to_string());
    }
    flatten_items(list_value(items), &mut requests, warnings);
    let mut auth = parse_auth(map.get("auth"), warnings);
    if version < 2 && auth.kind == AuthType::None {
        for request in &mut requests {
            if request.auth.kind == AuthType::None {
                request.auth.kind = AuthType::Inherit;
            }
        }
        if auth.kind == AuthType::None {
            // v1 had no explicit "no auth".
            auth.kind = AuthType::Inherit;
        }
    }
    Ok(LoadedCollection {
        id,
        name: as_string(map.get("name")).unwrap_or_else(|| "Untitled collection".to_string()),
        variables: variable_rows(map.get("variables")),
        auth,
        requests,
    })
}

fn chosen_environment(
    document: Option<&Value>,
    path: Option<&Path>,
    warnings: &mut Vec<String>,
) -> Option<LoadedEnvironment> {
    match document {
        Some(document) => document
            .as_object()
            .map(|map| parse_environment(map, "environment")),
        None => load_environment(path?, warnings),
    }
}

fn load_environment(path: &Path, warnings: &mut Vec<String>) -> Option<LoadedEnvironment> {
    let raw = match std::fs::read_to_string(path) {
        Ok(raw) => raw,
        Err(error) => {
            warnings.push(format!(
                "Could not read environment {}: {error}",
                path.display()
            ));
            return None;
        }
    };
    let value: Value = match serde_json::from_str(&raw) {
        Ok(value) => value,
        Err(error) => {
            warnings.push(format!(
                "Skipped malformed environment {}: {error}",
                path.display()
            ));
            return None;
        }
    };
    let Some(map) = value.as_object() else {
        warnings.push(format!(
            "Skipped environment {}: the document is not an object.",
            path.display()
        ));
        return None;
    };
    let stem = path
        .file_stem()
        .and_then(std::ffi::OsStr::to_str)
        .unwrap_or("environment");
    Some(parse_environment(map, stem))
}

/// `fallback` stands in for a missing id or name.
fn parse_environment(map: &serde_json::Map<String, Value>, fallback: &str) -> LoadedEnvironment {
    LoadedEnvironment {
        id: as_string(map.get("id")).unwrap_or_else(|| fallback.to_string()),
        name: as_string(map.get("name")).unwrap_or_else(|| fallback.to_string()),
        variables: variable_rows(map.get("variables").or_else(|| map.get("values"))),
    }
}

fn load_globals(path: &Path, warnings: &mut Vec<String>) -> Vec<Variable> {
    let raw = match std::fs::read_to_string(path) {
        Ok(raw) => raw,
        Err(error) => {
            warnings.push(format!(
                "Could not read globals {}: {error}",
                path.display()
            ));
            return Vec::new();
        }
    };
    let value: Value = match serde_json::from_str(&raw) {
        Ok(value) => value,
        Err(error) => {
            warnings.push(format!(
                "Skipped malformed globals {}: {error}",
                path.display()
            ));
            return Vec::new();
        }
    };
    let Some(map) = value.as_object() else {
        warnings.push(format!(
            "Skipped globals {}: the document is not an object.",
            path.display()
        ));
        return Vec::new();
    };
    variable_rows(map.get("variables").or_else(|| map.get("values")))
}

fn load_data(path: &Path) -> Result<Vec<BTreeMap<String, String>>, RunnerError> {
    let raw = std::fs::read_to_string(path)
        .map_err(|error| RunnerError::Io(format!("read data file {}: {error}", path.display())))?;
    let extension = path
        .extension()
        .and_then(std::ffi::OsStr::to_str)
        .unwrap_or_default()
        .to_ascii_lowercase();
    let looks_json = matches!(extension.as_str(), "json");
    let looks_csv = matches!(extension.as_str(), "csv" | "tsv" | "txt");
    let trimmed = raw.trim_start_matches('\u{feff}').trim_start();
    if looks_json || (!looks_csv && (trimmed.starts_with('[') || trimmed.starts_with('{'))) {
        return parse_json_data(&raw).map_err(RunnerError::Config);
    }
    parse_csv_data(&raw).map_err(RunnerError::Config)
}

fn parse_json_data(raw: &str) -> Result<Vec<BTreeMap<String, String>>, String> {
    let value: Value =
        serde_json::from_str(raw).map_err(|error| format!("data JSON is invalid: {error}"))?;
    let Some(rows) = value.as_array() else {
        return Err("data JSON must be an array of objects".to_string());
    };
    let mut result = Vec::with_capacity(rows.len());
    for (index, row) in rows.iter().enumerate() {
        let Some(object) = row.as_object() else {
            return Err(format!("data row {} is not a JSON object", index + 1));
        };
        let mut map = BTreeMap::new();
        for (name, value) in object {
            map.insert(name.clone(), data_value(value));
        }
        result.push(map);
    }
    Ok(result)
}

fn data_value(value: &Value) -> String {
    match value {
        Value::String(text) => text.clone(),
        Value::Null => String::new(),
        other => other.to_string(),
    }
}

/// RFC 4180-ish CSV: quoted fields, doubled quotes, CRLF/LF and a header row.
fn parse_csv_data(raw: &str) -> Result<Vec<BTreeMap<String, String>>, String> {
    let raw = raw.strip_prefix('\u{feff}').unwrap_or(raw);
    let mut records: Vec<Vec<String>> = Vec::new();
    let mut record: Vec<String> = Vec::new();
    let mut field = String::new();
    let mut quoted = false;
    let mut chars = raw.chars().peekable();
    while let Some(character) = chars.next() {
        if quoted {
            match character {
                '"' => {
                    if chars.peek() == Some(&'"') {
                        chars.next();
                        field.push('"');
                    } else {
                        quoted = false;
                    }
                }
                other => field.push(other),
            }
            continue;
        }
        match character {
            '"' if field.is_empty() => quoted = true,
            ',' => record.push(std::mem::take(&mut field)),
            '\r' => {
                if chars.peek() == Some(&'\n') {
                    chars.next();
                }
                record.push(std::mem::take(&mut field));
                records.push(std::mem::take(&mut record));
            }
            '\n' => {
                record.push(std::mem::take(&mut field));
                records.push(std::mem::take(&mut record));
            }
            other => field.push(other),
        }
    }
    if quoted {
        return Err("data CSV has an unterminated quoted field".to_string());
    }
    if !field.is_empty() || !record.is_empty() {
        record.push(field);
        records.push(record);
    }
    records.retain(|record| record.iter().any(|field| !field.trim().is_empty()));
    let Some(header) = records.first() else {
        return Err("data CSV has no header row".to_string());
    };
    let headers: Vec<String> = header.iter().map(|name| name.trim().to_string()).collect();
    if headers.iter().all(String::is_empty) {
        return Err("data CSV header row is empty".to_string());
    }
    let mut rows = Vec::new();
    for record in records.iter().skip(1) {
        let mut map = BTreeMap::new();
        for (index, name) in headers.iter().enumerate() {
            if name.is_empty() {
                continue;
            }
            map.insert(name.clone(), record.get(index).cloned().unwrap_or_default());
        }
        rows.push(map);
    }
    Ok(rows)
}

// ---------------------------------------------------------------------------
// Variables
// ---------------------------------------------------------------------------

fn variable_pattern() -> &'static Regex {
    static PATTERN: std::sync::OnceLock<Regex> = std::sync::OnceLock::new();
    PATTERN.get_or_init(|| Regex::new(r"(\\)?\{\{\s*([^{}]+?)\s*\}\}").expect("variable pattern"))
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum SecretScope {
    Globals,
    Collection,
    Environment,
    Request,
}

/// `apiToken` → `API_TOKEN`, `token` → `TOKEN`, `API_KEY` → `API_KEY`.
fn upper_snake(input: &str) -> String {
    let chars: Vec<char> = input.trim().chars().collect();
    let mut out = String::new();
    for (index, character) in chars.iter().enumerate() {
        if !character.is_ascii_alphanumeric() {
            if !out.is_empty() && !out.ends_with('_') {
                out.push('_');
            }
            continue;
        }
        let previous = index.checked_sub(1).and_then(|index| chars.get(index));
        let next = chars.get(index + 1);
        let boundary = previous.is_some_and(|previous| {
            (previous.is_ascii_lowercase() || previous.is_ascii_digit())
                && character.is_ascii_uppercase()
        }) || (previous.is_some_and(|previous| previous.is_ascii_uppercase())
            && character.is_ascii_uppercase()
            && next.is_some_and(|next| next.is_ascii_lowercase()));
        if boundary && !out.is_empty() && !out.ends_with('_') {
            out.push('_');
        }
        out.push(character.to_ascii_uppercase());
    }
    out.trim_end_matches('_').to_string()
}

fn secret_env_name(key: &str) -> String {
    format!("HTK_SECRET_{}", upper_snake(key))
}

/// The desktop keeps auth values out of collection files and writes
/// `{{htk_auth_…}}` instead. Declare those names as secret variables, so they
/// resolve like any other secret and a missing one is reported by name.
fn auth_placeholder(value: &str) -> Option<&str> {
    value
        .strip_prefix("{{")
        .and_then(|rest| rest.strip_suffix("}}"))
        .filter(|key| key.starts_with("htk_auth_"))
}

/// The error for a request whose auth still holds an unresolved placeholder in
/// a field that its auth type sends.
fn missing_auth_value(auth: &Auth) -> Option<String> {
    let used: &[&String] = match auth.kind {
        AuthType::Basic | AuthType::Digest => &[&auth.password],
        AuthType::Bearer => &[&auth.token],
        AuthType::ApiKey => &[&auth.api_key_value],
        AuthType::OAuth2 => &[&auth.oauth_client_secret, &auth.password],
        AuthType::None | AuthType::Inherit => &[],
    };
    let key = used.iter().find_map(|value| auth_placeholder(value))?;
    Some(format!(
        "Not sent: the saved auth value is missing. Set {} or add \"{key}\" to --secrets-file.",
        secret_env_name(key)
    ))
}

fn add_auth_placeholders(collection: &LoadedCollection, globals: &mut Vec<Variable>) {
    let auths = collection
        .requests
        .iter()
        .map(|request| &request.auth)
        .chain(std::iter::once(&collection.auth));
    for auth in auths {
        for value in [
            &auth.password,
            &auth.token,
            &auth.api_key_value,
            &auth.oauth_client_secret,
        ] {
            let Some(key) = auth_placeholder(value) else {
                continue;
            };
            if !globals.iter().any(|variable| variable.key == key) {
                globals.push(Variable {
                    key: key.to_string(),
                    value: String::new(),
                    enabled: true,
                    secret: true,
                });
            }
        }
    }
}

fn secret_accounts(
    scope: SecretScope,
    key: &str,
    environment_id: Option<&str>,
    request_id: Option<&str>,
) -> Vec<String> {
    let globals = format!("api.globals.{key}");
    let environment = environment_id
        .filter(|id| !id.trim().is_empty())
        .map(|id| format!("api.environment.{id}.{key}"));
    let request = request_id
        .filter(|id| !id.trim().is_empty())
        .map(|id| format!("api.request.{id}.{key}"));
    match scope {
        SecretScope::Request => request
            .into_iter()
            .chain(environment.clone())
            .chain(std::iter::once(globals))
            .collect(),
        SecretScope::Environment | SecretScope::Collection => environment
            .into_iter()
            .chain(std::iter::once(globals))
            .collect(),
        SecretScope::Globals => vec![globals],
    }
}

/// Resolves empty/secret variables once per run. Values are only placed in the
/// in-memory scope; warnings name variables and accounts, never values.
struct SecretResolver<'a> {
    options: &'a SecretOptions,
    cache: HashMap<String, Result<String, KeychainError>>,
    failed_accounts: BTreeSet<String>,
    warned_missing: BTreeSet<String>,
    warnings: Vec<String>,
}

impl<'a> SecretResolver<'a> {
    fn new(options: &'a SecretOptions) -> Self {
        Self {
            options,
            cache: HashMap::new(),
            failed_accounts: BTreeSet::new(),
            warned_missing: BTreeSet::new(),
            warnings: Vec::new(),
        }
    }

    fn explicit(&self, key: &str) -> Option<String> {
        let name = secret_env_name(key);
        if let Ok(value) = std::env::var(&name) {
            if !value.is_empty() {
                return Some(value);
            }
        }
        self.options
            .overrides
            .get(key)
            .filter(|value| !value.is_empty())
            .cloned()
    }

    fn lookup(&mut self, account: &str) -> Option<String> {
        if !self.options.mode.uses_keychain() {
            return None;
        }
        let keychain = self.options.keychain.as_ref()?;
        if let Some(cached) = self.cache.get(account) {
            return match cached {
                Ok(value) if !value.is_empty() => Some(value.clone()),
                _ => None,
            };
        }
        let result = keychain.find_generic_password(account);
        if let Err(KeychainError::Failed(message)) = &result {
            if self.failed_accounts.insert(account.to_string()) {
                self.warnings.push(format!(
                    "Keychain lookup for account {account} failed ({message}); continuing without it."
                ));
            }
        }
        let resolved = match &result {
            Ok(value) if !value.is_empty() => Some(value.clone()),
            _ => None,
        };
        self.cache.insert(account.to_string(), result);
        resolved
    }

    fn resolve_variables(
        &mut self,
        variables: &mut [Variable],
        scope: SecretScope,
        environment_id: Option<&str>,
        request_id: Option<&str>,
    ) {
        for variable in variables {
            if !variable.enabled || variable.key.trim().is_empty() {
                continue;
            }
            let key = variable.key.trim().to_string();
            if let Some(value) = self.explicit(&key) {
                variable.value = value;
                variable.secret = true;
                continue;
            }
            if !variable.value.is_empty() {
                continue;
            }
            let accounts = secret_accounts(scope, &key, environment_id, request_id);
            let mut resolved = None;
            for account in &accounts {
                if let Some(value) = self.lookup(account) {
                    resolved = Some(value);
                    break;
                }
            }
            if let Some(value) = resolved {
                variable.value = value;
                variable.secret = true;
                continue;
            }
            if variable.secret && self.warned_missing.insert(key.clone()) {
                let checked_keychain =
                    self.options.mode.uses_keychain() && self.options.keychain.is_some();
                let sources = if checked_keychain {
                    format!(
                        "HTK_SECRET_{}, --secrets-file and Keychain ({})",
                        upper_snake(&key),
                        accounts.join(", ")
                    )
                } else {
                    format!("HTK_SECRET_{} and --secrets-file", upper_snake(&key))
                };
                self.warnings.push(format!(
                    "Secret variable \"{key}\" has no value; checked {sources}. \
                     It stays unset and references are sent literally."
                ));
            }
        }
    }

    fn take_warnings(&mut self) -> Vec<String> {
        std::mem::take(&mut self.warnings)
    }
}

struct VariableScope {
    values: BTreeMap<String, String>,
    unresolved: BTreeSet<String>,
}

impl VariableScope {
    fn new() -> Self {
        Self {
            values: BTreeMap::new(),
            unresolved: BTreeSet::new(),
        }
    }

    fn insert_variables(&mut self, variables: &[Variable]) {
        for variable in variables {
            let key = variable.key.trim();
            if !variable.enabled || key.is_empty() {
                continue;
            }
            if variable.secret && variable.value.is_empty() {
                // Secrets live in the macOS Keychain on the desktop; the
                // headless runner can only use a plaintext value if one was
                // provided. An empty secret stays unresolved.
                continue;
            }
            self.values.insert(key.to_string(), variable.value.clone());
        }
    }

    fn insert(&mut self, key: &str, value: String) {
        self.values.insert(key.to_string(), value);
    }

    fn resolve(&mut self, input: &str) -> String {
        let mut visiting = BTreeSet::new();
        self.resolve_depth(input, 0, &mut visiting)
    }

    fn resolve_depth(
        &mut self,
        input: &str,
        depth: usize,
        visiting: &mut BTreeSet<String>,
    ) -> String {
        if !input.contains("{{") || depth > VARIABLE_MAX_DEPTH {
            return input.to_string();
        }
        let pattern = variable_pattern();
        let mut out = String::with_capacity(input.len());
        let mut last = 0;
        for capture in pattern.captures_iter(input) {
            let Some(matched) = capture.get(0) else {
                continue;
            };
            out.push_str(&input[last..matched.start()]);
            last = matched.end();
            let escaped = capture.get(1).is_some();
            let name = capture
                .get(2)
                .map(|name| name.as_str().trim().to_string())
                .unwrap_or_default();
            if name.is_empty() {
                out.push_str(matched.as_str());
                continue;
            }
            if escaped {
                out.push_str("{{");
                out.push_str(&name);
                out.push_str("}}");
                continue;
            }
            let Some(value) = self.values.get(&name).cloned() else {
                self.unresolved.insert(name.clone());
                out.push_str("{{");
                out.push_str(&name);
                out.push_str("}}");
                continue;
            };
            if !value.contains("{{") {
                out.push_str(&value);
                continue;
            }
            if visiting.contains(&name) {
                self.unresolved.insert(name.clone());
                out.push_str("{{");
                out.push_str(&name);
                out.push_str("}}");
                continue;
            }
            visiting.insert(name.clone());
            let resolved = self.resolve_depth(&value, depth + 1, visiting);
            visiting.remove(&name);
            out.push_str(&resolved);
        }
        out.push_str(&input[last..]);
        out
    }

    fn warnings(&self) -> Vec<String> {
        self.unresolved
            .iter()
            .map(|name| format!("Variable {{{{{name}}}}} is not defined; it was sent literally."))
            .collect()
    }
}

fn build_scope(
    globals: &[Variable],
    collection: &LoadedCollection,
    environment: Option<&LoadedEnvironment>,
    run_scope: &BTreeMap<String, String>,
    request: &RequestNode,
) -> VariableScope {
    let mut scope = VariableScope::new();
    scope.insert_variables(globals);
    scope.insert_variables(&collection.variables);
    if let Some(environment) = environment {
        scope.insert_variables(&environment.variables);
    }
    for (name, value) in run_scope {
        scope.insert(name, value.clone());
    }
    scope.insert_variables(&request.variables);
    scope
}

// ---------------------------------------------------------------------------
// Request execution
// ---------------------------------------------------------------------------

struct RequestOutcome {
    report: RequestReport,
    assertions: Vec<AssertionResult>,
    extracted: BTreeMap<String, String>,
    passed: bool,
    /// The completed response, when the request reached the transport.
    response: Option<ApiResponse>,
    /// True only when the request document could not be built into a spec.
    config_error: bool,
}

#[allow(clippy::too_many_arguments)]
async fn execute_request(
    client: &ApiClient,
    request: &RequestNode,
    collection: &LoadedCollection,
    environment: Option<&LoadedEnvironment>,
    globals: &[Variable],
    run_scope: &BTreeMap<String, String>,
    options: &RunOptions,
    oauth: &mut OAuthCache,
    redactor: &mut SecretRedactor,
    global_warnings: &mut Vec<String>,
) -> RequestOutcome {
    let mut scope = build_scope(globals, collection, environment, run_scope, request);
    let method = scope.resolve(&request.method);
    let url = scope.resolve(&request.url);
    let mut headers: Vec<(String, String)> = request
        .headers
        .iter()
        .filter(|header| header.enabled && !header.key.trim().is_empty())
        .map(|header| (scope.resolve(&header.key), scope.resolve(&header.value)))
        .collect();
    let params: Vec<(String, String)> = request
        .params
        .iter()
        .filter(|param| param.enabled && !param.key.trim().is_empty())
        .map(|param| (scope.resolve(&param.key), scope.resolve(&param.value)))
        .collect();
    let body = resolved_body(&request.body, &mut scope);
    let mut settings = resolved_settings(&request.settings, &mut scope);
    if let Some(timeout) = options.timeout_ms {
        settings.timeout_ms = timeout;
    }
    if let Some(version) = &options.http_version {
        settings.http_version = version.trim().to_ascii_lowercase();
    }
    let collection_auth = collection.auth.resolved(&mut scope);
    let auth = request
        .auth
        .resolved(&mut scope)
        .effective(&collection_auth);

    // Authorization/API-key rows are added exactly like the desktop client.
    let mut authorization: Option<String> = None;
    // Never send a placeholder as if it were the password or token.
    let mut auth_error = missing_auth_value(&auth);
    match auth.kind {
        _ if auth_error.is_some() => {}
        AuthType::Basic => {
            let encoded = base64::engine::general_purpose::STANDARD
                .encode(format!("{}:{}", auth.username, auth.password));
            authorization = Some(format!("Basic {encoded}"));
        }
        AuthType::Bearer => {
            if !auth.token.is_empty() {
                authorization = Some(format!("Bearer {}", auth.token));
            }
        }
        AuthType::OAuth2 => match oauth.authorization(client, &auth, redactor).await {
            Ok(value) => authorization = Some(value),
            Err(error) => auth_error = Some(error),
        },
        _ => {}
    }
    if let Some(value) = &authorization {
        ensure_header(&mut headers, "Authorization", value.clone());
    }
    let mut url = merge_url_params(&url, &params);
    if auth.kind == AuthType::ApiKey && !auth.api_key_name.is_empty() {
        if auth.api_key_in_header {
            ensure_header(&mut headers, &auth.api_key_name, auth.api_key_value.clone());
        } else {
            let separator = if url.contains('?') { '&' } else { '?' };
            url.push(separator);
            url.push_str(&encode_query_component(&auth.api_key_name));
            url.push('=');
            url.push_str(&encode_query_component(&auth.api_key_value));
        }
    }
    if let Some(content_type) = implied_content_type(&body) {
        ensure_header(&mut headers, "Content-Type", content_type.to_string());
    }

    let mut warnings = scope.warnings();
    let report_url = redact_api_url(&url);
    if let Some(error) = auth_error {
        warnings.push(error.clone());
        global_warnings.push(format!("{}: {error}", request.name));
        return RequestOutcome {
            report: RequestReport {
                name: request.name.clone(),
                method,
                url: report_url,
                status: 0,
                duration_ms: 0,
                passed: false,
                error: Some(error),
                assertions: Vec::new(),
                extractions: Vec::new(),
                warnings,
            },
            assertions: Vec::new(),
            extracted: BTreeMap::new(),
            passed: false,
            response: None,
            config_error: false,
        };
    }

    redactor.collect_auth(&auth, authorization.as_deref());
    for (name, value) in &headers {
        redactor.collect_header(name, value);
    }
    for variable in globals.iter().chain(collection.variables.iter()).chain(
        environment
            .map(|environment| environment.variables.iter())
            .into_iter()
            .flatten(),
    ) {
        if variable.secret && !variable.value.is_empty() {
            redactor.add(&variable.value);
        }
    }
    for variable in &request.variables {
        if variable.secret && !variable.value.is_empty() {
            redactor.add(&variable.value);
        }
    }
    for value in run_scope.values() {
        // Iteration data often carries credentials (tokens, passwords).
        redactor.add(value);
    }

    let mut spec_warnings = Vec::new();
    let spec_json = build_request_document(
        &method,
        &url,
        &headers,
        &body,
        &settings,
        &auth,
        &collection.id,
        &mut spec_warnings,
    );
    warnings.extend(spec_warnings);
    let max_body = client.max_body_bytes();
    let spec = match RequestSpec::parse_with_limits(&spec_json, max_body) {
        Ok(spec) => spec,
        Err(error) => {
            let message = format!("invalid request: {error:#}");
            warnings.push(message.clone());
            global_warnings.push(format!("{}: {message}", request.name));
            return RequestOutcome {
                report: RequestReport {
                    name: request.name.clone(),
                    method,
                    url: report_url,
                    status: 0,
                    duration_ms: 0,
                    passed: false,
                    error: Some(message),
                    assertions: Vec::new(),
                    extractions: Vec::new(),
                    warnings,
                },
                assertions: Vec::new(),
                extracted: BTreeMap::new(),
                passed: false,
                response: None,
                config_error: true,
            };
        }
    };

    let response = client.send(&spec).await;
    let assertions = evaluate_assertions(
        &request.tests,
        &response,
        MAX_ASSERTIONS,
        MAX_ASSERTION_JSON_BYTES,
    );
    let assertion_failed = assertions.iter().any(|result| !result.passed);
    let mut extractions = Vec::new();
    let mut extracted = BTreeMap::new();
    if response.error.is_none() {
        extract_values(
            &request.extract,
            &response,
            &mut scope,
            &mut extracted,
            &mut extractions,
            &mut warnings,
        );
    } else if !request.extract.is_empty() {
        warnings.push(
            "Extraction skipped because the request did not complete successfully.".to_string(),
        );
    }
    let passed = response.error.is_none() && !assertion_failed;
    if let Some(error) = &response.error {
        global_warnings.push(format!("{}: {error}", request.name));
    }
    RequestOutcome {
        report: RequestReport {
            name: request.name.clone(),
            method,
            url: redact_api_url(&response.final_url),
            status: response.status,
            duration_ms: response.duration_ms,
            passed,
            error: response.error.clone(),
            assertions: assertions.clone(),
            extractions,
            warnings,
        },
        assertions,
        extracted,
        passed,
        response: Some(response),
        config_error: false,
    }
}

fn resolved_body(body: &Body, scope: &mut VariableScope) -> Body {
    Body {
        mode: body.mode,
        text: scope.resolve(&body.text),
        base64: scope.resolve(&body.base64),
        graphql_variables: scope.resolve(&body.graphql_variables),
        multipart: body
            .multipart
            .iter()
            .map(|field| MultipartField {
                name: scope.resolve(&field.name),
                value: scope.resolve(&field.value),
                path: scope.resolve(&field.path),
                filename: scope.resolve(&field.filename),
                content_type: scope.resolve(&field.content_type),
                is_file: field.is_file,
                enabled: field.enabled,
            })
            .collect(),
    }
}

fn resolved_settings(settings: &Settings, scope: &mut VariableScope) -> Settings {
    let timeout = scope.resolve(&settings.timeout_ms.to_string());
    let timeout_ms = timeout
        .trim()
        .parse::<i64>()
        .map(|value| value.clamp(1, 600_000))
        .unwrap_or(settings.timeout_ms as i64) as u64;
    let redirects = scope.resolve(&settings.max_redirects.to_string());
    let max_redirects = redirects
        .trim()
        .parse::<i64>()
        .map(|value| value.clamp(0, 50))
        .unwrap_or(settings.max_redirects as i64) as usize;
    let http_version = scope.resolve(&settings.http_version).to_ascii_lowercase();
    Settings {
        timeout_ms,
        follow_redirects: settings.follow_redirects,
        max_redirects,
        http_version: if matches!(http_version.as_str(), "auto" | "h1" | "h2" | "h3") {
            http_version
        } else {
            "auto".to_string()
        },
        verify_tls: settings.verify_tls,
        cookies: settings.cookies,
    }
}

fn implied_content_type(body: &Body) -> Option<&'static str> {
    match body.mode {
        BodyMode::Json | BodyMode::Graphql => Some("application/json"),
        BodyMode::Base64 => Some("application/octet-stream"),
        _ => None,
    }
}

fn ensure_header(headers: &mut Vec<(String, String)>, name: &str, value: String) {
    if headers
        .iter()
        .any(|(existing, _)| existing.eq_ignore_ascii_case(name))
    {
        return;
    }
    headers.push((name.to_string(), value));
}

#[allow(clippy::too_many_arguments)]
fn build_request_document(
    method: &str,
    url: &str,
    headers: &[(String, String)],
    body: &Body,
    settings: &Settings,
    auth: &Auth,
    context_id: &str,
    warnings: &mut Vec<String>,
) -> String {
    let headers: Vec<Value> = headers
        .iter()
        .map(|(name, value)| json!({"name": name, "value": value}))
        .collect();
    let body = body_wire_json(body, warnings);
    let settings = json!({
        "timeout_ms": settings.timeout_ms,
        "follow_redirects": settings.follow_redirects,
        "max_redirects": settings.max_redirects,
        "http_version": settings.http_version,
        "verify_tls": settings.verify_tls,
        "cookies": settings.cookies,
    });
    let mut document = json!({
        "method": method.to_ascii_uppercase(),
        "url": url,
        "headers": headers,
        "body": body,
        "settings": settings,
    });
    if !context_id.trim().is_empty() {
        document["context_id"] = Value::String(context_id.trim().to_string());
    }
    if auth.kind == AuthType::Digest {
        document["auth"] = json!({
            "type": "digest",
            "username": auth.username,
            "password": auth.password,
        });
    }
    document.to_string()
}

fn body_wire_json(body: &Body, warnings: &mut Vec<String>) -> Value {
    match body.mode {
        BodyMode::None => json!({"mode": "none"}),
        BodyMode::Raw => json!({"mode": "raw", "text": body.text}),
        BodyMode::Json => json!({"mode": "json", "text": body.text}),
        BodyMode::Base64 => json!({"mode": "base64", "base64": body.base64}),
        BodyMode::Multipart => {
            let fields: Vec<Value> = body
                .multipart
                .iter()
                .filter(|field| field.enabled && !field.name.is_empty())
                .map(|field| {
                    if field.is_file {
                        let mut field_json = json!({"name": field.name, "path": field.path});
                        if !field.filename.is_empty() {
                            field_json["filename"] = Value::String(field.filename.clone());
                        }
                        if !field.content_type.is_empty() {
                            field_json["content_type"] = Value::String(field.content_type.clone());
                        }
                        field_json
                    } else {
                        json!({"name": field.name, "value": field.value})
                    }
                })
                .collect();
            json!({"mode": "multipart", "multipart": {"fields": fields}})
        }
        BodyMode::Graphql => {
            let variables = if body.graphql_variables.trim().is_empty() {
                Value::Object(serde_json::Map::new())
            } else {
                match serde_json::from_str::<Value>(&body.graphql_variables) {
                    Ok(value) => value,
                    Err(error) => {
                        warnings.push(format!(
                            "GraphQL variables are not valid JSON ({error}); sending empty variables."
                        ));
                        Value::Object(serde_json::Map::new())
                    }
                }
            };
            let text = json!({"query": body.text, "variables": variables}).to_string();
            json!({"mode": "graphql", "text": text})
        }
    }
}

fn extract_values(
    specs: &[ExtractSpec],
    response: &ApiResponse,
    scope: &mut VariableScope,
    extracted: &mut BTreeMap<String, String>,
    reports: &mut Vec<ExtractionReport>,
    warnings: &mut Vec<String>,
) {
    for spec in specs {
        let name = scope.resolve(&spec.name);
        let path = scope.resolve(&spec.path);
        let source = match spec.source {
            ExtractSource::Json => "json",
            ExtractSource::Header => "header",
            ExtractSource::Status => "status",
        };
        let outcome = match spec.source {
            ExtractSource::Status => Ok(response.status.to_string()),
            ExtractSource::Header => {
                let found = response
                    .headers
                    .iter()
                    .find(|(header, _)| header.eq_ignore_ascii_case(path.trim()))
                    .map(|(_, value)| value.clone());
                found.ok_or_else(|| format!("header \"{path}\" is missing"))
            }
            ExtractSource::Json => {
                if response.body.len() > MAX_ASSERTION_JSON_BYTES {
                    Err(format!(
                        "response body is {} bytes, above the {} byte JSON parse cap",
                        response.body.len(),
                        MAX_ASSERTION_JSON_BYTES
                    ))
                } else {
                    let text = String::from_utf8_lossy(&response.body);
                    let text = text.strip_prefix('\u{feff}').unwrap_or(&text);
                    match serde_json::from_str::<Value>(text) {
                        Ok(document) => match resolve_json_path(&document, &path) {
                            JsonPathResolution::Found(value) => Ok(json_scalar_text(value)),
                            JsonPathResolution::Missing => {
                                Err(format!("JSON path \"{path}\" was not found"))
                            }
                            JsonPathResolution::Invalid(error) => Err(error),
                        },
                        Err(error) => Err(format!("response body is not valid JSON: {error}")),
                    }
                }
            }
        };
        match outcome {
            Ok(value) if !value.is_empty() => {
                scope.insert(&name, value.clone());
                extracted.insert(name.clone(), value);
                reports.push(ExtractionReport {
                    name,
                    source: source.to_string(),
                    path: path.trim().to_string(),
                    ok: true,
                    warning: None,
                });
            }
            Ok(_) => {
                let warning = format!("extracted value for \"{name}\" is empty");
                warnings.push(warning.clone());
                reports.push(ExtractionReport {
                    name,
                    source: source.to_string(),
                    path: path.trim().to_string(),
                    ok: false,
                    warning: Some(warning),
                });
            }
            Err(error) => {
                warnings.push(format!("extract \"{name}\": {error}"));
                reports.push(ExtractionReport {
                    name,
                    source: source.to_string(),
                    path: path.trim().to_string(),
                    ok: false,
                    warning: Some(error),
                });
            }
        }
    }
}

fn json_scalar_text(value: &Value) -> String {
    match value {
        Value::String(text) => text.clone(),
        Value::Null => "null".to_string(),
        other => other.to_string(),
    }
}

/// Split a URL from its decoded query rows, as a saved request stores them.
pub fn split_api_url(url: &str) -> (String, Vec<(String, String)>) {
    let (base, rows) = split_url_query(url);
    (
        base,
        rows.into_iter().map(|row| (row.key, row.value)).collect(),
    )
}

fn split_url_query(url: &str) -> (String, Vec<KeyValue>) {
    let trimmed = url.trim();
    if trimmed.is_empty() {
        return (String::new(), Vec::new());
    }
    let (without_fragment, fragment) = match trimmed.split_once('#') {
        Some((base, fragment)) => (base, format!("#{fragment}")),
        None => (trimmed, String::new()),
    };
    let Some((base, query)) = without_fragment.split_once('?') else {
        return (format!("{without_fragment}{fragment}"), Vec::new());
    };
    let params = query
        .split('&')
        .filter(|pair| !pair.is_empty())
        .map(|pair| {
            let (raw_key, raw_value) = pair.split_once('=').unwrap_or((pair, ""));
            KeyValue {
                key: decode_query_component(raw_key),
                value: decode_query_component(raw_value),
                enabled: true,
            }
        })
        .collect();
    (format!("{base}{fragment}"), params)
}

fn merge_url_params(url: &str, params: &[(String, String)]) -> String {
    if params.is_empty() {
        return url.to_string();
    }
    let (base, _) = split_url_query(url);
    let (path, fragment) = match base.split_once('#') {
        Some((path, fragment)) => (path, format!("#{fragment}")),
        None => (base.as_str(), String::new()),
    };
    let query = params
        .iter()
        .map(|(key, value)| {
            format!(
                "{}={}",
                encode_query_component(key),
                encode_query_component(value)
            )
        })
        .collect::<Vec<_>>()
        .join("&");
    format!("{path}?{query}{fragment}")
}

fn encode_query_component(value: &str) -> String {
    let mut encoded = String::with_capacity(value.len());
    for byte in value.bytes() {
        match byte {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'.' | b'_' | b'~' => {
                encoded.push(byte as char)
            }
            b' ' => encoded.push('+'),
            other => encoded.push_str(&format!("%{other:02X}")),
        }
    }
    encoded.replace("%7B%7B", "{{").replace("%7D%7D", "}}")
}

fn decode_query_component(value: &str) -> String {
    let bytes = value.as_bytes();
    let mut decoded = Vec::with_capacity(bytes.len());
    let mut index = 0;
    while index < bytes.len() {
        match bytes[index] {
            b'+' => {
                decoded.push(b' ');
                index += 1;
            }
            b'%' if index + 2 < bytes.len() => {
                let hex = std::str::from_utf8(&bytes[index + 1..index + 3]).unwrap_or_default();
                if let Ok(byte) = u8::from_str_radix(hex, 16) {
                    decoded.push(byte);
                    index += 3;
                } else {
                    decoded.push(bytes[index]);
                    index += 1;
                }
            }
            byte => {
                decoded.push(byte);
                index += 1;
            }
        }
    }
    String::from_utf8_lossy(&decoded).into_owned()
}

// ---------------------------------------------------------------------------
// OAuth 2.0
// ---------------------------------------------------------------------------

struct OAuthCache {
    tokens: HashMap<String, (String, Instant)>,
}

impl OAuthCache {
    fn new() -> Self {
        Self {
            tokens: HashMap::new(),
        }
    }

    async fn authorization(
        &mut self,
        client: &ApiClient,
        auth: &Auth,
        redactor: &mut SecretRedactor,
    ) -> Result<String, String> {
        if auth.oauth_token_url.trim().is_empty() {
            return Err("OAuth 2.0 token URL is empty.".to_string());
        }
        redactor.add(&auth.oauth_client_secret);
        redactor.add(&auth.password);
        let key = [
            auth.oauth_token_url.as_str(),
            auth.oauth_client_id.as_str(),
            auth.oauth_client_secret.as_str(),
            auth.oauth_scope.as_str(),
            match auth.oauth_grant {
                OAuthGrant::ClientCredentials => "client_credentials",
                OAuthGrant::Password => "password",
            },
            auth.username.as_str(),
            auth.password.as_str(),
        ]
        .join("\u{0}");
        if let Some((value, expires_at)) = self.tokens.get(&key) {
            if Instant::now() < *expires_at {
                return Ok(value.clone());
            }
        }
        let mut form: Vec<(&str, &str)> = vec![(
            "grant_type",
            match auth.oauth_grant {
                OAuthGrant::ClientCredentials => "client_credentials",
                OAuthGrant::Password => "password",
            },
        )];
        if !auth.oauth_client_id.is_empty() {
            form.push(("client_id", auth.oauth_client_id.as_str()));
        }
        if !auth.oauth_client_secret.is_empty() {
            form.push(("client_secret", auth.oauth_client_secret.as_str()));
        }
        if !auth.oauth_scope.is_empty() {
            form.push(("scope", auth.oauth_scope.as_str()));
        }
        if auth.oauth_grant == OAuthGrant::Password {
            form.push(("username", auth.username.as_str()));
            form.push(("password", auth.password.as_str()));
        }
        let body = form
            .iter()
            .map(|(key, value)| {
                format!(
                    "{}={}",
                    encode_query_component(key),
                    encode_query_component(value)
                )
            })
            .collect::<Vec<_>>()
            .join("&");
        let document = json!({
            "method": "POST",
            "url": auth.oauth_token_url,
            "headers": [
                {"name": "Content-Type", "value": "application/x-www-form-urlencoded"},
                {"name": "Accept", "value": "application/json"},
            ],
            "body": {"mode": "raw", "text": body},
            "settings": {
                "timeout_ms": 30000,
                "follow_redirects": true,
                "max_redirects": 0,
                "http_version": "auto",
                "verify_tls": true,
                "cookies": false,
            },
        })
        .to_string();
        let spec = RequestSpec::parse(&document)
            .map_err(|error| format!("OAuth 2.0 token request is invalid: {error:#}"))?;
        let response = client.send(&spec).await;
        if let Some(error) = &response.error {
            return Err(format!("OAuth 2.0 token request failed: {error}"));
        }
        let text = String::from_utf8_lossy(&response.body);
        if !(200..300).contains(&response.status) {
            let snippet = preview_text(&text, 160);
            return Err(format!(
                "OAuth 2.0 token endpoint returned HTTP {}{}",
                response.status,
                if snippet.is_empty() {
                    ".".to_string()
                } else {
                    format!(": {snippet}")
                }
            ));
        }
        let decoded: Value = serde_json::from_str(&text)
            .map_err(|_| "OAuth 2.0 token endpoint did not return JSON.".to_string())?;
        let Some(object) = decoded.as_object() else {
            return Err("OAuth 2.0 token endpoint returned a non-object JSON body.".to_string());
        };
        let access_token = object
            .get("access_token")
            .and_then(Value::as_str)
            .filter(|token| !token.is_empty());
        let Some(access_token) = access_token else {
            let error = object
                .get("error")
                .and_then(Value::as_str)
                .unwrap_or_default();
            return Err(if error.is_empty() {
                "OAuth 2.0 token response has no access_token.".to_string()
            } else {
                format!("OAuth 2.0 token endpoint error: {error}")
            });
        };
        let token_type = object
            .get("token_type")
            .and_then(Value::as_str)
            .filter(|value| !value.is_empty())
            .unwrap_or("Bearer");
        let header_value = format!("{token_type} {access_token}");
        redactor.add(access_token);
        redactor.add(&header_value);
        let expires_in = object
            .get("expires_in")
            .and_then(|value| match value {
                Value::Number(number) => number.as_u64(),
                Value::String(text) => text.trim().parse().ok(),
                _ => None,
            })
            .unwrap_or(0);
        if expires_in > 0 {
            let lifetime = expires_in.saturating_sub(OAUTH_CACHE_SKEW_SECS).max(1);
            self.tokens.insert(
                key,
                (
                    header_value.clone(),
                    Instant::now() + Duration::from_secs(lifetime),
                ),
            );
        }
        Ok(header_value)
    }
}

// ---------------------------------------------------------------------------
// Assertions (faithful port of lib/src/api/assertions.dart)
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum AssertionType {
    Status,
    Duration,
    Header,
    Body,
    ContentType,
}

impl AssertionType {
    fn parse(name: &str) -> Option<Self> {
        match name {
            "status" => Some(Self::Status),
            "duration" => Some(Self::Duration),
            "header" => Some(Self::Header),
            "body" => Some(Self::Body),
            "contentType" | "content_type" | "content-type" => Some(Self::ContentType),
            _ => None,
        }
    }

    fn label(self) -> &'static str {
        match self {
            Self::Status => "Status",
            Self::Duration => "Response time",
            Self::Header => "Header",
            Self::Body => "Body",
            Self::ContentType => "Content type",
        }
    }

    fn operators(self) -> &'static [AssertionOperator] {
        use AssertionOperator as Operator;
        match self {
            Self::Status => &[Operator::Equals, Operator::InRange, Operator::OneOf],
            Self::Duration => &[Operator::LessThan, Operator::AtMost],
            Self::Header => &[Operator::Exists, Operator::Equals, Operator::Contains],
            Self::Body => &[
                Operator::Contains,
                Operator::EqualsJson,
                Operator::JsonPathExists,
                Operator::JsonPathEquals,
                Operator::JsonPathContains,
            ],
            Self::ContentType => &[Operator::Contains],
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum AssertionOperator {
    Equals,
    InRange,
    OneOf,
    LessThan,
    AtMost,
    Exists,
    Contains,
    EqualsJson,
    JsonPathExists,
    JsonPathEquals,
    JsonPathContains,
}

impl AssertionOperator {
    fn parse(name: &str) -> Option<Self> {
        match name {
            "equals" => Some(Self::Equals),
            "inRange" => Some(Self::InRange),
            "oneOf" => Some(Self::OneOf),
            "lessThan" => Some(Self::LessThan),
            "atMost" => Some(Self::AtMost),
            "exists" => Some(Self::Exists),
            "contains" => Some(Self::Contains),
            "equalsJson" => Some(Self::EqualsJson),
            "jsonPathExists" => Some(Self::JsonPathExists),
            "jsonPathEquals" => Some(Self::JsonPathEquals),
            "jsonPathContains" => Some(Self::JsonPathContains),
            _ => None,
        }
    }

    fn name(self) -> &'static str {
        match self {
            Self::Equals => "equals",
            Self::InRange => "inRange",
            Self::OneOf => "oneOf",
            Self::LessThan => "lessThan",
            Self::AtMost => "atMost",
            Self::Exists => "exists",
            Self::Contains => "contains",
            Self::EqualsJson => "equalsJson",
            Self::JsonPathExists => "jsonPathExists",
            Self::JsonPathEquals => "jsonPathEquals",
            Self::JsonPathContains => "jsonPathContains",
        }
    }

    fn label(self) -> &'static str {
        match self {
            Self::InRange => "in range / class",
            Self::OneOf => "one of",
            Self::LessThan => "less than",
            Self::AtMost => "at most",
            other => other.name(),
        }
    }
}

#[derive(Debug, Clone)]
struct Assertion {
    id: String,
    name: String,
    kind: AssertionType,
    target: String,
    operator: AssertionOperator,
    expected: String,
    enabled: bool,
}

impl Assertion {
    fn display_name(&self) -> String {
        if !self.name.trim().is_empty() {
            return self.name.trim().to_string();
        }
        describe_assertion(self)
    }
}

fn expected_text(value: Option<&Value>) -> String {
    match value {
        None | Some(Value::Null) => String::new(),
        Some(Value::String(text)) => text.clone(),
        Some(Value::Number(number)) => number.to_string(),
        Some(Value::Bool(value)) => value.to_string(),
        Some(other) => serde_json::to_string(other).unwrap_or_else(|_| other.to_string()),
    }
}

fn enabled_value(value: Option<&Value>) -> bool {
    match value {
        Some(Value::Bool(value)) => *value,
        Some(Value::Number(number)) => number.as_f64().unwrap_or(0.0) != 0.0,
        Some(Value::String(text)) => !matches!(text.to_ascii_lowercase().as_str(), "false" | "0"),
        _ => true,
    }
}

fn parse_assertion(
    map: &serde_json::Map<String, Value>,
    warnings: &mut Vec<String>,
) -> Option<Assertion> {
    let raw_type = text(map.get("type")).trim().to_string();
    let kind = AssertionType::parse(&raw_type).unwrap_or_else(|| {
        if !raw_type.is_empty() {
            warnings.push(format!(
                "Unsupported assertion type \"{raw_type}\"; using status."
            ));
        }
        AssertionType::Status
    });
    let raw_operator = text(map.get("operator")).trim().to_string();
    let operator = AssertionOperator::parse(&raw_operator)
        .filter(|operator| kind.operators().contains(operator))
        .unwrap_or_else(|| {
            if !raw_operator.is_empty() {
                warnings.push(format!(
                    "Assertion operator \"{raw_operator}\" is not valid for {}; using {}.",
                    kind.label(),
                    kind.operators()[0].name()
                ));
            }
            kind.operators()[0]
        });
    Some(Assertion {
        id: text(map.get("id")).trim().to_string(),
        name: text(map.get("name")),
        kind,
        target: text(map.get("target")),
        operator,
        expected: expected_text(map.get("expected")),
        enabled: enabled_value(map.get("enabled")),
    })
}

fn describe_assertion(assertion: &Assertion) -> String {
    let target = assertion.target.trim();
    let expected = assertion.expected.trim();
    match assertion.kind {
        AssertionType::Status => match assertion.operator {
            AssertionOperator::InRange => format!("Status in {target}"),
            AssertionOperator::OneOf => format!("Status one of [{expected}]"),
            _ => format!("Status equals {expected}"),
        },
        AssertionType::Duration => format!(
            "Response time {} {} ms",
            assertion.operator.label(),
            expected
        ),
        AssertionType::Header => {
            let value = if expected.is_empty() {
                String::new()
            } else {
                format!(" \"{expected}\"")
            };
            format!("Header \"{target}\" {}{value}", assertion.operator.label())
        }
        AssertionType::Body => match assertion.operator {
            AssertionOperator::Contains => format!("Body contains \"{expected}\""),
            AssertionOperator::EqualsJson => "Body equals JSON".to_string(),
            AssertionOperator::JsonPathExists => format!("Body path \"{target}\" exists"),
            AssertionOperator::JsonPathEquals => {
                format!("Body path \"{target}\" equals {expected}")
            }
            AssertionOperator::JsonPathContains => {
                format!("Body path \"{target}\" contains {expected}")
            }
            other => format!("Body {} {expected}", other.label()),
        },
        AssertionType::ContentType => format!("Content type contains \"{expected}\""),
    }
}

/// Evaluate enabled assertions against a completed response.
fn evaluate_assertions(
    assertions: &[Assertion],
    response: &ApiResponse,
    max_assertions: usize,
    max_json_bytes: usize,
) -> Vec<AssertionResult> {
    let enabled: Vec<&Assertion> = assertions
        .iter()
        .filter(|assertion| assertion.enabled)
        .collect();
    let cap = max_assertions;
    let runnable = if enabled.len() > cap {
        &enabled[..cap]
    } else {
        &enabled[..]
    };
    let context = AssertionContext {
        status: response.status as i64,
        duration_ms: response.duration_ms as i64,
        headers: &response.headers,
        body: &response.body,
        max_json_bytes,
    };
    let mut results = Vec::with_capacity(runnable.len() + 1);
    for assertion in runnable {
        results.push(evaluate_assertion(assertion, &context));
    }
    if enabled.len() > cap {
        let skipped = enabled.len() - cap;
        results.push(AssertionResult {
            id: String::new(),
            name: "Assertion limit".to_string(),
            passed: false,
            expected: format!("at most {cap} enabled assertions"),
            actual: format!("{} enabled", enabled.len()),
            description: format!(
                "Only the first {cap} enabled assertions were evaluated; \
                 {skipped} assertion{} skipped.",
                if skipped == 1 { " was" } else { "s were" }
            ),
        });
    }
    results
}

struct AssertionContext<'a> {
    status: i64,
    duration_ms: i64,
    headers: &'a [(String, String)],
    body: &'a [u8],
    max_json_bytes: usize,
}

impl AssertionContext<'_> {
    fn body_text(&self) -> String {
        String::from_utf8_lossy(self.body).into_owned()
    }

    fn header_values(&self, name: &str) -> Vec<&str> {
        let lower = name.trim().to_ascii_lowercase();
        self.headers
            .iter()
            .filter(|(header, _)| header.trim().to_ascii_lowercase() == lower)
            .map(|(_, value)| value.as_str())
            .collect()
    }

    fn content_type(&self) -> Option<String> {
        self.header_values("content-type")
            .first()
            .map(|value| value.to_string())
    }

    fn json_body(&self) -> Result<Value, String> {
        if self.max_json_bytes == 0 || self.body.len() > self.max_json_bytes {
            return Err(format!(
                "Response body is {}, above the {} JSON parse cap.",
                describe_bytes(self.body.len()),
                describe_bytes(self.max_json_bytes)
            ));
        }
        let text = self.body_text();
        let text = text.strip_prefix('\u{feff}').unwrap_or(&text);
        serde_json::from_str(text)
            .map_err(|error| format!("Response body is not valid JSON: {error}"))
    }
}

fn evaluate_assertion(assertion: &Assertion, context: &AssertionContext) -> AssertionResult {
    if !assertion.kind.operators().contains(&assertion.operator) {
        return assertion_failure(
            assertion,
            format!(
                "Operator \"{}\" is not valid for {}.",
                assertion.operator.name(),
                assertion.kind.label()
            ),
        );
    }
    match assertion.kind {
        AssertionType::Status => evaluate_status(assertion, context),
        AssertionType::Duration => evaluate_duration(assertion, context),
        AssertionType::Header => evaluate_header(assertion, context),
        AssertionType::Body => evaluate_body(assertion, context),
        AssertionType::ContentType => evaluate_content_type(assertion, context),
    }
}

fn evaluate_status(assertion: &Assertion, context: &AssertionContext) -> AssertionResult {
    let expected = assertion.expected.trim();
    match assertion.operator {
        AssertionOperator::Equals => {
            let Ok(code) = expected.parse::<i64>() else {
                return assertion_failure_with(
                    assertion,
                    format!("Status code \"{expected}\" is not an integer."),
                    expected,
                    context.status.to_string(),
                );
            };
            assertion_result(
                assertion,
                context.status == code,
                code.to_string(),
                context.status.to_string(),
                format!("Status {} is not {code}.", context.status),
            )
        }
        AssertionOperator::InRange => {
            let raw_range = if assertion.target.trim().is_empty() {
                assertion.expected.trim()
            } else {
                assertion.target.trim()
            };
            let range = match parse_status_range(raw_range) {
                Ok(range) => range,
                Err(error) => {
                    return assertion_failure_with(
                        assertion,
                        format!("Status range: {error}"),
                        raw_range,
                        context.status.to_string(),
                    );
                }
            };
            let passed = context.status >= range.min && context.status <= range.max;
            assertion_result(
                assertion,
                passed,
                range.label.clone(),
                context.status.to_string(),
                format!("Status {} is outside {}.", context.status, range.label),
            )
        }
        AssertionOperator::OneOf => {
            let codes = match parse_status_list(expected) {
                Ok(codes) => codes,
                Err(error) => {
                    return assertion_failure_with(
                        assertion,
                        format!("Status list: {error}"),
                        expected,
                        context.status.to_string(),
                    );
                }
            };
            let passed = codes.contains(&context.status);
            assertion_result(
                assertion,
                passed,
                codes
                    .iter()
                    .map(i64::to_string)
                    .collect::<Vec<_>>()
                    .join(", "),
                context.status.to_string(),
                format!("Status {} is not one of the listed codes.", context.status),
            )
        }
        _ => assertion_failure(assertion, "Unsupported status operator.".to_string()),
    }
}

fn evaluate_duration(assertion: &Assertion, context: &AssertionContext) -> AssertionResult {
    let limit = match parse_milliseconds(&assertion.expected) {
        Ok(limit) => limit,
        Err(error) => {
            return assertion_failure_with(
                assertion,
                format!("Response time: {error}"),
                assertion.expected.trim(),
                format!("{} ms", context.duration_ms),
            );
        }
    };
    let passed = match assertion.operator {
        AssertionOperator::LessThan => context.duration_ms < limit,
        AssertionOperator::AtMost => context.duration_ms <= limit,
        _ => false,
    };
    let comparison = if assertion.operator == AssertionOperator::LessThan {
        "<"
    } else {
        "≤"
    };
    assertion_result(
        assertion,
        passed,
        format!("{comparison} {limit} ms"),
        format!("{} ms", context.duration_ms),
        format!(
            "Response took {} ms, not {comparison} {limit} ms.",
            context.duration_ms
        ),
    )
}

fn evaluate_header(assertion: &Assertion, context: &AssertionContext) -> AssertionResult {
    let name = assertion.target.trim();
    if name.is_empty() {
        return assertion_failure(assertion, "Header name is empty.".to_string());
    }
    let values = context.header_values(name);
    let joined = values.join(", ");
    let expected = assertion.expected.trim();
    match assertion.operator {
        AssertionOperator::Exists => assertion_result(
            assertion,
            !values.is_empty(),
            "present".to_string(),
            if values.is_empty() {
                "(missing)".to_string()
            } else {
                joined
            },
            format!("Header \"{name}\" is missing."),
        ),
        AssertionOperator::Equals => {
            if expected.is_empty() {
                return assertion_failure_with(
                    assertion,
                    "Header value to match is empty.".to_string(),
                    expected,
                    if values.is_empty() {
                        "(missing)".to_string()
                    } else {
                        joined
                    },
                );
            }
            let passed = values.contains(&expected) || joined == expected;
            assertion_result(
                assertion,
                passed,
                expected.to_string(),
                if values.is_empty() {
                    "(missing)".to_string()
                } else {
                    joined
                },
                format!("Header \"{name}\" does not equal \"{expected}\"."),
            )
        }
        AssertionOperator::Contains => {
            if expected.is_empty() {
                return assertion_failure_with(
                    assertion,
                    "Header text to match is empty.".to_string(),
                    expected,
                    if values.is_empty() {
                        "(missing)".to_string()
                    } else {
                        joined
                    },
                );
            }
            let passed =
                values.iter().any(|value| value.contains(expected)) || joined.contains(expected);
            assertion_result(
                assertion,
                passed,
                format!("contains \"{expected}\""),
                if values.is_empty() {
                    "(missing)".to_string()
                } else {
                    joined
                },
                format!("Header \"{name}\" does not contain \"{expected}\"."),
            )
        }
        _ => assertion_failure(assertion, "Unsupported header operator.".to_string()),
    }
}

fn evaluate_body(assertion: &Assertion, context: &AssertionContext) -> AssertionResult {
    match assertion.operator {
        AssertionOperator::Contains => {
            let text = assertion.expected.trim();
            if text.is_empty() {
                return assertion_failure(assertion, "Body text to match is empty.".to_string());
            }
            let body = context.body_text();
            assertion_result(
                assertion,
                body.contains(text),
                format!("contains \"{text}\""),
                preview_body_text(&body),
                format!("Body does not contain \"{text}\"."),
            )
        }
        AssertionOperator::EqualsJson => evaluate_json_body(assertion, context),
        AssertionOperator::JsonPathExists
        | AssertionOperator::JsonPathEquals
        | AssertionOperator::JsonPathContains => evaluate_json_path(assertion, context),
        _ => assertion_failure(assertion, "Unsupported body operator.".to_string()),
    }
}

fn evaluate_json_body(assertion: &Assertion, context: &AssertionContext) -> AssertionResult {
    let actual = match context.json_body() {
        Ok(value) => value,
        Err(error) => {
            return assertion_failure_with(
                assertion,
                error,
                &assertion.expected,
                if context.max_json_bytes == 0 || context.body.len() > context.max_json_bytes {
                    "(not parsed)"
                } else {
                    "(invalid JSON)"
                },
            );
        }
    };
    let expected_raw = assertion.expected.trim();
    if expected_raw.is_empty() {
        return assertion_failure_with(
            assertion,
            "Expected JSON is empty.".to_string(),
            "",
            preview(&actual),
        );
    }
    let expected: Value = match serde_json::from_str(expected_raw) {
        Ok(value) => value,
        Err(error) => {
            return assertion_failure_with(
                assertion,
                format!("Expected JSON is not valid: {error}"),
                expected_raw,
                preview(&actual),
            );
        }
    };
    assertion_result(
        assertion,
        deep_equals(&actual, &expected),
        preview(&expected),
        preview(&actual),
        "Response JSON does not structurally equal the expected value.".to_string(),
    )
}

fn evaluate_json_path(assertion: &Assertion, context: &AssertionContext) -> AssertionResult {
    let path = assertion.target.trim();
    if path.is_empty() {
        return assertion_failure(assertion, "JSON path is empty.".to_string());
    }
    let body = match context.json_body() {
        Ok(value) => value,
        Err(error) => {
            return assertion_failure_with(
                assertion,
                error,
                path,
                if context.max_json_bytes == 0 || context.body.len() > context.max_json_bytes {
                    "(not parsed)"
                } else {
                    "(invalid JSON)"
                },
            );
        }
    };
    let resolution = resolve_json_path(&body, path);
    let value = match resolution {
        JsonPathResolution::Found(value) => value,
        JsonPathResolution::Missing => {
            return assertion_failure_with(
                assertion,
                format!("JSON path \"{path}\" was not found."),
                if assertion.operator == AssertionOperator::JsonPathExists {
                    format!("{path} exists")
                } else {
                    assertion.expected.clone()
                },
                "(missing)",
            );
        }
        JsonPathResolution::Invalid(error) => {
            return assertion_failure_with(assertion, error, path, "(invalid path)");
        }
    };
    match assertion.operator {
        AssertionOperator::JsonPathExists => assertion_result(
            assertion,
            true,
            format!("{path} exists"),
            preview(value),
            String::new(),
        ),
        AssertionOperator::JsonPathEquals => {
            let expected = decode_expected(&assertion.expected);
            assertion_result(
                assertion,
                deep_equals(value, &expected),
                preview(&expected),
                preview(value),
                format!("JSON path \"{path}\" does not equal the expected value."),
            )
        }
        AssertionOperator::JsonPathContains => {
            let expected = decode_expected(&assertion.expected);
            let passed = value_contains(value, &expected, &assertion.expected);
            assertion_result(
                assertion,
                passed,
                preview(&expected),
                preview(value),
                format!("JSON path \"{path}\" does not contain the expected value."),
            )
        }
        _ => assertion_failure(assertion, "Unsupported JSON path operator.".to_string()),
    }
}

fn evaluate_content_type(assertion: &Assertion, context: &AssertionContext) -> AssertionResult {
    let expected = assertion.expected.trim();
    if expected.is_empty() {
        return assertion_failure(assertion, "Content type text is empty.".to_string());
    }
    let actual = context.content_type();
    let passed = actual.as_deref().is_some_and(|actual| {
        actual
            .to_ascii_lowercase()
            .contains(&expected.to_ascii_lowercase())
    });
    assertion_result(
        assertion,
        passed,
        format!("contains \"{expected}\" (case-insensitive)"),
        actual
            .filter(|value| !value.is_empty())
            .unwrap_or_else(|| "(missing)".to_string()),
        format!("Content type does not contain \"{expected}\"."),
    )
}

fn assertion_result(
    assertion: &Assertion,
    passed: bool,
    expected: String,
    actual: String,
    failure: String,
) -> AssertionResult {
    let name = assertion.display_name();
    AssertionResult {
        id: assertion.id.clone(),
        name: name.clone(),
        passed,
        expected,
        actual,
        description: if passed { name } else { failure },
    }
}

fn assertion_failure(assertion: &Assertion, description: String) -> AssertionResult {
    assertion_failure_with(assertion, description, "", "")
}

fn assertion_failure_with(
    assertion: &Assertion,
    description: impl Into<String>,
    expected: impl Into<String>,
    actual: impl Into<String>,
) -> AssertionResult {
    AssertionResult {
        id: assertion.id.clone(),
        name: assertion.display_name(),
        passed: false,
        expected: expected.into(),
        actual: actual.into(),
        description: description.into(),
    }
}

struct StatusRange {
    min: i64,
    max: i64,
    label: String,
}

fn parse_status_range(raw: &str) -> Result<StatusRange, String> {
    let text = raw.trim().to_ascii_lowercase().replace(['–', '—'], "-");
    if text.is_empty() {
        return Err("range/class is empty (use 2xx or 200-299)".to_string());
    }
    let bytes = text.as_bytes();
    if bytes.len() == 3 && (b'1'..=b'5').contains(&bytes[0]) && &text[1..] == "xx" {
        let start = (bytes[0] - b'0') as i64 * 100;
        return Ok(StatusRange {
            min: start,
            max: start + 99,
            label: format!("{}xx", start / 100),
        });
    }
    if let Some((start, end)) = text.split_once('-').or_else(|| text.split_once("..")) {
        let start = start.trim();
        let end = end.trim();
        if start.is_empty() || end.is_empty() || start.len() > 3 || end.len() > 3 {
            return Err("expected 2xx or a range like 200-299".to_string());
        }
        let Ok(min) = start.parse::<i64>() else {
            return Err("expected 2xx or a range like 200-299".to_string());
        };
        let Ok(max) = end.parse::<i64>() else {
            return Err("expected 2xx or a range like 200-299".to_string());
        };
        if min > max {
            return Err("range start is greater than its end".to_string());
        }
        return Ok(StatusRange {
            min,
            max,
            label: format!("{min}-{max}"),
        });
    }
    if text.len() == 3 && text.bytes().all(|byte| byte.is_ascii_digit()) {
        let code = text.parse::<i64>().expect("three digits");
        return Ok(StatusRange {
            min: code,
            max: code,
            label: code.to_string(),
        });
    }
    Err("expected 2xx or a range like 200-299".to_string())
}

fn parse_status_list(raw: &str) -> Result<Vec<i64>, String> {
    let text = raw.trim();
    if text.is_empty() {
        return Err("list is empty".to_string());
    }
    let parts: Vec<String> = if text.starts_with('[') {
        let decoded: Value =
            serde_json::from_str(text).map_err(|error| format!("invalid JSON array: {error}"))?;
        let Some(items) = decoded.as_array() else {
            return Err("expected a JSON array of status codes".to_string());
        };
        let mut parts = Vec::with_capacity(items.len());
        for item in items {
            match item {
                Value::Number(number) => {
                    if let Some(value) = number.as_i64() {
                        parts.push(value.to_string());
                    } else if let Some(value) = number.as_f64().filter(|value| value.fract() == 0.0)
                    {
                        parts.push((value as i64).to_string());
                    } else {
                        return Err(
                            "status list items must be whole numbers or strings".to_string()
                        );
                    }
                }
                Value::String(text) => parts.push(text.clone()),
                _ => return Err("status list items must be whole numbers or strings".to_string()),
            }
        }
        parts
    } else {
        text.split(',').map(str::to_string).collect()
    };
    let mut codes = Vec::with_capacity(parts.len());
    for part in parts {
        let value = part
            .trim()
            .parse::<i64>()
            .map_err(|_| format!("\"{}\" is not a status code", part.trim()))?;
        codes.push(value);
    }
    if codes.is_empty() {
        return Err("list is empty".to_string());
    }
    Ok(codes)
}

fn parse_milliseconds(raw: &str) -> Result<i64, String> {
    let mut text = raw.trim().to_ascii_lowercase();
    if let Some(stripped) = text.strip_suffix("ms") {
        text = stripped.trim().to_string();
    }
    if text.is_empty() {
        return Err("milliseconds are empty".to_string());
    }
    let value = text
        .parse::<i64>()
        .map_err(|_| format!("\"{}\" is not an integer", raw.trim()))?;
    if value < 0 {
        return Err("milliseconds must not be negative".to_string());
    }
    Ok(value)
}

fn decode_expected(raw: &str) -> Value {
    let text = raw.trim();
    if text.is_empty() {
        return Value::String(String::new());
    }
    serde_json::from_str(text).unwrap_or_else(|_| Value::String(raw.to_string()))
}

fn value_contains(actual: &Value, expected: &Value, expected_raw: &str) -> bool {
    match actual {
        Value::String(text) => text.contains(match expected {
            Value::String(expected) => expected,
            _ => expected_raw.trim(),
        }),
        Value::Array(values) => values.iter().any(|value| deep_equals(value, expected)),
        Value::Object(map) => match expected {
            Value::String(key) => map.contains_key(key),
            other => map.values().any(|value| deep_equals(value, other)),
        },
        other => match expected {
            Value::String(expected) => json_scalar_text(other).contains(expected),
            _ => json_scalar_text(other).contains(expected_raw.trim()),
        },
    }
}

fn deep_equals(left: &Value, right: &Value) -> bool {
    match (left, right) {
        (Value::Number(left), Value::Number(right)) => {
            left.as_f64().unwrap_or(f64::NAN) == right.as_f64().unwrap_or(f64::NAN)
        }
        (Value::Array(left), Value::Array(right)) => {
            left.len() == right.len()
                && left
                    .iter()
                    .zip(right)
                    .all(|(left, right)| deep_equals(left, right))
        }
        (Value::Object(left), Value::Object(right)) => {
            left.len() == right.len()
                && left.iter().all(|(key, value)| {
                    right
                        .get(key)
                        .is_some_and(|other| deep_equals(value, other))
                })
        }
        _ => left == right,
    }
}

fn preview(value: &Value) -> String {
    if value.is_null() {
        return "null".to_string();
    }
    let text = match value {
        Value::String(text) => serde_json::to_string(text).unwrap_or_else(|_| text.clone()),
        other => other.to_string(),
    };
    truncate(&text, 300)
}

fn preview_body_text(text: &str) -> String {
    let flat = text.split_whitespace().collect::<Vec<_>>().join(" ");
    truncate(&flat, 120)
}

fn preview_text(text: &str, limit: usize) -> String {
    let flat = text.split_whitespace().collect::<Vec<_>>().join(" ");
    truncate(&flat, limit)
}

fn truncate(text: &str, limit: usize) -> String {
    if text.chars().count() <= limit {
        return text.to_string();
    }
    let mut truncated: String = text.chars().take(limit).collect();
    truncated.push('…');
    truncated
}

fn describe_bytes(bytes: usize) -> String {
    const KIB: usize = 1024;
    const MIB: usize = 1024 * 1024;
    if bytes >= MIB {
        format!("{:.1} MiB", bytes as f64 / MIB as f64)
    } else if bytes >= KIB {
        format!("{:.1} KiB", bytes as f64 / KIB as f64)
    } else {
        format!("{bytes} B")
    }
}

// ---------------------------------------------------------------------------
// JSON path subset (dot keys, array indexes, quoted keys, optional `$`)
// ---------------------------------------------------------------------------

#[derive(Debug)]
pub enum JsonPathResolution<'a> {
    Found(&'a Value),
    Missing,
    Invalid(String),
}

pub fn resolve_json_path<'a>(document: &'a Value, path: &str) -> JsonPathResolution<'a> {
    let source = path.trim();
    if source.is_empty() || source == "$" {
        return JsonPathResolution::Found(document);
    }
    let chars: Vec<char> = source.chars().collect();
    let mut index = usize::from(chars.first() == Some(&'$'));
    let mut current = document;
    let invalid = |message: String| {
        JsonPathResolution::Invalid(format!("Invalid JSON path \"{path}\": {message}"))
    };
    while index < chars.len() {
        match chars[index] {
            '.' => {
                index += 1;
                if index >= chars.len() {
                    return invalid(format!(
                        "expected a key after \".\" at position {}",
                        index - 1
                    ));
                }
                let start = index;
                while index < chars.len() && chars[index] != '.' && chars[index] != '[' {
                    index += 1;
                }
                let key: String = chars[start..index].iter().collect();
                let key = key.trim();
                if key.is_empty() {
                    return invalid(format!("empty key at position {start}"));
                }
                match read_key(current, key) {
                    KeyStep::Found(value) => current = value,
                    KeyStep::Missing => return JsonPathResolution::Missing,
                    KeyStep::Invalid(message) => return invalid(message),
                }
            }
            '[' => {
                index += 1;
                while index < chars.len() && chars[index].is_whitespace() {
                    index += 1;
                }
                if index >= chars.len() {
                    return invalid("unterminated \"[\"".to_string());
                }
                let quote = chars[index];
                if quote == '"' || quote == '\'' {
                    index += 1;
                    let mut buffer = String::new();
                    let mut closed = false;
                    while index < chars.len() {
                        let value = chars[index];
                        index += 1;
                        if value == quote {
                            closed = true;
                            break;
                        }
                        if value == '\\' {
                            if index >= chars.len() {
                                return invalid("unterminated escape in quoted key".to_string());
                            }
                            let escape = chars[index];
                            index += 1;
                            if escape == 'u' {
                                if index + 4 > chars.len() {
                                    return invalid(
                                        "incomplete unicode escape in quoted key".to_string(),
                                    );
                                }
                                let hex: String = chars[index..index + 4].iter().collect();
                                let Ok(code) = u32::from_str_radix(&hex, 16) else {
                                    return invalid(format!("invalid unicode escape \"\\u{hex}\""));
                                };
                                buffer.push(char::from_u32(code).unwrap_or('\u{FFFD}'));
                                index += 4;
                            } else {
                                buffer.push(match escape {
                                    'n' => '\n',
                                    'r' => '\r',
                                    't' => '\t',
                                    'b' => '\u{0008}',
                                    'f' => '\u{000C}',
                                    other => other,
                                });
                            }
                        } else {
                            buffer.push(value);
                        }
                    }
                    if !closed {
                        return invalid("unterminated quoted key".to_string());
                    }
                    while index < chars.len() && chars[index].is_whitespace() {
                        index += 1;
                    }
                    if index >= chars.len() || chars[index] != ']' {
                        return invalid("expected \"]\" after quoted key".to_string());
                    }
                    index += 1;
                    match read_key(current, &buffer) {
                        KeyStep::Found(value) => current = value,
                        KeyStep::Missing => return JsonPathResolution::Missing,
                        KeyStep::Invalid(message) => return invalid(message),
                    }
                    continue;
                }
                let start = index;
                while index < chars.len() && chars[index] != ']' {
                    index += 1;
                }
                if index >= chars.len() {
                    return invalid("unterminated \"[\"".to_string());
                }
                let raw: String = chars[start..index].iter().collect();
                let raw = raw.trim().to_string();
                index += 1;
                if raw.is_empty() {
                    return invalid("empty array index".to_string());
                }
                if !raw.bytes().all(|byte| byte.is_ascii_digit()) {
                    return invalid(format!(
                        "array index \"{raw}\" is not a non-negative integer"
                    ));
                }
                let Ok(position) = raw.parse::<usize>() else {
                    return invalid(format!("array index \"{raw}\" is too large"));
                };
                match current {
                    Value::Array(values) => match values.get(position) {
                        Some(value) => current = value,
                        None => return JsonPathResolution::Missing,
                    },
                    other => {
                        return invalid(format!("cannot index {} with [{raw}]", json_type(other)));
                    }
                }
            }
            _character if index == 0 => {
                let start = index;
                while index < chars.len() && chars[index] != '.' && chars[index] != '[' {
                    index += 1;
                }
                let key: String = chars[start..index].iter().collect();
                let key = key.trim();
                if key.is_empty() {
                    return invalid(format!("empty key at position {start}"));
                }
                match read_key(current, key) {
                    KeyStep::Found(value) => current = value,
                    KeyStep::Missing => return JsonPathResolution::Missing,
                    KeyStep::Invalid(message) => return invalid(message),
                }
            }
            character => {
                return invalid(format!("unexpected \"{character}\" at position {index}"));
            }
        }
    }
    JsonPathResolution::Found(current)
}

enum KeyStep<'a> {
    Found(&'a Value),
    Missing,
    Invalid(String),
}

fn read_key<'a>(current: &'a Value, key: &str) -> KeyStep<'a> {
    match current {
        Value::Object(map) => match map.get(key) {
            Some(value) => KeyStep::Found(value),
            None => KeyStep::Missing,
        },
        other => KeyStep::Invalid(format!(
            "cannot read key \"{key}\" from {}",
            json_type(other)
        )),
    }
}

fn json_type(value: &Value) -> &'static str {
    match value {
        Value::Null => "null",
        Value::Object(_) => "an object",
        Value::Array(_) => "an array",
        Value::String(_) => "a string",
        Value::Number(_) => "a number",
        Value::Bool(_) => "a boolean",
    }
}

// ---------------------------------------------------------------------------
// Secret redaction
// ---------------------------------------------------------------------------

#[derive(Debug, Default)]
struct SecretRedactor {
    secrets: BTreeSet<String>,
}

impl SecretRedactor {
    fn add(&mut self, value: &str) {
        let value = value.trim();
        if !value.is_empty() {
            self.secrets.insert(value.to_string());
        }
    }

    fn collect_header(&mut self, name: &str, value: &str) {
        let name = name.trim().to_ascii_lowercase();
        if matches!(
            name.as_str(),
            "authorization"
                | "proxy-authorization"
                | "cookie"
                | "set-cookie"
                | "api-key"
                | "api_key"
                | "apikey"
                | "key"
                | "x-api-key"
                | "x-auth-token"
        ) || ["token", "secret", "password", "passwd", "credential"]
            .iter()
            .any(|needle| name.contains(needle))
        {
            self.add(value);
        }
    }

    fn collect_auth(&mut self, auth: &Auth, authorization: Option<&str>) {
        if let Some(value) = authorization {
            self.add(value);
        }
        self.add(&auth.token);
        self.add(&auth.password);
        self.add(&auth.api_key_value);
        self.add(&auth.oauth_client_secret);
    }

    fn scrub(&self, text: &str) -> String {
        if self.secrets.is_empty() {
            return text.to_string();
        }
        let mut output = text.to_string();
        // Longest first so a whole header value wins over a token inside it.
        let mut secrets: Vec<&String> = self.secrets.iter().collect();
        secrets.sort_by_key(|value| std::cmp::Reverse(value.len()));
        for secret in secrets {
            if secret.len() >= 2 {
                output = output.replace(secret.as_str(), "[redacted]");
            }
        }
        output
    }

    fn scrub_report(&self, report: &mut RunReport) {
        report.collection.name = self.scrub(&report.collection.name);
        report.warnings = report
            .warnings
            .iter()
            .map(|value| self.scrub(value))
            .collect();
        if let Some(environment) = &mut report.environment {
            *environment = self.scrub(environment);
        }
        for iteration in &mut report.iterations {
            iteration.warnings = iteration
                .warnings
                .iter()
                .map(|value| self.scrub(value))
                .collect();
            for request in &mut iteration.requests {
                request.name = self.scrub(&request.name);
                request.url = self.scrub(&request.url);
                if let Some(error) = &mut request.error {
                    *error = self.scrub(error);
                }
                request.warnings = request
                    .warnings
                    .iter()
                    .map(|value| self.scrub(value))
                    .collect();
                for assertion in &mut request.assertions {
                    assertion.name = self.scrub(&assertion.name);
                    assertion.expected = self.scrub(&assertion.expected);
                    assertion.actual = self.scrub(&assertion.actual);
                    assertion.description = self.scrub(&assertion.description);
                }
                for extraction in &mut request.extractions {
                    extraction.name = self.scrub(&extraction.name);
                    extraction.path = self.scrub(&extraction.path);
                    if let Some(warning) = &mut extraction.warning {
                        *warning = self.scrub(warning);
                    }
                }
            }
        }
    }
}

// ---------------------------------------------------------------------------
// Report rendering
// ---------------------------------------------------------------------------

/// Pretty-printed JSON report (already redacted).
pub fn render_json(report: &RunReport) -> String {
    serde_json::to_string_pretty(report).unwrap_or_else(|_| "{}".to_string())
}

/// JUnit XML report: one `<testsuite>` per iteration, one `<testcase>` per
/// assertion (or per request when it has no assertions).
pub fn render_junit(report: &RunReport) -> String {
    let mut out = String::new();
    let total_tests: usize = report
        .iterations
        .iter()
        .flat_map(|iteration| &iteration.requests)
        .map(|request| request.assertions.len().max(1))
        .sum();
    out.push_str("<?xml version=\"1.0\" encoding=\"UTF-8\"?>\n");
    out.push_str(&format!(
        "<testsuites name=\"{}\" tests=\"{}\" failures=\"{}\" time=\"{:.3}\">\n",
        xml_attribute(&format!("{} — {}", report.collection.name, "htk api run")),
        total_tests,
        report.failed,
        report.duration_ms as f64 / 1000.0
    ));
    for iteration in &report.iterations {
        let tests: usize = iteration
            .requests
            .iter()
            .map(|request| request.assertions.len().max(1))
            .sum();
        let failures = iteration
            .requests
            .iter()
            .map(|request| {
                let failed = request
                    .assertions
                    .iter()
                    .filter(|assertion| !assertion.passed)
                    .count();
                if failed > 0 {
                    failed
                } else if !request.passed {
                    1
                } else {
                    0
                }
            })
            .sum::<usize>();
        out.push_str(&format!(
            "  <testsuite name=\"iteration {}\" tests=\"{tests}\" failures=\"{failures}\" time=\"{:.3}\">\n",
            iteration.index,
            iteration.duration_ms as f64 / 1000.0
        ));
        for request in &iteration.requests {
            let class_name = xml_attribute(&format!(
                "iteration {} / {}",
                iteration.index, request.method
            ));
            if request.assertions.is_empty() {
                out.push_str(&format!(
                    "    <testcase name=\"{}\" classname=\"{}\" time=\"{:.3}\"",
                    xml_attribute(&request.name),
                    class_name,
                    request.duration_ms as f64 / 1000.0
                ));
                if request.passed {
                    out.push_str(" />\n");
                } else {
                    out.push_str(">\n");
                    out.push_str(&format!(
                        "      <failure message=\"{}\">{}</failure>\n",
                        xml_attribute(request.error.as_deref().unwrap_or("request failed")),
                        xml_text(request.error.as_deref().unwrap_or("request failed"))
                    ));
                    out.push_str("    </testcase>\n");
                }
                continue;
            }
            for assertion in &request.assertions {
                out.push_str(&format!(
                    "    <testcase name=\"{}\" classname=\"{}\" time=\"{:.3}\"",
                    xml_attribute(&format!("{}: {}", request.name, assertion.name)),
                    class_name,
                    request.duration_ms as f64 / 1000.0
                ));
                if assertion.passed {
                    out.push_str(" />\n");
                } else {
                    out.push_str(">\n");
                    out.push_str(&format!(
                        "      <failure message=\"{}\">expected: {}\nactual: {}\n{}</failure>\n",
                        xml_attribute(&assertion.description),
                        xml_text(&assertion.expected),
                        xml_text(&assertion.actual),
                        xml_text(&assertion.description)
                    ));
                    out.push_str("    </testcase>\n");
                }
            }
            if !request.extractions.is_empty() || !request.warnings.is_empty() {
                let mut notes = String::new();
                for extraction in &request.extractions {
                    if let Some(warning) = &extraction.warning {
                        notes.push_str(&format!("extract {}: {warning}\n", extraction.name));
                    }
                }
                for warning in &request.warnings {
                    notes.push_str(warning);
                    notes.push('\n');
                }
                out.push_str(&format!(
                    "    <system-out>{}</system-out>\n",
                    xml_text(notes.trim_end())
                ));
            }
        }
        if !iteration.warnings.is_empty() {
            out.push_str(&format!(
                "    <system-out>{}</system-out>\n",
                xml_text(&iteration.warnings.join("\n"))
            ));
        }
        out.push_str("  </testsuite>\n");
    }
    out.push_str("</testsuites>\n");
    out
}

fn xml_attribute(text: &str) -> String {
    text.replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
        .replace('"', "&quot;")
        .replace('\'', "&apos;")
}

fn xml_text(text: &str) -> String {
    text.replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
}

// Keep the tracing import meaningful for future diagnostics without logging
// secrets.
#[allow(dead_code)]
fn log_warning(message: &str) {
    warn!("{message}");
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn secret_env_names_use_upper_snake() {
        assert_eq!(upper_snake("token"), "TOKEN");
        assert_eq!(upper_snake("apiToken"), "API_TOKEN");
        assert_eq!(upper_snake("api-key"), "API_KEY");
        assert_eq!(upper_snake("API_KEY"), "API_KEY");
        assert_eq!(secret_env_name("clientSecret"), "HTK_SECRET_CLIENT_SECRET");
        assert_eq!(SecretMode::parse("auto"), Some(SecretMode::Auto));
        assert_eq!(SecretMode::parse("KEYCHAIN"), Some(SecretMode::Keychain));
        assert_eq!(SecretMode::parse("env"), Some(SecretMode::Env));
        assert_eq!(SecretMode::parse("vault"), None);
    }

    #[test]
    fn secret_accounts_follow_request_environment_globals_order() {
        assert_eq!(
            secret_accounts(SecretScope::Request, "token", Some("env1"), Some("req1")),
            vec![
                "api.request.req1.token",
                "api.environment.env1.token",
                "api.globals.token"
            ]
        );
        assert_eq!(
            secret_accounts(SecretScope::Globals, "token", Some("env1"), Some("req1")),
            vec!["api.globals.token"]
        );
        assert_eq!(
            secret_accounts(SecretScope::Collection, "token", None, None),
            vec!["api.globals.token"]
        );
    }

    #[test]
    fn variable_resolution_precedence_and_escaping() {
        let globals = vec![Variable {
            key: "a".to_string(),
            value: "global".to_string(),
            enabled: true,
            secret: false,
        }];
        let collection = LoadedCollection {
            variables: vec![
                Variable {
                    key: "a".to_string(),
                    value: "collection".to_string(),
                    enabled: true,
                    secret: false,
                },
                Variable {
                    key: "b".to_string(),
                    value: "{{a}}-b".to_string(),
                    enabled: true,
                    secret: false,
                },
            ],
            ..LoadedCollection::default()
        };
        let environment = LoadedEnvironment {
            variables: vec![Variable {
                key: "a".to_string(),
                value: "environment".to_string(),
                enabled: true,
                secret: false,
            }],
            ..LoadedEnvironment::default()
        };
        let mut run_scope = BTreeMap::new();
        run_scope.insert("a".to_string(), "run".to_string());
        let request = RequestNode {
            variables: vec![Variable {
                key: "a".to_string(),
                value: "request".to_string(),
                enabled: true,
                secret: false,
            }],
            ..RequestNode::default()
        };
        let mut scope = build_scope(
            &globals,
            &collection,
            Some(&environment),
            &run_scope,
            &request,
        );
        assert_eq!(scope.resolve("{{a}}"), "request");
        assert_eq!(scope.resolve(r"\{{a}}"), "{{a}}");
        assert_eq!(scope.resolve("{{missing}}"), "{{missing}}");
        assert_eq!(scope.resolve("{{b}}"), "request-b");

        let request = RequestNode::default();
        let mut scope = build_scope(
            &globals,
            &collection,
            Some(&environment),
            &run_scope,
            &request,
        );
        assert_eq!(scope.resolve("{{a}}"), "run");

        let mut scope = build_scope(
            &globals,
            &collection,
            Some(&environment),
            &BTreeMap::new(),
            &request,
        );
        assert_eq!(scope.resolve("{{a}}"), "environment");
    }

    #[test]
    fn variable_recursion_is_depth_and_cycle_safe() {
        let mut scope = VariableScope::new();
        scope.insert("a", "{{b}}".to_string());
        scope.insert("b", "{{a}}".to_string());
        assert_eq!(scope.resolve("{{a}}"), "{{a}}");
        assert!(scope.unresolved.contains("a"));

        let mut chain = VariableScope::new();
        for index in 0..10 {
            chain.insert(&format!("v{index}"), format!("{{{{v{}}}}}", index + 1));
        }
        chain.insert("v10", "end".to_string());
        // Depth is capped at 5, so the tail stays literal.
        assert!(chain.resolve("{{v0}}").contains("{{"));
    }

    #[test]
    fn csv_parsing_quotes_and_missing_cells() {
        let rows =
            parse_csv_data("id,name,note\r\n1,Alice,\"hello, world\"\n2,Bob,\"say \"\"hi\"\"\"\n")
                .expect("csv");
        assert_eq!(rows.len(), 2);
        assert_eq!(rows[0]["id"], "1");
        assert_eq!(rows[0]["name"], "Alice");
        assert_eq!(rows[0]["note"], "hello, world");
        assert_eq!(rows[1]["note"], "say \"hi\"");
        assert_eq!(parse_csv_data("a,b\n1\n").expect("csv")[0]["b"], "");
        assert!(parse_csv_data("a,b\n\"unterminated").is_err());
    }

    #[test]
    fn json_data_values_are_stringified() {
        let rows = parse_json_data(r#"[{"a":"x","b":2,"c":true,"d":null}]"#).expect("json");
        assert_eq!(rows[0]["a"], "x");
        assert_eq!(rows[0]["b"], "2");
        assert_eq!(rows[0]["c"], "true");
        assert_eq!(rows[0]["d"], "");
        assert!(parse_json_data(r#"{"a":1}"#).is_err());
    }

    #[test]
    fn json_path_subset_matches_desktop_cases() {
        let document = json!({
            "user": {"name": "Ada", "a b": 1},
            "items": [{"id": 7}, {"id": 8}]
        });
        assert_eq!(
            match resolve_json_path(&document, "$.user.name") {
                JsonPathResolution::Found(value) => value.clone(),
                _ => Value::Null,
            },
            json!("Ada")
        );
        assert_eq!(
            match resolve_json_path(&document, "items[1].id") {
                JsonPathResolution::Found(value) => value.clone(),
                _ => Value::Null,
            },
            json!(8)
        );
        assert!(matches!(
            resolve_json_path(&document, "$.items[5]"),
            JsonPathResolution::Missing
        ));
        assert!(matches!(
            resolve_json_path(&document, "$.nope"),
            JsonPathResolution::Missing
        ));
        assert!(matches!(
            resolve_json_path(&document, "items[0"),
            JsonPathResolution::Invalid(_)
        ));
    }

    #[test]
    fn status_range_and_list_parsing() {
        let range = parse_status_range("2xx").expect("range");
        assert_eq!((range.min, range.max), (200, 299));
        let range = parse_status_range("200-299").expect("range");
        assert_eq!((range.min, range.max), (200, 299));
        let range = parse_status_range("204").expect("range");
        assert_eq!((range.min, range.max), (204, 204));
        assert!(parse_status_range("299-200").is_err());
        assert_eq!(
            parse_status_list("[200, \"201\"]").expect("list"),
            vec![200, 201]
        );
        assert_eq!(parse_status_list("200, 201").expect("list"), vec![200, 201]);
        assert!(parse_status_list("200, nope").is_err());
    }

    #[test]
    fn assertion_results_match_desktop_semantics() {
        let response = ApiResponse {
            status: 201,
            headers: vec![
                (
                    "content-type".to_string(),
                    "application/json; charset=utf-8".to_string(),
                ),
                ("x-session".to_string(), "abc123".to_string()),
            ],
            trailers: Vec::new(),
            body: br#"{"user":{"id":7,"name":"Ada"},"tags":["a","b"],"ok":true}"#.to_vec(),
            duration_ms: 12,
            final_url: "http://example.test/".to_string(),
            redirect_count: 0,
            protocol: "h1".to_string(),
            error: None,
            redirect_set_cookies: Vec::new(),
            timings: Default::default(),
        };
        let assertions = vec![
            Assertion {
                id: "1".into(),
                name: String::new(),
                kind: AssertionType::Status,
                target: String::new(),
                operator: AssertionOperator::Equals,
                expected: "201".into(),
                enabled: true,
            },
            Assertion {
                id: "2".into(),
                name: String::new(),
                kind: AssertionType::Status,
                target: "2xx".into(),
                operator: AssertionOperator::InRange,
                expected: String::new(),
                enabled: true,
            },
            Assertion {
                id: "3".into(),
                name: String::new(),
                kind: AssertionType::Status,
                target: String::new(),
                operator: AssertionOperator::OneOf,
                expected: "[200,201]".into(),
                enabled: true,
            },
            Assertion {
                id: "4".into(),
                name: String::new(),
                kind: AssertionType::Duration,
                target: String::new(),
                operator: AssertionOperator::AtMost,
                expected: "12ms".into(),
                enabled: true,
            },
            Assertion {
                id: "5".into(),
                name: String::new(),
                kind: AssertionType::Header,
                target: "X-Session".into(),
                operator: AssertionOperator::Equals,
                expected: "abc123".into(),
                enabled: true,
            },
            Assertion {
                id: "6".into(),
                name: String::new(),
                kind: AssertionType::Body,
                target: "$.user.name".into(),
                operator: AssertionOperator::JsonPathEquals,
                expected: "\"Ada\"".into(),
                enabled: true,
            },
            Assertion {
                id: "7".into(),
                name: String::new(),
                kind: AssertionType::Body,
                target: "$.tags".into(),
                operator: AssertionOperator::JsonPathContains,
                expected: "\"b\"".into(),
                enabled: true,
            },
            Assertion {
                id: "8".into(),
                name: String::new(),
                kind: AssertionType::Body,
                target: String::new(),
                operator: AssertionOperator::EqualsJson,
                expected: r#"{"ok":true,"tags":["a","b"],"user":{"name":"Ada","id":7}}"#.into(),
                enabled: true,
            },
            Assertion {
                id: "9".into(),
                name: String::new(),
                kind: AssertionType::ContentType,
                target: String::new(),
                operator: AssertionOperator::Contains,
                expected: "APPLICATION/JSON".into(),
                enabled: true,
            },
            Assertion {
                id: "10".into(),
                name: String::new(),
                kind: AssertionType::Duration,
                target: String::new(),
                operator: AssertionOperator::LessThan,
                expected: "12".into(),
                enabled: true,
            },
        ];
        let results = evaluate_assertions(
            &assertions,
            &response,
            MAX_ASSERTIONS,
            MAX_ASSERTION_JSON_BYTES,
        );
        assert_eq!(results.len(), assertions.len());
        for (index, result) in results.iter().enumerate().take(9) {
            assert!(result.passed, "assertion {index} failed: {result:?}");
        }
        assert!(!results[9].passed, "12 ms is not < 12 ms");
    }

    #[test]
    fn assertion_caps_and_malformed_documents_fail_visibly() {
        let response = ApiResponse {
            status: 200,
            headers: Vec::new(),
            trailers: Vec::new(),
            body: vec![0; MAX_ASSERTION_JSON_BYTES + 1],
            duration_ms: 1,
            final_url: String::new(),
            redirect_count: 0,
            protocol: String::new(),
            error: None,
            redirect_set_cookies: Vec::new(),
            timings: Default::default(),
        };
        let assertions: Vec<Assertion> = (0..(MAX_ASSERTIONS + 1))
            .map(|index| Assertion {
                id: index.to_string(),
                name: String::new(),
                kind: AssertionType::Status,
                target: String::new(),
                operator: AssertionOperator::Equals,
                expected: "200".into(),
                enabled: true,
            })
            .collect();
        let results = evaluate_assertions(
            &assertions,
            &response,
            MAX_ASSERTIONS,
            MAX_ASSERTION_JSON_BYTES,
        );
        assert_eq!(results.len(), MAX_ASSERTIONS + 1);
        assert!(!results[MAX_ASSERTIONS].passed);
        assert_eq!(results[MAX_ASSERTIONS].name, "Assertion limit");

        let oversized = vec![Assertion {
            id: String::new(),
            name: String::new(),
            kind: AssertionType::Body,
            target: "$.a".into(),
            operator: AssertionOperator::JsonPathExists,
            expected: String::new(),
            enabled: true,
        }];
        let results = evaluate_assertions(
            &oversized,
            &response,
            MAX_ASSERTIONS,
            MAX_ASSERTION_JSON_BYTES,
        );
        assert!(!results[0].passed);
        assert!(results[0].description.contains("JSON parse cap"));
    }

    #[test]
    fn report_redaction_removes_header_and_variable_secrets() {
        let mut redactor = SecretRedactor::default();
        redactor.add("super-secret-token");
        redactor.collect_header("Authorization", "Bearer super-secret-token");
        let mut report = RunReport {
            schema_version: 1,
            collection: ReportCollection {
                id: "col_x".into(),
                name: "Test".into(),
            },
            environment: None,
            iterations: vec![IterationReport {
                index: 1,
                variables: vec!["token".into()],
                passed: false,
                duration_ms: 1,
                requests: vec![RequestReport {
                    name: "request".into(),
                    method: "GET".into(),
                    url: "https://example.test/?token=super-secret-token".into(),
                    status: 0,
                    duration_ms: 1,
                    passed: false,
                    error: Some("Bearer super-secret-token failed".into()),
                    assertions: Vec::new(),
                    extractions: Vec::new(),
                    warnings: vec!["used super-secret-token".into()],
                }],
                warnings: Vec::new(),
            }],
            requests: 1,
            assertions: 0,
            passed: 0,
            failed: 1,
            duration_ms: 1,
            warnings: Vec::new(),
        };
        redactor.scrub_report(&mut report);
        let json = render_json(&report);
        assert!(!json.contains("super-secret-token"));
        assert!(json.contains("[redacted]"));
    }

    #[test]
    fn junit_escapes_xml() {
        let report = RunReport {
            schema_version: 1,
            collection: ReportCollection {
                id: "col_x".into(),
                name: "A & B <C>".into(),
            },
            environment: None,
            iterations: vec![IterationReport {
                index: 1,
                variables: Vec::new(),
                passed: false,
                duration_ms: 5,
                requests: vec![RequestReport {
                    name: "r <x>".into(),
                    method: "GET".into(),
                    url: "http://example.test/".into(),
                    status: 500,
                    duration_ms: 5,
                    passed: false,
                    error: None,
                    assertions: vec![AssertionResult {
                        id: String::new(),
                        name: "Status equals 200".into(),
                        passed: false,
                        expected: "200".into(),
                        actual: "500".into(),
                        description: "Status 500 is not 200.".into(),
                    }],
                    extractions: Vec::new(),
                    warnings: Vec::new(),
                }],
                warnings: Vec::new(),
            }],
            requests: 1,
            assertions: 1,
            passed: 0,
            failed: 1,
            duration_ms: 5,
            warnings: Vec::new(),
        };
        let xml = render_junit(&report);
        assert!(xml.contains("A &amp; B &lt;C&gt;"));
        assert!(xml.contains("<failure"));
        assert!(xml.contains("r &lt;x&gt;"));
        assert!(!xml.contains("A & B <C>"));
    }
}
