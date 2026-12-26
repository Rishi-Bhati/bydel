# Bydel Client & Public API v1 Specification

Status: **normative**. This document is the single source of truth for Bydel's public HTTP API (`/v1/`) and every official or third-party Bydel client library (TypeScript, Rust, Kotlin, and future languages).

The server implementation (task C0) and all client libraries (C3–C5) MUST conform to this specification and pass the shared fixture suite in `clients/fixtures/`.

---

## 1. Versioning & URL Structure

### 1.1 Project URL (`projectUrl`)
A client is configured with a single public value, `projectUrl`, in one of two forms:

- **Project host form**: `https://news.example.com`
- **Path form**: `https://bydel.example.com/p/example`

Clients MUST strip any trailing `/` characters from `projectUrl` before constructing endpoint URLs. Throughout this spec, `{p}` represents the normalized `projectUrl` (i.e., `""` + host or host + `/p/<slug>`).

| Endpoint | Method | Purpose |
|---|---|---|
| `{p}/v1/config` | `GET` | Fetch public project configuration, channels, topics, texts, and `prompt_policy` |
| `{p}/v1/subscribe` | `POST` | Submit a subscription (app, website, or no-JS form) |
| `{p}/v1/events` | `POST` | Record anonymous install prompt funnel events |
| `{p}/v1/status` | `POST` | Query install subscription state and report platform/version |
| `{p}/v1/unsubscribe` | `POST` | End the sign-up a `signup_token` stands for |

### 1.2 Versioning Policy
- `/v1/` is stable and MUST remain supported for **at least two major Bydel releases** after a breaking `/v2/` is introduced.
- **Additive changes** (new optional request fields, new response fields, new error codes, new event names) are allowed within `/v1/`. Clients MUST ignore unknown JSON fields on all responses.
- **Breaking changes** (removing or renaming fields, changing field types, tightening validation on existing inputs) require `/v2/`.

### 1.3 Headers & Content Types
- **Client requests**:
  - `Accept: application/json`
  - `Content-Type: application/json; charset=utf-8` on `POST` requests. Exception for browsers: §2.6.
  - `User-Agent` (where the runtime permits): `bydel-client-<lang>/<lib-version>` (e.g. `bydel-client-rust/0.1.0`).
  - `If-None-Match: <etag>` on `GET {p}/v1/config` when a cached ETag exists.
- **Server responses**:
  - `Content-Type: application/json; charset=utf-8` (except no-JS form redirects, see §2.2.4).
  - `X-Content-Type-Options: nosniff`
  - `Referrer-Policy: strict-origin-when-cross-origin`
  - `Cache-Control: public, max-age=300` (with optional `ETag`) on `GET {p}/v1/config`.
  - `Cache-Control: no-store` on all `POST` endpoints and all error responses.
  - `Retry-After: <seconds>` on `429 rate_limited` (and optionally `503 project_paused`).

### 1.4 CORS
- Browser requests carry an `Origin` header. Native apps and servers typically omit `Origin`.
- If `Origin` is present:
  - The server checks `Origin` against the project's `cors_origins` list (exact scheme + host + optional port match).
  - If allowed: respond with `Access-Control-Allow-Origin: <Origin>`, `Vary: Origin`, `Access-Control-Allow-Methods: GET, POST, OPTIONS`, `Access-Control-Allow-Headers: Content-Type, If-None-Match`, `Access-Control-Max-Age: 86400`.
  - Preflight `OPTIONS` requests to `/v1/*` from an allowed origin return `204 No Content` with the CORS headers above.
  - If `Origin` is **not** allowed: log the blocked origin for the admin Integrate page and respond `403 Forbidden` with `{"ok":false,"error":"origin_not_allowed"}` and **no** `Access-Control-Allow-Origin` header.
- If `Origin` is absent (native app / server): no `Origin` check is performed and no `Access-Control-Allow-Origin` header is required.

---

## 2. Public HTTP API v1

All JSON responses include a boolean `"ok"` field:
- Success: `{"ok": true, ...}`
- Error: `{"ok": false, "error": "<code>", ...}`

### 2.1 `GET {p}/v1/config`

Returns the project's public configuration. MUST NEVER contain secrets, private credentials, or non-public email addresses.

#### Response `200 OK`
```json
{
  "ok": true,
  "api_version": 1,
  "project": {
    "id": "example",
    "name": "Example",
    "public_signup": true,
    "brand": {
      "wordmark": "Example",
      "accent": "#3a5aff",
      "logo_url": "https://example.com/icon.png",
      "site_url": "https://example.com",
      "privacy_url": "https://example.com/privacy"
    }
  },
  "channels": [
    {
      "id": "stable",
      "label": "Stable releases",
      "includes": [],
      "default": true,
      "beta": false
    },
    {
      "id": "beta",
      "label": "Beta and stable",
      "includes": ["stable"],
      "default": false,
      "beta": true
    }
  ],
  "topics": [
    {
      "id": "updates",
      "label": "Updates",
      "description": "Product updates and release notes.",
      "default_audience": "all"
    }
  ],
  "platforms": ["linux", "windows", "android"],
  "prompt_policy": {
    "first_ask_after_days": 0,
    "reask_after_days": 30,
    "max_asks": 2
  },
  "confirmation": {
    "app": true,
    "website": true,
    "hosted_page": true
  },
  "turnstile": {
    "mode": "always",
    "site_key": null
  },
  "attack_mode": false,
  "texts": {
    "prompt_heading": "Stay up to date",
    "prompt_body": "Get release notes and occasional news.",
    "subscribe_button": "Subscribe",
    "check_email_heading": "Check your inbox",
    "check_email_body": "Click the confirmation link we just sent you.",
    "done_heading": "You're subscribed",
    "done_body": "Thanks for signing up."
  },
  "hosted_subscribe_url": "https://news.example.com/subscribe"
}
```

#### Field Definitions
- `api_version` (`integer`): Always `1`.
- `project.id` (`string`): Project slug (`^[a-z0-9-]{2,32}$`).
- `project.name` (`string`): Display name.
- `project.public_signup` (`boolean`): If `false`, signups are closed and `shouldAsk()` MUST return `false`.
- `project.brand` (`object`):
  - `wordmark` (`string`), `accent` (`string`, CSS hex color), `logo_url` (`string | null`), `site_url` (`string | null`), `privacy_url` (`string | null`).
