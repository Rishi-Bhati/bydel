# Herald

Self-hosted, multi-project newsletter engine for Cloudflare Workers and D1.

> **Status: pre-alpha, not ready to deploy.** The code here is a working single-project newsletter engine that
> is being turned into Herald. The plan is in [`docs/PLAN.md`](docs/PLAN.md) and the current state is in
> [`docs/HANDOFF.md`](docs/HANDOFF.md). "Herald" is a working name.

## What it will do

- Collect newsletter signups for many projects from one deployment: a hosted signup page, a drop-in website
  form, and client libraries for apps. Each project's subscribers, consent and settings stay separate.
- Confirmation emails (double opt-in) on or off, per instance, project or signup source.
- Stable and beta channels, topics subscribers can turn off, and per-platform build facts for apps.
- Write and send newsletters from an admin dashboard, with per-project senders, categories, layouts and
  templates.
- Deliver through a connection of your choice: [Unsent](https://github.com/Rishi-Bhati/unsent) (recommended:
  provider failover, per-provider limits, a delivery queue), Resend, Postmark, Amazon SES or SMTP.
- Runs in your own Cloudflare account. No telemetry, nothing calls home.

## Development

Needs Node.js 20 or later.

```sh
npm install
npm run setup:config          # creates wrangler.jsonc (gitignored) from wrangler.example.jsonc
npm run migrate:local         # local D1 in .herald-data/ (set HERALD_DATA_DIR to put it elsewhere)
npm run dev                   # http://127.0.0.1:8787, admin at /admin
npm run check                 # typecheck + repo rules
```

Local secrets go in `.dev.vars` (gitignored):

```sh
ADMIN_PASSWORD_HASH=...       # npm run hash-password -- '<password>'
SESSION_SECRET=...            # openssl rand -hex 32
MANAGE_SECRET=...             # openssl rand -hex 32
MAIL_MODE=outbox
SITE_ORIGIN=http://127.0.0.1:8787
```

## Repo rules

`npm run check:rules` (also run in CI) keeps the repo safe to publish: no Cloudflare account or database ids,
no concrete `workers.dev` hosts, no local machine paths, and only the data layer may touch the database. If you
run your own instance, put the names of your own projects and domains in a gitignored `.operator-denylist`
file (one per line) so they can never be committed by accident.

## License

Herald is free software under the **GNU Affero General Public License v3.0** (AGPL-3.0-only). See
[LICENSE](LICENSE).

- You can use, self-host, change and share it, for free, including for commercial work.
- If you change Herald and let other people use your changed version, including only over the network as a
  hosted service, you must offer them the source code of your version under the same license.
- Client libraries that apps and websites embed (`clients/`, added later) are MIT licensed, so any app or
  website can use them whatever its own license is.

Copyright (c) 2026 Rishi Bhati. The admin fonts are under the SIL Open Font License 1.1
([details](public/admin/fonts/README.md)).
