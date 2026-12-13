# Bydel

Self-hosted, multi-project email engine for Cloudflare Workers and D1: subscribers, consent, and every
kind of email your projects send.

> **Status: pre-alpha, not ready to deploy.** The code here is a working single-project newsletter engine that
> is being turned into Bydel.

## What it will do

- Collect signups for many projects from one deployment: a hosted signup page, a drop-in website
  form, and client libraries for apps. Each project's subscribers, consent and settings stay separate.
- Confirmation emails (double opt-in) on or off, per instance, project or signup source.
- Stable and beta channels, topics subscribers can turn off, and per-platform build facts for apps.
- Send any category of email, named as you like: updates, promotions, marketing, important notices, misc,
  release notes, and (later) one-to-one transactional email. Each category picks a type that sets its rules
  (can people turn it off, does it need an unsubscribe link).
- Write and send from an admin dashboard, with per-project senders, categories, layouts and templates.
- Deliver through a connection of your choice: [Unsent](https://github.com/Rishi-Bhati/unsent) (recommended:
  provider failover, per-provider limits, a delivery queue), Resend, Postmark, Amazon SES or SMTP.
- Runs in your own Cloudflare account. No telemetry, nothing calls home.

## Development

Needs Node.js 20 or later.

```sh
npm install
npm run setup:config          # creates wrangler.jsonc (gitignored) from wrangler.example.jsonc
npm run migrate:local         # local D1 in .bydel-data/ (set BYDEL_DATA_DIR to put it elsewhere)
npm run dev                   # http://127.0.0.1:8787, admin at /admin
npm run check                 # typecheck + repo rules
```

Local secrets go in `.dev.vars` (gitignored):

```sh
SESSION_SECRET=...            # openssl rand -hex 32
MANAGE_SECRET=...             # openssl rand -hex 32
SECRETS_KEY=...               # openssl rand -hex 32 (AES-256-GCM key for connection secrets; falls back to SESSION_SECRET with a warning)
MAIL_MODE=outbox
SITE_ORIGIN=http://127.0.0.1:8787
```

## Admin password

Every new instance starts with the admin password **`bydel`**. The first sign-in at `/admin` asks for a new
password (at least 12 characters), and nothing else in the admin works until it is set. Changing it signs out
every other session.

Set your own password right after the first deploy: until you do, anyone who finds the address can sign in
with the default.

Forgot it? `npm run reset-password:remote` (or `reset-password:local`) puts the instance back on the default
password, so sign in and set a new one at once.

## Repo rules

`npm run check:rules` (also run in CI) keeps the repo safe to publish: no Cloudflare account or database ids,
no concrete `workers.dev` hosts, no local machine paths, and only the data layer may touch the database. If you
run your own instance, put the names of your own projects and domains in a gitignored `.operator-denylist`
file (one per line) so they can never be committed by accident.

## License

Bydel is free software under the **GNU Affero General Public License v3.0** (AGPL-3.0-only). See
[LICENSE](LICENSE).

- You can use, self-host, change and share it, for free, including for commercial work.
- If you change Bydel and let other people use your changed version, including only over the network as a
  hosted service, you must offer them the source code of your version under the same license.
- Client libraries that apps and websites embed (`clients/`, added later) are MIT licensed, so any app or
  website can use them whatever its own license is.

Copyright (c) 2026 Rishi Bhati. The admin fonts are under the SIL Open Font License 1.1
([details](public/admin/fonts/README.md)).