- `channels` (`array`): Configured channels (may be empty `[]`). Each item:
  - `id` (`string`), `label` (`string`), `includes` (`string[]`), `default` (`boolean`), `beta` (`boolean`).
- `topics` (`array`): Enabled `topic`-type categories only (never `important`, `transactional`, or `system`). Each item:
  - `id` (`string`), `label` (`string`), `description` (`string`), `default_audience` (`string`).
- `platforms` (`string[]`): Configured platform identifiers.
- `prompt_policy` (`object`):
  - `first_ask_after_days` (`integer >= 0`, default `0`): Minimum days after `first_seen_at` before the first prompt may show.
  - `reask_after_days` (`integer >= 1`, default `30`): Minimum days after `deferred_at` before re-asking.
  - `max_asks` (`integer >= 1`, default `2`): Total maximum prompt asks (`2` = initial ask + 1 re-ask after "Maybe later"; `1` = never re-ask).
- `confirmation` (`object`): Resolved effective confirmation setting per public source (`app`, `website`, `hosted_page`), each `boolean` (`true` = double opt-in, `false` = single opt-in). `website` and `hosted_page` are always equal: when either is on, public sign-ups from both have to confirm.
- `turnstile` (`object`): `mode` (`"off" | "suspicious" | "always"`), `site_key` (`string | null`).
- `attack_mode` (`boolean`): `true` when automatic or manual attack mode is active for the project. While active, `turnstile.mode` is forced to `"always"`, `confirmation` reflects `attack_fallback` if enabled, and app `POST {p}/v1/subscribe` calls without a Turnstile token receive `403 challenge_required`.
- `texts` (`Record<string, string>`): Public page/prompt strings from `page_texts`.
- `hosted_subscribe_url` (`string`): Canonical URL of the project's hosted signup page.

#### Response `304 Not Modified`
Returned when the client sent `If-None-Match` matching the current config ETag. Empty body.

#### Error Responses
- `404 unknown_project`
- `503 project_paused`
- `403 origin_not_allowed`
- `429 rate_limited`

---

### 2.2 `POST {p}/v1/subscribe`

Subscribes an email address to the project.

#### Request Body (JSON)
| Field | Type | Required | Constraints / Notes |
|---|---|---|---|
| `email` | `string` | **Yes** | Trimmed, lowercased, max 254 chars, valid syntax, no CR/LF. |
| `name` | `string \| null` | No | Control chars stripped, whitespace collapsed, max 100 chars. |
| `channel` | `string \| null` | No | Must match a configured channel `id` (if project has channels). If omitted, defaults to the `beta: true` channel when `build_channel === "beta"`, otherwise the `default: true` channel. |
| `topics` | `string[] \| null` | No | List of `topic` category IDs the subscriber wants. When omitted or `null`, subscriber receives **all** enabled topics. When provided (including `[]`), any enabled `topic` category not in the list is recorded as opted out in `subscriber_topics`. |
| `install_id` | `string \| null` | No | Random install identifier, matches `^[a-zA-Z0-9-]{8,64}$`. Lets the install follow its sign-up with `/v1/status` (§2.4), adds `signup_token` to the reply, and records the `subscribed` install event. |
| `signup_token` | `string \| null` | No | The `signup_token` this install got last (§2.6), max 512 chars. When it names the install's current, confirmed sign-up and `email` is the same address and still subscribed, that subscription stays connected to the install: `/v1/status` keeps answering `subscribed` and no email goes out. When it names the install's current sign-up that still waits for its click, and `email` is the same address, the install goes on waiting for the email already sent (within 24 hours; later a new one goes out). In every other case, also when it is missing or invalid, the request is handled like any new sign-up. It is never an error, and the reply does not say which case it was. |
| `platform` | `string \| null` | No | Platform identifier (e.g. `"linux"`, `"windows"`, `"android"`, `"macos"`, `"ios"`, `"website"`), max 20 chars. |
| `source` | `string \| null` | No | Signup source: `"app"`, `"website"`, `"hosted_page"`, `"api"`, or a platform id (compatible with legacy v0). Default inferred from `platform` / client. When effective `website` or `hosted_page` confirmation is `"on"`, every source needs a valid project API key with the `subscribers` permission (`Authorization: Bearer <key>` or `X-Api-Key: <key>`) to obtain single opt-in (`next: "done"`); unauthenticated callers receive `next: "check_email"`. |
| `version` | `string \| null` | No | App version string, max 60 chars (e.g. `"3.1.0-beta.2"`). |
| `build_channel` | `string \| null` | No | Observed build channel: `"stable"`, `"beta"`, or `"unknown"`. If omitted, server may derive from `version` (`/-beta[.\-]/i`). |
| `turnstile_token` | `string \| null` | No | Cloudflare Turnstile token (website / embed / hosted page). |
| `hp` | `string \| null` | No | Honeypot field (website / embed). Non-empty values receive a fake success without sending mail. |
| `elapsed_ms` | `integer \| null` | No | Milliseconds between showing the web form and submitting it, measured on the visitor's device (`performance.now()`). Under `min_submit_ms` the request receives a fake success, like `hp`. **Preferred** over `started_at`, because it is right however wrong the device's clock is. |
| `started_at` | `integer \| null` | No | Unix epoch ms when the web form was rendered. Used only without `elapsed_ms`. Because it compares two clocks it never leads to a fake success: a value in the future is ignored, and one less than `min_submit_ms` ago asks for a bot check (`403 challenge_required`). |

#### Response `200 OK`
```json
{
  "ok": true,
  "next": "check_email"
}
```
or
```json
{
  "ok": true,
  "next": "done"
}
```

With `install_id` in the request, both also carry a `signup_token`:
```json
{
  "ok": true,
  "next": "check_email",
  "signup_token": "v1.example.0b6f7c1e-8a35-4f7e-9d59-2c1f0a7be913.signup.Wm9…"
}
```

