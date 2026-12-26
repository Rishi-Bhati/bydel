# Changelog

All notable changes to `bydel-client` are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and the crate follows
[Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added

- Signing up again from the same app sends the `signup_token` of the last sign-up,
  so that an existing subscription of the same address stays `subscribed` and a
  waiting one goes on waiting for the email already sent. Without it (0.1.0), newer
  servers answer `pending` until the person clicks the link in their email, and
  after signing up twice within a day also after that click. State stored by 0.1.0
  keeps working; the first sign-up with this version stores the token.

### Changed

- The licence is now MIT (was AGPL-3.0-only), like the TypeScript and Kotlin clients.
- The `Debug` output of `HttpRequest`, `HttpResponse` and `MemoryStorage` no longer
  shows bodies and stored state: they can hold the token and an email address.
- On Unix, `FileStorage` makes its file readable and writable by its owner only, also
  a file written by 0.1.0.

### Fixed

- A queued sign-up is no longer dropped when a network answers with its own login page
  or a redirect. It is tried ten times, over about ten hours, or sooner if the app
  forces `sync`.
- `UreqClient` no longer follows a redirect when signing up; it returns the status.
- When the disk is full, `FileStorage` keeps the last good state instead of emptying
  the file, and several threads can write at the same time.
- The next `sync` after a sign-up asks for the status. Before, an address that was
  already subscribed showed `pending` for up to a day.
- A browser check the person finished no longer counts as open when the sign-up was
  `pending` before it.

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
