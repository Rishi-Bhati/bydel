# Changelog

User-facing changes. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and the
project uses [Semantic Versioning](https://semver.org/) once it has releases.

## [Unreleased]

### Added
- **Unsubscribe from inside an app**: `POST {p}/v1/unsubscribe` ends a sign-up with the `signup_token` that `/v1/subscribe` now returns to apps that send an `install_id`. It unsubscribes a confirmed address and withdraws an unconfirmed one, and cannot touch a subscription somebody else started. `@bydel/client` gets `unsubscribe()` and `canUnsubscribe()` (after 0.2.0, not on npm yet). Migration `0023_install_signups.sql`.
- `elapsed_ms` on `/v1/subscribe`: how long a form was open, measured in the browser. The embed script sends it.
- **Newsletter checkbox for products with their own sign-up and login**: a server-side API under `{p}/v1/subscribers` lets your backend subscribe the people who ticked the box, look up and change their choice from your account settings, move a subscription to a new address, and erase someone who deletes their account. Bydel still keeps no users or passwords. The per-IP limits and bot checks for public forms do not apply; each key may make 600 calls a minute.
- **API key permissions**: project API keys now list what they may do, `send` or `subscribers`. Existing keys keep working for sending. Migration `0022_api_key_permissions.sql`.
- **Trust addresses my app has verified** (Project → Settings, off by default): skips Bydel's confirmation email when your server says it has verified the address. People who unsubscribed before must still confirm.
- **Integrate screen**: a "Signup checkbox" tab with ready-to-paste code, and API keys, which moved here from Settings.
- **`@bydel/client/server`** (client 0.2.0, not on npm yet): `BydelServer`, a typed wrapper for these calls.
- **Published to npm**: `@bydel/client@0.1.0` (MIT, TypeScript/JavaScript client incl. `/node` and `/react` entry points) and `@bydel/cli@0.1.0` (AGPL-3.0-only) under the `@bydel` npm org. The Rust crate and Kotlin/Android artifacts remain checkout-only for now.
- **GitHub social preview image** at `.github/assets/social-preview.png` (1280×640): the Bydel wordmark and signal mark, tagline, and a crop of the admin Overview, for link previews of the repository.
- **Fuller public landing page at `/`**: the page now has a header with the instance name, a larger hero with the title, line of text and Subscribe button, a "Start here" row of Subscribe / Manage subscription / Docs cards, a short "How it works" strip, restyled "Public lists", and a footer noting the page uses no scripts or tracking. Still static, script-free and same-origin only. Each Subscribe/Manage/Docs toggle now hides its action everywhere on the page (button, card and step), and the default line of text adapts so it never mentions a hidden action; a custom title and text are shown exactly as set.
- **Copy-paste AI-agent setup prompt in the README** (Quick start, Option 1): a self-contained prompt any coding agent can follow to set up a Bydel instance — it asks which install path to use, checks prerequisites, shows a dry-run plan for approval before creating cloud resources, runs the Cloudflare/Docker/local install, verifies `/health`, `/setup` and `/docs`, and walks the operator through the first-run wizard, with strict rules never to print, commit or invent secrets or the one-time setup code, and never to set the admin password or handle provider credentials on the operator's behalf.
- **One-click and zero-config install paths**: rewritten `README.md` with admin screenshot, architecture diagram, SDK table, and three quick-start paths: "Deploy to Cloudflare" button (backed by a clean, ID-free `wrangler.toml` and `.dev.vars.example`), Docker (`docker run` / `docker compose` with GHCR publish + smoke-test workflow in `.github/workflows/docker.yml`), and zero-step local `npm install && npm run dev` (`scripts/dev-setup.mjs` creates `wrangler.jsonc`, mode-`0600` `.dev.vars`, and migrates local D1 automatically).
- **Node/Docker auto-generated secrets**: the Node runtime (`platform/node/secrets.ts`) now generates missing `SESSION_SECRET`, `MANAGE_SECRET`, and `SECRETS_KEY` on first boot into `<data-dir>/bydel-secrets.json` (mode `0600`, never logged, reused across restarts) and supports `setup-code` and `reset-password` CLI subcommands.
- **Built-in `/docs` discovery**: every fresh first start now prints or links `<instance-origin>/docs` in `install.sh`, `npm run dev`, Node/Docker first-boot logs, the first `/setup` screen, and a one-time notice in `/admin` after setup; `/docs` and `/docs/*` are included in `assets.run_worker_first`.

- Public landing page at `/`: serves a short, static, accessible landing page with the instance name, one line of text, a primary Subscribe button, a Manage subscription link (visiting `/manage` without a token now explains how to open the personal link from a recent email instead of returning an error), and a Docs link (`/docs`). No JavaScript or inline styles/scripts, strict CSP and security headers, and light/dark responsive styling matching the hosted pages.
- Permanent "Built with Bydel" footer linking to `https://github.com/Rishi-Bhati/bydel` on the landing page and on every hosted public page sharing its layout (subscribe, confirm, manage/preferences, unsubscribe), with no setting to remove or alter it.
- Admin controls for the landing page under **Instance → Settings → Advanced → Public landing page** (and `PATCH /api/admin/instance` `defaults.landing_page`, `admin` scope, recorded in instance history): turn the landing page off (falling back to the `/` → `/subscribe` redirect), customise the plain-text title (up to 120 chars) and line of text (up to 280 chars), and toggle Subscribe, Manage, and Docs links.
- Per-project privacy toggle (`config.list_on_home`, default off, `admin` scope, in Project → Settings → Signup): projects stay private on the landing page unless explicitly marked public.

### Changed
- An API key skips confirmation on `POST {p}/v1/subscribe` (when it is off for the app or API source) only if it has the `subscribers` permission. Before, any send key could. Keys without it now lead to a confirmation email; add the permission under Integrate → API keys.

### Fixed
- **An example address could go out as the unsubscribe address**: projects without one sent `unsubscribe@example.com` in the `List-Unsubscribe` header, next to the working link. Now only the link goes out. New projects start without an address, and the stored example counts as none. Topic and important mail to someone who is not a subscriber is refused when the project has no address, because it would offer no way to unsubscribe.
- **First-run setup could undo a working setup**: pressing through `/setup` on an instance that already sent real mail made Outbox the default connection again and replaced the project name and sender with examples. Every step now shows what is saved and offers to keep it, and the server no longer lets a plain Outbox save take the default from another service or example values replace saved ones. An explicit `set_default: true` still switches.
- The setup wizard asks for each delivery service's own fields. Before, it only had an API key and a service URL, so services such as Unsent with a service binding or signing secret, Amazon SES, SMTP, Postmark and Mailgun could not be set up there.
- **People whose computer clock was wrong were told to check their inbox but never signed up**: a clock running ahead made a normal sign-up look too fast to be human. `started_at` can no longer cause that silent rejection. A time in the future is ignored; one that looks too fast now asks for a bot check (`403 challenge_required`) instead.
- The Integrate screen showed the old package name `bydel-client` for npm; it now shows `@bydel/client`. The Rust and Kotlin snippets say that those packages are not published yet.

### Documentation
- Updated the user guide (`guide/`) and rebuilt `/docs` for the one-time setup code flow, Deploy to Cloudflare button, GHCR Docker image and auto-generated Node secrets, public landing page and `/manage` info page, security audit 9 hardening, and corrected Turnstile mode and Admin API endpoint references; restored `npm run build:docs` and the docs freshness check in `npm run check`.

### Security

- **An address's state could be looked up**: signing an address up and then asking `/v1/status` showed whether it was already on the list. The status now describes the sign-up the app made and is the same for every address until its owner confirms. Apps see one change: signing up an address that is already on the list now reads `pending` until the person clicks the link in their email, or for about 7 days, where it used to fall back to `not_asked`. For people already on the list, the "already subscribed" email now has that link, and each sign-up's own link keeps working for its 7 days.
- Independent security audit fixes: password changes and "Log out everywhere" (when revoking tokens) now immediately revoke pending and approved CLI PKCE and device authorization codes; `POST /subscribe/confirm` checks global suppressions before confirming (generic invalid-link page); config import validates `reply_to` on imported senders and categories; the Node/Docker pinned fetch enforces a 10 MiB response body cap and a 30 s default idle timeout; CLI device-code start validates project slug syntax only and defers project existence to authenticated approval.
- **First-run claim protection**: removed the well-known default admin password `bydel` so a stranger who finds a newly deployed URL cannot claim the instance. First sign-in now requires a 64-bit one-time setup code derived via HMAC-SHA256 from `SESSION_SECRET` (`src/setup-code.ts`), printed to install output and server logs, compared in constant time, rate-limited, atomically single-use under concurrent claims, never returned by any HTTP endpoint, and regenerated on `reset-password`.
- Admin sign-in lockout & rate limiting: made login failure counting atomic in SQL (`INSERT ... ON CONFLICT DO UPDATE ... RETURNING`), added an atomic pre-secret attempt gate on both per-subject and global buckets (refunded on success) across login, password change, TOTP/recovery verification, and password-gated security routes so parallel bursts cannot outrun lockout, and grouped IPv6 clients by their canonical `/64` prefix (mapping `::ffff:` IPv4-mapped addresses to IPv4) across Worker and Node runtimes.
- Updating a subscriber via `PATCH /api/admin/projects/:id/subscribers/:sid` or legacy `PATCH /api/admin/subscribers/:sid` now refuses setting a bounced, complained, manually suppressed, or erased address back to `subscribed` with `409 suppressed` without stamping consent.
- Adding a subscriber by hand in the admin now refuses suppressed or erased addresses with `409 suppressed`, so a suppression can never be undone by re-adding the person.
- Data layer & cron: chunked every dynamic SQL `IN (...)` list across `src/data/` through one shared helper (`src/data/sql.ts`, max 90 bound parameters per statement) and enforced Cloudflare D1's 100-variable limit in the Node SQLite adapter (`platform/node/d1.ts`), preventing `cleanupExpiredPending` from crashing `runCron` at ≥50 expired pending signups; isolated `runCron` failures per project and per job so one error logs and never stops other projects or scheduled jobs.
- Outbound SSRF & Host validation: rejected all non-canonical IPv4 literals (octal `012.0.0.1`/`172.037.0.1`, hex `0x7f.1`, short forms `127.1`/`192.168.1`, decimal integers `2130706433`, and IPv6-mapped `::ffff:012.0.0.1`) as invalid hosts across `src/adapters/net.ts`, SMTP validation, Node outbound vetting, and Node `Host` header validation.
- Admin email preview sanitizer: validated every candidate URL in multi-URL `srcset` (preserving commas inside safe `data:image/*` base64 payloads) and `ping` attributes instead of only the leading URL.

### Fixed
- Readiness fixes: corrected `clients/admin-openapi.yaml` and `clients/check-admin-openapi.mjs` to document `POST /api/admin/people/delete` (`{email, confirm}`) and `GET /api/admin/people/export` and clarified in `guide/18-api-reference.md` that the Admin OpenAPI spec covers the CLI/automation subset; added local checkout build instructions under unpublished npm/crates.io/JitPack install blocks across the guide and client READMEs; expanded `.github/workflows/ci.yml` to run full `npm run check`, `npm run test:node`, OpenAPI checks, and CLI tests; added network-error recovery to setup steps 2–5 (and separated post-login status refresh errors in step 1, plus an `isConnected` guard on the Instance save button); ignored placeholder `https://example.com` `SITE_ORIGIN` in `logSetupCodeOnce` and captured the deployed `workers.dev` URL in non-stack `install.sh` runs; fixed the `public/fonts/README.md` link in `README.md`, noted maintainer-local `docs/` in `AGENTS.md`, and documented `/docs` `X-Robots-Tag: noindex, nofollow` in `guide/19-public-landing-and-docs.md`.
- Setup Step 1 shows one Docs link (matching the rest of the flow), marks its Sign in / Set password buttons busy, and recovers from a network error instead of leaving the form disabled; Instance → Advanced "Save landing page" disables its button while saving and shows save errors inside the section; docs code blocks without a language header reserve room for the Copy button.
- Setup test email (`POST /api/admin/setup/test-email`) now records `category_id` / purpose as `"test"` instead of `"confirm"`.
- Project-scoped send API key routes (`/api/admin/projects/:id/send-keys`, `/:keyId`, `/:keyId/revoke`) are now implemented with full per-project isolation and token scope enforcement (`read` for GET, `admin` for writes), matching `clients/admin-openapi.yaml` (which now also documents `categories` instead of `category_ids` and `admin` scope for subscriber writes).
- `DELETE /api/admin/projects/:id/subscribers/:sid` and legacy `DELETE /api/admin/subscribers/:sid` now return `404 not_found` when no matching subscriber exists in that project (including cross-project IDs, missing IDs, and repeat DELETE calls) instead of `200 deleted: true`.
- Device-code CLI sign-in (`bydel login --no-browser --label ...`) now carries the sanitized, HTML-escaped label (plus requested scope and project) through to the `/admin/cli-auth` approval form and minted token instead of defaulting to `"bydel CLI"`.
- Added `bydel subscribers list|add|remove` to the CLI (with `--status`, `--search`, `--limit`, `--json`, `--name`, and `--consented` flags) and added `clients/cli/README.md`.
- Public `POST /{p}/v1/subscribe` now returns `"Invalid request body."` (instead of `"Enter a valid email address."`) on malformed JSON (`invalid_body`).
- The CLI sign-in page now says when the server cannot be reached, links to the admin when the default password must be changed first, and moves focus into the approval step after sign-in. The Sign-in screen keeps a single primary button.

- Setup: every error now reads as a sentence that says what to change (for example, the public URL must be an `http://` or `https://` origin with no user name, path, query or fragment), the field at fault is marked and focused, and a failed save keeps everything you typed.
- Admin, Sign-in: a wrong current password clears only the password field; the two-factor code and the other values you typed stay. The alert email hint now says that the address also gets an alert when two-factor is turned on or off (both directions always sent one).
- Campaigns: queueing a campaign whose audience has 0 confirmed subscribers now asks first ("Nobody will receive this campaign"). The API refuses with `409 no_recipients` unless the request sends `allow_empty: true`; the CLI has `bydel campaigns queue <id> --allow-empty`.
- Subscribers: the empty state no longer promises an import control. It links to Integrate and offers a new "Add subscriber" drawer for someone who already agreed by other means.
- Instance → Runtime now shows which origin emailed links use ("Links in email") and how `SITE_ORIGIN` relates to the Public URL.
- Instance Email: the Volume chart now counts only handed messages, so its total matches the Handed figure (in-flight pending, sending and queued messages were counted before).
- Hosted subscribe form without JavaScript: a successful signup now answers `303 See Other` to the hosted result page (Post/Redirect/Get), so reloading never resubmits; the answer is identical for new and existing addresses. The unprefixed `/subscribe` page now posts to `/p/default/v1/subscribe` (it posted to `/v1/subscribe`, which never falls back to the default project, and failed with `unknown_project`).
- Admin: a banner says when first-run setup is not finished and links to `/setup`.
- CLI browser sign-in (`/admin/cli-auth`): a wrong password or code now shows as a red error inside the sign-in form and is read out by screen readers; notices and approval results show as alerts above the form, and approval errors read as sentences instead of raw codes. Sign in, Authorize and Deny cannot be sent twice by a double click. The page for an invalid callback URL is styled like the rest of the sign-in pages and follows the saved theme.
- Admin: field hints are read out with their fields; every "Current password" field on the Sign-in screen has the same width and hint; fields that fail validation are marked invalid in the Sign-in, Password change, Add subscriber and setup forms (setup also focuses the confirm field when the passwords differ); 2FA code fields use the monospace face; a wrong current password on Password change is cleared. The empty Subscribers screen has a single primary "Add subscriber" button, the first-run setup banner sits under the page title with a secondary button and is no longer re-announced on every screen change, the 0-recipient campaign warning is no longer announced as a dialog, and the volume legend reads "Handed 3:" without a stray space.
- Admin: placeholders use one faded, italic style so example text never reads as a value; the Outbox and Subscribers counts update after a test send or a manual add; copy buttons confirm with "Copied"; history rows show seconds and which fields changed; a revoked token's one-time plaintext panel closes; the Campaigns table's last column no longer touches the edge; only the selected Instance Email tab is underlined; the Security chart no longer labels an empty refused scale with a negative number; operator text no longer cites internal design sections.
- Templates: with no custom confirmation template, the preview shows the built-in confirmation email that subscribers actually get, and setup gives the default project the styled built-in layout instead of the bare seed layout.
- Admin: typing a wrong current password in Change password (or a wrong password or code when turning off two-factor) now shows an error on the form instead of signing you out.
- Admin: active admin sessions moved from each project's Security screen to Instance → Sign-in, since they cover the whole instance; the project Security screen links there.
- Markdown headings in rendered emails no longer have a double-wrapped `style` attribute, so headings display with their intended styling.
- Campaign `sent_count` now counts only messages handed off or sent, excluding skipped (unsubscribed, erased, or suppressed) recipients.
- Plain-text email rendering now preserves underscores inside confirmation and action URLs instead of stripping them as Markdown emphasis, and "Send a new link" on the confirmation page re-sends for pending subscribers or shows a clear notice when throttled.
- Public signup validation errors now show the specific reason (such as entering a valid email address or name) on the hosted page and in JSON responses without revealing whether an address is already subscribed.
- Visiting `/p/<project>` (or `/` on the default project) now redirects to the hosted subscribe page instead of returning a bare JSON 404.
- Opening an uncustomized template in the admin Templates screen no longer triggers a 404 console error.
- Admin action buttons (including "Send test") are now disabled while their request is in flight so double-clicks cannot send duplicate requests.
- Sequence detail stats now return per-step enrolled, active, completed, and exited counts even before any step emails are sent.
- Instance email dashboard charts and breakdowns now label unknown rows "Other" and show campaign names alongside their project name instead of bare IDs.
- Admin subscriber search now accepts `?q=` as well as `?query=`.
- Admin now opens on the last-used project, falling back to `default` and then the first project alphabetically.
- Newsletter projects without release categories now show neutral newsletter copy and hide app-release widgets, beta/stable channel selectors, platform filters, and the beta onboarding preset.
- Senders that have never been checked now show "not checked" instead of "checked".
- The Categories screen now explains next to the `welcome` category that welcome mail is sent on signup only when confirmation is off.
- The Security screen now lists active admin sessions with per-session revoke and "Log out everywhere" controls.
- Unsubscribe, manage, confirmation, and reconfirmation links now preserve each project's custom host or `/p/<project>` base path instead of falling back to the default project path.
- Campaign batch delivery now excludes addresses recorded in `suppression_hashes` (previously erased addresses) so suppressed recipients never receive campaign mail.
- The first-run setup page and the CLI authorize page rendered without styling; they now use the admin sign-in design.
- Expanded `clients/admin-openapi.yaml` and its validation script to cover missing Admin API routes (people export/erase, send keys, senders/categories/layouts/templates/pages/subscribers/outbox, sequences lifecycle, reconfirm, history revert, attack mode, and email dashboard endpoints), and updated API/CLI guides to match live behaviour (`started_at`, `/v1/send`, `/health`, Turnstile, and `config export -p`).
- Projects created from presets or imported config no longer point `defaults.sender_id` at a missing `"default"` sender; adding a sender to a project with no valid default makes it the default, failed confirmation sends no longer consume the 24-hour resend throttle and are logged in config history and request logs, and project Overview/Integrate screens warn when no sender is configured.
- Emailed confirmation/manage links and connection webhook URLs now prefer the operator-configured instance `public_url` over `SITE_ORIGIN`.
- CLI `sequences create` now defaults `--trigger` to `confirmed`, validates trigger names, and requires at least one step (via `--subject`/`--body` or `--steps-file`).
- CLI `projects get` now formats nested confirmation settings cleanly instead of printing `[object Object]`.
- Public JSON and form endpoints now reject request bodies larger than 16 KB with `413 Payload Too Large`.
- Template preview and test sends now render transactional `{{vars.*}}` placeholders (using supplied sample values or leaving missing ones blank) and return a clean 400 on unknown placeholders, and admin endpoints no longer leak stack traces on unexpected errors.
- Email dashboard overview, breakdowns, and problem rates now count `handed` and `outbox` messages instead of reporting 0 sent.
- The Docker image build failed on a missing embed bundle; `docker build` and Compose work again (image about 63 MB compressed).
- The admin pages now carry the full security headers, and email previews render in a sandboxed frame.
- The default layout's plain-text version had a literal `\n` instead of line breaks.
- Connections that use a Worker service binding now receive it at send time.

### Security
- Round-4 security hardening (Muse audit):
  - Deleting a subscriber from a project ("Delete for good", and the automatic clean-up of signups not confirmed within 7 days) now erases everything that project stored about the person: stored email bodies in the outbox (which carried live manage and unsubscribe links), messages and their delivery events, install history, re-confirm and campaign recipients, sequence rows, and that project's suppression history. The suppression itself is kept so the address is never mailed again: if another project still has the address it stays (no longer attributed to the deleting project), otherwise only a keyed hash remains. The per-person export for that project is empty afterwards. (F1)
  - The hosted subscribe, confirm, re-confirm, unsubscribe and manage pages are now rate-limited per IP and per project (generous limits; one-click unsubscribe the most generous) and answer a friendly "Too many requests" page with `Retry-After`. (F2)
  - Admin, setup, CLI-authorization and send API request bodies are now capped before parsing (64 KB for sign-in and credential forms, 256 KB by default, 1 MB for campaign/template/layout content and the send API, 8 MB for config import and sequences) and oversized bodies get `413 payload_too_large`, on both Cloudflare and Node. A body is only read as JSON when sent as `application/json`. (F3)
  - Retention now also deletes stored outbox email bodies older than `retention_days` (default 90), like messages and delivery events. (F4)
  - A re-confirm link sent before someone unsubscribed (or while their signup was being restarted) can no longer resubscribe them or change their consent; someone who is already double opt-in gets "already confirmed" with no change. (F5)
  - The admin email preview now also strips frames, objects, embeds, forms, `<base>`, `<meta>`, `<link>`, SVG `foreignObject`/animation elements, every event handler, `srcdoc`, and `javascript:`/`vbscript:`/`data:` URLs (inline `data:image/...` raster images excepted) before rendering, as defence in depth on top of the unchanged sandbox and CSP. (F6)
- Security round-4 verification fixes (pass 4b):
  - Node/Docker: Mailgun sends work again. The DNS-pinned outbound fetch now sends every body type the way native `fetch` does (multipart FormData with its boundary, URLSearchParams, strings, Blob, buffers, streams) (R4-M1).
  - `bydel login` in the browser (`/admin/cli-auth`) accepts recovery codes. They were sent as authenticator codes, failed and counted toward the sign-in lockout. Every admin form now shares one helper (`public/admin/auth-code.js`) for "authenticator or recovery code" (R4-M2).
  - Node/Docker: hosts listed in `BYDEL_ALLOW_PRIVATE_HOSTS` (`.local`, `.internal`, `localhost`, private IPs) now pass the Unsent and SMTP connection checks; unlisted private hosts stay blocked, and the Worker still blocks all of them (R4-M3).
  - Node/Docker: `HOST=::` and other IPv6 addresses no longer break every request with `500`; origins and fallback hosts are bracketed (R4-M4).
  - Outbound address checks follow the IANA special-purpose registries: NAT64 local-use `64:ff9b:1::/48`, Teredo and the rest of `2001::/23`, 6to4 `2002::/16` judged by its embedded IPv4 address, IPv6 outside `2000::/3`, IPv4 documentation ranges and `192.88.99.0/24` are blocked, `home.arpa` names too; public `192.0.x.x` addresses outside the special blocks are no longer over-blocked (R4-L1).
  - A fake `turnstile_token` no longer triples the pre-validation rate limit on `POST /v1/subscribe`; verified tokens keep the higher tier (R4-L2).
  - Node/Docker: redirects to another origin drop `Authorization`, `Cookie`, `Proxy-Authorization` and other credential headers, and every hop is vetted again (R4-I1).
- Setup and admin security headers no longer depend on per-deployment `assets.run_worker_first`: the first-run setup page and its script are served only by the Worker (compiled from `setup/`, no longer under `public/`), a generated `public/_headers` applies the admin headers to static `/admin/*` assets (and the sandboxed headers to `/admin/preview-frame*`) when the assets layer answers first, the Node static server refuses `_headers`, dotfiles and underscore files, and `npm run setup:config` (also run before `npm run dev` and `npm run deploy`) adds the missing route config with a loud warning. Existing deployments should run it once so `/admin/*` keeps Worker-applied headers as well.
- Round-3d security hardening (Muse Ember full audit):
  - Tightened `normalizeEmail` to RFC 5322 dot-atom local parts and added single-recipient enforcement in `sendCampaignBatch`, `sendImmediateMessage`, and every mail adapter map so comma/malformed addresses can never trigger multi-recipient delivery (#1).
  - Redacted bearer query tokens (`t=` / `token=`) in email HTML, text, and stored headers across project outbox detail, instance email dashboard detail, and people export for non-admin token principals while preserving full bodies for sessions and `admin` tokens (#2).
  - Restricted `topic` -> `important` category retypes to `admin` principals (`403 insufficient_scope` for `draft` tokens even with `confirm_type_change: true`) (#3).
  - Changed `GET /api/admin/instance` to `projectAccess: "instance"` so project-restricted tokens cannot read instance configuration or `alert_email` (#5).
  - Required a valid project API key for `source: "app"` / `"api"` to use single opt-in when effective `website` confirmation is `"on"`; unauthenticated callers transparently receive `200 { ok: true, next: "check_email" }` (#6).
  - Restricted confirmation resend (`POST /subscribe/confirm` with `resend=1`) to the current `confirm_hash`, rejecting superseded tokens (#7).
  - Applied pre-validation IP rate limiting on `POST /v1/subscribe` before D1 request logging (#8) and checked `subscribe_per_project` before Turnstile `siteverify` so 429 rejections do not burn valid Turnstile tokens (#11).
  - Enforced a 1 MB (`1_000_000` bytes) body cap returning `413 payload_too_large` across all webhook adapters (#10).
  - Throttled repeated invalid API-key attempts on `POST /v1/send` (`429 rate_limited` + `Retry-After`) (#12).
  - Pinned `challenge_url` to the configured Bydel `projectUrl` origin (HTTPS or loopback HTTP only when `projectUrl` is loopback, no userinfo) across TypeScript, Rust, Kotlin, Android helper, and the embed script (#13).

- Node/Docker runtime: outbound HTTP (all adapters, webhooks and connection checks) and SMTP now resolve every operator-entered host once, reject single-label/internal names and any result in loopback, private, link-local, CGNAT, multicast, unspecified, ULA, IPv4-mapped/compatible or NAT64 space, and then connect to the vetted IP while keeping SNI and `Host` as the original name, so DNS rebinding cannot redirect a connection. Self-hosters whose relay or Unsent instance is on a private network can opt in per host with `BYDEL_ALLOW_PRIVATE_HOSTS` (still resolved and pinned). The Cloudflare Worker keeps its platform-sandboxed behaviour.
- Node/Docker runtime: in production with neither `SITE_ORIGIN` nor `instance.public_url` configured, generated links use the loopback origin and a setup warning is logged instead of trusting an arbitrary `Host` header.
- Legacy `POST /api/newsletter/subscribe` now defers confirmation and welcome mail through `ctx.waitUntil` like `POST /v1/subscribe`, so response timings do not reveal whether mail was dispatched.
- Node runtime: a pre-existing `BYDEL_DB_PATH` parent directory is tightened to mode `0700` (shared system directories such as `/tmp` are left alone), matching the `0600` database files.
- Canonicalized request pathnames once before routing and static-asset lookup across both Cloudflare Worker (`src/index.ts`) and Node (`platform/node/http.ts`, `platform/node/assets.ts`) runtimes, rejecting non-canonical paths (`//admin/*`, `/%61dmin/*`, `/admin//x`, `/./admin/`, `/admin/%2e%2e/`, preview-frame, and `/setup/*` variants) with `404` and full admin/email-preview security headers so security headers cannot be bypassed.
- `POST /api/admin/password` now requires a browser session (`403 session_required` for API Bearer tokens), requires an atomically consumed TOTP or recovery code when two-factor sign-in is enabled (and sends a security alert email when configured), and the admin UI password-change form now prompts for the authenticator or recovery code when 2FA is on.
- `POST /api/admin/config/import` now validates `projects[*].hosts` with `normalizeBareHostname` and enforces `host_taken` / `duplicate_host` rules matching the host routes.
- First-run setup (`POST /api/admin/setup/project`), project config validation (`PATCH /projects/:id`, config import/revert), and campaign drafts now share one `isHttpUrl` validator (`src/http.ts`) rejecting non-`http:`/`https:` schemes (such as `javascript:`) and embedded credentials.
- Admin security mutations (`/api/admin/security/totp/*`, writes to `/api/admin/security/admin`, session revoke, and `/api/admin/logout-all`) now require a browser session (`403 session_required` for API tokens, while `/api/admin/tokens*` remains token-accessible for `bydel` CLI), require `current_password` under the shared rate-limit/lockout gate on TOTP setup/enable and `/security/admin` writes, require a current TOTP or recovery code when disabling alerts or changing the alert address while 2FA is enabled, record `config_history` entries on TOTP enable/disable, and send security alert emails (without secrets) on TOTP enable/disable and alert/timeout changes.
- Admin login with TOTP enabled no longer reveals password validity before the second factor: requests without a code return `401 totp_required` regardless of password correctness, and any wrong password/code combination returns a generic `401 invalid_credentials` while counting toward lockout.
- TOTP step replay protection and single-use recovery codes (stored in `admin_recovery_codes`, migration `0021_atomic_totp_recovery.sql`) are now consumed atomically via single conditional SQL statements (`changes === 1`) across login, `/security/totp/disable`, and `/security/admin`, preventing concurrent replay races.
- Project custom host writes (`POST`/`DELETE /api/admin/projects/:id/hosts*` and `hosts` on `PATCH /api/admin/projects/:id`) now require `admin` scope (removed from `draft`), validate bare DNS hostnames (rejecting schemes, ports, paths, userinfo, and IP literals), and refuse claiming a host bound to another project with `409 host_taken`.
- `PATCH /api/admin/projects/:id` now enforces an explicit `draft`-scope allow-list on both the raw request body and the normalized/validated project fields, blocking `draft` tokens from changing project `status` (including whitespace-padded `" archived "`) or security-sensitive config keys (`cors_origins`, `public_signup`, `daily_share`, `confirmation`, `turnstile`, `rate_limits`, `attack_mode`, `security`, and any unknown future keys).
- All `/setup/*` static assets (including `/setup/index.html` and `/setup/setup.js`) now pass through the Worker setup gate on both Cloudflare Workers and the Node runtime, enforcing admin security headers and `?token=` validation before setup and returning `410 Gone` after setup completes.
- `POST /api/admin/security/totp/disable`, `POST /api/admin/security/totp/enable`, and `POST /api/admin/password` now enforce both per-endpoint rate limits (10 attempts / 15 min) and the shared sign-in lockout (`429 account_locked` after 5 consecutive failures).
- The Node runtime now ignores `X-Forwarded-Proto` unless `TRUST_PROXY=true`, takes the right-most proxy-appended value when trusted, and strips arbitrary client-supplied ports from the `Host` header (preserving only the configured `SITE_ORIGIN` / `public_url` port or the server's listening port).
- `public_url` and `SITE_ORIGIN` are now validated through a single bare-origin parser (`normalizePublicOrigin` in `src/env.ts`) across setup step 2, `PATCH /api/admin/instance`, config import/revert, emailed links, CLI `verification_uri`, and the Node runtime, rejecting userinfo, paths, queries, and fragments with `invalid_public_url`.
- Confirmation throttle release now checks sender/connection readiness before consuming slots and refunds only the exact consumed `(bucket, window_start)` rows (`count > 0`, once per failed send, capped per 24-hour window) so repeated failing sends cannot grant unlimited attempts.
- `POST /api/admin/cli-auth/device/start` now validates `project_id` (`404 unknown_project`) and `scope` (`400 invalid_scope`), caps pending device codes per IP (3 per 10 minutes), sanitizes and length-caps labels to 80 characters, and marks labels as client-supplied in the admin pending table.
- Lowering the absolute admin session timeout (`session_absolute_sec`) now applies immediately to existing sessions on their next request, revoking sessions whose creation time exceeds the new limit.
- Public and admin request-keyed lookup tables (`SUBSCRIBE_ERROR_MESSAGES`, `EVENT_WIRE_TO_DB`, `PERIODS`, and adapter/webhook maps) now use own-property lookups (`Object.hasOwn`) so prototype property names like `constructor` or `__proto__` never match.
- `bydel` CLI now explicitly tightens the credentials directory mode to `0700` on POSIX even when the directory already exists, and refuses to write into a symlinked parent directory.
- Cookie-authenticated `POST /api/admin/logout` now requires the `X-Bydel-Admin: 1` CSRF header, and the email dashboard message drawer now renders HTML previews through the sandboxed `emailPreviewFrame` helper instead of `srcdoc`.
- Node runtime static asset serving now resolves files with `realpathSync` and refuses any symlink pointing outside the `public/` assets root.
- All admin CSV export endpoints (`/api/admin/email/messages.csv`, `/api/admin/subscribers.csv`, `/api/admin/suppressions.csv`, and `/api/admin/projects/:id/subscribers.csv`) now send `Cache-Control: no-store`, `X-Content-Type-Options: nosniff`, `X-Frame-Options: DENY`, and `Content-Security-Policy: default-src 'none'; frame-ancestors 'none'`.
- TypeScript, Rust, and Kotlin client SDKs now only open or return `challenge_url` values using `https://` (or `http://` on loopback), blocking `javascript:`, `file:`, and custom URI schemes.
- `bydel` CLI now refuses plaintext `http://` URLs for non-loopback hosts unless `--insecure` is passed, and disables automatic redirect following (`redirect: "manual"`) so Bearer tokens are never forwarded to redirect targets.
- `bydel login` on Windows now opens the browser with `rundll32.exe url.dll,FileProtocolHandler` via `execFile` instead of `cmd /c start`, and validates that the URL is `http://` or `https://`.
- `draft`-scoped admin tokens can no longer create projects or modify project security, confirmation, Turnstile, or rate-limit settings.
- `/admin/cli-auth` now validates `redirect_uri` (loopback HTTP only: `127.0.0.1`, `[::1]`, or `localhost`) both on the server and in `cli-auth.js` before approving or denying, preventing open redirects.
- Node/SQLite runtime now uses the real socket remote address by default (`TRUST_PROXY=false`), trusts only the right-most `X-Forwarded-For` hop (or `CF-Connecting-IP` when `X-Forwarded-For` is absent) when `TRUST_PROXY=true`, and uses a per-request fallback instead of collapsing unknown IPs into a shared rate-limit or lockout bucket.
- `draft`-scoped admin tokens can no longer edit active or paused sequences; only `admin` tokens can change live sequences.
- Project-restricted admin tokens can no longer target another project by sending a different `project_id` in the request body on API key, Turnstile, or attack-mode endpoints.
- Cloudflare Worker configs (`wrangler.example.jsonc` and `install.sh`) now set `assets.run_worker_first` for `/admin`, `/admin/*`, `/setup`, and `/setup/*` so admin and setup routes always pass through Worker security headers and authentication checks.
- Mailgun webhook verification now requires integer timestamps, rejects future timestamps beyond 60 seconds of clock skew, and keys replay protection on the verified HMAC signature with a TTL of at least 2× the timestamp tolerance.
- Legacy `POST /api/admin/campaigns/:id/test` now normalizes recipient email addresses and `sendImmediateMessage` enforces the single-recipient check on every call.
- The Node.js runtime now normalizes directory redirect paths to prevent protocol-relative `//...` redirects and validates the `Host` header syntax, preferring `SITE_ORIGIN` / `public_url` unless the host matches a registered project host.
- SendGrid and Postmark webhook events without a provider event ID now receive a deterministic SHA-256 fallback ID for deduplication, and SendGrid webhooks reject timestamps more than 60 seconds in the future.
- Config import now strips secret-schema keys from connection settings and validates `instance_defaults`; config history revert now runs the same validators as normal edits; public subscribe runs cheap validation, honeypot, and timing checks before Turnstile verification; and outbound SES, Resend, Postmark, SendGrid, and Mailgun fetches disable automatic redirects (`redirect: "manual"`) and treat 3xx responses as errors.
- The admin email message preview drawer now uses the sandboxed `emailPreviewFrame()` helper instead of a raw `srcdoc` iframe; CLI browser login now ignores stray `/callback` requests with mismatched `state` instead of aborting an in-flight login; and CLI credentials are now written atomically via a `0600` temp file and rename.
- Self-hosted SQLite database directories are now created with mode `0700` and database files with mode `0600`; `EMAIL_PREVIEW_CSP` now includes `base-uri 'none'` and `form-action 'none'`; and the CLI `--token` flag is marked as discouraged in help text and documentation.
- Fixes for all 18 findings of the first security audit, among them: double opt-in could be bypassed by a two-step re-subscribe or a spoofed source; SES/SNS and Mailgun webhooks could be spoofed or replayed; SSRF gaps in outgoing URL checks and config import; link injection from subscriber names into emails; cross-project leaks in email dashboard figures and suppressions; CSV formula injection in exports; spoofable `X-Forwarded-For`; short or empty secrets are now refused.

### Added

- Docs: every deployment now serves the user guide at `/docs` (public, no sign-in, nothing instance-specific). The pages are generated from the Markdown in `guide/` by `npm run build:docs`, so the guide reads the same on GitHub and on `/docs`: page list, on-page contents, previous/next links, light and dark themes following the admin, works without JavaScript and on phones, strict security headers on every runtime (Workers, Node, Docker). The admin's sidebar and the setup page link to it. `npm run check` fails if `public/docs/` is out of date, and the build fails on any Markdown outside the guide's content contract or any link to a missing page, anchor or file.
- Admin: built-in email dashboard (overview with deltas and charts, message log with search and CSV, message detail with delivery timeline, connections health, domains, suppressions, problems) for all projects or one, with filters kept in the URL.
- Admin: sequences section (presets, multi-step editor with delays and conditions, live preview, ordered outbox test run, activate/pause/resume/delete, per-step numbers, enrollments).
- Admin: API tokens screen (create with one-time copy, revoke, approve CLI logins) and People screen (export or erase one address across all projects).
- Admin: a new Instance → Sign-in screen. Turn on two-factor sign-in by scanning a QR code (or typing the key), confirm with a code from your app, and save your 8 one-time recovery codes (copy or download as a .txt file); turn it off again with your password and a code. Set the sign-in alert email, choose session timeouts in hours and days, and see every signed-in browser with a short name such as "Chrome on Linux" or "curl 8.23". Sign out one session, every other session, or everywhere, optionally revoking API tokens too.
- Scheduled campaigns (up to a year ahead; reschedule or cancel before sending starts) and per-project send windows (days, hours and an IANA time zone, DST-safe). Campaign and sequence sends outside the window wait for the next opening; confirmation, welcome and transactional sends never wait.
- Release posts to draft campaigns: `POST /api/admin/campaign-drafts` lets a `draft`-scoped admin token turn a Markdown or HTML post into a draft campaign, idempotently and without ever sending; `bydel campaigns draft --from-file post.md` uses it.
- `bydel` command-line tool with `bydel login` (browser or device code), scoped admin API tokens (read, draft, admin, optionally limited to one project) and an Admin API OpenAPI spec.
- Export everything stored about one email address across all projects, or erase it everywhere while keeping a keyed hash so it is never mailed again.
- Daily security summary email to an operator address when something unusual happens.
- `install.sh --with-unsent <path-or-git-url>`: deploys Unsent and Bydel together on one Cloudflare account, adds the service binding, creates the Unsent API key and signed webhook, and saves an encrypted Unsent connection as the default. `--dry-run` prints the whole plan.
- Run Bydel without Cloudflare: a Node.js + SQLite runtime (`npm run build:node`, `npm run start:node`), a Docker image, and a `docker-compose.yml` that can pair Bydel with Unsent on a private network.
- One-command install (`install.sh`, with a dry-run mode) and a `/setup` first-run page, plus a self-hosting guide.
- Admin hardening: optional TOTP, lockout after failed sign-ins, session timeouts, sign out everywhere, sign-in alerts and a strict Content Security Policy.
- The client contract documents `attack_mode` in `/v1/config` and the `disposable_email` error, with conformance fixtures.
- Email sequences: project-scoped automated series started by confirmation, channel change, topic opt-in, first platform seen or by hand, with per-step conditions, exits on unsubscribe or suppression, one sequence email per person per day by default, pause/resume/delete, outbox test runs and an admin API. Three presets to copy: welcome, beta onboarding and re-confirm.
- Multi-project database (`0002_multi_project.sql`). An existing single-project database upgrades with no
  data loss into the `default` project.
- Project routing by path (`/p/<slug>/...`) or custom host, project config validation, and `/health` with
  the version and schema version.
- Automated tests on the Workers runtime with real D1 (`npm test`) and a local seed script (`npm run seed:local`).
- Repository set up from a working single-project newsletter engine (signup, confirm, unsubscribe and manage
  pages, admin, campaigns, outbox transport). Not ready to deploy; see `docs/HANDOFF.md`.
- Every new instance starts with the admin password `bydel`; the first sign-in must set a new one before
  anything else works. `npm run reset-password:remote` goes back to the default.
- Change password button in the admin.
- Delivery adapters for Resend (batch sends, idempotency, Svix-signed webhooks) and Postmark (message
  streams, batch sends, webhooks with basic auth), each with sender checks and status lookups.
- SMTP delivery adapter (ports 587 with STARTTLS and 465 with TLS, over Workers TCP sockets): MIME
  multipart messages, connection reuse for batches, and private-host and port-25 guards.
- Amazon SES delivery adapter: SigV4 signing with no dependencies, SES v2 sends with headers and tags, and
  bounce and complaint events through SNS with signature checks.
- Public API v1 contract for client libraries: `clients/SPEC.md`, `clients/openapi.yaml`, 50 shared
  conformance fixtures and a fake Bydel server for library tests.
- SendGrid (signed ECDSA event webhook) and Mailgun (status polling, HMAC-signed webhooks) delivery adapters.
- Unsent delivery adapter (Worker service binding or HTTP URL) with contract tests.
- Multi-project clash test suite (`test/clash.test.ts`, 61 tests) and mutation check (`scripts/clash-mutation-check.mjs`).
- Delivery core: pluggable connections with encrypted secrets, capability and suppression rules, per-message
  records with rollups, webhook routing, and the outbox adapter.
- Public API v1 for subscribers (`/v1/subscribe`, `/v1/status`, `/v1/events`) with per-project tokens, CORS,
  rate limits, and editable page texts, on path (`/p/<slug>/`) and custom-host installs.
- TypeScript (`clients/typescript/`), Rust (`clients/rust/`), and Kotlin/Android (`clients/kotlin/`)
  client libraries.
- Email dashboard API: delivery overview figures and series, searchable message log with CSV export,
  message detail and resend, connection health, recipient-domain rates, problems list, and automatic
  retention of old message records.
- Multi-project Admin API (`/api/admin/*`, legacy path kept as an alias): projects and hosts, connections,
  senders/categories/layouts/templates, suppressions, config history with revert, and secret-free
  config export/import.
- Transactional send API (`POST /{p}/v1/send`) with per-project API keys limited to transactional categories,
  and `{{vars.*}}` template variables for transactional email.
- Public signup abuse protection (S1): per-address confirmation throttling (1 per project / 3 per instance
  per 24 hours, HMAC-keyed), confirmation emails never include requester-supplied text or untrusted origins,
  identical replies in every subscribe state, and automatic 7-day clean-up of unconfirmed signups.
- Website embed script (`/{p}/embed/v1.js`, 6.4 KB gzipped): Shadow DOM drop-in signup form with theme/brand
  support and progressive enhancement for existing forms, with a no-JS POST fallback.
- Confirmation setting (S6): per-source confirmation overrides with plain-words provenance, automatic
  bot-protection/welcome protections when it is turned off, consent text versioning, and one-click
  re-confirm campaigns.
- Bot protection (S2): Cloudflare Turnstile verified server-side with hostname matching and replay guard
  (secret encrypted at rest, admin API), plus honeypot and submit-timing checks on signup.
- Tiered public rate limits, automatic and manual attack mode (signups then require a verification challenge),
  and an opt-in editable disposable-domain blocklist.
- Email configuration: 5-level lookup order with provenance, category types, presets and built-ins, escaped
  HTML/Markdown layouts and templates, adapter sender checks, and safety rules 11.4.1-11.4.9 wired into the
  send paths.
- New admin and public-page design ("Precision", design 20): herald banner, blackletter titles, light and dark.

### Removed

- The `ADMIN_PASSWORD_HASH` secret and the `hash-password` script.
