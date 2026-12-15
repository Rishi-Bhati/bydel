# Installing on Node and Docker

If you would rather run Bydel on your own server than on Cloudflare, it ships a Node runtime that stores data in a single SQLite file. You can run it directly with Node 22 or newer, or in a Docker container. Features are the same as on Cloudflare, with a few differences listed at the end.

## What you need

- A server, or a machine that is always on.
- Node.js 22 or newer (the runtime uses the built-in `node:sqlite`), or Docker.
- A way to serve HTTPS in front of Bydel, such as Caddy, nginx or a cloud load balancer. Bydel itself speaks plain HTTP. Admin cookies are marked `Secure`, so use HTTPS for anything other than a local test.
- A place to keep the data file safe and backed up.

## Secrets

Generate three random values and keep them somewhere safe:

```bash
openssl rand -hex 32   # SESSION_SECRET
openssl rand -hex 32   # MANAGE_SECRET
openssl rand -hex 32   # SECRETS_KEY
```

| Secret | Purpose |
| --- | --- |
| `SESSION_SECRET` | Signs admin sessions. Required. |
| `MANAGE_SECRET` | Signs confirmation, preferences and unsubscribe links. Required. |
| `SECRETS_KEY` | Encrypts delivery credentials in the database. Strongly recommended. `BYDEL_ENCRYPTION_KEY` is accepted as another name. |

## Run directly with Node

```bash
git clone https://github.com/Rishi-Bhati/bydel.git
cd bydel
npm install
npm run build:node
```

The build writes one file, `dist-node/server.mjs`. Start it with your settings in the environment:

```bash
export SESSION_SECRET=...
export MANAGE_SECRET=...
export SECRETS_KEY=...
export SITE_ORIGIN=https://mail.example.com
export BYDEL_DB_PATH=/var/lib/bydel/bydel.sqlite
export TRUST_PROXY=true
npm run start:node
```

Bydel creates the SQLite file if it is missing, applies all migrations on start-up, and listens on `0.0.0.0:8787`. Check `http://127.0.0.1:8787/health`.

A background job runs every 60 seconds. It sends queued campaign mail and advances sequences. Unlike Cloudflare, you do not need to configure a cron.

Run it under a process manager (systemd, for example) so it restarts after a crash. Bydel shuts down cleanly on `SIGTERM` and `SIGINT`.

## Run with Docker

The repository includes a `Dockerfile` and a `docker-compose.yml`. The image uses `node:24-alpine`, stores data in the `/data` volume and has a health check.

Create a `.env` file next to `docker-compose.yml`:

```text
SESSION_SECRET=replace-with-64-hex-characters
MANAGE_SECRET=replace-with-64-hex-characters
SECRETS_KEY=replace-with-64-hex-characters
SITE_ORIGIN=https://mail.example.com
TRUST_PROXY=true
```

Then build and start:

```bash
docker compose up -d bydel
docker compose logs -f bydel
```

Bydel listens on port 8787 inside the container and the compose file publishes it on `${BYDEL_PORT:-8787}`. The database lives in the named volume `bydel-data`. Back it up (see [Backups, upgrades and operations](19-operations.md)).

To update, pull the new code and rebuild:

```bash
git pull
docker compose up -d --build bydel
```

Migrations run automatically on start-up.

### Pairing with Unsent in Docker

The compose file has an optional `unsent` service in the `unsent` profile. It runs on a private network called `bydel-internal`, so Unsent is not exposed to the internet.

```bash
UNSENT_IMAGE=ghcr.io/example/unsent:latest docker compose --profile unsent up -d
```

Then add an `unsent` connection in Bydel's admin with the service binding name `UNSENT`. See [Delivery connections](13-delivery-connections.md#unsent).

## Settings reference

All settings are environment variables.

| Variable | Default | Meaning |
| --- | --- | --- |
| `SESSION_SECRET` | none | Required. Signs admin sessions. |
| `MANAGE_SECRET` | none | Required. Signs email links. |
| `SECRETS_KEY` | none | Encrypts delivery credentials. |
| `SITE_ORIGIN` | `http://127.0.0.1:8787` in compose | The public address of your instance. Used in every link Bydel puts in an email. |
| `HOST` | `0.0.0.0` | Address to bind. |
| `PORT` | `8787` | Port to listen on. |
| `BYDEL_DB_PATH` | `/data/bydel.sqlite` | The SQLite file. |
| `BYDEL_MIGRATIONS_DIR` | `./migrations` | Where the SQL migrations are. The Docker image sets this for you. |
| `BYDEL_PUBLIC_DIR` | `./public` | Where the admin UI files are. The Docker image sets this for you. |
| `TRUST_PROXY` | off | Set to `true` or `1` when Bydel is behind a reverse proxy that sets `X-Forwarded-*` headers. See below. |
| `BYDEL_ALLOW_PRIVATE_HOSTS` | none | Comma-separated host names that may resolve to private or loopback addresses, such as a relay on your own network. Off by default. |
| `UNSENT_URL` | none | A trusted internal Unsent address, for example `http://unsent:8787`. |
| `ENVIRONMENT` | `production` in Docker | A label shown by `/health`. |
| `MAIL_MODE` | `outbox` | Keep `outbox` and add real connections in the admin. |
| `MAIL_FROM`, `MAIL_REPLY_TO` | placeholders | Fallback sender before you create your own. |
| `MAIL_FOOTER_ADDRESS` | placeholder | Fallback postal address for footers. |
| `DAILY_SEND_LIMIT` | `90` | Starting daily cap. Change it later under **Instance**. |
| `PUBLIC_SIGNUP` | `on` | `on` allows public signup forms. |

### Reverse proxy and `TRUST_PROXY`

Bydel limits sign-in attempts and signups per client address. Behind a reverse proxy every request seems to come from the proxy, so Bydel has to read the real address from the proxy's `X-Forwarded-*` headers. Set `TRUST_PROXY=true` only when a proxy you control sets those headers and strips any copy a client sent. Without it, rate limits and the sign-in lockout would treat all visitors as one client. With it set and no proxy in front, anyone could fake an address.

The compose file defaults `TRUST_PROXY` to `false`.

## Differences from Cloudflare

- Migrations run automatically at start-up instead of through `wrangler`.
- The scheduler runs inside the process every 60 seconds.
- Outgoing connections to private networks are blocked by default, to stop a stolen admin session from using Bydel to probe your internal network. Allow specific hosts with `BYDEL_ALLOW_PRIVATE_HOSTS`. For Docker deployments, also restrict outbound traffic at the network level where you can.
- There is no Cloudflare Access. Protect `/admin`, `/setup` and `/api/admin/*` with your reverse proxy (for example IP allow-lists or single sign-on) if you want a second gate. See [Security](15-security.md).

## Next step

[First-run setup](05-first-run-setup.md).
