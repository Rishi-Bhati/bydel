//! Conformance harness: runs every shared fixture in `clients/fixtures/`, and the
//! optional sign-up token suite, against this crate and `clients/fake-server/server.mjs`.
//!
//! The harness starts the dependency-free Node fake server on the first free port
//! in 8880–8889, scripts one response queue per case through `/__control/*`, then
//! drives the real client with an in-memory store, a controllable clock, a fixed
//! RNG, a fixed install id, and an `openUrl` recorder. Every expectation from the
//! fixture files is checked: step return values, recorded HTTP requests, opened
//! URLs, and the final persisted storage blob.
//!
//! The client's HTTP transport is the optional `ureq` implementation when that
//! feature is enabled, otherwise a tiny std-only HTTP/1.1 client defined below.

use std::fs;
use std::io::{BufRead, BufReader, Read, Write};
use std::net::TcpStream;
use std::path::PathBuf;
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicI64, Ordering};
use std::sync::{mpsc, Arc, Mutex};
use std::time::Duration;

use bydel_client::{
    BuildChannel, Bydel, BydelConfig, HttpClient, HttpError, HttpRequest, HttpResponse,
    MemoryStorage, Method, SubscribeParams, SubscribeResult,
};
use serde_json::{json, Value};

#[test]
fn all_shared_fixtures_pass() {
    let server = FakeServer::start();
    let fixtures = fixtures_dir();
    let mut files: Vec<PathBuf> = fs::read_dir(&fixtures)
        .unwrap_or_else(|error| panic!("cannot read {}: {error}", fixtures.display()))
        .filter_map(|entry| entry.ok().map(|entry| entry.path()))
        .filter(|path| {
            path.extension().and_then(|extension| extension.to_str()) == Some("json")
                && path.file_name().and_then(|name| name.to_str()) != Some("schema.json")
        })
        .collect();
    // `unsubscribe()` is not offered here, so its optional suite is left out (SPEC §3.6).
    files.push(fixtures.join("optional/09-signup-token.json"));
    files.sort();

    let mut total = 0;
    let mut failed = Vec::new();
    let mut report = Vec::new();

    for file in &files {
        let raw = fs::read_to_string(file)
            .unwrap_or_else(|error| panic!("cannot read {}: {error}", file.display()));
        let suite: Value = serde_json::from_str(&raw)
            .unwrap_or_else(|error| panic!("{} is not JSON: {error}", file.display()));
        let suite_name = suite["suite"].as_str().unwrap_or("unknown");
        let cases = suite["cases"]
            .as_array()
            .unwrap_or_else(|| panic!("{} has no cases", file.display()));

        for case in cases {
            total += 1;
            let id = case["id"].as_str().unwrap_or("unnamed");
            match run_case(&server, case) {
                Ok(()) => report.push(format!("ok   {suite_name}/{id}")),
                Err(error) => {
                    report.push(format!("FAIL {suite_name}/{id}: {error}"));
                    failed.push(format!("{suite_name}/{id}: {error}"));
                }
            }
        }
    }

    println!("{}", report.join("\n"));
    println!(
        "{}/{} fixture cases passed across {} suites.",
        total - failed.len(),
        total,
        files.len()
    );

    assert!(
        total >= 68,
        "expected at least 68 shared fixtures, found {total}"
    );
    assert!(
        failed.is_empty(),
        "{} of {total} fixture cases failed:\n{}",
        failed.len(),
        failed.join("\n")
    );
}

fn fixtures_dir() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../fixtures")
}