- `signup_token` (`string`, optional): Proof of this sign-up, for `POST {p}/v1/unsubscribe` (§2.6). Opaque and random; it says nothing about the address. Store it next to `install_id`, send it with the next sign-up, replace it on every new `200`, and do not log it or send it anywhere else. Older servers do not send it.
- `next: "check_email"`: Confirmation email is required (double opt-in on, or previously unsubscribed/complained address per rule 11.4.7, or attack-mode fallback active). Client transitions to `pending` and shows "Check your inbox".
- `next: "done"`: Confirmation is off for this source and the address is subscribed immediately. Client transitions to `subscribed` and shows "You're subscribed".
- Suppressed addresses and throttled duplicates still return `200 OK` with `next` matching the project's confirmation mode without sending mail (anti-enumeration).

#### Response `403 Forbidden` — `challenge_required`
Returned when Turnstile verification is required (attack mode, risky request, or missing/invalid Turnstile token):
```json
{
  "ok": false,
  "error": "challenge_required",
  "challenge_url": "https://news.example.com/subscribe?email=user%40example.com&from=app&install_id=a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d"
}
```
- `challenge_url` (`string`): Hosted signup page URL pre-filled with the query parameters (`email`, `from=app`, and optional `install_id`, `channel`, `name`) so the user can complete the bot check in their system browser. Clients MUST verify before returning or opening `challenge_url` that it has the exact same `origin` as the configured `projectUrl`, contains no userinfo, and uses `https:` (or loopback `http:` only when `projectUrl` itself is loopback HTTP).

#### No-JS HTML Form Submission (§2.2.4)
When a plain HTML `<form method="post" action="{p}/v1/subscribe">` posts `application/x-www-form-urlencoded` or `multipart/form-data` without `Accept: application/json`:
- If a `redirect_to` field or `Referer` header points to an origin in `cors_origins`, the server responds with `303 See Other` to `<redirect_origin><path>?bydel=<next|error>`.
- If the target origin is **not** in `cors_origins`, the server MUST NOT redirect there; it renders a hosted confirmation/error HTML page on the Bydel host instead.

#### Error Responses
- `400 invalid_body`
- `400 invalid_email`
- `400 disposable_email`
- `400 invalid_channel`
- `400 invalid_topics`
- `400 invalid_install_id`
- `400 invalid_platform`
- `403 signup_closed`
- `403 origin_not_allowed`
- `403 challenge_required` (includes `challenge_url`)
- `404 unknown_project`
- `429 rate_limited` (includes optional `retry_after` integer seconds and `Retry-After` header)
- `503 project_paused`

---

### 2.3 `POST {p}/v1/events`

Records an anonymous prompt funnel event for an install. Server executes insert-or-ignore keyed by `(project_id, install_id, event)`.

#### Request Body (JSON)
| Field | Type | Required | Constraints / Notes |
|---|---|---|---|
| `install_id` | `string` | **Yes** | Matches `^[a-zA-Z0-9-]{8,64}$`. |
| `event` | `string` | **Yes** | One of the canonical event names below. |
| `platform` | `string \| null` | No | Max 20 chars. |
| `version` | `string \| null` | No | Max 60 chars. |
| `build_channel` | `string \| null` | No | `"stable"`, `"beta"`, or `"unknown"`. |
| `occurred_at` | `string \| null` | No | ISO-8601 UTC timestamp of when the event occurred locally (helpful for offline-queued events). |

#### Canonical Event Names
| Wire Event Name | Triggered By | DB `install_events.event` Mapping |
|---|---|---|
| `prompt_shown` | `prompt.shown()` | `prompt_shown` |
| `prompt_deferred` | `prompt.later()` | `deferred` |
| `prompt_never` | `prompt.never()` | `never` |
| `settings_opened` | `settingsOpened()` | `settings_opened` |
| `subscribed` | `subscribe` (server-side on link) or explicit event | `subscribed` |

> **Compatibility note for server (C0):** Clients MUST send the canonical v1 names above (`prompt_deferred`, `prompt_never`). The server maps `prompt_deferred` → `deferred` and `prompt_never` → `never` when writing to `install_events`, and MAY also accept the legacy v0 names `deferred` and `never`.

#### Response `200 OK`
```json
{
  "ok": true
}
```

#### Error Responses
- `400 invalid_body`
- `400 invalid_install_id`
- `400 invalid_event`
- `403 origin_not_allowed`
- `404 unknown_project`
- `429 rate_limited`
- `503 project_paused`

---

### 2.4 `POST {p}/v1/status`

Queries the state of the sign-up a random `install_id` made and, once the address is confirmed, updates the subscriber's last-seen platform, version, and build channel. **MUST NEVER return an email address or name.**

Anyone can type anyone's address into a sign-up. So until the address's owner clicks the link that this install's sign-up sent, the reply describes the sign-up and not the address: it is the same whether the address is new, pending, subscribed, unsubscribed, bounced or suppressed.

#### Request Body (JSON)
| Field | Type | Required | Constraints / Notes |
|---|---|---|---|
| `install_id` | `string` | **Yes** | Matches `^[a-zA-Z0-9-]{8,64}$`. |
| `platform` | `string \| null` | No | Max 20 chars. |
| `version` | `string \| null` | No | Max 60 chars. |
| `build_channel` | `string \| null` | No | `"stable"`, `"beta"`, or `"unknown"`. |

#### Response `200 OK`
```json
{
  "ok": true,
  "state": "subscribed",
  "channel": "beta",
  "prompt_policy": {
    "first_ask_after_days": 0,
    "reask_after_days": 30,
    "max_asks": 2
  },
  "channels": [
    { "id": "stable", "label": "Stable releases", "includes": [], "default": true, "beta": false },
    { "id": "beta", "label": "Beta and stable", "includes": ["stable"], "default": false, "beta": true }
  ],
  "topics": [
    { "id": "updates", "label": "Updates", "description": "Product updates and release notes.", "default_audience": "all" }
  ]
}
```

#### Field Definitions
- `state` (`"not_asked" | "pending" | "subscribed" | "unsubscribed"`):
  - `"not_asked"`: `install_id` has no sign-up, or nobody clicked the link in its email in time.
  - `"pending"`: The sign-up was answered `check_email` and still waits for that click. Links work for 7 days; the state lasts an hour longer, so `not_asked` never comes while a link can still be clicked.
  - `"subscribed"`: Confirmed and active, or answered `done`.
  - `"unsubscribed"`: The subscription ended, or the sign-up was ended with `/v1/unsubscribe` (also returned for `bounced` or `complained` so internal delivery states are not leaked).
