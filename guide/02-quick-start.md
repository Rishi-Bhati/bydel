# Quick start

This page gets Bydel running on your own computer in about five minutes, so you can look around and send a first test email to the built-in Outbox. Nothing here touches the internet or sends real mail.

## What you need

- Node.js 20 or newer and npm.
- Git.
- A terminal.

## 1. Get the code and install

```bash
git clone https://github.com/Rishi-Bhati/bydel.git
cd bydel
npm install
```

## 2. Start Bydel

```bash
npm run dev
```

`npm run dev` handles local setup automatically before starting Cloudflare's `wrangler` simulator:

1. Creates `wrangler.jsonc` from `wrangler.example.jsonc` if missing.
2. Generates `.dev.vars` (mode `0600`) with random `SESSION_SECRET`, `MANAGE_SECRET` and `SECRETS_KEY`, plus `MAIL_MODE=outbox` and `SITE_ORIGIN=http://127.0.0.1:8787`.
3. Creates and migrates the local SQLite-backed D1 database in `.bydel-data/wrangler`.
4. Prints your **one-time setup code** along with your `/setup` and `/docs` URLs.

- `SESSION_SECRET` signs admin sessions and derives the one-time setup code.
- `MANAGE_SECRET` signs unsubscribe, preferences and confirmation links.
- `SECRETS_KEY` encrypts delivery credentials stored in the database.
- `MAIL_MODE=outbox` keeps all mail in the Outbox.
- `SITE_ORIGIN` is the address people use to reach Bydel.

> **Note:** `wrangler.jsonc` and `.dev.vars` are specific to your machine and are not committed to git. Keep it that way. You can also run `./install.sh --local-only` to prepare local config and migrations without starting the server, or `npm run migrate:local` to apply migrations by hand.

Open `http://127.0.0.1:8787/health`. You should see a small JSON document with `"ok":true`.

## 3. Sign in with your setup code

1. Copy the **one-time setup code** printed by `npm run dev` (four groups of four hex characters; if it scrolled away, run `npm run setup-code`).
2. Open `http://127.0.0.1:8787/setup` (or `/admin`) and sign in with that setup code.
3. Choose a new admin password of at least 12 characters. The setup code stops working immediately once your password is set, and nothing else works until you set it.

From `/setup` you can finish the [setup wizard](05-first-run-setup.md), or open `/admin` and carry on below and come back later.

## 4. Try a signup

With the `default` project in place, send a signup request from the terminal:

```bash
curl -s -X POST http://127.0.0.1:8787/p/default/v1/subscribe \
  -H 'content-type: application/json' \
  -d '{"email":"reader@example.com","name":"Sam Reader"}'
```

The answer is `{"ok":true,"next":"check_email"}`. In the admin UI open **Outbox** (under the project) and you will find the confirmation email. Open it and click the confirm link, or copy the link into your browser. A page asks you to press a confirm button. After that the subscriber shows as **subscribed** under **Subscribers**.

## 5. Send a campaign to the Outbox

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
- Reset a forgotten local password with `npm run reset-password:local`. It clears the stored password and prints a fresh one-time setup code so you can sign in and set a new password.
