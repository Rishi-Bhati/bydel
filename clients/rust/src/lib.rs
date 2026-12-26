//! # Bydel client
//!
//! Rust client for [Bydel](https://bydel.example.com)'s public API v1. It holds the
//! rules of the in-app subscribe prompt so an app only draws its own UI: ask once
//! at a good moment, "Maybe later" with one re-ask, "Don't ask again", offline
//! queueing with exponential backoff, and anonymous funnel events.
//!
//! The crate has **no required HTTP dependency**. Implement [`HttpClient`] for the
//! app's transport, or enable the `ureq` feature for a ready-made one. Persistence
//! is pluggable through [`Storage`]; [`FileStorage`] and [`MemoryStorage`] are
//! included.
//!
//! ```
//! use bydel_client::{Bydel, MemoryStorage};
//!
//! let mut bydel = Bydel::builder()
//!     .project_url("https://news.example.com")
//!     .platform("linux")
//!     .version("1.4.0")
//!     // In a real app: .storage(FileStorage::new(app_data_dir.join("bydel.json")))
//!     .storage(MemoryStorage::new())
//!     .build();
//!
//! bydel.sync();
//! if bydel.prompt().should_ask(true) {
//!     // Show the app's own card here, then:
//!     bydel.prompt().shown();
//! }
//! ```
//!
//! Without an HTTP adapter every request fails as a network error, so prompt
//! timing and the local state machine still work and subscriptions queue up.
//!
//! Privacy: the install id is a random UUID v4 generated on the device, events can
//! be disabled with [`BydelConfig::events`], and an email address is only kept
//! while a subscription is queued offline. The `signup_token` of the last sign-up
//! stays in the storage and is only sent back to the same Bydel project.

mod config;
mod http;
mod random;
mod state;
mod storage;
mod time;

use std::sync::Arc;

use serde_json::{Map, Value};

pub use config::{
    Brand, BuildChannel, BydelBuilder, BydelConfig, Channel, Confirmation, ProjectConfig,
    ProjectInfo, PromptPolicy, Topic, Turnstile,
};
#[cfg(feature = "ureq")]
pub use http::UreqClient;
pub use http::{HttpClient, HttpError, HttpRequest, HttpResponse, Method};
pub use state::PromptState;
pub use storage::{FileStorage, MemoryStorage, Storage};

use state::{PersistedState, QueueItem, QueueKind};

type OpenUrl = Arc<dyn Fn(&str) + Send + Sync>;

/// One day in milliseconds.
const DAY_MS: i64 = 86_400_000;
/// How often `sync()` refreshes config and status.
const SYNC_INTERVAL_MS: i64 = 86_400_000;
/// First retry delay after a retryable failure.
const INITIAL_BACKOFF_MS: i64 = 60_000;
/// Longest retry delay.
const MAX_BACKOFF_MS: i64 = 86_400_000;
/// After this many failed attempts a queued item is dropped.
const MAX_ATTEMPTS: u32 = 10;
/// Jitter is ±20% of the backoff delay.
const JITTER_RATIO: f64 = 0.2;
/// Maximum number of queued items.
const MAX_QUEUE: usize = 50;

/// The `next` value of a successful subscription.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SubscribeNext {
    /// A confirmation email was sent; the local state becomes `pending`.
    CheckEmail,
    /// The address is subscribed immediately; the local state becomes `subscribed`.
    Done,
}

impl SubscribeNext {
    /// The wire value.
    pub fn as_str(self) -> &'static str {
        match self {
            Self::CheckEmail => "check_email",
            Self::Done => "done",
        }
    }
}

/// Parameters for [`Prompt::subscribe`].
#[derive(Debug, Clone, Default)]
pub struct SubscribeParams {
    /// Email address to subscribe.
    pub email: String,
    /// Optional display name.
    pub name: Option<String>,
    /// Optional channel id from the project configuration.
    pub channel: Option<String>,
    /// Optional topic ids; `None` means all enabled topics, `Some([])` means none.
    pub topics: Option<Vec<String>>,
    /// Optional Turnstile token for browser-like clients.
    pub turnstile_token: Option<String>,
}

impl SubscribeParams {
    /// Parameters for `email`.
    pub fn new(email: impl Into<String>) -> Self {
        Self {
            email: email.into(),
            ..Self::default()
        }
    }

    /// Set the display name.
    pub fn with_name(mut self, name: impl Into<String>) -> Self {
        self.name = Some(name.into());
        self
    }

    /// Set the channel.
    pub fn with_channel(mut self, channel: impl Into<String>) -> Self {
        self.channel = Some(channel.into());
        self
    }

    /// Set the topic ids.
    pub fn with_topics<I, S>(mut self, topics: I) -> Self
    where
        I: IntoIterator<Item = S>,
        S: Into<String>,
    {
        self.topics = Some(topics.into_iter().map(Into::into).collect());
        self
    }

    /// Set a Turnstile token.
    pub fn with_turnstile_token(mut self, token: impl Into<String>) -> Self {
        self.turnstile_token = Some(token.into());
        self
    }
}

/// Outcome of [`Prompt::subscribe`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum SubscribeResult {
    /// The server accepted the subscription.
    Success {
        /// Whether the user must confirm by email or is subscribed already.
        next: SubscribeNext,
    },
    /// The request failed with a retryable error and is queued for the next `sync()`.
    Queued,
    /// The server requires a browser check; open `challenge_url` in a browser and
    /// call `sync_force()` later.
    ChallengeRequired {
        /// Hosted signup URL pre-filled with the submitted values.
        challenge_url: Option<String>,
    },
    /// The request was rejected permanently.
    Error {
        /// Wire error code (`invalid_email`, `signup_closed`, ...).
        error: String,
        /// Seconds to wait, when the server supplied `Retry-After`.
        retry_after: Option<u32>,
    },
}

impl SubscribeResult {
    /// Whether the subscription was accepted immediately.
    pub fn is_success(&self) -> bool {
        matches!(self, Self::Success { .. })
    }

    /// Whether the subscription is queued for a later `sync()`.
    pub fn is_queued(&self) -> bool {
        matches!(self, Self::Queued)
    }
}

/// Outcome of [`Bydel::sync`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SyncResult {
    /// Whether `sync()` completed (it always does, including offline).
    pub ok: bool,
    /// Whether config/status were refreshed from the server.
    pub synced: bool,
    /// Number of queued items delivered successfully.
    pub flushed: usize,
    /// Number of items still queued afterwards.
    pub remaining: usize,
    /// Transport or protocol error, when one occurred.
    pub error: Option<String>,
}

/// The prompt actions, reached through [`Bydel::prompt`].
pub struct Prompt<'a> {
    client: &'a mut Bydel,
}

