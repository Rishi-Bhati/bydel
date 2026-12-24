# Security

Bydel is designed to sit on the public internet safely out of the box. It protects the admin with strong password hashing, optional two-factor sign-in, session controls, lockout and scoped API tokens, and protects public signup endpoints with Cloudflare Turnstile, automatic attack mode, rate limits, honeypots and disposable-email checks.

![The Sign-in security screen](images/admin-signin-security.png)

## Admin password and first-run setup code

A fresh instance has **no default password**. First sign-in requires a 64-bit **one-time setup code** derived from `SESSION_SECRET` (`HMAC-SHA256`, four groups of four hex characters), compared in constant time, rate-limited, single-use under concurrent requests, and never returned by any HTTP endpoint. When you sign in with it, Bydel blocks every other action until you set a new password of at least **12 characters** (it cannot be the setup code or `'bydel'`).

- Passwords are stored with **PBKDF2-HMAC-SHA256** (100,000 iterations) and a random salt.
- Changing the password increments the session generation and immediately revokes all active browser sessions, Admin API tokens, and pending CLI auth/device codes.
- If you ever forget the admin password, reset it with `npm run reset-password:remote` (Cloudflare), `npm run reset-password:local` (local dev), or `node dist-node/server.mjs reset-password` (Node/Docker). That clears the stored hash and prints a fresh one-time setup code so you can sign in and choose a new password right away.

## Two-factor sign-in

Turn on time-based one-time passwords (TOTP, 6 digits, 30-second period) under **Instance → Sign-in**:

1. Click **Set up two-factor** and scan the QR code (or enter the base32 secret) in any authenticator app.
2. Enter a 6-digit code from the app along with your current password to enable it.
3. Bydel shows **8 single-use recovery codes** once. Save them somewhere safe offline.

### Recovery codes

If you lose your authenticator app, enter one of your recovery codes on the sign-in screen. Each code works once and is consumed atomically. The **Sign-in** screen shows how many recovery codes remain. To get a fresh set, disable and re-enable two-factor sign-in (requires your current password and a valid TOTP or recovery code).

## Sign-in lockout

Failed admin sign-in attempts are locked out automatically:

- **Per client**: 5 failed attempts within 15 minutes locks that client out for 15 minutes (backing off up to 1 hour on repeated lockouts).
- **Instance-wide**: 25 failed attempts within 15 minutes across all clients triggers a global lockout.
- IPv6 clients are grouped by their `/64` prefix so rotating host addresses cannot bypass lockouts or rate limits.

## Sign-in alerts

Under **Instance → Sign-in** (or **Instance** settings), set a **Security alert email** (`alert_email`) and enable **Alert on sign-in**. Bydel emails you whenever someone signs in to the admin, and also sends a daily summary if unusual signup activity or anomalies are detected. Leave `alert_email` blank to turn alerts off.

## Sessions

Admin browser sessions use `HttpOnly`, `Secure`, `SameSite=Strict` cookies signed with `SESSION_SECRET` and tracked in the database.

| Setting | Default | Allowed range |
| --- | --- | --- |
| Idle timeout (`session_idle_sec`) | 24 hours (86,400 s) | 5 minutes to 30 days |
| Absolute timeout (`session_absolute_sec`) | 7 days (604,800 s) | 15 minutes to 30 days |

Under **Instance → Sign-in**, you can view active sessions, revoke any single session, or press **Log out everywhere** (`POST /api/admin/logout-all`) to invalidate all active sessions, Admin API tokens, and pending CLI auth/device codes at once. Changing security settings (password, TOTP, timeouts, alert email) requires re-entering your current password from a browser session.

## Admin API tokens

Create personal or automation tokens under **Instance → API tokens** (or with `bydel login` / `bydel tokens create`). Tokens start with `bydel_at_`, are shown once at creation, are stored as SHA-256 hashes, and can have an expiration of up to 1 year.

Every token has a **scope** and an optional **project restriction**:

| Scope | What it can do |
| --- | --- |
| `read` | Read projects, subscribers, campaigns, sequences, senders, categories, email dashboard, monitoring and config export. Cannot see raw unsubscribe/confirm tokens in outbox bodies (they are redacted). |
| `draft` | Everything in `read`, plus create/edit campaign drafts, preview and send tests, create/edit draft sequences and test-run them, manage senders/categories/layouts/templates/pages, and dry-run config import. Cannot queue campaigns, activate sequences, add/delete subscribers, or change security settings. |
| `admin` | Full Admin API access: manage tokens, projects, connections, subscribers, queue/cancel campaigns, activate/pause/delete sequences, apply config imports, and manage security settings (interactive password/TOTP/session changes still require a browser session). |

Restrict a token to a single project (for example `--project news`) whenever an automation only needs that project. Instance-level endpoints refuse project-restricted tokens with `403 project_forbidden`.

Project API keys (`bydel_sk_...`) are separate from Admin API tokens. Each works for one project and does only what its permissions allow:

- **Send**: call `POST {p}/v1/send` for the listed transactional categories. See [Transactional send API](12-transactional-send-api.md).
- **Subscribers**: add, look up, change and erase that project's subscribers through `{p}/v1/subscribers`. See [Add a checkbox to your own sign-up form](08-subscribers-and-signup.md#add-a-checkbox-to-your-own-sign-up-form).

