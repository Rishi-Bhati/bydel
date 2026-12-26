# Bydel Client Libraries & Contract

Every Bydel client library (TypeScript, Rust, Kotlin, and future languages) implements the exact same state machine, storage format, offline queue, retry/backoff policy, and HTTP API contract so apps behave consistently on every platform.

## Layout

| Path | What it is |
|---|---|
| `clients/SPEC.md` | Normative specification for public API v1, prompt state machine, storage v1 & migration, offline queue, backoff/jitter, privacy rules, and language API surface. |
| `clients/openapi.yaml` | OpenAPI 3.1.0 definition for public API v1 (`/v1/config`, `/v1/subscribe`, `/v1/events`, `/v1/status`). |
| `clients/check-openapi.mjs` | Zero-dependency validator that cross-checks `openapi.yaml` against `SPEC.md`. |
| `clients/fixtures/schema.json` | JSON Schema (Draft 2020-12) for the shared conformance fixture suites. |
| `clients/fixtures/*.json` | 55 shared conformance test cases across 7 suites that every client must pass. |
| `clients/fixtures/optional/*.json` | Cases for features a client may leave out: `unsubscribe()` (9 cases, TypeScript only so far) and sending the last `signup_token` (15 cases, every official client). |
| `clients/fake-server/server.mjs` | Dependency-free Node HTTP fake Bydel server with `/__control/*` scripting endpoints. |
| `clients/fake-server/run-fixture.mjs` | Smoke script and reference harness documenting how libraries drive the fake server. |
| `clients/<language>/` | Language implementations (`typescript/`, `rust/`, `kotlin/`, added in tasks C3–C5). |

## Running the Contract Checks

```sh
node clients/check-openapi.mjs
node clients/fake-server/run-fixture.mjs
```

To run the fake server standalone for manual testing or from another language's test runner:

```sh
node clients/fake-server/server.mjs --port 8795
```

Pass `--port 0` to bind an ephemeral localhost port; the server prints `READY http://127.0.0.1:<port>` on stdout once listening.

## How a Library Runs the Shared Fixtures

1. Start `clients/fake-server/server.mjs --port 0` as a child process and parse the `READY http://127.0.0.1:<port>` line.
2. Load every `clients/fixtures/*.json` file (excluding `schema.json`).
3. For each test case in `suite.cases`:
   - Rewrite `testCase.client.projectUrl` so its origin points at `http://127.0.0.1:<port>` while keeping any `/p/<slug>` path prefix, and rewrite any URLs in `testCase.server`, `testCase.steps`, and `testCase.expectOpenUrls` that match the original `projectUrl` origin (leaving cross-origin test URLs untouched).
   - `POST /__control/script` with `{"responses": rewrittenServer}`.
   - Construct the client with an in-memory `Storage` pre-seeded from `testCase.initialStorage`, a controllable clock initialized to `testCase.clock`, deterministic `rng` (`testCase.client.rng ?? 0.5`), deterministic `uuid` (`testCase.client.generatedInstallId`), and an `openUrl` recorder.
   - Execute `testCase.steps` in order and assert each step's `expect` value.
   - `GET /__control/requests` and assert the recorded HTTP requests match `testCase.expectRequests`.
   - Assert recorded `openUrl` calls match `testCase.expectOpenUrls` (when specified).
   - Parse the final persisted storage JSON and assert it matches `testCase.expectFinalStorage`.
4. Stop the fake server process when tests finish.

## Adding a New Client Library

1. Read `clients/SPEC.md` top to bottom.
2. Create `clients/<language>/` with its own README, build config, and minimal/zero runtime dependencies (prefer platform HTTP + JSON where available).
3. Implement the idiomatic API surface from `SPEC.md` §7 while preserving exact wire formats, storage schema v1, state transitions, and backoff math.
4. Add a conformance test target that runs all suites in `clients/fixtures/*.json` against `clients/fake-server/server.mjs`.
5. Ensure every case passes before opening a PR or tagging a release (`<lang>-v<semver>`).