fn run_case(server: &FakeServer, case: &Value) -> Result<(), String> {
    let base = &server.base;
    let client = case
        .get("client")
        .and_then(Value::as_object)
        .ok_or_else(|| "case has no client object".to_owned())?;
    let project_url = client
        .get("projectUrl")
        .and_then(Value::as_str)
        .ok_or_else(|| "client.projectUrl missing".to_owned())?;
    let raw_origin = origin_of(project_url);
    let script = rewrite_matching_origin(
        &case
            .get("server")
            .cloned()
            .unwrap_or(Value::Array(Vec::new())),
        &raw_origin,
        base,
    );
    control(
        base,
        Method::Post,
        "/__control/script",
        Some(json!({ "responses": script })),
    )
    .map_err(|error| format!("scripting the fake server: {error}"))?;
    let platform = client
        .get("platform")
        .and_then(Value::as_str)
        .unwrap_or("unknown")
        .to_owned();
    let version = non_empty(client.get("version"));
    let build_channel = client
        .get("buildChannel")
        .and_then(Value::as_str)
        .and_then(BuildChannel::parse);
    let events = client
        .get("events")
        .and_then(Value::as_bool)
        .unwrap_or(true);
    let rng = client.get("rng").and_then(Value::as_f64).unwrap_or(0.5);
    let generated_install_id = client
        .get("generatedInstallId")
        .and_then(Value::as_str)
        .unwrap_or("00000000-0000-4000-8000-000000000000")
        .to_owned();
    let origin = non_empty(client.get("origin"));

    let storage = match case.get("initialStorage") {
        Some(Value::Null) | None => MemoryStorage::new(),
        Some(Value::String(raw)) => MemoryStorage::with_value(raw.clone()),
        Some(value) => MemoryStorage::with_value(value.to_string()),
    };

    let clock_text = case
        .get("clock")
        .and_then(Value::as_str)
        .ok_or_else(|| "case.clock missing".to_owned())?;
    let clock = Arc::new(AtomicI64::new(epoch_ms(clock_text)?));
    let clock_for_client = Arc::clone(&clock);
    let opened: Arc<Mutex<Vec<String>>> = Arc::new(Mutex::new(Vec::new()));
    let opened_for_client = Arc::clone(&opened);

    let mut bydel = Bydel::new(BydelConfig {
        project_url: rewrite_project_url(project_url, base),
        platform,
        version,
        build_channel,
        events,
        storage: Arc::new(storage.clone()),
        http: Some(make_http()),
        open_url: Some(Arc::new(move |url: &str| {
            opened_for_client
                .lock()
                .unwrap_or_else(|poison| poison.into_inner())
                .push(url.to_owned());
        })),
        clock: Some(Arc::new(move || clock_for_client.load(Ordering::SeqCst))),
        rng: Some(Arc::new(move || rng)),
        uuid: Some(Arc::new(move || generated_install_id.clone())),
        origin,
    });

    let steps_val = rewrite_matching_origin(
        case.get("steps")
            .ok_or_else(|| "case.steps missing".to_owned())?,
        &raw_origin,
        base,
    );
    let steps = steps_val
        .as_array()
        .ok_or_else(|| "case.steps missing".to_owned())?;
    for (index, step) in steps.iter().enumerate() {
        let call = step
            .get("call")
            .and_then(Value::as_str)
            .ok_or_else(|| format!("step {index} has no call"))?;
        let args = step.get("args");
        let actual = execute_step(&mut bydel, &clock, call, args)
            .map_err(|error| format!("step {index} ({call}): {error}"))?;
        if let Some(expected) = step.get("expect") {
            let actual = actual.ok_or_else(|| {
                format!("step {index} ({call}) returned no value but has an expectation")
            })?;
            if !matches(&actual, expected) {
                return Err(format!(
                    "step {index} ({call}) expected {expected}, got {actual}"
                ));
            }
            if call == "subscribe"
                && expected.get("error").and_then(Value::as_str) == Some("challenge_required")
                && expected.get("challengeUrl").is_none()
                && !actual.get("challengeUrl").unwrap_or(&Value::Null).is_null()
            {
                return Err(format!(
                    "step {index} ({call}) expected null challengeUrl, got {}",
                    actual["challengeUrl"]
                ));
            }
        }
    }

    let recorded = control(base, Method::Get, "/__control/requests", None)
        .map_err(|error| format!("reading recorded requests: {error}"))?;
    let requests = recorded
        .get("requests")
        .and_then(Value::as_array)
        .ok_or_else(|| "recorded requests missing".to_owned())?;
    let expected_requests = case
        .get("expectRequests")
        .and_then(Value::as_array)
        .ok_or_else(|| "case.expectRequests missing".to_owned())?;
    check_requests(requests, expected_requests)?;

    if let Some(expected_urls) = case.get("expectOpenUrls").and_then(Value::as_array) {
        let opened = opened
            .lock()
            .unwrap_or_else(|poison| poison.into_inner())
            .clone();
        let expected: Vec<String> = expected_urls
            .iter()
            .filter_map(Value::as_str)
            .map(|url| rewrite_origin_str(url, &raw_origin, base))
            .collect();
        if opened != expected {
            return Err(format!("opened URLs expected {expected:?}, got {opened:?}"));
        }
    }

    let stored = storage
        .snapshot()
        .ok_or_else(|| "client persisted nothing".to_owned())?;
    let stored: Value = serde_json::from_str(&stored)
        .map_err(|error| format!("persisted blob is not JSON: {error}"))?;
    let expected_storage = case
        .get("expectFinalStorage")
        .ok_or_else(|| "case.expectFinalStorage missing".to_owned())?;
    check_final_storage(&stored, expected_storage)?;

    Ok(())
}

