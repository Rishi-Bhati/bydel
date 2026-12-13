# Changelog

All notable changes to `bydel-client` are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and the crate follows
[Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [0.1.0] - 2026-12-14

### Added

- Initial Rust client for Bydel public API v1: `GET /v1/config`,
  `POST /v1/subscribe`, `POST /v1/events`, and `POST /v1/status`.
- In-app prompt state machine (`not_asked`, `later`, `never`, `pending`,
  `subscribed`) with `should_ask`, `shown`, `later`, `never`, `settings_opened`,
  `subscribe`, `sync`, and `sync_force`.
- Pluggable `HttpClient` with an optional `ureq` transport, and pluggable
  `Storage` with `FileStorage` and `MemoryStorage`.
- Offline queue with exponential backoff, ±20% jitter, `Retry-After` support,
  a 50-item cap, event deduplication, and a 10-attempt drop rule.
- Storage schema v1 with defensive migration from pre-v1 blobs, including
  regenerating an invalid install id and preserving prompt state and timestamps.
- `challenge_required` handling with an optional `open_url` callback.
- Privacy controls: `events(false)`, a locally generated random UUID v4 install
  id, and email retention only while a subscription is queued.
- Injectable clock, RNG, and install-id generator; all 50 shared conformance
  fixtures pass with and without the `ureq` feature.

[Unreleased]: https://example.com/bydel/compare/rust-v0.1.0...HEAD
[0.1.0]: https://example.com/bydel/releases/tag/rust-v0.1.0
