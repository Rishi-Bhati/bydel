# Troubleshooting and FAQ

Quick fixes for the most common problems when running Bydel, followed by answers to frequent questions.

## Common problems

### Campaigns stay `queued` and nothing sends

- **Local dev (`npm run dev`)**: Wrangler does not run cron triggers automatically on a timer. Trigger the scheduler by hand with `curl http://127.0.0.1:8787/cdn-cgi/handler/scheduled`.
- **Send window**: check **Project → Settings → Send window**. Campaigns and sequences wait until the configured days and hours open.
- **Daily cap reached**: the default instance daily cap is `90`. Raise it under **Instance** (and check the connection's daily cap and the project's or category's daily share).
- **Queue high water (Unsent)**: if you use Unsent, batches pause while Unsent's queue depth is above `queue_high_water` (default `500`).

### A campaign stays `sending`

Open the campaign: **Waiting for** says why. Look at the recent errors under **Email → Connections**. With `bad_credentials` or `rate_limited`, the campaign waits until the provider accepts the key or has quota again: correct the key, or raise the plan. Nobody is skipped meanwhile. With `not_connected` (SMTP), the server could not be reached or took no mail at all, and the campaign waits as well: the message says what is wrong. With `recipient_busy` (SMTP), the server refuses this person for now: the mailbox is full, the server's quota is used up, or it turns away new senders at first. Bydel tries again about every half hour until the server takes the mail. **Email → Messages** shows whose mail it is (state `failed`). Cancel the campaign if you do not want to wait. Other errors that may pass are tried again for up to 23 hours, as far as the send window and the daily cap allow, if the service can recognise a repeat ([details](10-campaigns.md#when-the-provider-has-a-problem)).

### `No Unsent at this address (HTTP 404)`

The base URL of the Unsent connection is wrong, or Bydel and Unsent both run on `workers.dev` in one Cloudflare account and Bydel lacks a compatibility flag (Cloudflare calls this error 1042). Correct the URL, [add the flag](03-install-cloudflare.md#running-unsent-alongside-bydel), or connect through a service binding. A campaign waits meanwhile and tries again for up to 23 hours, as far as the send window and the daily cap allow; nobody is suppressed. A single message counts as `failed` and can be [resent](14-email-dashboard.md#resending-a-failed-message).

### Mail goes to Outbox instead of real inboxes

New instances default to the built-in **Outbox** connection so you cannot email real people by accident. Add a real delivery connection under **Instance → Connections**, test it, and set it as the default (or assign it to the project or sender).

### `sender_not_checked` or `sender_rejected`

Bydel refuses real sends until the sender passes a provider check. Open **Project → Senders** and click **Check** on the sender. If it fails:

- Confirm your sending domain (SPF, DKIM, DMARC) or sender identity is verified at your provider.
- Confirm your provider API key has the read permissions needed for sender checks (for example `ses:GetEmailIdentity` on SES, Account API token on Postmark, or Sender Verification / Domain Authentication read on SendGrid).
- On Amazon SES, check whether your AWS account is still in the SES sandbox.

### `403 origin_not_allowed` on signup forms

Browser requests to `{p}/v1/subscribe` or `{p}/embed/v1.js` must come from an origin listed in **Project → Integrate → Allowed websites**. Add the exact origin including scheme and port if non-standard (for example `https://www.example.com`, with no trailing slash). Check **Blocked origins** on the **Integrate** screen to see the exact origin Bydel received.

### `403 challenge_required` on signups

Bydel is asking for a Turnstile bot check because:

- Turnstile is enabled for that source,
- confirmation (double opt-in) is turned off for that source, or
- **Attack mode** (automatic or manual) is active under **Project → Security**.

Web forms complete the Turnstile widget inline. Apps using the SDKs open the returned `challenge_url` in a browser and then call `sync()` again.

### Connection shows `degraded` on the email dashboard

For adapters that support webhooks, Bydel marks a connection **degraded** if no webhook has arrived in 24 hours. Check:

- The webhook URL at your provider matches `https://mail.example.com/api/webhooks/<connection_id>`.
- The webhook signing secret (or Basic Auth credentials for Postmark, or public key for SendGrid) saved in Bydel matches the provider.
- `/api/webhooks/*` is **not** blocked by Cloudflare Access or a reverse proxy login wall.

### Rate limits or lockouts affect everyone on Node or Docker

If Bydel runs behind nginx, Caddy or a load balancer and `TRUST_PROXY` is off, every visitor appears to come from the proxy's IP address. Set `TRUST_PROXY=true` in the environment and ensure your proxy strips any `X-Forwarded-For` header sent by clients.

### Outbound connection refused on Node or Docker

To prevent SSRF and DNS rebinding, the Node runtime resolves, DNS-pins and blocks outbound requests to private and special-purpose IP ranges by default, and enforces a 10 MiB response cap and 30-second socket timeout. If you intentionally connect to an internal mail relay or local service, list its hostname in `BYDEL_ALLOW_PRIVATE_HOSTS` (or use `UNSENT_URL` for an internal Unsent container).

### Forgot the admin password

Run `npm run reset-password:remote` (Cloudflare), `npm run reset-password:local` (local dev), or `node dist-node/server.mjs reset-password` (Node/Docker; inside Docker: `docker exec <container> node dist-node/server.mjs reset-password`), then sign in with the printed one-time setup code and choose a new password. See [Backups, upgrades and operations](20-operations.md#resetting-a-forgotten-admin-password).

## Frequently asked questions

### Can I run several newsletters from one installation?

Yes. Create one [project](07-projects.md) per newsletter or product. Subscribers, senders, categories, layouts, campaigns, sequences and send API keys are isolated per project, while delivery connections and hard-bounce/complaint suppressions are shared.

### Can I import subscribers from a CSV?

There is no CSV import button in the admin UI. Add consented subscribers with `bydel subscribers add <email> --consented -p <project>` or through the Admin API (`POST /api/admin/projects/{project}/subscribers`). Only add people who consented to hear from you.

### Can I send newsletters through the transactional send API?

No. `POST {p}/v1/send` only accepts `transactional` categories and a single recipient. Topic and important mail must go through [Campaigns](10-campaigns.md) or [Sequences](11-sequences.md) so unsubscribe links, `List-Unsubscribe` headers and topic preferences are enforced.

### Why does confirmation open a page with a button instead of confirming immediately?

Corporate mail filters and link scanners often fetch every URL in an incoming email automatically. Requiring a button press on the confirmation page stops scanners from confirming subscriptions without the person's consent.

### Can I use Bydel without buying a sending domain?

Yes, for small personal lists you can use the [SMTP adapter](13-delivery-connections.md#smtp) with an existing mailbox such as Gmail (using an App Password). Because SMTP has no bounce or complaint webhooks, move to a dedicated domain and provider once your list grows.

### Does Bydel track opens and clicks by default?

Bydel does not inject tracking pixels or rewrite links in your emails. If your delivery provider reports open or click events via webhooks, Bydel records them, and you can turn provider-side tracking off at your provider.

### What license is Bydel under?

The Bydel server is licensed under **AGPL-3.0-only**. The TypeScript (`bydel-client`), Rust (`bydel-client`) and Kotlin/Android (`bydel-client`, `bydel-client-android`) client libraries are licensed under **MIT** so apps can embed them freely.
