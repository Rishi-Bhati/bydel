# Bydel

Self-hosted, multi-project email engine for Cloudflare Workers + D1 or Node + SQLite: signups, consent, campaigns, sequences, and transactional email from one deployment.

[![CI](https://github.com/Rishi-Bhati/bydel/actions/workflows/ci.yml/badge.svg)](https://github.com/Rishi-Bhati/bydel/actions/workflows/ci.yml)
[![Docker](https://github.com/Rishi-Bhati/bydel/actions/workflows/docker.yml/badge.svg)](https://github.com/Rishi-Bhati/bydel/pkgs/container/bydel)
[![License: AGPL-3.0-only](https://img.shields.io/badge/license-AGPL--3.0--only-blue.svg)](LICENSE)

![Bydel admin overview](.github/assets/admin-overview.png)

## Why Bydel

Running several apps, sites, or newsletters usually means either paying per-seat SaaS bills for each project or stitching together separate signup forms, unsubscribe links, and transactional mailers. Bydel gives you one self-hosted instance that keeps every project's subscribers, consent records, senders, templates, and delivery limits strictly isolated—with zero telemetry and no vendor lock-in.

## Features

- **Multi-project isolation**: run many newsletters, apps, and products on one deployment with separate subscribers, consent histories, senders, categories, layouts, and custom project hosts.
- **Flexible signups & consent**: hosted `/subscribe` pages, a drop-in `<script>` widget (`embed/v1.js`), and public API v1 for apps—with double opt-in configurable per instance, project, or signup source, plus stable/beta channels and per-topic opt-outs.
- **Campaigns, sequences & transactional email**: draft, preview, schedule, and send campaigns; build multi-step drip sequences; or trigger one-to-one transactional emails through scoped per-project send API keys.
- **Bring your own delivery provider**: built-in adapters for [Unsent](https://github.com/Rishi-Bhati/unsent) (with Cloudflare Service Binding or private Docker network support), Resend, Postmark, Amazon SES, SendGrid, Mailgun, SMTP, and a local Outbox for testing.
- **Runs anywhere**: deploy serverless on Cloudflare Workers + D1 or run as a single container on Node.js + SQLite with zero external database dependencies.
- **CLI & OpenAPI**: manage instances, projects, subscribers, and campaigns from the terminal (CLI in [`clients/cli/`](clients/cli/)) or against the documented OpenAPI 3.1 specs.

## Quick start

### Option 1: Let your AI agent set it up

Prefer not to run the commands yourself? Copy the prompt below into your AI coding agent (for example Claude Code, Codex or Cursor) and it will walk you through the choices, run the install for the path you pick, and verify the instance is up:

<details>
<summary><strong>Copy-paste setup prompt</strong> (click to expand)</summary>

```text
Set up a Bydel instance for me from https://github.com/Rishi-Bhati/bydel, following the
README and guide/03-install-cloudflare.md, guide/04-install-node-docker.md and
guide/05-first-run-setup.md in the repository you clone — those instructions win over
anything you remember about Bydel.

1. Ask me first, and wait for my answers:
   - Install target: Cloudflare Workers + D1 (recommended), Docker on my own server,
     or local development only.
   - For Cloudflare: Worker name (default: bydel), custom domain such as
     mail.example.com or just the free workers.dev address, and whether to also
     deploy Unsent for delivery.
   - The folder to clone into (default: ./bydel). If it already exists, ask before
     reusing or overwriting anything.
2. Check the prerequisites for the path I picked (Git and Node.js 20+ for Cloudflare
   or local; Node.js 22+ or Docker for the Node runtime; Docker for the container).
   If something is missing, tell me exactly what and how to install it — do not
   install system packages or change system settings without my approval.
3. Security rules — do not break these:
   - Generate every secret with the official path only (./install.sh, npm run dev,
     or the Docker first-boot generator). Never invent, reuse or shorten a secret.
   - Never print secrets into logs, chat output or committed files. Show the
     one-time setup code only to me, once, when I need it to sign in — never write
     it into the repository. Secret files stay where the installer puts them (.env,
     .dev.vars, or bydel-secrets.json in the data volume), mode 0600, gitignored.
     Tell me the file path (never the values) and warn me to back it up: losing
     SECRETS_KEY means stored delivery credentials can no longer be decrypted.
   - Never choose, set or ask me to paste my admin password or any delivery-provider
     API key in chat. I set my own 12+ character password, and enter provider
     credentials, myself in the /setup wizard.
4. Show me a short plan (names, domain, port, volume or database that will be
   created) and, for Cloudflare, run ./install.sh --dry-run --yes with the flags for
   my choices first. Wait for my approval before creating any cloud resources or
   deploying anything.
5. Run the install for my path, from a fresh clone of main:
   - Cloudflare: ./install.sh, adding --worker-name and --domain only if I gave
     them. If wrangler login (OAuth in the browser) is needed, stop and tell me to
     complete it, then continue after I confirm.
   - Docker: docker run -d --name bydel -p 8787:8787 -v bydel-data:/data
     ghcr.io/rishi-bhati/bydel:latest (ask me first about container name, port and
     volume if I want different ones).
   - Local: npm install && npm run dev, served at http://127.0.0.1:8787.
6. Verify the instance is really up before handing it to me: /health, /setup and
   /docs must all respond on the instance address. Fix problems you can fix; if you
   are blocked (login, DNS, missing Docker, permissions), stop and give me the exact
   step I need to do myself.
7. Walk me through the first-run wizard at <instance>/setup, one step at a time:
   I sign in with the one-time setup code from the install output or logs and set
   my admin password; I name the instance and its public URL (replacing the
   https://example.com placeholder if present); I pick Outbox while testing, or a
   real delivery provider and enter its credentials in the wizard myself; I create
   my first project (slug, name, preset, sender addresses); I send the step-5 test
   email and check it in the Outbox or my inbox.
8. Finish with a short report: the instance, /setup, /admin and /docs URLs; what
   was created and where (names only — no secret values); how to start, stop,
   view logs, update and back up this install; and the gotchas that matter (the
   default daily cap of 90 until a sending domain is warmed up, and HTTPS plus
   SITE_ORIGIN/TRUST_PROXY for a public Docker install). Suggest enabling
   two-factor sign-in in the admin as the next step.
9. Do not modify Bydel's source code, commit, or push anything as part of this
   setup. If the install itself fails, report the exact command, the error and the
   relevant log lines with secrets redacted, and propose the smallest fix for my
   approval before applying it.
```

</details>

### Option 2: Cloudflare Workers (recommended)

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/Rishi-Bhati/bydel)

The button creates a D1 database, asks for `SESSION_SECRET`, `MANAGE_SECRET`, and `SECRETS_KEY` (run `openssl rand -hex 32` three times), and deploys Bydel to your Cloudflare account. Keep your `SESSION_SECRET` or check **Workers & Pages → your Worker → Logs** for the first-run setup code.

Prefer the terminal? One script creates the D1 database, generates secrets, runs migrations, and deploys:

```sh
git clone https://github.com/Rishi-Bhati/bydel.git && cd bydel
./install.sh
```

### Option 3: Docker (Node + SQLite)

Start a container with a persistent volume—missing secrets are generated automatically into `/data/bydel-secrets.json` (mode `0600`):

```sh
docker run -d --name bydel -p 8787:8787 -v bydel-data:/data ghcr.io/rishi-bhati/bydel:latest
docker logs bydel   # prints your one-time setup code and docs URL
```

Or use Docker Compose (includes an optional `--profile unsent` service):

```sh
docker compose up -d
docker compose logs bydel
```

On a public server, run Bydel behind HTTPS and set `SITE_ORIGIN=https://mail.example.com` (plus `TRUST_PROXY=true` if behind a reverse proxy).

### Option 4: Local development

Requires Node.js 20 or later:

```sh
git clone https://github.com/Rishi-Bhati/bydel.git && cd bydel
npm install
npm run dev
```

`npm run dev` creates `wrangler.jsonc`, generates `.dev.vars` (mode `0600`), migrates the local D1 database in `.bydel-data/`, prints your one-time setup code, and starts Bydel at `http://127.0.0.1:8787`.

## What happens next

1. **Copy the one-time setup code** printed by `./install.sh`, `npm run dev`, `docker logs`, or Cloudflare Workers Logs (you can also run `npm run setup-code` locally or `docker exec bydel node dist-node/server.mjs setup-code`).
2. **Open `<your-instance-origin>/setup`** and sign in with the setup code to set your own admin password (12+ characters). The code is single-use and stops working immediately once claimed.
3. **Configure your instance**: name your instance and public URL, add a delivery connection (or keep `outbox` to test locally), and create your first project from a preset (`newsletter`, `release`, or `empty`).
4. **Send a test email and finish**: `/setup` locks itself (`410 Gone`) and hands you off to `/admin`.

## Documentation

- **User guide**: read [`guide/README.md`](guide/README.md) in this repository.
- **Built-in `/docs`**: every running Bydel instance serves the same user guide at `<your-instance-origin>/docs`.

## Client libraries, embed & CLI

| Package | Path | What it provides | License |
|---|---|---|---|
| Drop-in form | [`embed/`](embed/) | Shadow-DOM `<script>` signup widget (`embed/v1.js`) served from your instance | AGPL-3.0-only |
| TypeScript / React | [`clients/typescript/`](clients/typescript/) | Public API v1 client, offline queue, prompt state machine, and React component | MIT |
| Kotlin / Android | [`clients/kotlin/`](clients/kotlin/) | Public API v1 client for JVM & Android (API 21+) | MIT |
| Rust | [`clients/rust/`](clients/rust/) | Public API v1 client with optional `ureq` HTTP transport | AGPL-3.0-only |
| CLI | [`clients/cli/`](clients/cli/) | `@bydel/cli` (`bydel`) for admin automation and device-code login | AGPL-3.0-only |
| Contracts & specs | [`clients/`](clients/) | [`SPEC.md`](clients/SPEC.md), [`openapi.yaml`](clients/openapi.yaml), [`admin-openapi.yaml`](clients/admin-openapi.yaml), and conformance fixtures | AGPL-3.0-only |

> Note: The CLI and client SDKs are not yet published to npm, crates.io, or JitPack — see each package's README or [the guide](guide/17-client-sdks.md) to build from a local checkout.

## Architecture

```mermaid
flowchart LR
  Apps["Websites, Apps & CLI<br/>(embed/v1.js, SDKs, REST)"] --> Runtime
  Admin["Operator<br/>(/setup, /admin, /docs)"] --> Runtime

  subgraph Runtime["Bydel (Cloudflare Worker or Node.js)"]
    API["Public API v1 & Admin API"]
    Data["Scoped Data Layer (src/data/)"]
    Delivery["Delivery Pipeline & Cron"]
    API --> Data
    Delivery --> Data
  end

  Data --> DB[("Cloudflare D1 or SQLite")]
  Delivery --> Providers["Unsent · Resend · Postmark<br/>SES · SendGrid · Mailgun · SMTP · Outbox"]
  Providers --> Inbox["Subscribers"]
```

## Security

- **Protected first-run claim**: fresh instances have no default password. First sign-in requires a 64-bit one-time setup code derived from `SESSION_SECRET` (`HMAC-SHA256`), compared in constant time, rate-limited, single-use under concurrent requests, and never returned by any HTTP endpoint. Forgot your password? `npm run reset-password:remote` (or `reset-password:local` / `node dist-node/server.mjs reset-password`) clears it and derives a fresh code.
- **Admin hardening**: PBKDF2 password hashing, optional TOTP two-factor authentication with atomic replay protection and single-use recovery codes, `HttpOnly`/`Secure`/`SameSite=Strict` sessions with idle & absolute timeouts, and login lockout.
- **Secrets & outbound safety**: delivery credentials are encrypted at rest with AES-256-GCM (`SECRETS_KEY`); the Node runtime resolves and pins outbound hosts against IANA special-purpose/private ranges to prevent SSRF and DNS rebinding.
- **Signup abuse controls**: per-project Turnstile verification, honeypot and timing checks, confirmation throttling, rate-limit tiers, automatic attack mode, and disposable-domain filtering.
- **Strict headers & repo rules**: strict CSP (`frame-ancestors 'none'`, no `unsafe-inline`) on `/admin` and `/setup`; `npm run check` enforces data-layer isolation (`env.DB` only in `src/data/`) and blocks accidental commits of account IDs, database IDs, or local paths.

## Contributing

Contributions are welcome. Before opening a pull request, make sure the checks and tests pass and sign off your commits (`git commit -s`):

```sh
npm run check
npm test
npm run test:node
npm run test:install
```

## License

Bydel is free software licensed under the **GNU Affero General Public License v3.0** (`AGPL-3.0-only`). See [LICENSE](LICENSE).

- The TypeScript (`clients/typescript/LICENSE`) and Kotlin (`clients/kotlin/LICENSE`) client libraries are **MIT** licensed so apps and websites can embed them regardless of their own license.
- The Rust client (`clients/rust/`) and CLI (`clients/cli/`) are **AGPL-3.0-only**.
- Admin fonts are licensed under the SIL Open Font License 1.1 ([details](public/fonts/README.md)).
