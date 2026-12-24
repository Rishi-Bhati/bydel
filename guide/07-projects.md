# Projects

A project is one newsletter, product or brand inside a Bydel instance. Use several projects to keep audiences, senders and settings separate while sharing one installation, one admin and one delivery provider. This page explains how to create projects, how people reach them, and what is shared.

## When to use more than one project

Create a separate project when audiences should never mix. Examples:

- Two products, each with its own mailing list.
- A public newsletter and an internal product-updates list.
- A client's list that you manage for them.

Use **categories** inside one project instead when it is the same audience that wants different kinds of mail (for example "release notes" and "promotions"). See [Email configuration](09-email-configuration.md#categories).

The same email address can subscribe to several projects. Each project keeps its own record, consent and unsubscribe status. An unsubscribe in one project does not touch another.

## Create a project

In the admin choose **Instance → New project**. Enter a slug, a name and a preset. The first-run wizard uses the same fields. See [First-run setup](05-first-run-setup.md#step-4-create-your-first-project).

- The **slug** is 2 to 32 characters long, using lowercase letters, digits and hyphens. It appears in URLs and cannot be changed later.
- The **preset** is `newsletter`, `release` or `empty`.

A fresh instance already has a project called `default`. You cannot archive it.

## Project URLs

Every project has a base URL, written `{p}` in this guide. There are two ways to reach a project.

| Form | Example | Use it when |
| --- | --- | --- |
| Path | `https://mail.example.com/p/news` | The simplest way. Works immediately. |
| Host | `https://news.example.com` | You want signup pages and API calls on their own domain name. |

To use a host, point the domain at your instance (on Cloudflare, add it as a custom domain on the Worker) and then add it to the project under **Settings → Hosts**. Bydel then treats every request to that host as belonging to that project. You can mark one host as the project's primary host. Removing a host stops it working straight away.

The public API for a project lives under its base URL:

| Request | Purpose |
| --- | --- |
| `GET {p}/v1/config` | The project's public signup settings. |
| `POST {p}/v1/subscribe` | Sign someone up. |
| `POST {p}/v1/events` | Record an anonymous signup-prompt event from an app install. |
| `POST {p}/v1/status` | Ask how an app install's signup is doing. Never returns an email address. |
| `POST {p}/v1/unsubscribe` | End a signup from the app that made it. |
| `POST {p}/v1/send` | Send a transactional message with an API key. |
| `POST {p}/v1/subscribers` | Add and manage subscribers from your own server with an API key. |

On an unknown host, `/v1/*` returns `404 unknown_project`. It never falls back to the `default` project, so a typo cannot send signups to the wrong list. The older, un-prefixed pages (`/subscribe`, `/unsubscribe`, `/manage`, `/embed/v1.js`) do fall back to `default`, so links in emails sent before you added projects keep working.

### Reserved paths

These belong to the instance, not to a project: `/health`, `/admin`, `/setup`, `/docs`, `/admin/cli-auth`, `/home.css` and `/api/webhooks/<connection_id>`.

Projects are private on the root landing page (`/`) by default. To list an active project on `/`, enable **Show on public landing page** (`list_on_home`) under **Settings**. See [Public landing page and `/docs`](19-public-landing-and-docs.md).

## Project status

A project is `active`, `paused` or `archived`.

- **Paused**: public pages and APIs answer `503 project_paused`. Nothing new is accepted.
- **Archived**: public pages and APIs answer `404 unknown_project`. Archiving is how you "delete" a project in the admin. Its data stays in the database.

Emails you already sent keep working for people who want to leave. In both states the unsubscribe link, the mail app's own unsubscribe button and [an app's unsubscribe button](08-subscribers-and-signup.md#let-people-unsubscribe-from-your-app) still unsubscribe. Preference links do not open.

Changing a project's status needs an admin-scope credential. See [Security](15-security.md#admin-api-tokens).

## What a project owns

| Belongs to the project | Shared by the whole instance |
| --- | --- |
| Subscribers and their consent | The admin sign-in and sessions |
| Senders, categories, layouts, templates, hosted page texts | Delivery connections (any project can use them) |
| Campaigns and sequences | The daily send cap and retention settings |
| Signup form settings, allowed websites, Turnstile | The suppression list for hard bounces and complaints |
| Project API keys | API tokens (can be limited to one project) |
| Send window, brand, hosts | The email dashboard totals |

Suppression works at two levels: a hard bounce or spam complaint blocks an address in every project, because it is a property of the mailbox. An unsubscribe only blocks that address in the project it came from.

## Sharing a delivery connection

Several projects can send through the same connection. Each project can also pick its own default connection, and each sender can point at its own. See [Delivery connections](13-delivery-connections.md#which-connection-sends-a-message).

## Limiting what a project can send

- A project's **daily share** (a daily message cap from 1 to 100,000, default 90, or unset) limits how many messages this project may send per day within the instance's daily cap.
- Each category can have its own **daily share** too (an optional daily message cap from 1 to 100,000).
- A **send window** limits the hours and days on which campaigns and sequences go out. See [Campaigns](10-campaigns.md#send-windows).

## Moving settings between instances

**Settings → Export** downloads a project's configuration, and the CLI can export and import the whole instance's configuration without secrets or subscribers. See [Backups, upgrades and operations](20-operations.md#export-and-import-configuration).
