# API reference overview

Bydel exposes two HTTP JSON APIs: a **Public API** for signup forms, apps and transactional sends, and an **Admin API** for everything the admin UI and CLI do. Both are described in machine-readable OpenAPI 3.1 specifications:

- Public API specification: [clients/openapi.yaml](../clients/openapi.yaml)
- Admin API specification: [clients/admin-openapi.yaml](../clients/admin-openapi.yaml)

## Conventions

- All request and response bodies are UTF-8 JSON (`content-type: application/json`), except CSV exports (`text/csv`) and hosted HTML pages.
- Successful responses include `"ok": true`. Error responses include `"ok": false` and a short machine-readable `"error"` code (plus optional `"message"` or `"problems"` details).
- Project-scoped public endpoints live under a project's base URL `{p}` — either `https://mail.example.com/p/<slug>` or a custom host mapped to that project. See [Projects](07-projects.md#project-urls).

## Public API

Public signup, config, event and status endpoints require no authentication (browser requests must come from an origin listed in the project's **Allowed websites**).

| Method and path | Purpose |
| --- | --- |
| `GET {p}/v1/config` | Project signup settings, channels, topics, confirmation rules, Turnstile site key, prompt policy and page texts. Supports `ETag` / `If-None-Match`. |
| `POST {p}/v1/subscribe` | Subscribe an email address. Returns `next: "check_email"` or `next: "done"`, or `403 challenge_required`. With an `install_id`, also returns a `signup_token`; send the last one along when the same app signs up again. |
| `POST {p}/v1/events` | Record an anonymous app prompt event (`prompt_shown`, `prompt_deferred`, `prompt_never`, `settings_opened`, `subscribed`) keyed by `install_id`. |
| `POST {p}/v1/status` | Check how the signup made by an `install_id` is doing. Never returns an email address or says whether an address was already on the list. |
| `POST {p}/v1/unsubscribe` | End a signup with its `signup_token`: unsubscribe, or withdraw it before it is confirmed. See [Let people unsubscribe from your app](08-subscribers-and-signup.md#let-people-unsubscribe-from-your-app). |
| `POST {p}/v1/send` | Send a single transactional email. Requires a project send API key (`Authorization: Bearer bydel_sk_...` or `X-Api-Key`). See [Transactional send API](12-transactional-send-api.md). |
| `POST {p}/v1/subscribers`, and `/lookup`, `/update`, `/unsubscribe`, `/change-email`, `/delete` under it | Manage subscribers from your own server. Requires a project API key with the Subscribers permission. See [Add a checkbox to your own sign-up form](08-subscribers-and-signup.md#add-a-checkbox-to-your-own-sign-up-form). |

Other public paths on every instance:

| Path | Purpose |
| --- | --- |
| `GET /` | Public landing page (or `302` redirect to `{p}/subscribe` when disabled). See [Public landing page and `/docs`](19-public-landing-and-docs.md). |
| `GET /health` | Health check returning `{"ok": true, ...}` and environment label. |
| `GET /docs` | This user guide. See [Public landing page and `/docs`](19-public-landing-and-docs.md). |
| `GET {p}/embed/v1.js` | Drop-in signup form embed script. |
| `GET {p}/subscribe`, `/subscribe/confirm`, `/manage`, `/unsubscribe` | Hosted subscriber pages. |
| `POST /api/webhooks/{connection_id}` | Signed delivery webhooks from mail providers. |

## Admin API

The Admin API lives under `/api/admin/*`.

### Authentication

Authenticate with either:

- **Admin API token** (recommended for scripts and CI): `Authorization: Bearer bydel_at_...`
- **Browser session cookie**: obtained via `POST /api/admin/login` (used by the admin UI).

Every Admin API token has a scope (`read`, `draft` or `admin`) and an optional project restriction (`project_id`). See [Security](15-security.md#admin-api-tokens).

### Endpoint groups

| Area | Key endpoints |
| --- | --- |
| **Auth and sessions** | `POST /api/admin/login`, `POST /api/admin/logout`, `GET /api/admin/session`, `GET /api/admin/whoami`, `GET/DELETE /api/admin/sessions`, `POST /api/admin/logout-all` |
| **API tokens and CLI auth** | `GET/POST /api/admin/tokens`, `DELETE /api/admin/tokens/{id}`, `/api/admin/cli-auth/*` |
| **Security settings** | `GET/PUT /api/admin/security/admin`, `GET/POST /api/admin/security/totp/*`, `/api/admin/security/disposable-domains` |
| **Instance and connections** | `GET/PATCH /api/admin/instance`, `GET /api/admin/adapters`, `GET/POST /api/admin/connections`, `GET/PATCH/DELETE /api/admin/connections/{id}`, `POST .../test`, `POST .../default`, `GET .../events` |
| **Projects** | `GET/POST /api/admin/projects`, `GET/PATCH/DELETE /api/admin/projects/{projectId}`, `GET .../overview`, `GET/POST/DELETE .../hosts` |
| **Subscribers** | `GET/POST /api/admin/projects/{projectId}/subscribers`, `GET .../subscribers.csv`, `PATCH/DELETE .../subscribers/{id}` |
| **Email config** | `/senders`, `/senders/{id}/check`, `/categories`, `/layouts`, `/templates`, `/templates/{id}/preview`, `/pages` (all under `/api/admin/projects/{projectId}`) |
| **Project API keys** | `GET/POST /api/admin/projects/{projectId}/send-keys`, `GET/PATCH/DELETE .../send-keys/{id}`, `POST .../send-keys/{id}/revoke` |
| **Campaigns** | `GET/POST /api/admin/projects/{projectId}/campaigns`, `PATCH/DELETE .../{id}`, `POST .../{id}/preview`, `.../test`, `.../queue`, `.../cancel`, `POST /api/admin/campaign-drafts` |
| **Re-confirmation** | `GET/POST /api/admin/projects/{projectId}/reconfirm`, `GET .../{id}`, `POST .../{id}/finalize`, `.../cancel` |
| **Sequences** | `GET/POST /api/admin/projects/{projectId}/sequences`, `GET .../presets`, `POST .../presets/{preset}/copy`, `GET/PATCH/DELETE .../{id}`, `POST .../{id}/activate`, `.../pause`, `.../resume`, `.../test-run`, `GET/POST/DELETE .../{id}/enrollments` |
| **Email dashboard** | `GET /api/admin/email/overview`, `/problems`, `/messages`, `/messages.csv`, `/messages/{id}`, `POST /messages/{id}/resend`, `/connections`, `/domains`, `/events` (also available per project under `/api/admin/projects/{projectId}/email/*`) |
| **Suppressions and people** | `GET/POST /api/admin/suppressions`, `GET /api/admin/suppressions.csv`, `DELETE /api/admin/suppressions/{email}`, `GET /api/admin/people/export?email=...`, `POST /api/admin/people/delete` |
| **Outbox and history** | `GET/DELETE /api/admin/projects/{projectId}/outbox`, `GET /api/admin/history`, `POST /api/admin/history/{id}/revert`, `GET /api/admin/projects/{projectId}/history` |
| **Config export and import** | `GET /api/admin/config/export`, `POST /api/admin/config/import` |

### Quick example

```bash
curl -s https://mail.example.com/api/admin/projects/news/overview \
  -H "authorization: Bearer $BYDEL_TOKEN"
```

For request schemas, query parameters and response fields, inspect [clients/openapi.yaml](../clients/openapi.yaml) (Public API) and [clients/admin-openapi.yaml](../clients/admin-openapi.yaml) (the CLI and automation subset of the Admin API; interactive browser-only routes such as first-run setup, password changes and TOTP/security configuration are used directly by the web UI).
