# Admin tour

The admin UI is a single web page at `/admin`. This page shows what each screen is for and where to find things. The screens are grouped into two levels: those that belong to one **project**, and those that belong to the whole **instance**.

## Layout

The sidebar has a project switcher at the top and a menu of project screens below it. A second group, **Instance**, holds everything that applies to the whole installation. The sidebar footer includes a theme switcher, a persistent **Docs** link (opening `/docs` in a new tab), password change and sign-out controls. Screens have addresses of the form `#/p/<project>/<section>`, for example `/admin#/p/default/subscribers`, so you can bookmark them.

![Admin overview for a project](images/admin-overview.png)

## Project screens

| Screen | What it is for |
| --- | --- |
| **Overview** | Subscriber counts, recent signups, recent campaigns and the project's health at a glance. |
| **Subscribers** | Search, filter, add, edit, export and delete subscribers. See [Subscribers and signup forms](08-subscribers-and-signup.md). |
| **Campaigns** | Draft, preview, test, schedule and send campaigns. See [Campaigns](10-campaigns.md). |
| **Sequences** | Automatic email series. See [Sequences](11-sequences.md). |
| **Templates** | The Markdown body for each system and transactional category. See [Email configuration](09-email-configuration.md#templates). |
| **Integrate** | Copy-paste snippets for signup forms, a checkbox in your own sign-up form, the API and SDKs. Create and revoke API keys for your server. Manage **Allowed websites** (CORS), see blocked origins, and run a live check. |
| **Security** | Turnstile, rate limits, attack mode and confirmation settings for this project. See [Security](15-security.md). |
| **Senders** | From name, From address and Reply-To. |
| **Categories** | The kinds of email this project sends. |
| **Layouts** | The HTML frame around each message. |
| **Pages** | The words on the hosted signup, confirm, preferences and unsubscribe pages. |
| **Settings** | Brand, public signup, confirmation per source, send window, defaults, hosts and export. |
| **Email** | The [email dashboard](14-email-dashboard.md) limited to this project. |
| **Outbox** | Every message stored by an Outbox connection. Useful for testing. |
| **History** | An audit log of changes made in this project. |

### Overview

The overview shows how many subscribers are subscribed, pending and unsubscribed, plus recent activity. It is the first screen to check after you send a campaign.

### Subscribers

A table of everyone in the project, with a status filter, a search box and a **channel** column (stable or beta). You can add people by hand, edit a name, change a status, export a CSV, or delete a subscriber.

![The subscribers screen](images/admin-subscribers.png)

### Campaigns

The list shows each campaign's status: `draft`, `queued`, `sending`, `sent` or `cancelled`. Opening a campaign shows the editor, with Subject, Preview text, Category, Layout, an optional Schedule, a Markdown Body, and buttons to save, preview, send a test, queue and delete.

![The campaign editor](images/admin-campaign.png)

### Settings

The Settings screen collects a project's options:

- **Brand**: wordmark, accent colour, logo and links used by layouts.
- **Public signup**: turn the hosted page and API signup on or off.
- **Show on public landing page**: opt in (`list_on_home`, off by default) to list this project's name and subscribe link on `/`. See [Public landing page and `/docs`](19-public-landing-and-docs.md).
- **Confirmation**: whether new subscribers must confirm, set separately for each source (website, hosted page, app, API).
- **Send window**: the days and hours when campaigns and sequences may send.
- **Defaults**: default sender, layout and connection for the project.
- **Hosts**: custom domain names that map to this project. See [Projects](07-projects.md#project-urls).
- **Trust addresses my app has verified**: let your own server subscribe people without a second [confirmation email](08-subscribers-and-signup.md#skip-the-second-confirmation-email).
- **Export**: download this project's configuration.

## Instance screens

| Screen | What it is for |
| --- | --- |
| **All projects** | A list of every project with its numbers. |
| **New project** | Create a project from a preset. See [Projects](07-projects.md). |
| **Email** | The [email dashboard](14-email-dashboard.md) across every project. |
| **Connections** | Delivery providers: add, test, edit, set a default. See [Delivery connections](13-delivery-connections.md). |
| **API tokens** | Create tokens for the [CLI](16-cli.md) and scripts. See [Security](15-security.md#admin-api-tokens). |
| **Sign-in** | Password, two-factor sign-in, session lengths, sign-in alerts and "log out everywhere". |
| **People** | Look up one email address across all projects, export their data or erase them. |
| **History** | An audit log of instance-level changes. |
| **Instance** | Instance name, public URL, daily cap, immediate-send reserve, default connection, fallback layout, confirmation on or off, data retention, complaint threshold, alert email address, config export/import, and [Public landing page](19-public-landing-and-docs.md) settings under **Advanced**. |

### Email dashboard

![The email dashboard](images/admin-email-dashboard.png)

### Sign-in and security

![The Sign-in security screen](images/admin-signin-security.png)

### Instance settings in detail

| Field | Meaning |
| --- | --- |
| `daily_cap` | The most messages the whole instance may send per day. Default 90. |
| `immediate_reserve` | Messages kept back for immediate mail. Confirmations and transactional mail can still go out after campaigns have used the rest of the day's cap. |
| Default connection | The connection used when nothing more specific is chosen. |
| Fallback layout | The layout used when a category has none. |
| Confirmation | Whether double opt-in is on by default. |
| `retention_days` | How long to keep individual delivery records. Default 90. Daily totals are kept longer. |
| `important_complaint_threshold` | "Pause important mail at complaint rate." Default 0.001, which is 0.1 percent. |
| `alert_email` | The **Security alert email**. Sign-in alerts and the daily summary of unusual signup activity go here. Leave it blank to turn them off. |

## Tips

- Use the project switcher to jump between projects. The address changes with it.
- The admin never shows stored provider secrets. When you edit a connection, leave a secret blank to keep the current value.
