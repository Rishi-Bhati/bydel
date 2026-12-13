//! Configuration types: the public project configuration and the client options.

use std::collections::BTreeMap;
use std::fmt;
use std::sync::Arc;

use serde::{Deserialize, Serialize};

use crate::http::HttpClient;
use crate::storage::{MemoryStorage, Storage};

/// Observed build channel of the host application.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum BuildChannel {
    /// Stable release build.
    Stable,
    /// Beta or pre-release build.
    Beta,
    /// Channel cannot be determined.
    Unknown,
}

impl BuildChannel {
    /// The wire value used in request bodies.
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Stable => "stable",
            Self::Beta => "beta",
            Self::Unknown => "unknown",
        }
    }

    /// Parse a wire value, returning `None` when it is not a known channel.
    pub fn parse(value: &str) -> Option<Self> {
        match value {
            "stable" => Some(Self::Stable),
            "beta" => Some(Self::Beta),
            "unknown" => Some(Self::Unknown),
            _ => None,
        }
    }
}

impl fmt::Display for BuildChannel {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter.write_str(self.as_str())
    }
}

/// Prompt timing policy from `GET {project}/v1/config`.
///
/// Unset fields fall back to the specification defaults: ask immediately, re-ask
/// after 30 days, at most 2 asks.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(default)]
pub struct PromptPolicy {
    /// Minimum days after `first_seen_at` before the first prompt may show.
    pub first_ask_after_days: i64,
    /// Minimum days after `deferred_at` before re-asking.
    pub reask_after_days: i64,
    /// Total maximum prompt asks (initial ask plus re-asks).
    pub max_asks: i64,
}

impl Default for PromptPolicy {
    fn default() -> Self {
        Self {
            first_ask_after_days: 0,
            reask_after_days: 30,
            max_asks: 2,
        }
    }
}

/// Public brand settings.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(default)]
pub struct Brand {
    /// Wordmark text.
    pub wordmark: String,
    /// Accent color as a CSS hex string.
    pub accent: String,
    /// Optional logo URL.
    pub logo_url: Option<String>,
    /// Optional project website URL.
    pub site_url: Option<String>,
    /// Optional privacy policy URL.
    pub privacy_url: Option<String>,
}

/// Public project identity.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(default)]
pub struct ProjectInfo {
    /// Project slug.
    pub id: String,
    /// Display name.
    pub name: String,
    /// Whether public signups are open.
    pub public_signup: bool,
    /// Public brand settings.
    pub brand: Brand,
}

impl Default for ProjectInfo {
    fn default() -> Self {
        Self {
            id: String::new(),
            name: String::new(),
            public_signup: true,
            brand: Brand::default(),
        }
    }
}

/// A configured release channel.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(default)]
pub struct Channel {
    /// Channel id.
    pub id: String,
    /// Human readable label.
    pub label: String,
    /// Channel ids this channel also includes.
    pub includes: Vec<String>,
    /// Whether this is the default channel.
    #[serde(rename = "default")]
    pub default_: bool,
    /// Whether this is a beta channel.
    pub beta: bool,
}

/// A subscribable topic category.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(default)]
pub struct Topic {
    /// Topic id.
    pub id: String,
    /// Human readable label.
    pub label: String,
    /// Optional description.
    pub description: String,
    /// Default audience for this topic.
    pub default_audience: String,
}

/// Effective confirmation setting per public signup source.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(default)]
pub struct Confirmation {
    /// Double opt-in for the app source.
    pub app: bool,
    /// Double opt-in for the website source.
    pub website: bool,
    /// Double opt-in for the hosted page source.
    pub hosted_page: bool,
}

impl Default for Confirmation {
    fn default() -> Self {
        Self {
            app: true,
            website: true,
            hosted_page: true,
        }
    }
}

/// Turnstile (bot check) settings.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(default)]
pub struct Turnstile {
    /// `off`, `suspicious`, or `always`.
    pub mode: String,
    /// Public site key, when configured.
    pub site_key: Option<String>,
}

impl Default for Turnstile {
    fn default() -> Self {
        Self {
            mode: "off".to_owned(),
            site_key: None,
        }
    }
}