fn execute_step(
    bydel: &mut Bydel,
    clock: &Arc<AtomicI64>,
    call: &str,
    args: Option<&Value>,
) -> Result<Option<Value>, String> {
    let args = args.cloned().unwrap_or(Value::Null);
    let value = match call {
        "shouldAsk" => Value::Bool(
            bydel.prompt().should_ask(
                args.get("goodMoment")
                    .and_then(Value::as_bool)
                    .unwrap_or(false),
            ),
        ),
        "shown" => {
            bydel.prompt().shown();
            return Ok(None);
        }
        "later" => {
            bydel.prompt().later();
            return Ok(None);
        }
        "never" => {
            bydel.prompt().never();
            return Ok(None);
        }
        "settingsOpened" => {
            bydel.settings_opened();
            return Ok(None);
        }
        "subscribe" => subscribe_value(bydel.prompt().subscribe(subscribe_params(&args))),
        "sync" => {
            let force = args.get("force").and_then(Value::as_bool).unwrap_or(false);
            let result = if force {
                bydel.sync_force()
            } else {
                bydel.sync()
            };
            json!({
                "ok": result.ok,
                "synced": result.synced,
                "flushed": result.flushed,
                "remaining": result.remaining,
            })
        }
        "state" => Value::String(bydel.state().as_str().to_owned()),
        "installId" => Value::String(bydel.install_id().to_owned()),
        "config" => serde_json::to_value(bydel.config()).map_err(|error| error.to_string())?,
        "advanceClockMs" => {
            let ms = args
                .get("ms")
                .and_then(Value::as_i64)
                .ok_or_else(|| "advanceClockMs needs ms".to_owned())?;
            clock.fetch_add(ms, Ordering::SeqCst);
            return Ok(None);
        }
        "setClock" => {
            let value = args
                .get("clock")
                .or_else(|| args.get("ms"))
                .cloned()
                .unwrap_or(Value::Null);
            let ms = match value {
                Value::String(text) => epoch_ms(&text)?,
                Value::Number(number) => number.as_i64().unwrap_or(0),
                _ => return Err("setClock needs a clock or ms value".to_owned()),
            };
            clock.store(ms, Ordering::SeqCst);
            return Ok(None);
        }
        other => return Err(format!("unsupported step call `{other}`")),
    };
    Ok(Some(value))
}

fn subscribe_params(args: &Value) -> SubscribeParams {
    let mut params = SubscribeParams::new(
        args.get("email")
            .and_then(Value::as_str)
            .unwrap_or_default(),
    );
    if let Some(name) = non_empty(args.get("name")) {
        params = params.with_name(name);
    }
    if let Some(channel) = non_empty(args.get("channel")) {
        params = params.with_channel(channel);
    }
    if let Some(topics) = args.get("topics").and_then(Value::as_array) {
        params = params.with_topics(
            topics
                .iter()
                .filter_map(Value::as_str)
                .map(str::to_owned)
                .collect::<Vec<String>>(),
        );
    }
    if let Some(token) = non_empty(args.get("turnstileToken")) {
        params = params.with_turnstile_token(token);
    }
    params
}

