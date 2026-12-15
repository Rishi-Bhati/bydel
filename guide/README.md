# Bydel user guide

Bydel is an open-source email engine that you run yourself. It collects subscribers through signup forms, sends newsletters and one-off transactional email, and keeps track of consent, bounces and unsubscribes. This guide takes you from "what is this?" to a running installation, and then through every feature.

This guide is also served by every Bydel instance at `/docs`, for example `https://mail.example.com/docs`.

## What Bydel does

- **Newsletters and campaigns.** Write a message in Markdown, preview it, send yourself a test, then send it now or schedule it.
- **Signup forms.** Use the hosted signup page, drop the embed script into any website, or call the API from your own app.
- **Double opt-in.** New subscribers confirm by email before they receive anything. You can turn this off per project.
- **Sequences.** Automatic series of emails, such as a welcome series, that start when something happens (for example, a subscriber confirms).
- **Transactional send API.** Send receipts, password resets and other one-recipient messages from your own code with an API key.
- **Many projects in one instance.** Run several newsletters or products from one installation. Each project has its own subscribers, senders, categories, layouts and settings.
- **Delivery adapters.** Send through Outbox (a safe local mailbox for testing), Unsent, Resend, Postmark, Amazon SES, SendGrid, Mailgun or any SMTP server. Bounces and complaints come back through webhooks.
- **Consent and suppression built in.** Unsubscribe links, one-click unsubscribe headers, a suppression list and daily send caps are on by default.
- **Admin UI, CLI and SDKs.** Manage everything in the browser, from a terminal, or from code (TypeScript, Rust, Kotlin/Android).
- **Self-hosted.** Runs on Cloudflare Workers with D1, or on Node with SQLite, or in Docker. Licensed AGPL-3.0.

## Where to start

- New here? Read [What Bydel is](01-what-is-bydel.md), then follow the [Quick start](02-quick-start.md).
- Ready to deploy? Pick [Cloudflare](03-install-cloudflare.md) or [Node and Docker](04-install-node-docker.md), then finish with [First-run setup](05-first-run-setup.md).
- Looking for something specific? Use the table of contents below.

## Table of contents

1. [What Bydel is](01-what-is-bydel.md): the main ideas and how the pieces fit together.
2. [Quick start](02-quick-start.md): run Bydel on your own computer in about five minutes.
3. [Installing on Cloudflare](03-install-cloudflare.md): deploy to Workers and D1 with the install script.
4. [Installing on Node and Docker](04-install-node-docker.md): run on a server you control.
5. [First-run setup](05-first-run-setup.md): the setup wizard, step by step.
6. [Admin tour](06-admin-tour.md): every screen in the admin UI.
7. [Projects](07-projects.md): running more than one newsletter or product.
8. [Subscribers and signup forms](08-subscribers-and-signup.md): forms, double opt-in, preferences, unsubscribe, export and erase.
9. [Email configuration](09-email-configuration.md): senders, categories, layouts, templates and pages.
10. [Campaigns](10-campaigns.md): drafts, previews, test sends, scheduling and send windows.
11. [Sequences](11-sequences.md): automatic email series.
12. [Transactional send API](12-transactional-send-api.md): API keys and the send endpoint.
13. [Delivery connections](13-delivery-connections.md): each adapter, its settings and its webhooks.
14. [Email dashboard](14-email-dashboard.md): delivery results, problems and suppressions.
15. [Security](15-security.md): passwords, two-factor sign-in, tokens, attack mode and rate limits.
16. [Command-line tool](16-cli.md): the `bydel` CLI.
17. [Client SDKs and embed script](17-client-sdks.md): TypeScript, Rust and Kotlin libraries, plus the website embed script.
18. [API reference overview](18-api-reference.md): the public API and the admin API.
19. [Public landing page and `/docs`](19-public-landing-and-docs.md): the root landing page, project visibility and the built-in guide.
20. [Backups, upgrades and operations](20-operations.md): keeping an instance healthy.
21. [Troubleshooting and FAQ](21-troubleshooting-faq.md): common problems and quick answers.

The machine-readable API descriptions are [clients/openapi.yaml](../clients/openapi.yaml) for the public API and [clients/admin-openapi.yaml](../clients/admin-openapi.yaml) for the admin API.

## Conventions used in this guide

- `https://mail.example.com` stands for your own Bydel address. Replace it with yours.
- `example.com` addresses are placeholders. Never use them for real mail.
- `{p}` stands for a project's base URL. See [Projects](07-projects.md#project-urls).
- Commands starting with `npm` run from the Bydel folder on your computer.