/// The public project configuration returned by `GET {project}/v1/config`.
///
/// Unknown fields are ignored, and missing fields fall back to documented
/// defaults, so older clients keep working when the server adds data.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(default)]
pub struct ProjectConfig {
    /// Public API version, always `1`.
    pub api_version: i64,
    /// Project identity.
    pub project: ProjectInfo,
    /// Configured channels.
    pub channels: Vec<Channel>,
    /// Enabled topic categories.
    pub topics: Vec<Topic>,
    /// Configured platform identifiers.
    pub platforms: Vec<String>,
    /// Prompt timing policy.
    pub prompt_policy: PromptPolicy,
    /// Effective confirmation settings.
    pub confirmation: Confirmation,
    /// Turnstile settings.
    pub turnstile: Turnstile,
    /// Public page and prompt strings.
    pub texts: BTreeMap<String, String>,
    /// Canonical URL of the project's hosted signup page.
    pub hosted_subscribe_url: String,
}

impl Default for ProjectConfig {
    fn default() -> Self {
        Self {
            api_version: 1,
            project: ProjectInfo::default(),
            channels: Vec::new(),
            topics: Vec::new(),
            platforms: Vec::new(),
            prompt_policy: PromptPolicy::default(),
            confirmation: Confirmation::default(),
            turnstile: Turnstile::default(),
            texts: BTreeMap::new(),
            hosted_subscribe_url: String::new(),
        }
    }
}

type OpenUrl = Arc<dyn Fn(&str) + Send + Sync>;
type Clock = Arc<dyn Fn() -> i64 + Send + Sync>;
type Rng = Arc<dyn Fn() -> f64 + Send + Sync>;
type Uuid = Arc<dyn Fn() -> String + Send + Sync>;

/// Everything the client needs to run.
///
/// Construct it directly and pass it to [`crate::Bydel::new`], or use
/// [`crate::Bydel::builder`] for a fluent version.
pub struct BydelConfig {
    /// Project URL in host form (`https://news.example.com`) or path form
    /// (`https://bydel.example.com/p/example`). Trailing slashes are ignored.
    pub project_url: String,
    /// Platform identifier (`linux`, `windows`, `android`, `macos`, `ios`, `website`, ...).
    pub platform: String,
    /// Optional application version string.
    pub version: Option<String>,
    /// Optional observed build channel.
    pub build_channel: Option<BuildChannel>,
    /// Whether anonymous funnel events may be queued and sent. Default `true`.
    pub events: bool,
    /// Persistence adapter. Defaults to in-memory storage.
    pub storage: Arc<dyn Storage>,
    /// HTTP adapter. When `None`, all requests fail as network errors, so local
    /// state (prompt timing, "Maybe later", "Don't ask again") still works.
    pub http: Option<Arc<dyn HttpClient>>,
    /// Called with a `challenge_url` when the server requires a browser check.
    pub open_url: Option<OpenUrl>,
    /// Epoch-millisecond clock. Defaults to the system clock.
    pub clock: Option<Clock>,
    /// Uniform random number in `[0, 1)` used for retry jitter. Defaults to the OS RNG.
    pub rng: Option<Rng>,
    /// Generates a new install id. Defaults to a UUID v4 from the OS RNG.
    pub uuid: Option<Uuid>,
    /// Optional `Origin` header for browser-like clients (web, Electron, embeds).
    pub origin: Option<String>,
}

impl Default for BydelConfig {
    fn default() -> Self {
        Self {
            project_url: String::new(),
            platform: "unknown".to_owned(),
            version: None,
            build_channel: None,
            events: true,
            storage: Arc::new(MemoryStorage::new()),
            http: None,
            open_url: None,
            clock: None,
            rng: None,
            uuid: None,
            origin: None,
        }
    }
}

/// Fluent builder for [`BydelConfig`].
pub struct BydelBuilder {
    config: BydelConfig,
}

impl Default for BydelBuilder {
    fn default() -> Self {
        Self::new()
    }
}

impl BydelBuilder {
    /// Start with default options.
    pub fn new() -> Self {
        Self {
            config: BydelConfig::default(),
        }
    }