fn subscribe_value(result: SubscribeResult) -> Value {
    match result {
        SubscribeResult::Success { next } => json!({
            "ok": true,
            "next": next.as_str(),
            "queued": false,
        }),
        SubscribeResult::Queued => json!({
            "ok": true,
            "next": "queued",
            "queued": true,
        }),
        SubscribeResult::ChallengeRequired { challenge_url } => json!({
            "ok": false,
            "error": "challenge_required",
            "challengeUrl": challenge_url,
        }),
        SubscribeResult::Error { error, retry_after } => {
            let mut value = json!({"ok": false, "error": error});
            if let Some(retry_after) = retry_after {
                value["retryAfter"] = json!(retry_after);
            }
            value
        }
    }
}

fn check_requests(actual: &[Value], expected: &[Value]) -> Result<(), String> {
    if actual.len() != expected.len() {
        return Err(format!(
            "expected {} requests, recorded {}: {}",
            expected.len(),
            actual.len(),
            actual
                .iter()
                .map(|request| format!(
                    "{} {}",
                    request["method"].as_str().unwrap_or("?"),
                    request["path"].as_str().unwrap_or("?")
                ))
                .collect::<Vec<_>>()
                .join(", ")
        ));
    }

    for (index, expected) in expected.iter().enumerate() {
        let actual = &actual[index];
        let method = expected["method"].as_str().unwrap_or("GET");
        let path = expected["path"].as_str().unwrap_or("/");
        if actual["method"].as_str() != Some(method) {
            return Err(format!(
                "request {index}: expected {method}, recorded {}",
                actual["method"]
            ));
        }
        if actual["path"].as_str() != Some(path) {
            return Err(format!(
                "request {index}: expected path {path}, recorded {}",
                actual["path"]
            ));
        }

        if let Some(headers) = expected.get("headersSubset").and_then(Value::as_object) {
            let recorded = actual["headers"]
                .as_object()
                .ok_or_else(|| format!("request {index}: recorded headers missing"))?;
            for (name, value) in headers {
                let name = name.to_ascii_lowercase();
                if recorded.get(&name) != Some(value) {
                    return Err(format!(
                        "request {index}: header {name} expected {value}, recorded {:?}",
                        recorded.get(&name)
                    ));
                }
            }
        }

        if let Some(subset) = expected.get("bodySubset") {
            if !matches(&actual["body"], subset) {
                return Err(format!(
                    "request {index}: body expected to contain {subset}, recorded {}",
                    actual["body"]
                ));
            }
        }

        if let Some(absent) = expected.get("bodyAbsentKeys").and_then(Value::as_array) {
            let body = actual["body"].as_object();
            for key in absent.iter().filter_map(Value::as_str) {
                if body.is_some_and(|body| body.contains_key(key)) {
                    return Err(format!("request {index}: body must not contain {key}"));
                }
            }
        }
    }

    Ok(())
}

