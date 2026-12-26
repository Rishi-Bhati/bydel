# Changelog

All notable changes to `bydel-client` (Kotlin / Android) are documented here.

The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and
this library adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added

- Signing up again from the same app sends the `signup_token` of the last
  sign-up, so that an existing subscription of the same address stays
  `subscribed` and a waiting one goes on waiting for the email already sent.
  Without it (0.1.0), newer servers answer `pending` until the person clicks the
  link in their email, and after signing up twice within a day also after that
  click. State stored by 0.1.0 is kept.
- README: how to keep the stored state, which now holds that token, out of
  Android backups.

### Changed

- `BydelHttpRequest` and `BydelHttpResponse` no longer show the body in
  `toString()`, so that logging them does not reveal the address or the token.
- `FileStorage` makes its file readable only by the user running the app.

### Fixed

- A queued sign-up is no longer dropped when a network answers with its own login
  page or a redirect. It is tried ten times, over about ten hours, or sooner if the
  app forces `sync`.
- `HttpUrlConnectionClient` no longer follows a redirect when signing up; it returns
  the status.
- A storage that throws, for example because the disk is full, no longer turns an
  accepted sign-up into an exception. The client goes on with the state in memory.
- The next `sync` after a sign-up asks for the status. Before, an address that was
  already subscribed showed `pending` for up to a day.
- When an earlier sign-up ran out while a browser check was still open, the
  client stopped asking for the status and missed the sign-up finished in the
  browser.

## [0.1.0] - 2026-12-14

### Added

- Core Kotlin/JVM client (`:core` / `bydel-client`) with zero external runtime
  dependencies: `Bydel`, `Prompt`, `Bydel.Builder`, `HttpUrlConnectionClient`,
  `FileStorage`, `MemoryStorage`, pure-Kotlin RFC 8259 JSON parser/serializer,
  and pure-Kotlin ISO-8601 UTC calendar math.
- Android library module (`:android` / `bydel-client-android`) with zero
  dependencies outside the Android SDK: `SharedPreferencesStorage` and
  `BydelAndroid` (`create`, `openChallengeUrl`).
- Full Public API v1 implementation (`GET /v1/config` with `ETag` /
  `If-None-Match`, `POST /v1/subscribe`, `POST /v1/events`, `POST /v1/status`),
  prompt state machine, policy timing, offline queue (50-item cap, event
  deduplication, FIFO flush, exponential backoff with ±20% jitter,
  `Retry-After`), `challenge_required` browser handoff, storage v1 migration and
  corruption recovery, and privacy controls (`events = false`, `SecureRandom`
  UUID v4 `install_id`).
- Unit tests and conformance suite running all 50 shared fixtures against
  `clients/fake-server/server.mjs`.