impl Prompt<'_> {
    /// Whether the app should show its subscribe prompt now.
    ///
    /// Call this at a good moment (for example after the user finished some work)
    /// and pass whether the moment is good. Timing, ask limits, the public signup
    /// switch, and the local state are all checked.
    pub fn should_ask(&self, good_moment: bool) -> bool {
        self.client.should_ask(good_moment)
    }

    /// Record that the prompt was shown: increments the ask counter, remembers
    /// when, and queues the `prompt_shown` event.
    pub fn shown(&mut self) {
        self.client.shown();
    }

    /// The user chose "Maybe later": schedules a re-ask per the project policy.
    pub fn later(&mut self) {
        self.client.later();
    }

    /// The user chose "Don't ask again": never asks again.
    pub fn never(&mut self) {
        self.client.never();
    }

    /// Subscribe an email address. The request is attempted immediately and
    /// queued for retry on retryable failures.
    pub fn subscribe(&mut self, params: SubscribeParams) -> SubscribeResult {
        self.client.subscribe(params)
    }
}

/// The Bydel client.
///
/// Construct it with [`Bydel::new`] or [`Bydel::builder`]. Reads are cheap and
/// synchronous; state changes are written through to the configured [`Storage`].
pub struct Bydel {
    project_url: String,
    platform: String,
    version: Option<String>,
    build_channel: Option<BuildChannel>,
    events: bool,
    origin: Option<String>,
    storage: Arc<dyn Storage>,
    http: Option<Arc<dyn HttpClient>>,
    open_url: Option<OpenUrl>,
    clock: Arc<dyn Fn() -> i64 + Send + Sync>,
    rng: Arc<dyn Fn() -> f64 + Send + Sync>,
    data: PersistedState,
}

impl Bydel {
    /// Create a client, restoring any state already in `config.storage`.
    pub fn new(config: BydelConfig) -> Self {
        let clock = config
            .clock
            .unwrap_or_else(|| Arc::new(random::system_now_ms));
        let rng = config.rng.unwrap_or_else(|| Arc::new(random::default_rng));
        let uuid = config
            .uuid
            .unwrap_or_else(|| Arc::new(random::generate_install_id));
        let now = clock();

        let data = match config.storage.get() {
            Some(raw) => match serde_json::from_str::<Value>(&raw) {
                Ok(value) => PersistedState::from_value(value, now, || uuid()),
                Err(_) => PersistedState::fresh(uuid(), time::format(now)),
            },
            None => PersistedState::fresh(uuid(), time::format(now)),
        };

        let client = Self {
            project_url: normalize_project_url(&config.project_url),
            platform: config.platform,
            version: config.version,
            build_channel: config.build_channel,
            events: config.events,
            origin: config.origin,
            storage: config.storage,
            http: config.http,
            open_url: config.open_url,
            clock,
            rng,
            data,
        };
        client.persist();
        client
    }

    /// Start a fluent [`BydelBuilder`].
    pub fn builder() -> BydelBuilder {
        BydelBuilder::new()
    }

    /// The local prompt state.
    pub fn state(&self) -> PromptState {
        self.data.state
    }

    /// The random install id stored on this device.
    pub fn install_id(&self) -> &str {
        &self.data.install_id
    }

    /// The cached project configuration, if `sync()` has fetched it.
    pub fn config(&self) -> Option<&ProjectConfig> {
        self.data.config.as_ref()
    }