- `channel` (`string | null`): The subscriber's current channel preference once confirmed, before that the channel the sign-up asked for; `null` when `state === "not_asked"`.

> The state never says whether the address was already on the list. Someone who is already subscribed and signs up from a new install reads `pending` too. Their "already subscribed" email has a link that turns this install to `subscribed`. Bydel sends one such email per address and day, so a second install signing up on the same day may get no link of its own and stays `pending` until it ends.
>
> The same goes for an install that signs up an address it already confirmed, unless the request carries the `signup_token` of that confirmed sign-up (§2.2). **Clients that store no token (Rust and Kotlin 0.1.0, TypeScript 0.2.0, and older) read `pending` after signing up the same address again**, until the person clicks the link in the email. The subscription itself does not change. If they sign up twice within 24 hours while the first sign-up still waits, no second email goes out: the click in the first one subscribes the person, but the install stays `pending` until it ends.
>
> `subscribed` lasts until the person leaves. If they subscribe again later in another way, installs from before stay `unsubscribed` until they sign up again.
- `prompt_policy`, `channels`, `topics`: Current project configuration summary (same shapes as `/v1/config`). Clients MAY update their cached `prompt_policy`, `channels`, and `topics` from this response if present.

#### Error Responses
- `400 invalid_body`
- `400 invalid_install_id`
- `403 origin_not_allowed`
- `404 unknown_project`
- `429 rate_limited`
- `503 project_paused`

---

### 2.5 Error Code Summary

| Error Code | HTTP Status | Retryable? | Meaning |
|---|---|---|---|
| `invalid_body` | 400 | No | Malformed JSON or non-object request body |
| `invalid_email` | 400 | No | Missing, invalid, or too-long email address (or CR/LF) |
| `disposable_email` | 400 | No | Email domain is on the project's blocked disposable-domain list |
| `invalid_install_id` | 400 | No | Missing or malformed `install_id` |
| `invalid_event` | 400 | No | Unknown event name |
| `invalid_channel` | 400 | No | Channel ID not configured on project |
| `invalid_topics` | 400 | No | One or more topic IDs invalid or not `topic` type |
| `invalid_platform` | 400 | No | Invalid or overly long platform value |
| `invalid_token` | 400 | No | `signup_token` missing, malformed, or not issued by this project |
| `signup_closed` | 403 | No | Project has `public_signup: false` |
| `origin_not_allowed` | 403 | No | Request `Origin` not in project's `cors_origins` |
| `challenge_required` | 403 | No | Bot check required; response includes `challenge_url` |
| `unknown_project` | 404 | No | Project host/slug not found or archived |
| `not_found` | 404 | No | Unknown endpoint path |
| `method_not_allowed` | 405 | No | HTTP method not allowed (`Allow` header included) |
| `rate_limited` | 429 | **Yes** | Rate limit exceeded; respect `retry_after` / `Retry-After` |
| `server_error` | 500 | **Yes** | Unexpected server failure |
| `project_paused` | 503 | **Yes** | Project is paused by operator |
| `service_unavailable` | 503 | **Yes** | Temporary server unavailability |

> Clients MUST also treat legacy `429` error code `too_many_requests` identically to `rate_limited`, and treat any network error, timeout, or `5xx` status as retryable.

---

### 2.6 `POST {p}/v1/unsubscribe`

Ends the sign-up a `signup_token` stands for: a confirmed subscription is unsubscribed, a sign-up still waiting for confirmation is withdrawn and the link its email carried stops working. A sign-up that got no email of its own has no link to stop: that is the case after signing up again within 24 hours without sending the last `signup_token` (§2.2). For an app's own "unsubscribe" or "cancel" button; no email address is sent.

#### Request Body (JSON)
| Field | Type | Required | Constraints / Notes |
|---|---|---|---|
| `signup_token` | `string` | **Yes** | From the latest `200` reply of `/v1/subscribe`. |

#### Response `200 OK`
```json
{
  "ok": true
}
```

- Every token this project issued gets this same reply, also when it was used before, replaced by a newer sign-up, or its sign-up has expired. Repeating a request is safe.
- The token has power only over what its own sign-up started. Signing up an address that is already subscribed yields a token that does not end that subscription until its owner clicks the link in the email that sign-up caused, and nothing in the reply or in `/v1/status` says so. With confirmation off, the address's owner is instead emailed their own unsubscribe link (at most one such email a day).
- It ends with the subscription: once the person has unsubscribed, by whatever way, the token has no power over a later subscription of the same address.
- Afterwards `/v1/status` answers `unsubscribed` for this install, until it signs up again.
- **Works while the project is paused or archived**, when every other endpoint refuses. The request is then handled as described here, except that the address's owner gets no email. Without a valid token it is refused like any other request (`503 project_paused` or `404 unknown_project`, never `400`).
- **Browsers** SHOULD send the same JSON body as `Content-Type: text/plain;charset=UTF-8`. A JSON content type makes the browser send a preflight first, which carries no token and so is refused while the project is paused or archived. The server accepts both types.
- Sign-ups finished in the browser (`challenge_url`) give the app no token. Use the unsubscribe link in any email there.

#### Error Responses
- `400 invalid_body`
- `400 invalid_token`: malformed, or not issued by this project.
- `403 origin_not_allowed`
- `404 unknown_project`: also an archived project, when the token is not valid.
- `429 rate_limited` (60 requests per 10 minutes for one IP address and project)
- `503 project_paused`: only when the token is not valid.

---

## 3. Prompt State Machine

### 3.1 States
Every client maintains a local prompt state returned by `bydel.state()`:

| State | Meaning |
|---|---|
| `not_asked` | Fresh install; user has not been deferred, opted out, or subscribed. |
| `later` | User chose "Maybe later"; eligible for re-ask per `prompt_policy`. |
| `never` | User chose "Don't ask again" (or unsubscribed remotely); never ask again. |
| `pending` | Subscription submitted (awaiting email confirmation, or queued offline). |
| `subscribed` | Confirmed active subscriber. |

