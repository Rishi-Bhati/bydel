//! The persisted v1 state blob and its migration rules.

use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};

use crate::config::ProjectConfig;
use crate::time;

pub(crate) const SCHEMA_VERSION: u32 = 1;

/// Local prompt state, as returned by [`crate::Bydel::state`].
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PromptState {
    /// Fresh install; the user has not been deferred, opted out, or subscribed.
    NotAsked,
    /// The user chose "Maybe later" and may be asked again per the policy.
    Later,
    /// The user chose "Don't ask again", or left the list remotely.
    Never,
    /// A subscription was submitted and awaits confirmation (or is queued offline).
    Pending,
    /// Confirmed active subscriber.
    Subscribed,
}

impl PromptState {
    /// The storage and status wire value.
    pub fn as_str(self) -> &'static str {
        match self {
            Self::NotAsked => "not_asked",
            Self::Later => "later",
            Self::Never => "never",
            Self::Pending => "pending",
            Self::Subscribed => "subscribed",
        }
    }

    pub(crate) fn from_wire(value: &str) -> Option<Self> {
        match value {
            "not_asked" => Some(Self::NotAsked),
            "later" => Some(Self::Later),
            "never" => Some(Self::Never),
            "pending" => Some(Self::Pending),
            "subscribed" => Some(Self::Subscribed),
            _ => None,
        }
    }
}

/// Whether a queued item is an anonymous event or a subscription.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub(crate) enum QueueKind {
    Event,
    Subscribe,
}

/// One queued request in the offline queue.
#[derive(Debug, Clone, Serialize)]
pub(crate) struct QueueItem {
    pub id: String,
    pub kind: QueueKind,
    pub payload: Value,
    pub attempts: u32,
    pub next_retry_at: String,
    pub created_at: String,
}

/// The single JSON object persisted through [`crate::Storage`].
///
/// No `Debug`: it holds the sign-up token, which must not end up in logs.
#[derive(Clone, Serialize)]
pub(crate) struct PersistedState {
    pub schema_version: u32,
    pub install_id: String,
    pub state: PromptState,
    pub pre_subscribe_state: Option<PromptState>,
    pub challenge_pending: bool,
    pub channel: Option<String>,
    pub first_seen_at: String,
    pub ask_count: u32,
    pub last_asked_at: Option<String>,
    pub deferred_at: Option<String>,
    pub last_sync_at: Option<String>,
    pub config_etag: Option<String>,
    pub config: Option<ProjectConfig>,
    pub signup_token: Option<String>,
    pub queue: Vec<QueueItem>,
}

impl PersistedState {
    pub(crate) fn fresh(install_id: String, now: String) -> Self {
        Self {
            schema_version: SCHEMA_VERSION,
            install_id,
            state: PromptState::NotAsked,
            pre_subscribe_state: None,
            challenge_pending: false,
            channel: None,
            first_seen_at: now,
            ask_count: 0,
            last_asked_at: None,
            deferred_at: None,
            last_sync_at: None,
            config_etag: None,
            config: None,
            signup_token: None,
            queue: Vec::new(),
        }
    }

    /// Restore a blob, applying the spec's migration and corruption rules.
    ///
    /// Anything that is not a JSON object is treated as empty. Missing or invalid
    /// known fields fall back to safe defaults, unknown fields are ignored, and a
    /// malformed install id is replaced by a fresh UUID.
    pub(crate) fn from_value(
        value: Value,
        now_ms: i64,
        new_install_id: impl FnOnce() -> String,
    ) -> Self {
        let Some(object) = value.as_object() else {
            return Self::fresh(new_install_id(), time::format(now_ms));
        };
        let now = time::format(now_ms);

        let install_id = match object.get("install_id").and_then(Value::as_str) {
            Some(value) if valid_install_id(value) => value.to_owned(),
            _ => new_install_id(),
        };
        let state = object
            .get("state")
            .and_then(Value::as_str)
            .and_then(PromptState::from_wire)
            .unwrap_or(PromptState::NotAsked);

        let schema_version = object.get("schema_version").and_then(Value::as_u64);
        let legacy = schema_version.map_or(true, |version| version == 0);

        let ask_count = match object.get("ask_count").and_then(Value::as_u64) {
            Some(value) => value.min(1_000_000) as u32,
            None if legacy && state == PromptState::Later => 1,
            None => 0,
        };

        Self {
            schema_version: SCHEMA_VERSION,
            install_id,
            state,
            pre_subscribe_state: object
                .get("pre_subscribe_state")
                .and_then(Value::as_str)
                .and_then(PromptState::from_wire),
            challenge_pending: object
                .get("challenge_pending")
                .and_then(Value::as_bool)
                .unwrap_or(false),
            channel: object
                .get("channel")
                .and_then(Value::as_str)
                .map(str::to_owned),
            first_seen_at: timestamp(object, "first_seen_at").unwrap_or_else(|| now.clone()),
            ask_count,
            last_asked_at: timestamp(object, "last_asked_at"),
            deferred_at: timestamp(object, "deferred_at"),
            last_sync_at: timestamp(object, "last_sync_at"),
            config_etag: object
                .get("config_etag")
                .and_then(Value::as_str)
                .map(str::to_owned),
            config: object
                .get("config")
                .filter(|value| value.is_object())
                .and_then(|value| serde_json::from_value::<ProjectConfig>(value.clone()).ok()),
            signup_token: object
                .get("signup_token")
                .and_then(Value::as_str)
                .map(str::to_owned),
            queue: object
                .get("queue")
                .and_then(Value::as_array)
                .map(|items| {
                    items
                        .iter()
                        .enumerate()
                        .filter_map(|(index, item)| queue_item_from_value(item, index, &now))
                        .collect()
                })
                .unwrap_or_default(),
        }
    }

