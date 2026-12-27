# Installing on Cloudflare

Cloudflare Workers with a D1 database is the recommended home for Bydel. You can deploy in one click with the **Deploy to Cloudflare** button (using the ID-free `wrangler.toml` in the repository) or from a terminal with `install.sh`. This page covers both paths, what gets set up, custom domains, and protecting the admin with Cloudflare Access.

## What you need

- A Cloudflare account.
- For the terminal installer: Node.js 20 or newer, npm and Git.
- Optional: a domain that is on Cloudflare, for a friendly address such as `mail.example.com`.

## Deploy to Cloudflare button

Click the **Deploy to Cloudflare** button in the repository README (`https://deploy.workers.cloudflare.com/?url=https://github.com/Rishi-Bhati/bydel`). Cloudflare reads `wrangler.toml` (which contains defaults only, with no account or database IDs):

1. It clones Bydel to your account, provisions a D1 database named `bydel`, and prompts for `SESSION_SECRET`, `MANAGE_SECRET` and `SECRETS_KEY` (run `openssl rand -hex 32` three times).
2. `npm run deploy` deploys the Worker and applies all D1 migrations automatically.
3. Find your **one-time setup code** in **Workers & Pages → your Worker → Logs** (or run `SESSION_SECRET=... npm run setup-code:remote` locally), then open `<your-worker-url>/setup` to set your admin password and finish [First-run setup](05-first-run-setup.md).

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

At the end it prints your setup, admin and `/docs` addresses along with your **one-time setup code**. Open `/setup` and sign in with that setup code to choose your admin password (at least 12 characters). You can also print the code again while no password is set with `npm run setup-code:remote`. Then finish the [setup wizard](05-first-run-setup.md).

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
| `ENVIRONMENT` | Keep `production` on a public instance: Bydel then never takes a caller's word for its IP address or for your site's address, and refuses plain `http://` delivery services. Never use `test`, which is for Bydel's own tests: signup replies would take longer for some addresses than for others. Also shown by `/health`. |

> **Note:** The default daily cap of 90 is very low on purpose, because new sending domains must warm up slowly. Raise it under **Instance** when your provider and domain are ready.

### The schedule

`wrangler.jsonc` contains a cron trigger, `*/5 * * * *`: Cloudflare runs Bydel's background job every five minutes. Each run sends queued campaign mail and advances sequences. Each connection sends at most its **max per minute** setting in a run (default 40). In practice a large campaign on Workers goes out at roughly 40 messages per connection every five minutes, about 480 an hour, so plan time for big lists.

> **Note:** On the **Workers Free** plan a run may make at most 50 calls to outside services. Resend and Postmark take many messages in one call and are not affected. Services that take one message per call (SES, Mailgun, SendGrid, or an Unsent service reached over the internet) are: keep **max per minute** at 40 or less on those connections. New connections start at 40; one you added earlier may still be at 60, so check it. If a run reaches the limit, the people not reached wait for the next run.
>
> Bydel recognises the limit by the text of Cloudflare's error, "Too many subrequests". That text is known from a public issue, not from Cloudflare's documentation, so it could change. Then nobody would get a mail twice and nothing would be shown as sent, but with SES, Mailgun, SendGrid and Postmark the people tried after the limit would count as `failed`: five at most each time a campaign is worked on, or one batch with Postmark. You could [resend](14-email-dashboard.md#resending-a-failed-message) to them. With SMTP they would wait, and with Resend and Unsent Bydel would repeat the mails safely.

### Static assets

The `assets` block serves the admin UI and `/docs` site, and sets `run_worker_first` for `/admin`, `/admin/*`, `/setup`, `/setup/*`, `/docs` and `/docs/*`, so those paths go through Bydel's own code with its security headers and sign-in checks. `public/_headers` also applies strict security headers to `/admin/*`, `/docs` and `/docs/*` at the static assets layer.

## Custom domain

Pass `--domain mail.example.com` to the installer, or add it by hand to `wrangler.jsonc`:

```jsonc
"routes": [{ "pattern": "mail.example.com", "custom_domain": true }]
```

Then run `npm run deploy`. The domain must be on your Cloudflare account. After the first deploy, open the setup wizard and set the **Public URL** to `https://mail.example.com`.

To use a different address for a project's signup pages, see [Projects](07-projects.md#project-urls).

## Deploying updates

```bash
npm run export:remote   # a backup of the database first
git pull
npm install
npm run deploy
```

If you used the **Deploy to Cloudflare** button, your copy of the repository is separate from Bydel's, so `git pull` brings nothing new. Clone your copy, add Bydel once as a second source, and merge from it instead:

```bash
git remote add upstream https://github.com/Rishi-Bhati/bydel.git   # only once
npm run export:remote
git fetch upstream
git merge upstream/main --allow-unrelated-histories
npm install
npm run deploy
```

Keep your own values if git reports a conflict in `wrangler.toml` or `wrangler.jsonc` (the Worker name and the database id).

`npm run deploy` applies new database migrations to the remote database first, then deploys the Worker. See [Backups, upgrades and operations](20-operations.md).

## Protect the admin with Cloudflare Access

Bydel has its own password, optional two-factor sign-in and lockout. For production, add a second gate with Cloudflare Access (Zero Trust) in front of the admin paths:

- `/admin` and `/admin/*`
- `/setup` and `/setup/*`
- `/api/admin/*`
- `/api/newsletter/admin/*`

Leave the public paths open, because forms, email links, webhooks and the health check need them:

- `/` (if you use the public landing page) and `/docs` (if you want visitors to read the built-in guide)
- `/v1/*` and `/p/*`
- `/subscribe*`, `/unsubscribe`, `/manage`
- `/embed/v1.js`
- `/api/webhooks/*`
- `/health`

> **Note:** The CLI and API tokens call `/api/admin/*`. If you put Access in front of that path, create an Access service token and send it with your requests, or allow your own network. Otherwise the CLI cannot sign in.

## Running Unsent alongside Bydel

Unsent is a sibling open-source sending service. If it runs on the same Cloudflare account, `--unsent-service <name>` or `--with-unsent <path-or-git-url>` connect the two through a service binding. This is optional. See [Delivery connections](13-delivery-connections.md#unsent) for the adapter settings.

Without a service binding, Bydel calls Unsent at its web address. If both are on `workers.dev` in the same account, Cloudflare blocks that call unless Bydel has a compatibility flag. New installs have it. If your `wrangler.jsonc` (or your copy of `wrangler.toml`) is older, add this line next to `compatibility_date` and deploy again:

```jsonc
"compatibility_flags": ["global_fetch_strictly_public"],
```

In `wrangler.toml` it is `compatibility_flags = ["global_fetch_strictly_public"]`.

## Next step

[First-run setup](05-first-run-setup.md).