### 3.2 Policy Defaults
If `config` has not been fetched yet (or omits a field), clients use these defaults:
- `first_ask_after_days`: `0`
- `reask_after_days`: `30`
- `max_asks`: `2`

All day calculations use exact milliseconds: `DAY_MS = 86_400_000`.

### 3.3 `prompt.shouldAsk({ goodMoment })`
Returns `true` if and only if **all** of the following hold:
1. `goodMoment === true`.
2. If cached `config` is present, `config.project.public_signup !== false`.
3. `state` is `"not_asked"` or `"later"` (returns `false` for `"never"`, `"pending"`, `"subscribed"`).
4. `ask_count < policy.max_asks`.
5. Timing check against current clock `now`:
   - If `state === "not_asked"`:
     `now - first_seen_at >= policy.first_ask_after_days * DAY_MS`
   - If `state === "later"`:
     `deferred_at !== null` AND `now - deferred_at >= policy.reask_after_days * DAY_MS`

**Clock-skew safety:** If `now < first_seen_at` or `now < deferred_at`, the difference is negative, which is `< required_ms` (when `required_ms > 0`). Even when `first_ask_after_days === 0`, if `now < first_seen_at`, treat elapsed time as `0` only if `first_ask_after_days === 0` (i.e. `0 >= 0` is `true` for immediate first-ask, whereas any positive delay requires `now >= reference + delay`). For `later`, `reask_after_days >= 1`, so backward clock movement always yields `false`.

### 3.4 Transitions

| Action | Allowed From | Next State | Side Effects |
|---|---|---|---|
| `prompt.shown()` | `not_asked`, `later` | Unchanged | `ask_count += 1`, `last_asked_at = now`. Enqueues/sends `prompt_shown` event (unless `events: false`). No-op in `never`, `pending`, `subscribed`. |
| `prompt.later()` | `not_asked`, `later` | `later` | `deferred_at = now`. If `ask_count === 0`, sets `ask_count = 1`. Enqueues/sends `prompt_deferred` event (unless `events: false`). No-op in `never`, `pending`, `subscribed`. |
| `prompt.never()` | `not_asked`, `later` | `never` | Enqueues/sends `prompt_never` event (unless `events: false`). No-op in `never`, `pending`, `subscribed`. |
| `prompt.subscribe(...)` → `200 next:"check_email"` | Any | `pending` | Clears any queued subscribe, clears `challenge_pending`, sets `channel` (if given), clears `pre_subscribe_state`. Returns `{ ok: true, next: "check_email", queued: false }`. |
| `prompt.subscribe(...)` → `200 next:"done"` | Any | `subscribed` | Clears any queued subscribe, clears `challenge_pending`, sets `channel` (if given), clears `pre_subscribe_state`. Returns `{ ok: true, next: "done", queued: false }`. |
| `prompt.subscribe(...)` → retryable failure (offline / `429` / `5xx` / `project_paused`) | Any | `pending` | Saves `pre_subscribe_state = previous_state` (if not already `pending`), replaces any existing queued `subscribe` in offline queue with new item (`attempts = 1`, backoff scheduled), returns `{ ok: true, next: "queued", queued: true }`. |
| `prompt.subscribe(...)` → `403 challenge_required` | Any | Unchanged | Sets `challenge_pending = true`. Does NOT queue. Calls `openUrl(challenge_url)` if configured. Returns `{ ok: false, error: "challenge_required", challengeUrl }`. |
| `prompt.subscribe(...)` → permanent `4xx` (e.g. `invalid_email`, `signup_closed`) | Any | Unchanged | Does NOT queue. Returns `{ ok: false, error: "<code>" }`. |
| Queued `subscribe` flushed → `200 next:"check_email"` | `pending` | `pending` | Removes queue item, clears `pre_subscribe_state`. |
| Queued `subscribe` flushed → `200 next:"done"` | `pending` | `subscribed` | Removes queue item, clears `pre_subscribe_state`. |
| Queued `subscribe` flushed → permanent `4xx` or `challenge_required` or `attempts >= 10` | `pending` | `pre_subscribe_state ?? "not_asked"` | Removes queue item, reverts optimistic `pending` state, clears `pre_subscribe_state`. |

### 3.5 Server Status Reconciliation (during `sync()`)
When `POST {p}/v1/status` succeeds with `{ state: serverState, channel }`:

| Server `state` | Local `state` | Resulting Local `state` | Notes |
|---|---|---|---|
| `subscribed` | Any | `subscribed` | Updates `channel`, clears `challenge_pending` and `pre_subscribe_state`. |
| `pending` | `not_asked`, `later` | `pending` | E.g. user completed browser challenge; updates `channel`, clears `challenge_pending`. |
| `pending` | `pending`, `never`, `subscribed` | Unchanged | Preserves local `never` or `subscribed`. Clears `challenge_pending`. |
| `unsubscribed` | `pending`, `subscribed` | `never` | User left the list; do not prompt again. Clears `challenge_pending`. |
| `unsubscribed` | `not_asked`, `later`, `never` | `never` | Respects opt-out. |
| `not_asked` | `pending` (no queued subscribe) | `not_asked` | The link in the email ran out without a click. `challenge_pending` stays as it is: a check still open in the browser may yet finish. |
| `not_asked` | `pending` (has queued subscribe) | `pending` | Keep optimistic state until queue flushes. |
| `not_asked` | `not_asked`, `later`, `never`, `subscribed` | Unchanged | Never clobber local `later`, `never`, or `subscribed`. |

**One `not_asked` is final.** After it a client stops asking for the status (§5.1) and may show the prompt again. That is safe because the server records a sign-up before it answers `200`, and answers `pending` for as long as the emailed link works, whatever the address.

**Stale replies:** A client that can sign up or unsubscribe while a `/v1/status` request is on its way MUST ignore that reply if it did. It describes the previous sign-up.

### 3.6 The Sign-up Token and Unsubscribing from the App (optional)
A client SHOULD store the `signup_token` and send it with the next sign-up. One that does passes `clients/fixtures/optional/09-signup-token.json`, and:

- Stores `signup_token` from every successful subscribe, including a queued one, in place of the previous token (`null` if the reply has none). Saves it before the next request, so that it is not lost when the app is closed.
- Adds the stored token to every subscribe request (§2.2). For a queued one it is added when the request is sent, not stored in the queue.
- Lets one sign-up, sync or `unsubscribe()` finish before the next one starts. Two that overlap would both send the old token, and the reply that comes last need not be the newest.
- Clears it when `/v1/status` answers `unsubscribed` or `not_asked`, and when it answers `pending` or `subscribed` while `challenge_pending` is set: the sign-up was finished in the browser and replaced the one the token belongs to.

A client that stores the token MAY also offer `unsubscribe()` (§2.6). One that does passes `clients/fixtures/optional/08-unsubscribe.json`, and:

- Stores `signup_unanswered: true` when a subscribe request ends without an answer (network error, timeout or `5xx`): it may have arrived, and its token did not. Not needed when the device was offline before the request. A later reply is about a later sign-up, so only `unsubscribe()` clears it.
- Offers `canUnsubscribe()`: `true` with a stored token or a queued subscribe. When `false`, apps SHOULD point to the link in any email.

| `unsubscribe()` | Next State | Side Effects |
|---|---|---|
| No token, no queued subscribe | Unchanged | No request. Returns `{ ok: false, error: "no_signup_token" }`. |
| `200` with `"ok": true`, no queued subscribe, `signup_unanswered` not set | `never` | Clears `signup_token`, `challenge_pending` and `pre_subscribe_state`. Returns `{ ok: true }`. |
| Any queued subscribe, or `200` with `"ok": true` while `signup_unanswered` is set | `never` | As above, and clears `signup_unanswered`; without a stored token, no request. Returns `{ ok: false, error: "signup_uncertain" }`: a sign-up got no answer, so it may have reached the server all the same, and its token did not arrive here. Nothing is sent again and `canUnsubscribe()` turns `false`; apps SHOULD point to the link in any email the person gets. |
| `400 invalid_token` | Unchanged | Clears `signup_token`. Returns the error. |
| Anything else | Unchanged | Nothing changes and nothing is queued. Returns `{ ok: false, error, retryAfter? }`, with `network_error` for a failed request, so the app can say so and offer to try again. |

---

## 4. Storage Format & Migration

### 4.1 Schema v1 JSON Blob
Clients persist a single JSON object via their `Storage` adapter:

```json
{
  "schema_version": 1,
  "install_id": "a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d",
  "state": "not_asked",
  "pre_subscribe_state": null,
  "challenge_pending": false,
  "channel": null,
  "first_seen_at": "2026-01-01T00:00:00.000Z",
  "ask_count": 0,
  "last_asked_at": null,
  "deferred_at": null,
  "last_sync_at": null,
  "config_etag": null,
  "config": null,
  "signup_token": null,
  "queue": []
}
```

`signup_token` is only used by clients that store the token (§3.6). Storage without the key is read as `null`. Clients with `unsubscribe()` also store `signup_unanswered` (`boolean`, `false` when missing).

#### Queue Item Shape
Each entry in `queue` has:
```json
{
  "id": "q-1",
  "kind": "event",
  "payload": {
    "install_id": "a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d",
    "event": "prompt_shown",
    "platform": "linux",
    "version": "1.0.0",
    "build_channel": "stable",
    "occurred_at": "2026-01-01T00:00:00.000Z"
  },
  "attempts": 0,
  "next_retry_at": "2026-01-01T00:00:00.000Z",
  "created_at": "2026-01-01T00:00:00.000Z"
}
```
- `kind`: `"event"` or `"subscribe"`.
- `payload`: Exact JSON body to POST to `/v1/events` or `/v1/subscribe`.
- `attempts`: Integer count of failed delivery attempts so far (`0` for newly enqueued event not yet tried).
- `next_retry_at`: ISO-8601 UTC timestamp; item is eligible when `now >= next_retry_at`.
- `created_at`: ISO-8601 UTC timestamp.

One stored state belongs to one client object. A second one (another window, or another process of the same app) that keeps its own copy in memory writes an old token back, and signing up again then reads `pending`. In Electron, keep the client in the main process. A client MAY read the storage again before it uses it, as the TypeScript one does so that browser tabs can share `localStorage`. It then also needs a lock around each call (Web Locks there), or two tabs send the same queued sign-up.

When writing fails (a full disk, for example), the last good state MUST stay in the storage, and a sign-up the server accepted MUST NOT turn into an error: go on with the state in memory.

### 4.2 Migration & Corruption Rules
1. **Empty / missing storage**: Initialize a fresh v1 blob with a new random UUID v4 `install_id`, `state: "not_asked"`, `first_seen_at: now()`, and empty `queue: []`. Persist immediately on first write (or on initialization).
2. **Corrupted / non-JSON / non-object storage**: Treat as empty and initialize a fresh v1 blob (do not throw).
3. **Legacy v0 blob (`schema_version` missing or `0`)**:
   - Upgrade in memory to `schema_version: 1` and persist on next write (or immediately).
   - Preserve `install_id` if it matches `^[a-zA-Z0-9-]{8,64}$`; otherwise generate a new UUID v4.
   - Preserve valid `state` (`not_asked | later | never | pending | subscribed`), defaulting to `"not_asked"`.
   - Preserve valid ISO timestamps (`first_seen_at`, `last_asked_at`, `deferred_at`, `last_sync_at`), `ask_count` (default `0`, or `1` if `state === "later"` and `ask_count` missing), `channel`, `config`.
   - Fill all missing v1 fields with defaults (`pre_subscribe_state: null`, `challenge_pending: false`, `config_etag: null`, `queue: []`).
4. **Future schema (`schema_version > 1`)**:
   - Do NOT throw or wipe the blob.
   - Read known fields defensively (falling back to safe defaults for missing/invalid fields, e.g. unknown `state` → `"not_asked"`).
   - Preserve `install_id` and do not crash on unknown keys.
5. **Unknown extra keys in v1**: Ignore on read.

---

## 5. Sync, Throttling, Offline Queue & Backoff