fn check_final_storage(stored: &Value, expected: &Value) -> Result<(), String> {
    let stored = stored
        .as_object()
        .ok_or_else(|| "persisted blob is not an object".to_owned())?;
    let expected = expected
        .as_object()
        .ok_or_else(|| "expectFinalStorage is not an object".to_owned())?;

    for (key, expected) in expected {
        match key.as_str() {
            "has_config" => {
                let actual = stored.get("config").is_some_and(|config| !config.is_null());
                if Value::Bool(actual) != *expected {
                    return Err(format!(
                        "storage.has_config expected {expected}, got {actual}"
                    ));
                }
            }
            "queue_length" => {
                let actual = stored
                    .get("queue")
                    .and_then(Value::as_array)
                    .map_or(0, Vec::len);
                if expected.as_u64() != Some(actual as u64) {
                    return Err(format!(
                        "storage.queue_length expected {expected}, got {actual}"
                    ));
                }
            }
            "queue_kinds" => {
                let actual: Vec<Value> = stored
                    .get("queue")
                    .and_then(Value::as_array)
                    .map(|queue| queue.iter().map(|item| item["kind"].clone()).collect())
                    .unwrap_or_default();
                if Value::Array(actual.clone()) != *expected {
                    return Err(format!(
                        "storage.queue_kinds expected {expected}, got {}",
                        Value::Array(actual)
                    ));
                }
            }
            "queue_head" => {
                let head = stored
                    .get("queue")
                    .and_then(Value::as_array)
                    .and_then(|queue| queue.first())
                    .ok_or_else(|| {
                        "storage.queue_head expected a queued item, queue is empty".to_owned()
                    })?;
                let expected = expected
                    .as_object()
                    .ok_or_else(|| "queue_head must be an object".to_owned())?;
                for (field, expected) in expected {
                    if field == "payloadSubset" {
                        if !matches(&head["payload"], expected) {
                            return Err(format!(
                                "storage.queue_head.payload expected to contain {expected}, got {}",
                                head["payload"]
                            ));
                        }
                    } else if head.get(field) != Some(expected) {
                        return Err(format!(
                            "storage.queue_head.{field} expected {expected}, got {}",
                            head.get(field).cloned().unwrap_or(Value::Null)
                        ));
                    }
                }
            }
            other => {
                let actual = stored.get(other).cloned().unwrap_or(Value::Null);
                if !matches(&actual, expected) {
                    return Err(format!("storage.{other} expected {expected}, got {actual}"));
                }
            }
        }
    }
    Ok(())
}

/// Deep subset match: objects may contain extra keys, arrays must match in length.
fn matches(actual: &Value, expected: &Value) -> bool {
    match expected {
        Value::Object(expected) => match actual {
            Value::Object(actual) => expected
                .iter()
                .all(|(key, value)| actual.get(key).is_some_and(|actual| matches(actual, value))),
            _ => false,
        },
        Value::Array(expected) => match actual {
            Value::Array(actual) => {
                actual.len() == expected.len()
                    && expected
                        .iter()
                        .zip(actual)
                        .all(|(expected, actual)| matches(actual, expected))
            }
            _ => false,
        },
        _ => actual == expected,
    }
}

fn non_empty(value: Option<&Value>) -> Option<String> {
    value
        .and_then(Value::as_str)
        .filter(|text| !text.is_empty())
        .map(str::to_owned)
}

fn origin_of(project_url: &str) -> String {
    let scheme_end = project_url.find("://").map(|i| i + 3).unwrap_or(0);
    match project_url[scheme_end..].find('/') {
        Some(idx) => project_url[..scheme_end + idx].to_owned(),
        None => project_url.to_owned(),
    }
}

fn rewrite_origin_str(text: &str, raw_origin: &str, target_origin: &str) -> String {
    if text == raw_origin {
        return target_origin.to_owned();
    }
    if let Some(rest) = text.strip_prefix(raw_origin) {
        if rest.starts_with('/') || rest.starts_with('?') || rest.starts_with('#') {
            return format!("{target_origin}{rest}");
        }
    }
    text.to_owned()
}

fn rewrite_matching_origin(value: &Value, raw_origin: &str, target_origin: &str) -> Value {
    match value {
        Value::String(s) => Value::String(rewrite_origin_str(s, raw_origin, target_origin)),
        Value::Array(items) => Value::Array(
            items
                .iter()
                .map(|item| rewrite_matching_origin(item, raw_origin, target_origin))
                .collect(),
        ),
        Value::Object(map) => Value::Object(
            map.iter()
                .map(|(k, v)| {
                    (
                        k.clone(),
                        rewrite_matching_origin(v, raw_origin, target_origin),
                    )
                })
                .collect(),
        ),
        other => other.clone(),
    }
}

fn rewrite_project_url(project_url: &str, base: &str) -> String {
    let rest = project_url
        .strip_prefix("https://")
        .or_else(|| project_url.strip_prefix("http://"))
        .unwrap_or(project_url);
    let path = match rest.find('/') {
        Some(index) => &rest[index..],
        None => "",
    };
    format!("{base}{path}")
}

