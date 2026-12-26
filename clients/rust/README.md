# bydel-client (Rust)

Rust client for Bydel's public API v1. It holds the rules of the in-app subscribe
prompt so an app only draws its own UI: ask once at a good moment, "Maybe later"
with one re-ask, "Don't ask again", offline queueing with exponential backoff, and
anonymous funnel events.

It implements the shared client contract in [`../SPEC.md`](../SPEC.md) and passes
all 55 shared cases in [`../fixtures`](../fixtures), and the optional ones for the
sign-up token, against the dependency-free
[`../fake-server/server.mjs`](../fake-server/server.mjs). Storage schema v1 and the
migration from pre-v1 blobs are included, so state written by another Bydel client
version keeps working.

## Install

```toml
[dependencies]
bydel-client = "0.1"
```

The crate has **no required HTTP dependency**. JSON handling uses `serde` and
`serde_json`. Enable the optional `ureq` feature for a ready-made blocking
transport:

```toml
[dependencies]
bydel-client = { version = "0.1", features = ["ureq"] }
```

> Not yet published to crates.io — use a local path dependency from a checkout:

```toml
[dependencies]
bydel-client = { path = "../bydel/clients/rust", features = ["ureq"] }
```

## Use

```rust
use bydel_client::{Bydel, FileStorage, SubscribeParams};

let mut bydel = Bydel::builder()
    .project_url("https://news.example.com")
    .platform("linux")
    .version("1.4.0")
    .build_channel(bydel_client::BuildChannel::Stable)
    .storage(FileStorage::new(app_data_dir.join("bydel.json")))
    .http(bydel_client::UreqClient::new()) // or your own HttpClient
    .build();

// Cheap and synchronous; call it at startup and when the app comes back online.
bydel.sync();

// Draw the app's own card at a moment the user is not busy.
if bydel.prompt().should_ask(true) {
    bydel.prompt().shown();
}

match bydel.prompt().subscribe(SubscribeParams::new("user@example.com")) {
    bydel_client::SubscribeResult::Success { next } => {
        // next == CheckEmail: ask the user to confirm via email.
        // next == Done: subscribed immediately.
    }
    bydel_client::SubscribeResult::Queued => {
        // Offline or a retryable server error: it will be sent on the next sync().
    }
    bydel_client::SubscribeResult::ChallengeRequired { challenge_url } => {
        // Open the URL in a browser, then call sync_force() later.
    }
    bydel_client::SubscribeResult::Error { error, .. } => {
        // Permanent rejection, for example invalid_email or signup_closed.
    }
}
```

### Bring your own transport

Implement one method for the app's existing HTTP stack (for example `reqwest`'s
blocking client or a platform API):

```rust
use bydel_client::{HttpClient, HttpError, HttpRequest, HttpResponse};

struct MyHttp(reqwest::blocking::Client);

impl HttpClient for MyHttp {
    fn execute(&self, request: HttpRequest) -> Result<HttpResponse, HttpError> {
        let mut builder = self.0.request(
            match request.method {
                bydel_client::Method::Get => reqwest::Method::GET,
                bydel_client::Method::Post => reqwest::Method::POST,
            },
            &request.url,
        );
        for (name, value) in &request.headers {
            builder = builder.header(name, value);
        }
        if let Some(body) = request.body {
            builder = builder.body(body);
        }
        let response = builder.send().map_err(|error| HttpError::new(error.to_string()))?;
        Ok(HttpResponse {
            status: response.status().as_u16(),
            headers: response
                .headers()
                .iter()
                .map(|(name, value)| {
                    (name.as_str().to_owned(), value.to_str().unwrap_or_default().to_owned())
                })
                .collect(),
            body: response.text().ok(),
        })
    }
}
```

Return **every** HTTP status as `HttpResponse` (including 4xx and 5xx) and reserve
`Err(HttpError)` for transport failures such as DNS, connection, and timeout.
That split is what lets the client decide between a permanent error, a retry, and
`challenge_required`.

### Storage

[`Storage`](src/storage.rs) is `get() -> Option<String>` / `set(&str)`. The client
loads the blob once and keeps it in memory, writing after every change, so reads
never block. `FileStorage` writes atomically through a temporary file and rename,
and on Unix only the file's owner may read it. It needs a folder it may write to, a
symbolic link is replaced by a normal file, and a crash at the wrong moment can leave a
private temporary file;
`MemoryStorage` is for tests and previews. Persist the same string on disk that
`get()` returned; do not reformat it.

Use one `Bydel` client per stored state. Threads can share it, but two clients or two
processes on the same file overwrite each other's `signup_token`, and signing up again
then reads `pending`.

The install id is a random UUID v4 generated on the device, never a hardware,
account, or device identifier.

## Features

| Feature | Default | What it adds |
|---|---|---|
| `ureq` | off | `UreqClient`, a blocking HTTP transport with a 30 second timeout (`UreqClient::with_timeout` to change it). |

## Privacy

- Events (`prompt_shown`, `prompt_deferred`, `prompt_never`, `settings_opened`) can
  be switched off with `.events(false)`. Local state and subscriptions still work;
  nothing is queued.
- The install id is random and local. No device, account, or advertising id is
  read or derived.
- An email address is sent only for the subscription the user submitted. It is
  kept in the offline queue only while that request is undelivered, and is removed
  once the server accepts it.
- The `signup_token` of the last sign-up is kept in the storage, because it lets the
  same app sign up again without losing its subscription. It is only sent with the
  next sign-up and is left out of `Debug` output. Do not log request or response
  bodies in your own `HttpClient`.
- `requests` never include anything the caller did not supply.

## Behaviour summary

- `sync()` flushes due queue items, then refreshes `GET /v1/config` and, while the
  state is `pending`, `subscribed`, or a challenge is outstanding, `POST /v1/status`.
  Config/status refresh happens at most once per 24 hours, or immediately with
  `sync_force()`.
- Retryable failures (transport errors, `429`, `5xx`) are retried with
  `min(24h, 60s × 2^(attempt-1))`, raised to any `Retry-After`/`retry_after`, and
  multiplied by a random `0.8–1.2` jitter. After 10 attempts the item is dropped.
- A queued subscription keeps the pre-subscription state and restores it if it is
  dropped. A newer subscription replaces an older queued one.
- Signing up the same address again sends the last `signup_token`, so the state stays
  `subscribed`, or goes on waiting for the email already sent. There is no
  `unsubscribe()` yet.
- The state machine is `not_asked → later → pending/subscribed` and
  `never`; `should_ask` also honours `first_ask_after_days`, `reask_after_days`,
  `max_asks`, and the project's public signup switch.
- Backwards clock skew never causes an early ask and never lowers an already
  scheduled retry.

## Development

```sh
cargo test                       # unit tests + shared fixtures
cargo test --features ureq       # same, through UreqClient
cargo clippy --all-targets --features ureq -- -D warnings
cargo fmt --check
```

The conformance target starts Node and the fake server on ports 8880–8889, so
Node.js must be on `PATH`. It rewrites the fixture project URL to localhost and
uses an in-memory store, a controllable clock, a fixed RNG, a fixed install id, and
an `openUrl` recorder.

## Minimum supported Rust version

Rust 1.75.

## License

MIT License. See [`LICENSE`](LICENSE). The Bydel server itself is licensed under AGPL-3.0-only.