    /// The prompt actions.
    pub fn prompt(&mut self) -> Prompt<'_> {
        Prompt { client: self }
    }

    /// Record that the user opened the app's notification settings.
    pub fn settings_opened(&mut self) {
        if !self.events {
            return;
        }
        self.enqueue_event("settings_opened");
        self.persist();
    }

    /// Flush the offline queue when due and refresh config/status at most once a
    /// day. A single call never blocks the UI for longer than one HTTP round trip
    /// per item, and failures leave everything queued.
    pub fn sync(&mut self) -> SyncResult {
        self.sync_options(false)
    }

    /// Like [`Bydel::sync`], but ignores the daily throttle and item backoff.
    pub fn sync_force(&mut self) -> SyncResult {
        self.sync_options(true)
    }

    fn sync_options(&mut self, force: bool) -> SyncResult {
        let now = self.now();
        let flush_due = force
            || self
                .data
                .queue
                .iter()
                .any(|item| time::parse(&item.next_retry_at).map_or(true, |at| now >= at));
        let refresh_due = force
            || match self.data.last_sync_at.as_deref().and_then(time::parse) {
                None => true,
                Some(last) => {
                    now.saturating_sub(last) >= SYNC_INTERVAL_MS
                        || last.saturating_sub(now) > SYNC_INTERVAL_MS
                }
            };

        if !flush_due && !refresh_due {
            return SyncResult {
                ok: true,
                synced: false,
                flushed: 0,
                remaining: self.data.queue.len(),
                error: None,
            };
        }

        let flushed = if flush_due {
            self.flush_queue(force)
        } else {
            0
        };

        let mut synced = false;
        if refresh_due {
            let mut any_success = false;
            if self.refresh_config() {
                any_success = true;
            }
            if self.needs_status() && self.refresh_status() {
                any_success = true;
            }
            if any_success {
                self.data.last_sync_at = Some(time::format(now));
                synced = true;
            }
        }

        self.persist();
        SyncResult {
            ok: true,
            synced,
            flushed,
            remaining: self.data.queue.len(),
            error: None,
        }
    }

    fn should_ask(&self, good_moment: bool) -> bool {
        if !good_moment {
            return false;
        }
        if self
            .data
            .config
            .as_ref()
            .is_some_and(|config| !config.project.public_signup)
        {
            return false;
        }
        if !matches!(self.data.state, PromptState::NotAsked | PromptState::Later) {
            return false;
        }
        let policy = self.policy();
        if i64::from(self.data.ask_count) >= policy.max_asks {
            return false;
        }

        let now = self.now();
        match self.data.state {
            PromptState::NotAsked => {
                let first_seen = time::parse(&self.data.first_seen_at).unwrap_or(now);
                elapsed_at_least(now, first_seen, policy.first_ask_after_days)
            }
            PromptState::Later => {
                let Some(deferred_at) = self.data.deferred_at.as_deref().and_then(time::parse)
                else {
                    return false;
                };
                elapsed_at_least(now, deferred_at, policy.reask_after_days)
            }
            _ => false,
        }
    }

    fn policy(&self) -> PromptPolicy {
        self.data
            .config
            .as_ref()
            .map(|config| config.prompt_policy.clone())
            .unwrap_or_default()
    }

    fn shown(&mut self) {
        if !matches!(self.data.state, PromptState::NotAsked | PromptState::Later) {
            return;
        }
        self.data.ask_count = self.data.ask_count.saturating_add(1);
        self.data.last_asked_at = Some(time::format(self.now()));
        self.enqueue_event("prompt_shown");
        self.persist();
    }

    fn later(&mut self) {
        if !matches!(self.data.state, PromptState::NotAsked | PromptState::Later) {
            return;
        }
        self.data.state = PromptState::Later;
        self.data.deferred_at = Some(time::format(self.now()));
        if self.data.ask_count == 0 {
            self.data.ask_count = 1;
        }
        self.enqueue_event("prompt_deferred");
        self.persist();
    }

    fn never(&mut self) {
        if !matches!(self.data.state, PromptState::NotAsked | PromptState::Later) {
            return;
        }
        self.data.state = PromptState::Never;
        self.enqueue_event("prompt_never");
        self.persist();
    }

    fn subscribe(&mut self, params: SubscribeParams) -> SubscribeResult {
        let Some(email) = normalize_email(&params.email) else {
            return SubscribeResult::Error {
                error: "invalid_email".to_owned(),
                retry_after: None,
            };
        };

        let mut body = Map::new();
        body.insert("email".to_owned(), Value::String(email));
        if let Some(name) = params
            .name
            .as_deref()
            .map(str::trim)
            .filter(|name| !name.is_empty())
        {
            body.insert("name".to_owned(), Value::String(name.to_owned()));
        }
        if let Some(channel) = params.channel.as_deref() {
            body.insert("channel".to_owned(), Value::String(channel.to_owned()));
        }
        if let Some(topics) = &params.topics {
            body.insert(
                "topics".to_owned(),
                Value::Array(topics.iter().cloned().map(Value::String).collect()),
            );
        }
        body.insert(
            "install_id".to_owned(),
            Value::String(self.data.install_id.clone()),
        );
        body.insert("platform".to_owned(), Value::String(self.platform.clone()));
        if let Some(version) = &self.version {
            body.insert("version".to_owned(), Value::String(version.clone()));
        }
        if let Some(channel) = self.build_channel {
            body.insert(
                "build_channel".to_owned(),
                Value::String(channel.as_str().to_owned()),
            );
        }
        if let Some(token) = params.turnstile_token.as_deref() {
            body.insert(
                "turnstile_token".to_owned(),
                Value::String(token.to_owned()),
            );
        }

        let payload = Value::Object(body);
        let previous_state = self.data.state;
        let channel = params.channel;

        match self.post_subscribe(&payload) {
            Err(_) => self.queue_subscribe(payload, previous_state, channel, None),
            Ok(response) if response.status == 200 => {
                if response
                    .json()
                    .as_ref()
                    .and_then(|body| body.get("ok"))
                    .and_then(Value::as_bool)
                    == Some(false)
                {
                    return subscribe_failed(&response);
                }
                match response
                    .json()
                    .as_ref()
                    .and_then(|body| body.get("next"))
                    .and_then(Value::as_str)
                {
                    Some("check_email") => {
                        self.complete_subscribe(
                            SubscribeNext::CheckEmail,
                            channel,
                            signup_token(&response),
                            true,
                        );
                        SubscribeResult::Success {
                            next: SubscribeNext::CheckEmail,
                        }
                    }
                    Some("done") => {
                        self.complete_subscribe(
                            SubscribeNext::Done,
                            channel,
                            signup_token(&response),
                            true,
                        );
                        SubscribeResult::Success {
                            next: SubscribeNext::Done,
                        }
                    }
                    _ => SubscribeResult::Error {
                        error: "invalid_response".to_owned(),
                        retry_after: None,
                    },
                }
            }
            Ok(response) if response.status == 429 || (500..600).contains(&response.status) => {
                let retry_after = retry_after_seconds(&response);
                self.queue_subscribe(payload, previous_state, channel, retry_after)
            }
            Ok(response)
                if response.status == 403 && error_code(&response) == "challenge_required" =>
            {
                self.handle_challenge(&response)
            }
            Ok(response) => subscribe_failed(&response),
        }
    }

    fn queue_subscribe(
        &mut self,
        payload: Value,
        previous_state: PromptState,
        channel: Option<String>,
        retry_after: Option<i64>,
    ) -> SubscribeResult {
        self.data
            .queue
            .retain(|item| item.kind != QueueKind::Subscribe);
        if previous_state != PromptState::Pending {
            self.data.pre_subscribe_state = Some(previous_state);
        }
        self.data.state = PromptState::Pending;
        if channel.is_some() {
            self.data.channel = channel;
        }

        let now_ms = self.now();
        let delay = self.backoff_delay_ms(1, retry_after);
        let now = time::format(now_ms);
        let item = QueueItem {
            id: self.next_queue_id(),
            kind: QueueKind::Subscribe,
            payload,
            attempts: 1,
            next_retry_at: time::format(now_ms.saturating_add(delay)),
            created_at: now,
        };
        self.push_queue(item);
        self.persist();
        SubscribeResult::Queued
    }

    fn complete_subscribe(
        &mut self,
        next: SubscribeNext,
        channel: Option<String>,
        signup_token: Option<String>,
        clear_queue: bool,
    ) {
        self.data.state = match next {
            SubscribeNext::CheckEmail => PromptState::Pending,
            SubscribeNext::Done => PromptState::Subscribed,
        };
        if channel.is_some() {
            self.data.channel = channel;
        }
        self.data.signup_token = signup_token;
        self.data.challenge_pending = false;
        self.data.pre_subscribe_state = None;
        // The server answers `check_email` for every address, also one that stays
        // subscribed: the next sync asks for the status instead of waiting a day.
        self.data.last_sync_at = None;
        if clear_queue {
            self.data
                .queue
                .retain(|item| item.kind != QueueKind::Subscribe);
        }
        self.persist();
    }

    fn handle_challenge(&mut self, response: &HttpResponse) -> SubscribeResult {
        let project_url = self.project_url.clone();
        let challenge_url = response.json().and_then(|body| {
            body.get("challenge_url")
                .and_then(Value::as_str)
                .filter(|u| is_safe_challenge_url(u, &project_url))
                .map(str::to_owned)
        });
        self.data.challenge_pending = true;
        self.persist();
        if let (Some(open_url), Some(url)) = (&self.open_url, &challenge_url) {
            open_url(url);
        }
        SubscribeResult::ChallengeRequired { challenge_url }
    }

    fn enqueue_event(&mut self, event: &str) {
        if !self.events {
            return;
        }
        if self.data.queue.iter().any(|item| {
            item.kind == QueueKind::Event
                && item.payload.get("event").and_then(Value::as_str) == Some(event)
        }) {
            return;
        }

        let now = time::format(self.now());
        let mut body = Map::new();
        body.insert(
            "install_id".to_owned(),
            Value::String(self.data.install_id.clone()),
        );
        body.insert("event".to_owned(), Value::String(event.to_owned()));
        body.insert("platform".to_owned(), Value::String(self.platform.clone()));
        if let Some(version) = &self.version {
            body.insert("version".to_owned(), Value::String(version.clone()));
        }
        if let Some(channel) = self.build_channel {
            body.insert(
                "build_channel".to_owned(),
                Value::String(channel.as_str().to_owned()),
            );
        }
        body.insert("occurred_at".to_owned(), Value::String(now.clone()));

        let item = QueueItem {
            id: self.next_queue_id(),
            kind: QueueKind::Event,
            payload: Value::Object(body),
            attempts: 0,
            next_retry_at: now.clone(),
            created_at: now,
        };
        self.push_queue(item);
    }

    fn push_queue(&mut self, item: QueueItem) {
        while self.data.queue.len() >= MAX_QUEUE {
            let Some(index) = self
                .data
                .queue
                .iter()
                .position(|queued| queued.kind == QueueKind::Event)
            else {
                break;
            };
            self.data.queue.remove(index);
        }
        self.data.queue.push(item);
    }

    fn next_queue_id(&self) -> String {
        let highest = self
            .data
            .queue
            .iter()
            .filter_map(|item| item.id.strip_prefix("q-"))
            .filter_map(|suffix| suffix.parse::<u64>().ok())
            .max()
            .unwrap_or(0);
        format!("q-{}", highest + 1)
    }

    fn flush_queue(&mut self, force: bool) -> usize {
        let now = self.now();
        let mut flushed = 0;
        let mut index = 0;
        while index < self.data.queue.len() {
            let item = self.data.queue[index].clone();
            let eligible = force || time::parse(&item.next_retry_at).map_or(true, |at| now >= at);
            if !eligible {
                index += 1;
                continue;
            }

            match self.deliver(&item) {
                Delivery::Delivered {
                    next,
                    channel,
                    signup_token,
                } => {
                    self.data.queue.remove(index);
                    if let Some(next) = next {
                        // Saves at once: the token would be lost if the app were
                        // closed during the requests that follow.
                        self.complete_subscribe(next, channel, signup_token, false);
                    }
                    flushed += 1;
                }
                Delivery::Drop { challenge } => {
                    if challenge {
                        self.data.challenge_pending = true;
                    }
                    self.drop_item(&item);
                    self.data.queue.remove(index);
                }
                Delivery::Retry { retry_after } => {
                    let attempts = item.attempts.saturating_add(1);
                    if attempts >= MAX_ATTEMPTS {
                        self.drop_item(&item);
                        self.data.queue.remove(index);
                    } else {
                        let delay = self.backoff_delay_ms(attempts, retry_after);
                        let queued = &mut self.data.queue[index];
                        queued.attempts = attempts;
                        queued.next_retry_at = time::format(now.saturating_add(delay));
                        index += 1;
                    }
                }
            }
        }
        self.persist();
        flushed
    }

    fn deliver(&self, item: &QueueItem) -> Delivery {
        match item.kind {
            QueueKind::Event => {
                match self.request_json(Method::Post, "/v1/events", Some(&item.payload), None) {
                    Err(_) => Delivery::Retry { retry_after: None },
                    Ok(response) if response.is_success() => Delivery::Delivered {
                        next: None,
                        channel: None,
                        signup_token: None,
                    },
                    Ok(response)
                        if response.status == 429 || (500..600).contains(&response.status) =>
                    {
                        Delivery::Retry {
                            retry_after: retry_after_seconds(&response),
                        }
                    }
                    Ok(_) => Delivery::Drop { challenge: false },
                }
            }
            QueueKind::Subscribe => {
                let channel = item
                    .payload
                    .get("channel")
                    .and_then(Value::as_str)
                    .map(str::to_owned);
                match self.post_subscribe(&item.payload) {
                    Err(_) => Delivery::Retry { retry_after: None },
                    Ok(response) if response.status == 200 => {
                        match response
                            .json()
                            .as_ref()
                            .and_then(|body| body.get("next"))
                            .and_then(Value::as_str)
                        {
                            Some("check_email") => Delivery::Delivered {
                                next: Some(SubscribeNext::CheckEmail),
                                channel,
                                signup_token: signup_token(&response),
                            },
                            Some("done") => Delivery::Delivered {
                                next: Some(SubscribeNext::Done),
                                channel,
                                signup_token: signup_token(&response),
                            },
                            _ if refused(&response) => Delivery::Drop { challenge: false },
                            // Not Bydel's reply, such as a network's login page:
                            // the sign-up has not arrived.
                            _ => Delivery::Retry { retry_after: None },
                        }
                    }
                    Ok(response) if response.status < 400 && !refused(&response) => {
                        Delivery::Retry { retry_after: None }
                    }
                    Ok(response)
                        if response.status == 429 || (500..600).contains(&response.status) =>
                    {
                        Delivery::Retry {
                            retry_after: retry_after_seconds(&response),
                        }
                    }
                    Ok(response)
                        if response.status == 403
                            && error_code(&response) == "challenge_required" =>
                    {
                        Delivery::Drop { challenge: true }
                    }
                    Ok(_) => Delivery::Drop { challenge: false },
                }
            }
        }
    }

    fn drop_item(&mut self, item: &QueueItem) {
        if item.kind == QueueKind::Subscribe {
            self.data.state = self
                .data
                .pre_subscribe_state
                .take()
                .unwrap_or(PromptState::NotAsked);
        }
    }

    fn refresh_config(&mut self) -> bool {
        let etag = self.data.config_etag.clone();
        match self.request_json(Method::Get, "/v1/config", None, etag.as_deref()) {
            Ok(response) if response.status == 200 => {
                let Some(body) = response.json() else {
                    return false;
                };
                let Ok(config) = serde_json::from_value::<ProjectConfig>(body) else {
                    return false;
                };
                self.data.config = Some(config);
                if let Some(etag) = response.header("etag") {
                    self.data.config_etag = Some(etag.to_owned());
                }
                true
            }
            Ok(response) if response.status == 304 => {
                if let Some(etag) = response.header("etag") {
                    self.data.config_etag = Some(etag.to_owned());
                }
                true
            }
            _ => false,
        }
    }

    fn needs_status(&self) -> bool {
        matches!(
            self.data.state,
            PromptState::Pending | PromptState::Subscribed
        ) || self.data.challenge_pending
    }

    fn refresh_status(&mut self) -> bool {
        let mut body = Map::new();
        body.insert(
            "install_id".to_owned(),
            Value::String(self.data.install_id.clone()),
        );
        body.insert("platform".to_owned(), Value::String(self.platform.clone()));
        if let Some(version) = &self.version {
            body.insert("version".to_owned(), Value::String(version.clone()));
        }
        if let Some(channel) = self.build_channel {
            body.insert(
                "build_channel".to_owned(),
                Value::String(channel.as_str().to_owned()),
            );
        }

        match self.request_json(Method::Post, "/v1/status", Some(&Value::Object(body)), None) {
            Ok(response) if response.status == 200 => match response.json() {
                Some(body) => {
                    self.apply_status(&body);
                    true
                }
                None => false,
            },
            _ => false,
        }
    }

    /// Never sees a reply older than the latest sign-up: `sync` and `subscribe` both
    /// need `&mut self`, so no sign-up can start while a status request is on its way.
    fn apply_status(&mut self, body: &Value) {
        let Some(object) = body.as_object() else {
            return;
        };
        let server_state = object.get("state").and_then(Value::as_str);
        let channel = object
            .get("channel")
            .and_then(Value::as_str)
            .map(str::to_owned);
        let has_channel = object.contains_key("channel");

        // The stored token ended with its sign-up, or was replaced by one finished in
        // the browser.
        let ended = matches!(server_state, Some("unsubscribed" | "not_asked"));
        let replaced =
            self.data.challenge_pending && matches!(server_state, Some("pending" | "subscribed"));
        if ended || replaced {
            self.data.signup_token = None;
        }

        match server_state {
            Some("subscribed") => {
                self.data.state = PromptState::Subscribed;
                if has_channel {
                    self.data.channel = channel;
                }
                self.data.challenge_pending = false;
                self.data.pre_subscribe_state = None;
            }
            Some("pending") => {
                if matches!(self.data.state, PromptState::NotAsked | PromptState::Later) {
                    self.data.state = PromptState::Pending;
                    if has_channel {
                        self.data.channel = channel;
                    }
                }
                self.data.challenge_pending = false;
            }
            Some("unsubscribed") => {
                self.data.state = PromptState::Never;
                self.data.challenge_pending = false;
            }
            Some("not_asked")
                if self.data.state == PromptState::Pending && !self.data.has_queued_subscribe() =>
            {
                self.data.state = PromptState::NotAsked;
            }
            _ => {}
        }

        if let Some(config) = &mut self.data.config {
            if let Some(policy) = object.get("prompt_policy") {
                if let Ok(parsed) = serde_json::from_value::<PromptPolicy>(policy.clone()) {
                    config.prompt_policy = parsed;
                }
            }
            if let Some(channels) = object.get("channels") {
                if let Ok(parsed) = serde_json::from_value::<Vec<Channel>>(channels.clone()) {
                    config.channels = parsed;
                }
            }
            if let Some(topics) = object.get("topics") {
                if let Ok(parsed) = serde_json::from_value::<Vec<Topic>>(topics.clone()) {
                    config.topics = parsed;
                }
            }
        }
    }

    /// Show the server the sign-up this install made before, so that signing up the
    /// same address again keeps it as it is. Added at the last moment: a queued
    /// sign-up may wait long.
    fn post_subscribe(&self, payload: &Value) -> Result<HttpResponse, HttpError> {
        let mut payload = payload.clone();
        if let (Some(token), Some(body)) = (&self.data.signup_token, payload.as_object_mut()) {
            body.insert("signup_token".to_owned(), Value::String(token.clone()));
        }
        self.request_json(Method::Post, "/v1/subscribe", Some(&payload), None)
    }

    fn request_json(
        &self,
        method: Method,
        path: &str,
        body: Option<&Value>,
        if_none_match: Option<&str>,
    ) -> Result<HttpResponse, HttpError> {
        let Some(http) = self.http.as_ref() else {
            return Err(HttpError::new("no HTTP client configured"));
        };

        let mut request = HttpRequest::new(method, format!("{}{}", self.project_url, path));
        request
            .headers
            .push(("Accept".to_owned(), "application/json".to_owned()));
        request.headers.push((
            "User-Agent".to_owned(),
            format!("bydel-client-rust/{}", env!("CARGO_PKG_VERSION")),
        ));
        if let Some(origin) = &self.origin {
            request.headers.push(("Origin".to_owned(), origin.clone()));
        }
        if let Some(etag) = if_none_match {
            request
                .headers
                .push(("If-None-Match".to_owned(), etag.to_owned()));
        }
        if let Some(body) = body {
            request.headers.push((
                "Content-Type".to_owned(),
                "application/json; charset=utf-8".to_owned(),
            ));
            request.body = Some(serde_json::to_string(body).unwrap_or_else(|_| "null".to_owned()));
        }
        http.execute(request)
    }

    fn backoff_delay_ms(&self, attempts: u32, retry_after: Option<i64>) -> i64 {
        let exponent = attempts.saturating_sub(1).min(30);
        let base = INITIAL_BACKOFF_MS
            .saturating_mul(1_i64 << exponent)
            .min(MAX_BACKOFF_MS);
        let effective = match retry_after {
            Some(seconds) if seconds > 0 => {
                base.max(seconds.saturating_mul(1_000)).min(MAX_BACKOFF_MS)
            }
            _ => base,
        };
        let random = (self.rng)();
        let random = if random.is_finite() {
            random.clamp(0.0, 1.0)
        } else {
            0.5
        };
        let factor = (1.0 - JITTER_RATIO) + (2.0 * JITTER_RATIO * random);
        (effective as f64 * factor).round() as i64
    }

    fn now(&self) -> i64 {
        (self.clock)()
    }

    fn persist(&self) {
        self.storage.set(&self.data.to_storage_json());
    }
}