    pub(crate) fn to_storage_json(&self) -> String {
        serde_json::to_string(self).unwrap_or_else(|_| "{}".to_owned())
    }

    pub(crate) fn has_queued_subscribe(&self) -> bool {
        self.queue
            .iter()
            .any(|item| item.kind == QueueKind::Subscribe)
    }
}

fn timestamp(object: &Map<String, Value>, key: &str) -> Option<String> {
    object
        .get(key)
        .and_then(Value::as_str)
        .and_then(time::parse)
        .map(time::format)
}

fn queue_item_from_value(value: &Value, index: usize, now: &str) -> Option<QueueItem> {
    let object = value.as_object()?;
    let kind = match object.get("kind").and_then(Value::as_str)? {
        "event" => QueueKind::Event,
        "subscribe" => QueueKind::Subscribe,
        _ => return None,
    };
    let payload = object.get("payload")?;
    if !payload.is_object() {
        return None;
    }
    Some(QueueItem {
        id: object
            .get("id")
            .and_then(Value::as_str)
            .filter(|id| !id.is_empty())
            .map(str::to_owned)
            .unwrap_or_else(|| format!("q-{}", index + 1)),
        kind,
        payload: payload.clone(),
        attempts: object
            .get("attempts")
            .and_then(Value::as_u64)
            .map(|attempts| attempts.min(1_000_000) as u32)
            .unwrap_or(0),
        next_retry_at: timestamp(object, "next_retry_at").unwrap_or_else(|| now.to_owned()),
        created_at: timestamp(object, "created_at").unwrap_or_else(|| now.to_owned()),
    })
}

/// `^[a-zA-Z0-9-]{8,64}$`, the only install id shape Bydel accepts.
pub(crate) fn valid_install_id(value: &str) -> bool {
    (8..=64).contains(&value.len())
        && value
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || byte == b'-')
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn fake_uuid() -> String {
        "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa".to_owned()
    }

    #[test]
    fn install_id_validation() {
        assert!(valid_install_id("a1b2c3d4"));
        assert!(valid_install_id("aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"));
        assert!(!valid_install_id("short"));
        assert!(!valid_install_id("bad!"));
        assert!(!valid_install_id(&"a".repeat(65)));
    }

    #[test]
    fn fresh_state_uses_now() {
        let state = PersistedState::from_value(Value::Null, 0, fake_uuid);
        assert_eq!(state.schema_version, 1);
        assert_eq!(state.install_id, fake_uuid());
        assert_eq!(state.state, PromptState::NotAsked);
        assert_eq!(state.first_seen_at, "1970-01-01T00:00:00.000Z");
        assert_eq!(state.ask_count, 0);
        assert!(state.queue.is_empty());
    }

    #[test]
    fn legacy_blob_migrates() {
        let blob = json!({
            "install_id": "66666666-6666-4666-8666-666666666602",
            "state": "later",
            "deferred_at": "2026-05-15T00:00:00.000Z"
        });
        let state = PersistedState::from_value(blob, 1_780_315_200_000, fake_uuid);
        assert_eq!(state.install_id, "66666666-6666-4666-8666-666666666602");
        assert_eq!(state.state, PromptState::Later);
        assert_eq!(state.ask_count, 1);
        assert_eq!(
            state.deferred_at.as_deref(),
            Some("2026-05-15T00:00:00.000Z")
        );
        assert!(!state.challenge_pending);
        assert_eq!(state.signup_token, None);
        assert!(state.queue.is_empty());
    }

    #[test]
    fn invalid_install_id_is_regenerated() {
        let blob = json!({"install_id": "bad!", "state": "never"});
        let state = PersistedState::from_value(blob, 0, fake_uuid);
        assert_eq!(state.install_id, fake_uuid());
        assert_eq!(state.state, PromptState::Never);
    }

    #[test]
    fn future_schema_and_unknown_state_degrade_gracefully() {
        let blob = json!({
            "schema_version": 99,
            "install_id": "66666666-6666-4666-8666-666666666604",
            "state": "snoozed_v2",
            "future_flag": true
        });
        let state = PersistedState::from_value(blob, 0, fake_uuid);
        assert_eq!(state.install_id, "66666666-6666-4666-8666-666666666604");
        assert_eq!(state.state, PromptState::NotAsked);
    }

    #[test]
    fn queue_items_are_read_defensively() {
        let blob = json!({
            "schema_version": 1,
            "install_id": "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
            "state": "pending",
            "queue": [
                {"kind": "subscribe", "payload": {"email": "user@example.com"}, "attempts": 2},
                {"kind": "bogus", "payload": {}},
                {"kind": "event", "payload": {"event": "prompt_shown"}}
            ]
        });
        let state = PersistedState::from_value(blob, 1_780_315_200_000, fake_uuid);
        assert_eq!(state.queue.len(), 2);
        assert_eq!(state.queue[0].kind, QueueKind::Subscribe);
        assert_eq!(state.queue[0].attempts, 2);
        assert_eq!(state.queue[0].next_retry_at, "2026-06-01T12:00:00.000Z");
        assert_eq!(state.queue[1].id, "q-3");
    }
}
