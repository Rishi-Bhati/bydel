# Email dashboard

The email dashboard shows what Bydel sent, what actually landed, where mail is failing, and how healthy each delivery connection and domain is. It is available both for the whole instance (**Instance → Email**) and narrowed to one project (**Project → Email**).

![The email dashboard](images/admin-email-dashboard.png)

## Filtering and time periods

Every view on the dashboard accepts:

- **Period**: `24h`, `7d` (default), `30d` or `90d`, or a custom `from` / `to` range.
- **Filters**: project (on the instance view), category, category type, connection and campaign.

Time-series charts use hourly buckets for windows up to 7 days and daily buckets for longer windows. Summary figures compare the selected period against the immediately preceding window of the same length.

## Overview

The overview tab (`GET /api/admin/email/overview`) summarizes:

- **Totals and rates**: messages handed off, delivered, bounced (hard and soft), complained, failed and still in flight or unknown.
- **Volume over time**: hourly or daily trend of sends, deliveries and failures.
- **Delivery latency**: how long providers take to confirm delivery.
- **Breakdowns**: counts grouped by project, category and connection.

## Messages and resend

The **Messages** tab (`GET /api/admin/email/messages`) lists individual messages with search (`q`), state filter (`state`) and cursor pagination. You can download the filtered list as a CSV (`GET /api/admin/email/messages.csv`).

Clicking a message opens its detail view:

- Every recorded **delivery event** in order (handed, delivered, delayed, bounced, complained, failed).
- The **message body**, when available (for Outbox messages). For real providers Bydel does not store full bodies; preview the template or campaign instead.

### Resending a failed message

Messages in `failed` or `unknown` state can be resent (`POST /api/admin/email/messages/{id}/resend`):

- For a **campaign** message, Bydel resets that recipient so the next batch tries again. If the message is in `unknown` state, Bydel warns that the provider may have already accepted it and asks you to confirm before resending.
- For an **immediate** message, resending works only when Bydel has the stored body; otherwise render and send a new message from the template.

## Problems

The **Problems** tab (`GET /api/admin/email/problems`) highlights issues that need attention, with a live badge count:

- **Stuck unknown messages**: sends that neither confirmed nor failed.
- **Unhealthy connections**: connections that are failing or degraded.
- **High bounce rate**: projects or categories whose bounce rate is climbing.
- **High complaint rate**: projects or categories approaching or over the complaint threshold.
- **Stalled campaigns**: campaigns open for over a week from which no mail went out in the last 7 days.

## Connections health

The **Connections** tab (`GET /api/admin/email/connections`) shows each connection's state, recent sends and errors, last webhook received, and queue depth (for adapters that report it, such as Unsent).

- If an adapter supports webhooks and no webhook has arrived in 24 hours, Bydel marks the connection **degraded** so you notice broken webhook URLs or expired secrets quickly.
- For adapters without webhooks (such as SMTP), Bydel notes that bounce data is unavailable.

## Domains

The **Domains** tab (`GET /api/admin/email/domains`) splits delivery stats two ways:

- **Recipient domains**: delivery, bounce and complaint rates per receiving domain (for example seeing whether one mail host is deferring or rejecting your mail).
- **Sending domains**: status of your own verified senders and domains.

## Live events

The **Events** feed (`GET /api/admin/email/events`) streams recent delivery events in order, useful while watching a campaign go out or verifying a newly configured webhook.

## Suppressions

The suppression list blocks addresses that must never be mailed again. An address is added automatically when:

- a provider reports a **hard bounce**,
- a recipient reports a message as **spam** (complaint), or
- your provider accepted three messages in a row for the address and then reported each of them as failed. Messages your provider never accepted (it was down, or refused the key) do not count.

Hard-bounce and complaint suppressions are **instance-wide**: they protect every project in the installation.

You can also manage suppressions by hand in the admin UI or through the Admin API (`admin` scope for changes):

| Request | Purpose |
| --- | --- |
| `GET /api/admin/suppressions` | List suppressed addresses. |
| `GET /api/admin/suppressions.csv` | Download the suppression list as CSV. |
| `POST /api/admin/suppressions` | Add an address by hand with a reason. |
| `DELETE /api/admin/suppressions/{email}` | Remove an address (only if you are sure the bounce was resolved or added by mistake). |

## Retention

Individual message records and events are kept for `retention_days` (default `90` days, configurable under **Instance**). Daily summary totals are kept longer so long-term trends stay visible without growing the database indefinitely.

## Checking the dashboard from the CLI

See [Command-line tool](16-cli.md#email-dashboard) for `bydel email overview`, `bydel email problems` and `bydel email logs`.
