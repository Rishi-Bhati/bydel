# Changelog

All notable changes to `bydel-client` (Kotlin / Android) are documented here.

The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and
this library adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Fixed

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
