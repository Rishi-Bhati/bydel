# Quick start

This page gets Bydel running on your own computer in about five minutes, so you can look around and send a first test email to the built-in Outbox. Nothing here touches the internet or sends real mail.

## What you need

- Node.js 22 or newer and npm.
- Git.
- A terminal.

## 1. Get the code and install

```bash
git clone https://github.com/Rishi-Bhati/bydel.git
cd bydel
npm install
```

## 2. Create local settings

Bydel runs locally with Cloudflare's `wrangler` tool, which simulates Workers and D1 on your computer. Copy the example config and create a file of secrets:

```bash
cp wrangler.example.jsonc wrangler.jsonc
cat > .dev.vars <<EOF
SESSION_SECRET=$(openssl rand -hex 32)
MANAGE_SECRET=$(openssl rand -hex 32)
SECRETS_KEY=$(openssl rand -hex 32)
MAIL_MODE=outbox
SITE_ORIGIN=http://127.0.0.1:8787
EOF
```

- `SESSION_SECRET` signs admin sessions.
- `MANAGE_SECRET` signs unsubscribe, preferences and confirmation links.
- `SECRETS_KEY` encrypts delivery credentials stored in the database.
- `MAIL_MODE=outbox` keeps all mail in the Outbox.
- `SITE_ORIGIN` is the address people use to reach Bydel.

> **Note:** `wrangler.jsonc` and `.dev.vars` are specific to your machine and are not committed to git. Keep it that way.

> **Shortcut:** `./install.sh --local-only` does all of this for you, including the database step below. See [Installing on Cloudflare](03-install-cloudflare.md#local-only-mode).

## 3. Create the local database

```bash
npm run migrate:local
```

This creates a local SQLite-backed D1 database and applies all of Bydel's migrations.

## 4. Start Bydel

```bash
npm run dev
```

Open `http://127.0.0.1:8787/health`. You should see a small JSON document with `"ok":true`.

## 5. Sign in

1. Open `http://127.0.0.1:8787/admin`.
2. Sign in with the default password `bydel`.
3. Bydel immediately asks you to choose a new password of at least 12 characters. Do that. Nothing else works until you do.

After you set a password, a banner says "First-run setup is not finished". Click it to open the [setup wizard](05-first-run-setup.md), or carry on below and come back later.

## 6. Try a signup

With the `default` project in place, send a signup request from the terminal:

```bash
curl -s -X POST http://127.0.0.1:8787/p/default/v1/subscribe \
  -H 'content-type: application/json' \
  -d '{"email":"reader@example.com","name":"Sam Reader"}'
```

The answer is `{"ok":true,"next":"check_email"}`. In the admin UI open **Outbox** (under the project) and you will find the confirmation email. Open it and click the confirm link, or copy the link into your browser. A page asks you to press a confirm button. After that the subscriber shows as **subscribed** under **Subscribers**.

## 7. Send a campaign to the Outbox

1. In **Subscribers**, add a few addresses at `example.com` by hand.
2. Open **Campaigns** and start a new draft. Give it a subject and write a short Markdown body.
3. Press **Preview**, then **Send test**, and look in the Outbox.
4. Press **Queue**. The campaign becomes `queued`. A background job (the "cron") sends queued mail. `npm run dev` does not run it on a timer, so you start it by hand, as shown next.

While `npm run dev` is running, trigger the scheduler:

```bash
curl http://127.0.0.1:8787/cdn-cgi/handler/scheduled
```

The campaign changes to `sent` and each message appears in the Outbox. Details are in [Campaigns](10-campaigns.md).

## Where to go next

- [Admin tour](06-admin-tour.md) shows what each screen does.
- [Installing on Cloudflare](03-install-cloudflare.md) puts Bydel on the internet.
- [Delivery connections](13-delivery-connections.md) explains how to send real mail.
- Reset a forgotten local password with `npm run reset-password:local`. It clears the stored password so the default `bydel` works again, and you will be asked to set a new one.