Give each server its own key with only the permissions it needs, and revoke it under **Integrate → API keys** if it leaks. A leaked **Subscribers** key exposes the state of any address someone looks up. With **Trust addresses my app has verified** on, it can also subscribe addresses without a confirmation email.

## Turnstile

Bydel integrates with [Cloudflare Turnstile](https://www.cloudflare.com/products/turnstile/) per project under **Project → Security**.

1. Create a Turnstile widget in Cloudflare and copy its **Site key** and **Secret key** into your project's **Security** screen (the secret is encrypted with `SECRETS_KEY`).
2. Choose when Turnstile is required (mode: `off`, `suspicious` or `always`, plus per-source rules).
3. Bydel verifies tokens server-side against Turnstile's `siteverify` endpoint, checks that the returned hostname matches your project or allowed website, and rejects replayed tokens for 10 minutes.

When a project disables double opt-in for a signup source, Bydel turns Turnstile checks on for that source to stop bots from subscribing strangers.

When an app or API call hits a Turnstile requirement without a token, Bydel returns `403 challenge_required` with a `challenge_url` so the app can open the hosted challenge page in a browser.

## Attack mode

Each project has **attack mode** under **Project → Security**. While attack mode is active, every public signup (including from apps) requires a Turnstile bot check (`403 challenge_required`).

- **Automatic attack mode** is on by default. Bydel compares each 60-second window's signup count against a rolling 15-window baseline. It trips automatically when signups reach at least `20` in a minute **and** `5x` the baseline. It clears automatically after `3` consecutive calm windows (at or below `max(5, 2x baseline)`).
- **Manual attack mode** can be flipped on or off anytime in the admin UI or via `PUT /api/admin/projects/{project}/security/attack-mode`. Automatic cooldown never clears a manual switch.

## Rate limits and bot checks

Bydel enforces layered rate limits on every public endpoint without storing raw IP addresses (buckets are keyed with an HMAC using `SESSION_SECRET`, and IPv6 addresses are grouped by `/64`).

| Endpoint | Default per-IP + project (10 min) | Default per-project overall (10 min) |
| --- | --- | --- |
| `POST /v1/subscribe` (no Turnstile token) | 10 | 300 |
| `POST /v1/subscribe` (with Turnstile token) | 30 | 300 |
| `POST /v1/events`, `/v1/status`, `GET /v1/config` | 120 | 2,000 |
| `POST /v1/unsubscribe` | 60 | 2,000 |
| Instance-wide per-IP public bucket (`global:public`) | 300 across all projects | — |
| Hosted `/subscribe` page | 120 | 6,000 |
| Hosted confirm / manage / unsubscribe `GET` | 60 | 6,000 |
| Hosted confirm / manage `POST` | 30 | 3,000 |
| One-click unsubscribe `POST` (RFC 8058) | 300 | 20,000 |

Additional built-in protections:

- **Confirmation throttle**: at most 1 confirmation email per address per project per 24 hours, and at most 3 per address across the whole instance per 24 hours.
- **Honeypot (`hp`) and timing (`elapsed_ms`)**: submissions that fill the hidden `hp` field or took less than `min_submit_ms` (default 1,500 ms) to fill in are rejected silently. A form that sends only `started_at`, a time from the visitor's own clock, is never rejected silently: if it looks too fast, the visitor is asked for a bot check.
- **Nobody can look up an address**: signing an address up, checking that signup with `/v1/status` and ending it with `/v1/unsubscribe` answer the same whether or not the address was on your list. Only when its owner clicks the link that signup sent does the app that made it see the real state. The work that depends on the address starts a random moment (0.2 to 1.7 seconds) after the reply, so its timing says nothing either. With confirmation switched off, `next` still shows which addresses must confirm first.
- **Leaving is final for apps**: an app that a person confirmed can see and end their subscription until they unsubscribe. A later subscription starts without any app connected to it, and links from before stop working. An opt-out also survives signups that nobody confirms.
- **Saved delivery secrets stay with their service**: pointing a [delivery connection](13-delivery-connections.md) at another host asks for its secrets again, so nobody who can edit it, but never read them, can have them sent elsewhere.
- **Disposable emails**: known throwaway-address domains are blocked (`400 disposable_email`). Manage extra domains under `Instance` security settings (`/api/admin/security/disposable-domains`).
- **Allowed websites (CORS)**: browser signups from unlisted origins are rejected (`403 origin_not_allowed`) and logged on the project's **Integrate** screen.
- **Monitoring**: **Project → Security** shows hourly signups, confirmations, confirmation rate drops, blocked requests by reason, and plain-English anomaly alerts.

## Protecting the admin with a second gate

- On **Cloudflare**, `/admin`, `/setup` and `/docs` are routed through the Worker (`run_worker_first`) and protected by strict security headers (`public/_headers`, including `frame-ancestors 'none'` and no `unsafe-inline`). Put Cloudflare Access in front of `/admin`, `/setup`, `/api/admin/*` and `/api/newsletter/admin/*` while leaving public paths open. See [Installing on Cloudflare](03-install-cloudflare.md#protect-the-admin-with-cloudflare-access).
- On **Node and Docker**, terminate TLS in your reverse proxy, set `TRUST_PROXY=true` only when the proxy strips client `X-Forwarded-*` headers, and optionally add IP allow-lists or SSO in front of admin paths. Outbound connections to private and special-purpose networks are blocked and DNS-pinned by default (unless listed in `BYDEL_ALLOW_PRIVATE_HOSTS`), with a 10 MiB response cap and 30-second socket timeout.