### 5.1 Daily `sync()` Throttling
- `SYNC_INTERVAL_MS = 86_400_000` (24 hours).
- `sync({ force?: boolean })` checks two things:
  1. **Queue flush**: Runs whenever `queue` contains at least one item with `now >= next_retry_at` (or if `force === true`, flushes all queued items regardless of `next_retry_at`).
  2. **Daily refresh (`config` + `status`)**: Runs if and only if:
     - `force === true`, OR
     - `last_sync_at === null`, OR
     - `now - last_sync_at >= SYNC_INTERVAL_MS`, OR
     - `last_sync_at - now > SYNC_INTERVAL_MS` (clock jumped backward by more than 24 hours; recover instead of stalling indefinitely).
- After a successful subscribe, set `last_sync_at = null`, so that the next `sync()` asks for the status. The reply is `check_email` for every address, also for one that stays subscribed (§2.2), and the app should not show "check your inbox" for a day. A sign-up sent by a queue flush does not add a refresh to that same `sync()`.
- If neither queue flush nor daily refresh is due, `sync()` makes **zero HTTP requests** and returns `{ ok: true, synced: false, flushed: 0, remaining: queue.length }`.
- During daily refresh:
  1. Call `GET {p}/v1/config` (sending `If-None-Match` if `config_etag` is stored).
     - On `200`: update `config`, save `ETag` header (if present) as `config_etag`.
     - On `304`: keep cached `config`.
     - On error: keep cached `config` (do not clear it).
  2. Call `POST {p}/v1/status` **only if** `state === "pending" || state === "subscribed" || challenge_pending === true`.
     - On `200`: reconcile `state` and `channel` per §3.5; if `prompt_policy`, `channels`, or `topics` are returned and `config` exists, update those fields in cached `config`.
  3. If `config` succeeded (200 or 304) — or if `status` succeeded — update `last_sync_at = now` and persist. (If network failed completely so nothing reached the server, do NOT update `last_sync_at` so the next `sync()` can try again.)

### 5.2 Offline Queue & Delivery Order
- **Events (`prompt.shown()`, `prompt.later()`, `prompt.never()`, `settingsOpened()`)**:
  - When `events === false`: do nothing on the network and do NOT enqueue.
  - When `events !== false`: enqueue an `"event"` item with `attempts: 0`, `next_retry_at: now`. Client libraries MAY attempt an immediate best-effort flush or leave it for `sync()` — **normative rule for deterministic behavior**: `prompt.shown()`, `prompt.later()`, `prompt.never()`, and `settingsOpened()` are synchronous state transitions that **enqueue** the event into `queue` (never blocking UI), and `sync()` flushes the queue!
  - Deduplication: if an identical `(kind: "event", payload.event)` is already in `queue`, do not add a duplicate.
- **Subscribes (`prompt.subscribe(...)`)**:
  - Attempted immediately over HTTP.
  - Only enqueued on retryable failure (network error, timeout, `429`, `5xx`, `503 project_paused`).
  - Accepted only by a `2xx` whose JSON says `"ok": true` with `next` `check_email` or `done`. Hotel and train networks answer every request with a login page, often with status `200`. For a direct subscribe any other `2xx` returns `invalid_response` and is not queued. For a queued one, a `2xx` or `3xx` that is not Bydel's (no `"ok": false`) is a retryable failure.
  - Never follow a redirect with a `POST`: it would hand the address and the token to another host. A direct subscribe returns `http_307` or the like.
  - At most **1** `"subscribe"` item may exist in `queue` at a time; a newer queued subscribe replaces the older one.
- **Queue cap**: Maximum **50** items. If adding an item would exceed 50, drop the oldest `"event"` item first. Never drop a `"subscribe"` item to make room for an `"event"`.
- **Flush order**: FIFO among eligible items (`now >= next_retry_at`, or all items when `force: true`).

### 5.3 Retry, Exponential Backoff & Jitter
Constants:
- `INITIAL_BACKOFF_MS = 60_000` (1 minute)
- `MAX_BACKOFF_MS = 86_400_000` (24 hours)
- `MAX_ATTEMPTS = 10`
- `JITTER_RATIO = 0.2` (±20%)

When delivery of a queued item fails with a retryable error:
1. Increment `attempts += 1`.
2. If `attempts >= MAX_ATTEMPTS`:
   - Remove the item from `queue`.
   - If `kind === "subscribe"`, revert `state` to `pre_subscribe_state ?? "not_asked"` and clear `pre_subscribe_state`.
   - Stop retrying this item.
3. Otherwise compute delay:
   - `base_ms = min(MAX_BACKOFF_MS, INITIAL_BACKOFF_MS * 2^(attempts - 1))`
     - Attempt 1 → 60s, Attempt 2 → 120s, Attempt 3 → 240s, …, capped at 86,400s (24h).
   - If server returned `retry_after` (JSON integer seconds) or `Retry-After` (HTTP header integer seconds) with value `r > 0`:
     - `effective_base_ms = min(MAX_BACKOFF_MS, max(base_ms, r * 1000))`
   - Else `effective_base_ms = base_ms`.
   - Apply jitter using `rand` in `[0, 1)`:
     - `jitter_factor = (1 - JITTER_RATIO) + (2 * JITTER_RATIO * rand)` (i.e. `0.8 + 0.4 * rand`, range `[0.8, 1.2)`).
     - `delay_ms = round(effective_base_ms * jitter_factor)`.
   - Set `next_retry_at = now + delay_ms`.
4. Note for testing: with injected `rng = () => 0.5`, `jitter_factor === 1.0`, making `delay_ms === effective_base_ms` exact and deterministic.

---

## 6. Privacy Rules

1. **Random `install_id`**: Generated locally via a cryptographically secure RNG as a UUID v4 (`xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx`). Never derived from device IDs, hardware identifiers, emails, or account IDs.
2. **Events opt-out (`events: false`)**: Disables all `POST {p}/v1/events` calls and prevents any event from being enqueued. Local prompt state transitions still work normally.
3. **Minimal data at rest**: Email addresses are NOT persisted in storage except temporarily inside a queued offline `subscribe` payload, which is deleted as soon as the subscribe succeeds or is dropped.
4. **`signup_token` stays on the device**: Sent only to `{p}/v1/unsubscribe` and `{p}/v1/subscribe`, never logged or shown, also not in debug output or error messages. A file it is stored in SHOULD be readable by its owner only.
5. **No third-party requests, no cookies**: Clients only contact `projectUrl` and never send cookies or tracking headers.