enum Delivery {
    Delivered {
        next: Option<SubscribeNext>,
        channel: Option<String>,
        signup_token: Option<String>,
    },
    Drop {
        challenge: bool,
    },
    Retry {
        retry_after: Option<i64>,
    },
}

fn refused(response: &HttpResponse) -> bool {
    response
        .json()
        .is_some_and(|body| body.get("ok") == Some(&Value::Bool(false)))
}

fn subscribe_failed(response: &HttpResponse) -> SubscribeResult {
    SubscribeResult::Error {
        error: error_code(response),
        retry_after: retry_after_seconds(response)
            .map(|seconds| seconds.min(i64::from(u32::MAX)) as u32),
    }
}

fn error_code(response: &HttpResponse) -> String {
    response
        .json()
        .as_ref()
        .and_then(|body| body.get("error"))
        .and_then(Value::as_str)
        .map(str::to_owned)
        .unwrap_or_else(|| format!("http_{}", response.status))
}

fn signup_token(response: &HttpResponse) -> Option<String> {
    response
        .json()?
        .get("signup_token")
        .and_then(Value::as_str)
        .map(str::to_owned)
}

fn retry_after_seconds(response: &HttpResponse) -> Option<i64> {
    let from_body = response
        .json()
        .as_ref()
        .and_then(|body| body.get("retry_after"))
        .and_then(Value::as_i64)
        .filter(|seconds| *seconds > 0);
    from_body.or_else(|| {
        response
            .header("retry-after")
            .and_then(|value| value.trim().parse::<i64>().ok())
            .filter(|seconds| *seconds > 0)
    })
}

