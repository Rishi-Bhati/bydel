# Changelog

All notable changes to `@bydel/client` will be documented in this file.

The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and this package uses [Semantic Versioning](https://semver.org/).

## [Unreleased]

### Added

- `bydel.unsubscribe()` and `bydel.canUnsubscribe()`: end the sign-up made from this app, confirmed or not, without asking for the email address. Needs a Bydel server that sends `signup_token`; with an older one `canUnsubscribe()` stays `false`. It also works while the project is paused or archived. When a sign-up got no answer it returns `signup_uncertain`, also after a later one did: it may have arrived, so point the person to the link in the email.
- Signing up again from the same app sends the `signup_token` of the last sign-up, so that an existing subscription of the same address stays `subscribed` and a waiting one goes on waiting for the email already sent. Without it (0.2.0 and older), newer servers answer `pending` until the person clicks the link in their email, and after signing up twice within a day also after that click.

### Changed

- `fileStorage(path)` makes its file readable only by the user running the app, because it holds the `signup_token`.

### Fixed

- The token of a sign-up that waited offline is saved at once, not after the daily refresh that follows. An app closed in between no longer sends the sign-up a second time without it.
- Signing up while `sync()` was waiting for the status of an earlier sign-up could put the state back to `not_asked`, after which the app never learned that the person confirmed. Such late replies are now ignored.
- `sync()`, `subscribe()` and `unsubscribe()` run one after another. Overlapping calls could lose a queued sign-up, keep an older token, or end as `subscribed` after a successful `unsubscribe()`.
- Browser tabs that share one `localStorage` no longer write an old token over a newer one, and take turns, so that a queued sign-up goes out once. A custom storage that tabs share needs a `lock` name for that. A tab that never gives up its turn, because the browser froze it, holds up the others for a minute at most.
- A network's login page that answers with status 200 no longer counts as a sign-up. `subscribe()` returns `invalid_response`, a queued sign-up stays queued, and the token is kept. It is dropped after ten tries: about ten hours, sooner if the app forces `sync()`.
- A redirect is no longer followed when signing up, so the email address and the token never go to another host.
- `fileStorage(path)` writes to a temporary file first, so a crash or a full disk no longer leaves an empty state. When storage fails, to read or to write, or does not answer for 30 seconds, calls no longer throw or wait: the client goes on with the state in memory.
- A request without an answer ends after 30 seconds.
- The next `sync()` after a sign-up asks for the status. Before, an address that was already subscribed showed `pending` for up to a day.
- `console.log(client)` and `JSON.stringify(client)` no longer show the token or a queued address.
- When an earlier sign-up ran out while a browser check was still open, the client stopped asking for the status and missed the sign-up finished in the browser.

## [0.2.0] - 2026-12-24

### Added

- `@bydel/client/server`: `BydelServer` for products that have their own sign-up and login. Subscribe someone who ticked a checkbox, look up, update, unsubscribe, change address and delete, with a project API key that has the `subscribers` permission. Typed `BydelServerError`, 10-second timeout, refuses to run in a browser and never follows redirects with the key.

## [0.1.0] - 2026-12-14

### Added

- Core `Bydel` client implementing Public API v1 (`SPEC.md`): state machine, `prompt_policy` timing, daily `sync()` with `ETag` caching, offline queue (50-item cap, deduplication, exponential backoff with jitter, `Retry-After`), `challenge_required` `openUrl` handoff, storage v1 migration, and privacy rules (`events: false`, random `install_id`, no stored email except while queued offline).
- Storage adapters: `memoryStorage()`, `localStorageStorage()` / `localStorageAdapter()`, and `fileStorage(path)` in `bydel-client/node`.
- Async storage initialization support via `Bydel.create(options)` and `bydel.init()`.
- Optional accessible `<BydelPrompt>` React component in `bydel-client/react` (styled or headless render-prop, keyboard usable, React peer dependency only).
- ESM, CJS, and `.d.ts` build pipeline (`dist/`).
- Conformance test harness running all 50 shared fixtures against `clients/fake-server/server.mjs` plus unit and bundle-size tests.
