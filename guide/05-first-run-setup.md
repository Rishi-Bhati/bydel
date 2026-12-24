# First-run setup

A new Bydel instance guides you through a short setup wizard at `/setup`. In about five minutes you set a password, name the instance, connect a delivery provider, create your first project and send a test email. This page walks through each step.

You can also open the wizard on an instance that is already partly set up. Every step then shows what is saved, and pressing through it changes nothing. Saved secrets are never shown: a field that says **Saved. Leave empty to keep it.** keeps its value unless you type a new one.

## Before you start

You need the address of your instance, for example `https://mail.example.com` or `http://127.0.0.1:8787` on your own computer. If you installed on Cloudflare without a custom domain, use the `workers.dev` address the installer printed.

## Step 1: claim the instance and choose a password

A fresh Bydel instance has **no default password**. First sign-in requires your instance's **one-time setup code** (four groups of four hex characters derived via HMAC-SHA256 from `SESSION_SECRET`). Find it in:

- the output of `./install.sh` or `npm run dev`,
- `docker logs <container>` (or `docker exec <container> node dist-node/server.mjs setup-code`),
- **Cloudflare Dashboard → Workers & Pages → your Worker → Logs** (or `npx wrangler tail`), or
- `npm run setup-code` (local) / `npm run setup-code:remote` (Cloudflare).

Open `/setup` (or `/admin`) and enter that setup code. The sign-in step also links directly to your instance's `/docs`. Bydel immediately asks you to **Set your admin password** of at least 12 characters (it cannot be the setup code or `'bydel'`). A long phrase works well. The setup code is single-use and stops working the moment your password is saved. You cannot use anything else in the admin until you have done this.

If you signed in at `/admin` instead of `/setup`, a banner says **First-run setup is not finished**. Click it, or open `/setup`.

## Step 2: name your instance

Enter an **instance name** (for your own reference) and the **public URL**: the address people use to reach Bydel, with no trailing path, for example `https://mail.example.com`.

The public URL goes into every link in every email: confirm, unsubscribe and preferences. Get it right. If the installer wrote `https://example.com` as a placeholder, replace it here.

## Step 3: connect a delivery provider

Pick where Bydel sends mail:

- **Outbox** keeps messages inside Bydel so you can read them in the admin. Nothing leaves your server. It is the best choice while you are exploring.
- A real provider: Resend, Postmark, Amazon SES, SendGrid, Mailgun, SMTP or Unsent.

Fill in the provider's fields and press **Save & test connection**. Bydel saves it as the default connection, encrypts the secrets and runs a quick check against the provider. The fields for each provider are in [Delivery connections](13-delivery-connections.md).

![Setup step 3: choose and test a delivery connection](images/setup-connection.png)

If a provider is already connected, the step names it and offers **Keep … & continue**. Saving a different one here, including Outbox, makes that the default instead; the step says so before you save.

You can change this later under **Instance → Connections** and add more connections.

## Step 4: create your first project

A project is one newsletter or product. Enter:

- **Slug**: a short identifier of 2 to 32 characters (lowercase letters, digits and hyphens), for example `news`. It appears in URLs.
- **Name**: the display name, for example "Example Letters".
- **Preset**: what to start with.
  - `newsletter` creates categories for a typical newsletter (updates, promotions, important and so on).
  - `release` creates categories for software releases (`release`, `beta_release`) with stable and beta audiences.
  - `empty` creates nothing, so you can build everything yourself.
- **From name**, **From address** and **Reply-To**: the sender the first emails use, for example `news@example.com`.

If you enter the slug of a project that exists, the step fills in its saved name and sender, and saving changes only those.

> **Note:** Presets apply only when the project does not exist yet. A fresh instance already has a project called `default` with its own seeded categories. If you enter `default` as the slug, the wizard keeps what is there.

## Step 5: send a test email

Enter an address and send a test. With Outbox, open the project's **Outbox** screen to read it. With a real provider, check the inbox. Then press **Finish setup**.

## After setup

The wizard closes for good: `/setup` now shows "Setup complete" and returns HTTP 410. You can still change everything in the admin. The first time you open `/admin` after finishing setup, a one-time notice points to your instance's `/docs` address, and a permanent **Docs** link stays in the admin sidebar.

Before setup is finished, a signed-in admin can create a one-time link of the form `/setup?token=...` to hand the wizard to someone else. The link is valid for one hour.

## What to do next

1. Raise the **daily cap** under **Instance** once your provider and domain are ready. It starts at 90 messages a day.
2. Turn on [two-factor sign-in](15-security.md#two-factor-sign-in).
3. Add your website to the project's **Allowed websites** under **Integrate**, then add a signup form. See [Subscribers and signup forms](08-subscribers-and-signup.md).
4. Check the [email configuration](09-email-configuration.md): sender, layout footer address and categories.
5. Take the [Admin tour](06-admin-tour.md).