fn elapsed_at_least(now: i64, reference: i64, days: i64) -> bool {
    let required = days.max(0).saturating_mul(DAY_MS);
    now.saturating_sub(reference).max(0) >= required
}

fn normalize_project_url(value: &str) -> String {
    value.trim().trim_end_matches('/').to_owned()
}

fn normalize_email(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.len() > 254 {
        return None;
    }
    if trimmed
        .chars()
        .any(|character| character.is_whitespace() || character == '\r' || character == '\n')
    {
        return None;
    }

    let mut parts = trimmed.split('@');
    let local = parts.next()?;
    let domain = parts.next()?;
    if parts.next().is_some() {
        return None;
    }
    if local.is_empty() || local.len() > 64 || domain.is_empty() || !domain.contains('.') {
        return None;
    }
    if !domain
        .bytes()
        .all(|byte| byte.is_ascii_alphanumeric() || byte == b'.' || byte == b'-')
    {
        return None;
    }
    if domain
        .split('.')
        .any(|label| label.is_empty() || label.starts_with('-') || label.ends_with('-'))
    {
        return None;
    }

    Some(trimmed.to_ascii_lowercase())
}

fn parse_origin(raw: &str) -> Option<(String, String, u16)> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.bytes().any(|b| b.is_ascii_control() || b == b' ') {
        return None;
    }
    let lower = trimmed.to_ascii_lowercase();
    let (scheme, default_port, rest) = if let Some(r) = lower.strip_prefix("https://") {
        ("https", 443u16, r)
    } else {
        ("http", 80u16, lower.strip_prefix("http://")?)
    };
    let authority = rest.split(['/', '?', '#']).next().unwrap_or("");
    if authority.is_empty() || authority.contains('@') || authority.contains('\\') {
        return None;
    }
    let (host, port_str) = if let Some(after_open) = authority.strip_prefix('[') {
        let (ipv6, port_part) = after_open.split_once(']')?;
        if ipv6.is_empty() {
            return None;
        }
        let port_str = if port_part.is_empty() {
            None
        } else {
            Some(port_part.strip_prefix(':')?)
        };
        (format!("[{ipv6}]"), port_str)
    } else {
        match authority.split_once(':') {
            Some((h, p)) => (h.to_owned(), Some(p)),
            None => (authority.to_owned(), None),
        }
    };
    if host.is_empty() {
        return None;
    }
    let port = match port_str {
        None => default_port,
        Some(p) if !p.is_empty() && p.bytes().all(|b| b.is_ascii_digit()) => {
            p.parse::<u16>().ok().filter(|&n| n > 0)?
        }
        Some(_) => return None,
    };
    Some((scheme.to_owned(), host, port))
}