---

## 7. Client Library API Surface

### 7.1 Core Surface (Canonical TypeScript Signature)

```ts
export interface BydelOptions {
  projectUrl: string;
  platform: string;                     // e.g. "linux", "windows", "android", "macos", "ios", "website"
  version?: string;                     // e.g. "3.1.0-beta.2"
  buildChannel?: "stable" | "beta" | "unknown";
  storage: BydelStorage;
  events?: boolean;                     // default: true
  openUrl?: (url: string) => void | Promise<void>;
  http?: BydelHttpClient;               // optional custom transport (defaults to fetch / platform HTTP)
  clock?: () => number;                 // optional epoch-ms clock (for tests)
  rng?: () => number;                   // optional [0, 1) RNG for jitter (for tests)
  uuid?: () => string;                  // optional install_id generator (for tests)
}

export interface BydelStorage {
  get(): string | null | Promise<string | null>;
  set(value: string): void | Promise<void>;
}

export type PromptState = "not_asked" | "later" | "never" | "pending" | "subscribed";

export interface SubscribeParams {
  email: string;
  name?: string;
  channel?: string;
  topics?: string[];
  turnstileToken?: string;
}

export type SubscribeResult =
  | { ok: true; next: "check_email" | "done" | "queued"; queued: boolean }
  | { ok: false; error: string; challengeUrl?: string; retryAfter?: number };

export type UnsubscribeResult = { ok: true } | { ok: false; error: string; retryAfter?: number };

export interface SyncResult {
  ok: boolean;
  synced: boolean;
  flushed: number;
  remaining: number;
  error?: string;
}

export class Bydel {
  constructor(options: BydelOptions);
  sync(options?: { force?: boolean }): Promise<SyncResult>;
  readonly prompt: {
    shouldAsk(ctx: { goodMoment: boolean }): boolean;
    shown(): void;
    subscribe(params: SubscribeParams): Promise<SubscribeResult>;
    later(): void;
    never(): void;
  };
  settingsOpened(): void;
  canUnsubscribe(): boolean;                // optional, §3.6
  unsubscribe(): Promise<UnsubscribeResult>;
  state(): PromptState;
  config(): ProjectConfig | null;
  installId(): string;
}
```

> **Note on async storage:** If a platform's `Storage` adapter is async (e.g. React Native `AsyncStorage`), the library MUST provide an `init()` / `load()` step (or async factory `Bydel.create(options)`) so `state()` and `prompt.shouldAsk()` remain fast, synchronous reads after initialization.

### 7.2 Language-Specific Idiomatic Naming

| Concept | TypeScript (`@bydel/client`) | Rust (`bydel-client` crate) | Kotlin (`bydel-client`, Android) |
|---|---|---|---|
| Entry type | `new Bydel(options)` | `Bydel::new(config)` / `Bydel::builder()` | `Bydel(config)` |
| Config fields | `projectUrl`, `buildChannel`, `events` | `project_url`, `build_channel`, `events` | `projectUrl`, `buildChannel`, `events` |
| Sync | `await bydel.sync({ force })` | `bydel.sync()` / `bydel.sync_force()` | `bydel.sync(force = false)` |
| Prompt check | `bydel.prompt.shouldAsk({ goodMoment })` | `bydel.prompt().should_ask(good_moment)` | `bydel.prompt.shouldAsk(goodMoment = ...)` |
| Prompt shown | `bydel.prompt.shown()` | `bydel.prompt().shown()` | `bydel.prompt.shown()` |
| Subscribe | `await bydel.prompt.subscribe(params)` | `bydel.prompt().subscribe(params)` | `bydel.prompt.subscribe(params)` |
| Later / Never | `bydel.prompt.later()`, `bydel.prompt.never()` | `bydel.prompt().later()`, `bydel.prompt().never()` | `bydel.prompt.later()`, `bydel.prompt.never()` |
| Settings event | `bydel.settingsOpened()` | `bydel.settings_opened()` | `bydel.settingsOpened()` |
| Unsubscribe | `bydel.canUnsubscribe()`, `await bydel.unsubscribe()` | Not yet | Not yet |
| State enum | `"not_asked" \| "later" \| ...` | `PromptState::{NotAsked, Later, Never, Pending, Subscribed}` | `PromptState.{NOT_ASKED, LATER, NEVER, PENDING, SUBSCRIBED}` |
| Storage | `fileStorage(path)`, `localStorageAdapter(key)`, `memoryStorage()` | `trait Storage { fn get(&self) -> Option<String>; fn set(&self, val: &str); }` + `FileStorage`, `MemoryStorage` | `interface BydelStorage` + `SharedPreferencesStorage`, `MemoryStorage` |
| HTTP client | Built-in `fetch` (injectable) | `trait HttpClient` (no default dep; optional `ureq` feature) | Built-in `HttpURLConnection` + `org.json` (zero external deps, injectable) |
| Errors / Results | Discriminated union `{ ok: true, ... } \| { ok: false, error }` | `enum SubscribeResult` / `Result<T, BydelError>` | `sealed class SubscribeResult` (`Success`, `Queued`, `ChallengeRequired`, `Error`) |

### Security Contract Notes (Audit 3d)

- **Single opt-in authentication for `source: "app"` and `source: "api"`**: When a project's effective `website` confirmation setting is `"on"`, unauthenticated `POST /v1/subscribe` calls claiming `source: "app"` or `source: "api"` cannot downgrade confirmation to single opt-in; they receive `200 { ok: true, next: "check_email" }` and send a confirmation email. To use single opt-in (`next: "done"`) when `confirmation.app` / `confirmation.api` is `"off"` while `confirmation.website` is `"on"`, callers must present a valid project API key (`Authorization: Bearer <key>` or `X-Api-Key: <key>`). Projects with `confirmation.website` set to `"off"` remain unaffected.
- **`challenge_url` origin pinning**: Before opening or navigating to a `challenge_url` returned by `/v1/subscribe`, every client SDK, Android helper, and embed script MUST verify that `challenge_url` has the exact same `origin` as the configured Bydel `projectUrl`, contains no userinfo (`user:pass@`), and uses `https:` (or loopback `http:` only when `projectUrl` itself is a loopback HTTP origin).
