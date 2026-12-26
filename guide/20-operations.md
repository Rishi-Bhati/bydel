# Backups, upgrades and operations

This page covers keeping a Bydel instance healthy over time: backing up your database and secrets, upgrading safely, running migrations, exporting and importing configuration, and rotating secrets.

## Backups

A complete backup of a Bydel instance has two parts:

1. **The database** (subscribers, consent records, campaigns, sequences, settings, encrypted connection secrets and delivery logs).
2. **Your secrets** (`SESSION_SECRET`, `MANAGE_SECRET` and `SECRETS_KEY`).

Keep them backed up separately and securely. Without `SECRETS_KEY`, delivery credentials in the database cannot be decrypted and must be re-entered. Without `MANAGE_SECRET`, unsubscribe and preference links in previously sent emails stop working.

### Backing up Cloudflare D1

Run the built-in export script from your Bydel folder:

```bash
npm run export:remote
```

This writes a dated SQL dump into `${BYDEL_DATA_DIR:-.bydel-data}/backups/bydel-YYYY-MM-DD.sql`. Store copies off your local machine.

To restore a dump into a D1 database, use Wrangler:

```bash
wrangler d1 execute DB --remote --file path/to/bydel-YYYY-MM-DD.sql
```

### Backing up Node and Docker (SQLite)

On Node, the database is a single SQLite file at `BYDEL_DB_PATH` (default `/data/bydel.sqlite` in Docker). If you rely on auto-generated secrets, also back up `bydel-secrets.json` next to the database (or `BYDEL_SECRETS_FILE`). Use SQLite's online backup command rather than copying the file while Bydel is writing to it:

```bash
sqlite3 /var/lib/bydel/bydel.sqlite ".backup /var/backups/bydel-$(date +%F).sqlite"
```

With Docker Compose, run the backup against the `bydel-data` volume (or stop the container briefly before copying the volume). Test restoring a backup periodically so you know it works before you need it.

## Upgrades and migrations

Bydel tracks schema changes as numbered SQL files in `migrations/`. Migrations are forward-only and idempotent, so always take a backup before upgrading.

### Cloudflare Workers

```bash
npm run export:remote   # a backup of the database first
git pull
npm install
npm run deploy
```

Did you install with the **Deploy to Cloudflare** button? Then get new versions from Bydel's own repository as described under [Deploying updates](03-install-cloudflare.md#deploying-updates).

`npm run deploy` runs `wrangler d1 migrations apply DB --remote` first and then deploys the updated Worker. To apply migrations separately without deploying yet:

```bash
npm run migrate:remote
```

Locally, apply migrations with `npm run migrate:local`.

### Node

```bash
git pull
npm install
npm run build:node
```

Then restart your process manager (for example `systemctl restart bydel`). The Node runtime applies any pending SQLite migrations automatically on startup before serving traffic.

### Docker Compose

If using the published image:

```bash
docker compose pull
docker compose up -d
docker compose logs -f bydel
```

If building from a local checkout:

```bash
git pull
docker compose up -d --build bydel
docker compose logs -f bydel
```

Migrations run automatically when the new container starts.

## Export and import configuration

Bydel can export your instance or project configuration — projects, hosts, senders, categories, layouts, templates, page texts and non-secret connection settings — as JSON so you can version it, review it, or mirror a setup onto a staging instance.

- **Secrets and subscribers are never included** in config exports. Imports validate every field (including sender and category `reply_to` addresses, rejecting invalid emails or line breaks).
- In the admin UI, export one project under **Settings → Export**.
- From the CLI or Admin API:

```bash
bydel config export -p news --out news-config.json
bydel config import news-config.json          # dry run (default)
bydel config import news-config.json --apply  # apply changes (admin scope)
```

You can also export the whole instance by omitting `-p`. After importing into a fresh instance, enter your delivery provider secrets under **Instance → Connections** and run **Test** on each connection.

## Configuration history and revert

Bydel records an audit trail of configuration changes at both the project level (**Project → History**) and instance level (**Instance → History**). If a change breaks a layout, template or setting, you can inspect the before/after values and revert it via `POST /api/admin/history/{id}/revert` (requires `admin` scope).

## Health checks and monitoring

- **`GET /health`** returns `200` with `{"ok": true, ...}` when the Worker or Node server can reach the database. Point your uptime monitor here.
- **First-run smoke check**: on a fresh deployment, you can verify `/health`, `/setup`, `/admin`, strict security headers, refusal of `'bydel'` and optional setup-code sign-in with `BASE_URL=https://mail.example.com SETUP_CODE=... node scripts/smoke-first-run.mjs` (read-only; does not set a password).
- **Email dashboard**: check **Instance → Email → Problems** regularly (or script `bydel email problems --json`) to catch degraded webhooks, high bounce/complaint rates, or stalled campaigns.
- **Security alert email**: set `alert_email` under **Instance** so Bydel emails you on admin sign-ins and daily signup anomalies.

## Rotating secrets

| Secret | Effect of rotating |
| --- | --- |
| `SESSION_SECRET` | Signs out all current admin browser sessions, resets rate-limit buckets, and changes the derived setup code on an unclaimed instance. Safe to rotate anytime. |
| `MANAGE_SECRET` | **Breaks all existing confirm, manage and unsubscribe links** in previously sent emails. Rotate only in an emergency. |
| `SECRETS_KEY` | Delivery credentials encrypted with the old key can no longer be decrypted; re-enter each connection's secrets under **Instance → Connections** after rotating. |

## Resetting a forgotten admin password

If you are locked out of `/admin`:

- **Cloudflare**: run `npm run reset-password:remote` from your Bydel folder.
- **Local dev**: run `npm run reset-password:local`.
- **Node / Docker**: run `node dist-node/server.mjs reset-password` (or `docker exec <container> node dist-node/server.mjs reset-password`).

Each command clears the stored password hash and prints a fresh **one-time setup code**. Open `/setup` (or `/admin`), sign in with that setup code, and immediately choose a new password of at least 12 characters.