fn is_safe_challenge_url(raw: &str, project_url: &str) -> bool {
    let Some((scheme, host, port)) = parse_origin(raw) else {
        return false;
    };
    let Some((base_scheme, base_host, base_port)) = parse_origin(project_url) else {
        return false;
    };
    if scheme != base_scheme || host != base_host || port != base_port {
        return false;
    }
    if scheme == "https" {
        return true;
    }
    if scheme == "http" {
        return matches!(host.as_str(), "localhost" | "127.0.0.1" | "[::1]");
    }
    false
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Mutex;

    fn fixed_clock(now: i64) -> Arc<dyn Fn() -> i64 + Send + Sync> {
        Arc::new(move || now)
    }

    fn fixed_uuid() -> Arc<dyn Fn() -> String + Send + Sync> {
        Arc::new(|| "11111111-1111-4111-8111-111111111111".to_owned())
    }

    fn client(now: i64, storage: MemoryStorage) -> Bydel {
        Bydel::new(BydelConfig {
            project_url: "https://news.example.com/".to_owned(),
            platform: "linux".to_owned(),
            events: true,
            storage: Arc::new(storage),
            clock: Some(fixed_clock(now)),
            rng: Some(Arc::new(|| 0.5)),
            uuid: Some(fixed_uuid()),
            ..BydelConfig::default()
        })
    }

    #[test]
    fn local_state_machine_without_network() {
        let now = time::parse("2026-06-01T12:00:00.000Z").unwrap();
        let mut bydel = client(now, MemoryStorage::new());
        assert_eq!(bydel.install_id(), "11111111-1111-4111-8111-111111111111");
        assert_eq!(bydel.state(), PromptState::NotAsked);
        assert!(bydel.prompt().should_ask(true));
        assert!(!bydel.prompt().should_ask(false));

        bydel.prompt().shown();
        assert_eq!(bydel.state(), PromptState::NotAsked);
        bydel.prompt().later();
        assert_eq!(bydel.state(), PromptState::Later);
        assert!(!bydel.prompt().should_ask(true));

        bydel.prompt().never();
        assert_eq!(bydel.state(), PromptState::Never);
        assert!(!bydel.prompt().should_ask(true));
    }

    #[test]
    fn events_false_queues_nothing_but_updates_state() {
        let now = time::parse("2026-06-01T12:00:00.000Z").unwrap();
        let storage = MemoryStorage::new();
        let mut bydel = Bydel::new(BydelConfig {
            project_url: "https://news.example.com".to_owned(),
            platform: "linux".to_owned(),
            events: false,
            storage: Arc::new(storage.clone()),
            clock: Some(fixed_clock(now)),
            rng: Some(Arc::new(|| 0.5)),
            uuid: Some(fixed_uuid()),
            ..BydelConfig::default()
        });
        bydel.prompt().shown();
        bydel.prompt().later();
        bydel.settings_opened();
        bydel.prompt().never();
        assert_eq!(bydel.state(), PromptState::Never);
        let stored: Value = serde_json::from_str(&storage.snapshot().unwrap()).unwrap();
        assert_eq!(stored["queue"].as_array().unwrap().len(), 0);
        assert_eq!(stored["ask_count"], 1);
    }

    #[test]
    fn invalid_emails_fail_locally() {
        for email in [
            "",
            "   ",
            "not-an-email",
            "a@b",
            "a@@b.example.com",
            "a b@example.com",
        ] {
            assert_eq!(normalize_email(email), None, "{email}");
        }
        assert_eq!(
            normalize_email("  User@Example.COM ").as_deref(),
            Some("user@example.com")
        );
    }

    #[test]
    fn subscribe_without_http_queues_and_reverts_after_drop() {
        let now = time::parse("2026-06-01T12:00:00.000Z").unwrap();
        let storage = MemoryStorage::new();
        let mut bydel = client(now, storage.clone());
        let result = bydel
            .prompt()
            .subscribe(SubscribeParams::new("user@example.com"));
        assert_eq!(result, SubscribeResult::Queued);
        assert_eq!(bydel.state(), PromptState::Pending);
        assert!(!bydel.prompt().should_ask(true));
        let stored: Value = serde_json::from_str(&storage.snapshot().unwrap()).unwrap();
        assert_eq!(stored["pre_subscribe_state"], "not_asked");
        assert_eq!(stored["queue"].as_array().unwrap().len(), 1);
        assert_eq!(stored["queue"][0]["attempts"], 1);
        assert_eq!(
            stored["queue"][0]["next_retry_at"],
            "2026-06-01T12:01:00.000Z"
        );
    }

    #[test]
    fn backoff_follows_the_spec_sequence() {
        let now = 0;
        let bydel = client(now, MemoryStorage::new());
        assert_eq!(bydel.backoff_delay_ms(1, None), 60_000);
        assert_eq!(bydel.backoff_delay_ms(2, None), 120_000);
        assert_eq!(bydel.backoff_delay_ms(3, None), 240_000);
        assert_eq!(bydel.backoff_delay_ms(9, None), 15_360_000);
        assert_eq!(bydel.backoff_delay_ms(1, Some(180)), 180_000);
        assert_eq!(bydel.backoff_delay_ms(4, Some(180)), 480_000);
        assert_eq!(bydel.backoff_delay_ms(9, Some(604_800)), 86_400_000);
    }

    #[test]
    fn backoff_jitter_bounds() {
        let now = 0;
        let low = Bydel::new(BydelConfig {
            project_url: "https://news.example.com".to_owned(),
            platform: "linux".to_owned(),
            clock: Some(fixed_clock(now)),
            rng: Some(Arc::new(|| 0.0)),
            uuid: Some(fixed_uuid()),
            ..BydelConfig::default()
        });
        let high = Bydel::new(BydelConfig {
            project_url: "https://news.example.com".to_owned(),
            platform: "linux".to_owned(),
            clock: Some(fixed_clock(now)),
            rng: Some(Arc::new(|| 0.999_999)),
            uuid: Some(fixed_uuid()),
            ..BydelConfig::default()
        });
        assert_eq!(low.backoff_delay_ms(1, None), 48_000);
        assert_eq!(high.backoff_delay_ms(1, None), 72_000);
    }

    #[test]
    fn clock_skew_does_not_ask_early() {
        let deferred = time::parse("2026-06-10T00:00:00.000Z").unwrap();
        let now = time::parse("2026-06-05T00:00:00.000Z").unwrap();
        let storage = MemoryStorage::with_value(
            serde_json::json!({
                "schema_version": 1,
                "install_id": "77777777-7777-4777-8777-777777777703",
                "state": "later",
                "first_seen_at": "2026-06-01T00:00:00.000Z",
                "ask_count": 1,
                "last_asked_at": "2026-06-10T00:00:00.000Z",
                "deferred_at": "2026-06-10T00:00:00.000Z",
                "queue": []
            })
            .to_string(),
        );
        let bydel = client(now, storage);
        assert_eq!(deferred, time::parse("2026-06-10T00:00:00.000Z").unwrap());
        assert!(!bydel.should_ask(true));
    }

    #[test]
    fn open_url_records_challenges() {
        let now = time::parse("2026-06-01T12:00:00.000Z").unwrap();
        let opened: Arc<Mutex<Vec<String>>> = Arc::new(Mutex::new(Vec::new()));
        let sink = Arc::clone(&opened);
        let http = RecordingHttp::new(vec![HttpResponse {
            status: 403,
            headers: Vec::new(),
            body: Some(
                serde_json::json!({
                    "ok": false,
                    "error": "challenge_required",
                    "challenge_url": "https://news.example.com/subscribe?email=user%40example.com"
                })
                .to_string(),
            ),
        }]);
        let mut bydel = Bydel::new(BydelConfig {
            project_url: "https://news.example.com".to_owned(),
            platform: "linux".to_owned(),
            storage: Arc::new(MemoryStorage::new()),
            http: Some(Arc::new(http)),
            open_url: Some(Arc::new(move |url: &str| {
                sink.lock().unwrap().push(url.to_owned());
            })),
            clock: Some(fixed_clock(now)),
            rng: Some(Arc::new(|| 0.5)),
            uuid: Some(fixed_uuid()),
            ..BydelConfig::default()
        });
        let result = bydel
            .prompt()
            .subscribe(SubscribeParams::new("user@example.com"));
        assert_eq!(
            result,
            SubscribeResult::ChallengeRequired {
                challenge_url: Some(
                    "https://news.example.com/subscribe?email=user%40example.com".to_owned()
                )
            }
        );
        assert_eq!(opened.lock().unwrap().len(), 1);
        assert_eq!(bydel.state(), PromptState::NotAsked);
    }

    #[test]
    fn open_url_rejects_unsafe_challenge_urls() {
        let now = time::parse("2026-06-01T12:00:00.000Z").unwrap();
        let cases = [
            (
                "https://news.example.com",
                "https://news.example.com/subscribe?from=app",
                true,
            ),
            (
                "https://news.example.com/p/alpha",
                "https://news.example.com/p/alpha/subscribe?from=app",
                true,
            ),
            (
                "https://news.example.com",
                "https://evil.example/phish",
                false,
            ),
            (
                "https://news.example.com",
                "https://news.example.com:8443/subscribe",
                false,
            ),
            (
                "https://news.example.com",
                "https://user:pass@news.example.com/subscribe",
                false,
            ),
            (
                "https://news.example.com",
                "http://127.0.0.1:8787/subscribe?from=app",
                false,
            ),
            (
                "http://127.0.0.1:8787",
                "http://127.0.0.1:8787/subscribe?from=app",
                true,
            ),
            (
                "http://localhost:8787",
                "http://localhost:8787/subscribe?from=app",
                true,
            ),
            (
                "http://[::1]:8787",
                "http://[::1]:8787/subscribe?from=app",
                true,
            ),
            (
                "http://127.0.0.1:8787",
                "http://localhost:8787/subscribe?from=app",
                false,
            ),
            (
                "https://news.example.com",
                "http://news.example.com/subscribe?from=app",
                false,
            ),
            ("https://news.example.com", "javascript:alert(1)", false),
            ("https://news.example.com", "file:///etc/passwd", false),
            ("https://news.example.com", "myapp://evil/deep-link", false),
        ];

        for (project_url, url, allowed) in cases {
            let opened: Arc<Mutex<Vec<String>>> = Arc::new(Mutex::new(Vec::new()));
            let sink = Arc::clone(&opened);
            let http = RecordingHttp::new(vec![HttpResponse {
                status: 403,
                headers: Vec::new(),
                body: Some(
                    serde_json::json!({
                        "ok": false,
                        "error": "challenge_required",
                        "challenge_url": url
                    })
                    .to_string(),
                ),
            }]);
            let mut bydel = Bydel::new(BydelConfig {
                project_url: project_url.to_owned(),
                platform: "linux".to_owned(),
                storage: Arc::new(MemoryStorage::new()),
                http: Some(Arc::new(http)),
                open_url: Some(Arc::new(move |u: &str| {
                    sink.lock().unwrap().push(u.to_owned());
                })),
                clock: Some(fixed_clock(now)),
                rng: Some(Arc::new(|| 0.5)),
                uuid: Some(fixed_uuid()),
                ..BydelConfig::default()
            });
            let result = bydel
                .prompt()
                .subscribe(SubscribeParams::new("user@example.com"));
            if allowed {
                assert_eq!(
                    result,
                    SubscribeResult::ChallengeRequired {
                        challenge_url: Some(url.to_owned())
                    },
                    "expected allowed for {url}"
                );
                assert_eq!(*opened.lock().unwrap(), vec![url.to_owned()]);
            } else {
                assert_eq!(
                    result,
                    SubscribeResult::ChallengeRequired {
                        challenge_url: None
                    },
                    "expected rejected for {url}"
                );
                assert!(opened.lock().unwrap().is_empty(), "should not open {url}");
            }
        }
    }

    const TOKEN: &str = "v1.example.secret";

    fn json_response(status: u16, body: Value) -> HttpResponse {
        HttpResponse {
            status,
            headers: Vec::new(),
            body: Some(body.to_string()),
        }
    }

    #[test]
    fn signup_token_is_added_when_sent_and_never_queued() {
        let now = time::parse("2026-06-01T12:00:00.000Z").unwrap();
        let storage = MemoryStorage::new();
        let http = Arc::new(RecordingHttp::new(vec![json_response(
            200,
            serde_json::json!({"ok": true, "next": "check_email", "signup_token": TOKEN}),
        )]));
        let mut bydel = client(now, storage.clone());
        bydel.http = Some(http.clone());

        let params = SubscribeParams::new("user@example.com");
        assert!(bydel.prompt().subscribe(params.clone()).is_success());
        assert!(bydel.prompt().subscribe(params).is_queued());
        bydel.settings_opened();
        bydel.sync_force();

        let stored: Value = serde_json::from_str(&storage.snapshot().unwrap()).unwrap();
        assert_eq!(stored["signup_token"], TOKEN);
        let queue = stored["queue"].as_array().unwrap();
        assert_eq!(queue.len(), 2);
        assert!(!stored["queue"].to_string().contains(TOKEN));

        let requests = http.requests.lock().unwrap();
        let with_token: Vec<bool> = requests
            .iter()
            .filter(|request| request.url.ends_with("/v1/subscribe"))
            .map(|request| request.body.as_deref().unwrap().contains(TOKEN))
            .collect();
        assert_eq!(with_token, [false, true, true]);
        assert!(requests
            .iter()
            .filter(|request| !request.url.ends_with("/v1/subscribe"))
            .all(|request| !request.body.as_deref().unwrap_or("").contains(TOKEN)));
    }

    #[test]
    fn token_of_a_queued_signup_is_saved_before_the_next_request() {
        struct SavedAtRefresh {
            storage: MemoryStorage,
            saved: Mutex<Option<String>>,
        }
        impl HttpClient for SavedAtRefresh {
            fn execute(&self, request: HttpRequest) -> Result<HttpResponse, HttpError> {
                if request.url.ends_with("/v1/subscribe") {
                    return Ok(json_response(
                        200,
                        serde_json::json!({"ok": true, "next": "check_email", "signup_token": TOKEN}),
                    ));
                }
                let mut saved = self.saved.lock().unwrap();
                if saved.is_none() {
                    *saved = self.storage.snapshot();
                }
                Err(HttpError::new("offline"))
            }
        }

        let now = time::parse("2026-06-01T12:00:00.000Z").unwrap();
        let storage = MemoryStorage::new();
        let mut bydel = client(now, storage.clone());
        assert!(bydel
            .prompt()
            .subscribe(SubscribeParams::new("user@example.com"))
            .is_queued());
        let http = Arc::new(SavedAtRefresh {
            storage,
            saved: Mutex::new(None),
        });
        bydel.http = Some(http.clone());
        bydel.sync_force();

        let saved = http.saved.lock().unwrap().clone().unwrap();
        let saved: Value = serde_json::from_str(&saved).unwrap();
        assert_eq!(saved["signup_token"], TOKEN);
        assert_eq!(saved["queue"].as_array().unwrap().len(), 0);
    }

    #[test]
    fn debug_output_hides_the_signup_token() {
        let body = serde_json::json!({"ok": true, "signup_token": TOKEN}).to_string();
        let request = HttpRequest::new(Method::Post, "https://news.example.com").body(body.clone());
        let response = HttpResponse {
            status: 200,
            headers: Vec::new(),
            body: Some(body.clone()),
        };
        let storage = MemoryStorage::with_value(body);
        for output in [
            format!("{request:?}"),
            format!("{response:?}"),
            format!("{storage:?}"),
        ] {
            assert!(!output.contains(TOKEN), "{output}");
        }
    }

    struct RecordingHttp {
        responses: Mutex<Vec<HttpResponse>>,
        requests: Mutex<Vec<HttpRequest>>,
    }

    impl RecordingHttp {
        fn new(responses: Vec<HttpResponse>) -> Self {
            Self {
                responses: Mutex::new(responses),
                requests: Mutex::new(Vec::new()),
            }
        }
    }

    impl HttpClient for RecordingHttp {
        fn execute(&self, request: HttpRequest) -> Result<HttpResponse, HttpError> {
            self.requests.lock().unwrap().push(request);
            let mut responses = self.responses.lock().unwrap();
            if responses.is_empty() {
                return Err(HttpError::new("offline"));
            }
            Ok(responses.remove(0))
        }
    }
}
