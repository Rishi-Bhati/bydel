# What Bydel is

Bydel is a self-hosted email engine for newsletters, signup forms and transactional mail. One installation (an "instance") can serve many independent projects. This page explains the words the rest of the guide uses, so read it once before you start clicking.

## The big picture

```text
  Your websites and apps                Bydel instance                     Delivery provider
  ----------------------        --------------------------------        ----------------------
  signup form / embed     --->  project "news"                           Outbox (testing)
  your server (send API)  --->    subscribers, categories,      --->     Resend, Postmark, SES,
  admin UI, CLI           --->    senders, layouts, campaigns            SendGrid, Mailgun, SMTP
                                project "app"                    <---    webhooks: bounces, complaints
                                  ...
```

Bydel stores subscribers and settings, builds each email, decides who may receive it, and hands the finished message to a delivery provider. The provider does the actual sending. Results come back through webhooks.

## Instance

The **instance** is the whole installation: one database, one admin sign-in, one set of delivery connections. Instance-wide settings include the daily send cap, the default delivery connection, data retention and the alert email address. Instance settings live under **Instance** in the admin UI.

## Projects

A **project** is one newsletter, product or brand. Each project has its own:

- subscribers, with their own consent records,
- senders, categories, layouts, templates and hosted pages,
- campaigns and sequences,
- signup forms, allowed websites and Turnstile settings,
- send API keys and send window.

A new instance has one project called `default`. See [Projects](07-projects.md).

## Subscribers and consent

A **subscriber** is one email address inside one project. The same address can be a subscriber in several projects. Each project keeps its own record.

A subscriber has a status:

- **pending**: signed up but has not clicked the confirmation link yet.
- **subscribed**: confirmed (or added by an admin) and able to receive mail.
- **unsubscribed**: asked to stop. Bydel will not mail them again unless they sign up and confirm again.

Bydel records where a signup came from (website, hosted page, app or API) and when the subscriber confirmed. See [Subscribers and signup forms](08-subscribers-and-signup.md).

## Categories and email types

A **category** describes a kind of email a project sends. Every message belongs to exactly one category. The category decides who can receive it and what rules apply.

| Type | Who receives it | Notes |
| --- | --- | --- |
| `topic` | Subscribers who have this topic switched on | Subscribers can opt out of a topic. Needs an unsubscribe link in the layout. Used for newsletters and campaigns. |
| `important` | Every subscribed address | For things people should not miss. Needs an unsubscribe link too. Bydel pauses it automatically if complaints rise. |
| `transactional` | One recipient, sent through the send API | Receipts, password resets, alerts. Never used for campaigns. |
| `system` | The person who just acted | Bydel's own messages: confirmation, "already subscribed", welcome and so on. |

Presets give you ready-made categories: `updates`, `promotions`, `marketing`, `important` and `misc`, plus `release` and `beta_release` for software releases. See [Email configuration](09-email-configuration.md).

## Senders, layouts and templates

- A **sender** is a From name, a From address and an optional Reply-To address.
- A **layout** is the HTML and text frame around a message: header, footer, unsubscribe links.
- A **template** is the Markdown body used for system and transactional messages.
- A **campaign** has its own subject and Markdown body.

Bydel picks settings in this order: the campaign, then the category, then the sender, then the project defaults, then the instance default.

## Connections and delivery adapters

A **connection** is a saved login to a delivery provider (for example a Resend API key). An **adapter** is the code that talks to that provider. Bydel ships adapters for Outbox, Unsent, Resend, Postmark, Amazon SES, SendGrid, Mailgun and SMTP. Secrets you enter are encrypted in the database. See [Delivery connections](13-delivery-connections.md).

## The Outbox

**Outbox** is a built-in adapter that does not send anything. It stores each message so you can read it in the admin UI. It is the default on a fresh install, which means you cannot email real people by accident. Switch to a real adapter when you are ready.

## Sending rules Bydel enforces

These rules protect your subscribers and your sender reputation. They cannot be turned off.

- Suppressed addresses (hard bounces, complaints, repeated failures) are never mailed.
- Campaign and topic mail needs an unsubscribe link and a postal footer address in the layout.
- Topic and important mail carry `List-Unsubscribe` headers, so mail apps can show an unsubscribe button.
- An address that unsubscribed or complained can only come back by confirming through a new confirmation email.
- The send API refuses topic, important and system categories.
- Every sender has to pass a sender check before use.
- A daily cap limits how much one instance, project and connection sends per day.

## Where things run

- **Cloudflare Workers with D1.** The recommended setup. See [Installing on Cloudflare](03-install-cloudflare.md).
- **Node 22 or newer with SQLite**, or **Docker**. See [Installing on Node and Docker](04-install-node-docker.md).

## Ways to use Bydel

| Tool | Best for |
| --- | --- |
| [Admin UI](06-admin-tour.md) | Day-to-day work: writing campaigns, looking at subscribers |
| [CLI](16-cli.md) | Scripts, quick checks, drafting campaigns from files |
| [Client SDKs](17-client-sdks.md) | Signup forms and send calls from your own code |
| [Embed script](08-subscribers-and-signup.md#embed-script) | A signup form on any website with two lines of HTML |
| [APIs](18-api-reference.md) | Anything else |
