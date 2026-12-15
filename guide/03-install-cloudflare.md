# Installing on Cloudflare

Cloudflare Workers with a D1 database is the recommended home for Bydel. The `install.sh` script does the whole job: it creates the database, generates secrets, applies migrations and deploys. This page covers the script, the manual steps behind it, a custom domain, and how to protect the admin with Cloudflare Access.

## What you need

- A Cloudflare account.
- Node.js 22 or newer, npm and Git.
- Optional: a domain that is on Cloudflare, for a friendly address such as `mail.example.com`.

## Run the installer

From any folder:

```bash
curl -fsSLO https://raw.githubusercontent.com/Rishi-Bhati/bydel/main/install.sh
chmod +x install.sh
./install.sh
```

Or, from a checkout you already cloned:

```bash
./install.sh
```

If the script is not run from inside a Bydel checkout, it clones the repository first. It asks for a Worker name, a D1 database name and an optional custom domain. Press Enter to accept the defaults (both names default to `bydel`).

The script then:

1. Checks your Node version and runs `npm install` if needed.
2. Checks that you are logged in to Cloudflare (`wrangler whoami`) and starts `wrangler login` if you are not.
3. Creates the D1 database, or reuses one with the same name.
4. Writes `wrangler.jsonc` for your deployment.
5. Generates three secrets and stores them in `.env`.
6. Applies the database migrations to the remote database.
7. Uploads the secrets with `wrangler secret put`.
8. Deploys the Worker.

At the end it prints your setup and admin addresses. Open the admin address and sign in with the default password `bydel`. Bydel asks you to choose a new one straight away. Then finish the [setup wizard](05-first-run-setup.md).

The script is safe to run again. It reuses an existing database and keeps the secrets it already generated.

> **Note:** `.env` holds your secrets. It is ignored by git. Back it up somewhere safe. If you lose `SECRETS_KEY`, the delivery credentials stored in the database can no longer be decrypted and you must enter them again.

### Options

| Option | What it does |
| --- | --- |
| `--worker-name <name>` | Worker name. Default `bydel`. |
| `--db-name <name>` | D1 database name. Default `bydel`. |
| `--domain <host>` | Serve Bydel on this custom domain, for example `mail.example.com`. |
| `--ref <git-ref>` | Use this branch, tag or commit when the script has to clone. |
| `--skip-deploy` | Do everything except the final deploy. Run `npm run deploy` later. |
| `--local-only` | Set up for your own computer only. No Cloudflare calls. |
| `--dry-run` | Print every step and change nothing. |
| `--yes`, `-y` | Do not ask questions. Use flags and defaults. |
| `--unsent-service <name>` | Bind an Unsent Worker that is on the same Cloudflare account. |
| `--with-unsent <path-or-git-url>` | Deploy an Unsent Worker as well and connect it to Bydel. Also takes `--unsent-worker-name`, `--unsent-db-name`, `--unsent-domain`, `--unsent-ref` and `--unsent-url`. |

To see what the installer would do without touching anything:

```bash
./install.sh --dry-run --yes --worker-name my-bydel --domain mail.example.com
```

### Local-only mode

`./install.sh --local-only` prepares a copy for your own computer: it writes `wrangler.jsonc`, creates `.dev.vars` with fresh secrets, and applies the local migrations. Then run `npm run dev` and open `http://127.0.0.1:8787/setup`.

## What the installer sets up

### Secrets

| Secret | Purpose |
| --- | --- |
| `SESSION_SECRET` | Signs admin session cookies. |
| `MANAGE_SECRET` | Signs confirmation, preferences and unsubscribe links. |
| `SECRETS_KEY` | Encrypts delivery credentials in the database (AES-256-GCM). |

Each is a random 64-character value (`openssl rand -hex 32`). Changing `MANAGE_SECRET` makes every previously sent unsubscribe and preferences link stop working, so do not rotate it casually.

### Variables

These live in `wrangler.jsonc` under `vars`:

| Variable | Meaning |
| --- | --- |
| `SITE_ORIGIN` | The public address of your instance. Without `--domain` the installer writes the placeholder `https://example.com`. Set the real address in setup step 2. |
| `MAIL_MODE` | `outbox` keeps mail in the Outbox. Real sending is configured through connections. |
| `MAIL_FROM`, `MAIL_REPLY_TO` | Fallback sender used before you create your own. |
| `MAIL_FOOTER_ADDRESS` | Fallback postal address for email footers. |
| `DAILY_SEND_LIMIT` | The instance's starting daily cap. Default `90`. You can change it later in the admin under **Instance**. |
| `PUBLIC_SIGNUP` | `on` allows public signup forms. |
| `ENVIRONMENT` | A label shown by `/health`. |

> **Note:** The default daily cap of 90 is very low on purpose, because new sending domains must warm up slowly. Raise it under **Instance** when your provider and domain are ready.

### The schedule

`wrangler.jsonc` contains a cron trigger, `*/5 * * * *`: Cloudflare runs Bydel's background job every five minutes. Each run sends queued campaign mail and advances sequences. Each connection sends at most its **max per minute** setting in a run (default 60). In practice a large campaign on Workers goes out at roughly 60 messages per connection every five minutes, so plan time for big lists.

### Static assets

The `assets` block serves the admin UI and sets `run_worker_first` for `/admin` and `/setup`, so that those two paths always go through Bydel's own code, with its security headers and sign-in checks.

## Custom domain

Pass `--domain mail.example.com` to the installer, or add it by hand to `wrangler.jsonc`:

```jsonc
"routes": [{ "pattern": "mail.example.com", "custom_domain": true }]
```

Then run `npm run deploy`. The domain must be on your Cloudflare account. After the first deploy, open the setup wizard and set the **Public URL** to `https://mail.example.com`.

To use a different address for a project's signup pages, see [Projects](07-projects.md#project-urls).

## Deploying updates

```bash
git pull
npm install
npm run deploy
```

`npm run deploy` applies new database migrations to the remote database first, then deploys the Worker. See [Backups, upgrades and operations](20-operations.md).

## Protect the admin with Cloudflare Access

Bydel has its own password, optional two-factor sign-in and lockout. For production, add a second gate with Cloudflare Access (Zero Trust) in front of the admin paths:

- `/admin` and `/admin/*`
- `/setup` and `/setup/*`
- `/api/admin/*`
- `/api/newsletter/admin/*`

Leave the public paths open, because forms, email links, webhooks and the health check need them:

- `/v1/*` and `/p/*`
- `/subscribe*`, `/unsubscribe`, `/manage`
- `/embed/v1.js`
- `/api/webhooks/*`
- `/health`

> **Note:** The CLI and API tokens call `/api/admin/*`. If you put Access in front of that path, create an Access service token and send it with your requests, or allow your own network. Otherwise the CLI cannot sign in.

## Running Unsent alongside Bydel

Unsent is a sibling open-source sending service. If it runs on the same Cloudflare account, `--unsent-service <name>` or `--with-unsent <path-or-git-url>` connect the two through a service binding. This is optional. See [Delivery connections](13-delivery-connections.md#unsent) for the adapter settings.

## Next step

[First-run setup](05-first-run-setup.md).