/// Parse `YYYY-MM-DDTHH:MM:SS.mmmZ` (the format every fixture uses).
fn epoch_ms(text: &str) -> Result<i64, String> {
    let bytes = text.as_bytes();
    if bytes.len() < 20 || bytes[4] != b'-' || bytes[7] != b'-' || bytes[10] != b'T' {
        return Err(format!("unsupported fixture timestamp {text}"));
    }
    let number = |range: std::ops::Range<usize>| -> Result<i64, String> {
        text.get(range)
            .and_then(|part| part.parse::<i64>().ok())
            .ok_or_else(|| format!("unsupported fixture timestamp {text}"))
    };
    let year = number(0..4)?;
    let month = number(5..7)?;
    let day = number(8..10)?;
    let hour = number(11..13)?;
    let minute = number(14..16)?;
    let second = number(17..19)?;
    let millis = if bytes.get(19) == Some(&b'.') {
        number(20..23)?
    } else {
        0
    };

    // Howard Hinnant's days_from_civil.
    let year = if month <= 2 { year - 1 } else { year };
    let era = if year >= 0 { year } else { year - 399 } / 400;
    let year_of_era = year - era * 400;
    let month_prime = (month + 9) % 12;
    let day_of_year = (153 * month_prime + 2) / 5 + day - 1;
    let day_of_era = year_of_era * 365 + year_of_era / 4 - year_of_era / 100 + day_of_year;
    let days = era * 146_097 + day_of_era - 719_468;
    Ok((days * 86_400 + hour * 3_600 + minute * 60 + second) * 1_000 + millis)
}

// ---------------------------------------------------------------------------
// Transports
// ---------------------------------------------------------------------------

fn make_http() -> Arc<dyn HttpClient> {
    #[cfg(feature = "ureq")]
    {
        Arc::new(bydel_client::UreqClient::new())
    }
    #[cfg(not(feature = "ureq"))]
    {
        Arc::new(StdClient)
    }
}

fn control(base: &str, method: Method, path: &str, body: Option<Value>) -> Result<Value, String> {
    let mut request = HttpRequest::new(method, format!("{base}{path}"));
    if let Some(body) = body {
        request = request
            .header("content-type", "application/json")
            .body(body.to_string());
    }
    let response = StdClient
        .execute(request)
        .map_err(|error| error.to_string())?;
    if !response.is_success() {
        return Err(format!("control {path} returned HTTP {}", response.status));
    }
    Ok(response.json().unwrap_or(Value::Null))
}

/// A minimal std-only HTTP/1.1 client, enough for the local fake server.
struct StdClient;

impl HttpClient for StdClient {
    fn execute(&self, request: HttpRequest) -> Result<HttpResponse, HttpError> {
        let url = request.url.strip_prefix("http://").ok_or_else(|| {
            HttpError::new(format!(
                "test transport only supports http://, got {}",
                request.url
            ))
        })?;
        let (authority, path) = match url.find('/') {
            Some(index) => (&url[..index], &url[index..]),
            None => (url, "/"),
        };
        let mut stream = TcpStream::connect(authority)
            .map_err(|error| HttpError::new(format!("connect {authority}: {error}")))?;
        stream
            .set_read_timeout(Some(Duration::from_secs(10)))
            .map_err(|error| HttpError::new(error.to_string()))?;
        stream
            .set_write_timeout(Some(Duration::from_secs(10)))
            .map_err(|error| HttpError::new(error.to_string()))?;

        let mut head = format!(
            "{} {} HTTP/1.1\r\nHost: {}\r\nConnection: close\r\n",
            request.method, path, authority
        );
        for (name, value) in &request.headers {
            head.push_str(&format!("{name}: {value}\r\n"));
        }
        if let Some(body) = &request.body {
            head.push_str(&format!("Content-Length: {}\r\n", body.len()));
        }
        head.push_str("\r\n");

        stream
            .write_all(head.as_bytes())
            .map_err(|error| HttpError::new(format!("write: {error}")))?;
        if let Some(body) = &request.body {
            stream
                .write_all(body.as_bytes())
                .map_err(|error| HttpError::new(format!("write body: {error}")))?;
        }
        stream
            .flush()
            .map_err(|error| HttpError::new(format!("flush: {error}")))?;

        let mut raw = Vec::new();
        stream
            .read_to_end(&mut raw)
            .map_err(|error| HttpError::new(format!("read: {error}")))?;
        parse_response(&raw)
    }
}