    /// Set the project URL.
    pub fn project_url(mut self, project_url: impl Into<String>) -> Self {
        self.config.project_url = project_url.into();
        self
    }

    /// Set the platform identifier.
    pub fn platform(mut self, platform: impl Into<String>) -> Self {
        self.config.platform = platform.into();
        self
    }

    /// Set the application version.
    pub fn version(mut self, version: impl Into<String>) -> Self {
        self.config.version = Some(version.into());
        self
    }

    /// Set the observed build channel.
    pub fn build_channel(mut self, channel: BuildChannel) -> Self {
        self.config.build_channel = Some(channel);
        self
    }

    /// Enable or disable anonymous funnel events.
    pub fn events(mut self, events: bool) -> Self {
        self.config.events = events;
        self
    }

    /// Set the storage adapter.
    pub fn storage(mut self, storage: impl Storage + 'static) -> Self {
        self.config.storage = Arc::new(storage);
        self
    }

    /// Set an already shared storage adapter.
    pub fn shared_storage(mut self, storage: Arc<dyn Storage>) -> Self {
        self.config.storage = storage;
        self
    }

    /// Set the HTTP adapter.
    pub fn http(mut self, http: impl HttpClient + 'static) -> Self {
        self.config.http = Some(Arc::new(http));
        self
    }

    /// Set an already shared HTTP adapter.
    pub fn shared_http(mut self, http: Arc<dyn HttpClient>) -> Self {
        self.config.http = Some(http);
        self
    }

    /// Set the browser opener used for `challenge_required`.
    pub fn open_url(mut self, open_url: impl Fn(&str) + Send + Sync + 'static) -> Self {
        self.config.open_url = Some(Arc::new(open_url));
        self
    }

    /// Set the epoch-millisecond clock (useful in tests).
    pub fn clock(mut self, clock: impl Fn() -> i64 + Send + Sync + 'static) -> Self {
        self.config.clock = Some(Arc::new(clock));
        self
    }

    /// Set the jitter RNG (useful in tests).
    pub fn rng(mut self, rng: impl Fn() -> f64 + Send + Sync + 'static) -> Self {
        self.config.rng = Some(Arc::new(rng));
        self
    }

    /// Set the install id generator (useful in tests).
    pub fn uuid(mut self, uuid: impl Fn() -> String + Send + Sync + 'static) -> Self {
        self.config.uuid = Some(Arc::new(uuid));
        self
    }

    /// Set the `Origin` header sent with every request.
    pub fn origin(mut self, origin: impl Into<String>) -> Self {
        self.config.origin = Some(origin.into());
        self
    }

    /// Build the configuration.
    pub fn config(self) -> BydelConfig {
        self.config
    }

    /// Build the client.
    pub fn build(self) -> crate::Bydel {
        crate::Bydel::new(self.config)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn config_defaults_follow_the_spec() {
        let config: ProjectConfig = serde_json::from_str("{}").unwrap();
        assert_eq!(config.api_version, 1);
        assert!(config.project.public_signup);
        assert_eq!(config.prompt_policy.first_ask_after_days, 0);
        assert_eq!(config.prompt_policy.reask_after_days, 30);
        assert_eq!(config.prompt_policy.max_asks, 2);
        assert!(config.confirmation.app);
        assert_eq!(config.turnstile.mode, "off");
    }

    #[test]
    fn channel_default_field_round_trips() {
        let channel: Channel = serde_json::from_str(r#"{"id":"stable","default":true}"#).unwrap();
        assert!(channel.default_);
        let value = serde_json::to_value(&channel).unwrap();
        assert_eq!(value["default"], true);
    }

    #[test]
    fn build_channel_round_trips() {
        for channel in [
            BuildChannel::Stable,
            BuildChannel::Beta,
            BuildChannel::Unknown,
        ] {
            assert_eq!(BuildChannel::parse(channel.as_str()), Some(channel));
            assert_eq!(
                serde_json::to_value(channel).unwrap(),
                serde_json::json!(channel.as_str())
            );
        }
        assert_eq!(BuildChannel::parse("nightly"), None);
    }
}