fn parse_response(raw: &[u8]) -> Result<HttpResponse, HttpError> {
    let split = raw
        .windows(4)
        .position(|window| window == b"\r\n\r\n")
        .ok_or_else(|| HttpError::new("malformed HTTP response (no header terminator)"))?;
    let head = std::str::from_utf8(&raw[..split])
        .map_err(|error| HttpError::new(format!("response headers are not UTF-8: {error}")))?;
    let body = &raw[split + 4..];

    let mut lines = head.split("\r\n");
    let status_line = lines
        .next()
        .ok_or_else(|| HttpError::new("missing status line"))?;
    let status = status_line
        .split_whitespace()
        .nth(1)
        .and_then(|code| code.parse::<u16>().ok())
        .ok_or_else(|| HttpError::new(format!("malformed status line {status_line:?}")))?;
    let headers: Vec<(String, String)> = lines
        .filter_map(|line| line.split_once(':'))
        .map(|(name, value)| (name.trim().to_ascii_lowercase(), value.trim().to_owned()))
        .collect();

    let chunked = headers.iter().any(|(name, value)| {
        name.eq_ignore_ascii_case("transfer-encoding")
            && value.to_ascii_lowercase().contains("chunked")
    });
    let body = if chunked {
        decode_chunked(body)?
    } else {
        body.to_vec()
    };

    Ok(HttpResponse {
        status,
        headers,
        body: Some(String::from_utf8_lossy(&body).into_owned()),
    })
}

fn decode_chunked(mut data: &[u8]) -> Result<Vec<u8>, HttpError> {
    let mut decoded = Vec::new();
    loop {
        let line_end = data
            .windows(2)
            .position(|window| window == b"\r\n")
            .ok_or_else(|| HttpError::new("malformed chunked body (no size line)"))?;
        let size_line = std::str::from_utf8(&data[..line_end])
            .map_err(|error| HttpError::new(format!("chunk size is not UTF-8: {error}")))?;
        let size = i64::from_str_radix(size_line.split(';').next().unwrap_or("").trim(), 16)
            .map_err(|error| HttpError::new(format!("bad chunk size {size_line:?}: {error}")))?;
        data = &data[line_end + 2..];
        if size == 0 {
            break;
        }
        let size = size as usize;
        if data.len() < size + 2 {
            return Err(HttpError::new("truncated chunked body"));
        }
        decoded.extend_from_slice(&data[..size]);
        data = &data[size + 2..];
    }
    Ok(decoded)
}

// ---------------------------------------------------------------------------
// Fake server process
// ---------------------------------------------------------------------------

struct FakeServer {
    child: Child,
    base: String,
}

impl FakeServer {
    fn start() -> Self {
        let manifest = PathBuf::from(env!("CARGO_MANIFEST_DIR"));
        let script = manifest.join("../fake-server/server.mjs");
        let script = script.canonicalize().unwrap_or(script);

        for port in 8880..=8889 {
            let mut child = Command::new("node")
                .arg(&script)
                .arg("--port")
                .arg(port.to_string())
                .stdout(Stdio::piped())
                .stderr(Stdio::null())
                .spawn()
                .unwrap_or_else(|error| {
                    panic!(
                        "could not start node for {}: {error} (Node.js is required for the fixture harness)",
                        script.display()
                    )
                });

            let stdout = child.stdout.take().expect("piped stdout");
            let (sender, receiver) = mpsc::channel();
            std::thread::spawn(move || {
                let mut reader = BufReader::new(stdout);
                let mut line = String::new();
                let _ = reader.read_line(&mut line);
                let _ = sender.send(line);
            });

            if let Ok(line) = receiver.recv_timeout(Duration::from_secs(15)) {
                if let Some(base) = line.trim().strip_prefix("READY ") {
                    return Self {
                        child,
                        base: base.trim().to_owned(),
                    };
                }
            }
            let _ = child.kill();
            let _ = child.wait();
        }

        panic!(
            "could not start {} on any port in 8880-8889",
            script.display()
        );
    }
}

impl Drop for FakeServer {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}
