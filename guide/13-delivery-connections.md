# Delivery connections

A delivery connection links Bydel to an email provider. Bydel ships eight built-in adapters: Outbox, Unsent, Resend, Postmark, Amazon SES, SendGrid, Mailgun and SMTP. You can add several connections, set one as the instance default, and point specific projects or senders at different providers.

## Which connection sends a message

When Bydel sends a message, it picks the connection in this order:

1. The **sender's** connection (if set on the sender).
2. The **project's** default connection (under **Settings → Defaults**).
3. The **instance's** default connection (under **Instance → Connections**).

For example, you can use Postmark for transactional mail by assigning it to your transactional sender, while newsletters go out through Resend or Amazon SES.

## Managing connections

Open **Instance → Connections** to add, test, edit or delete connections. Every connection has:

- **Adapter**: which provider it talks to.
- **Label**: a name for your own reference.
- **Provider settings and secrets**: secrets are encrypted at rest with AES-256-GCM using `SECRETS_KEY` and are never shown again. Leave a secret field blank when editing to keep the saved value. If you change the host the connection points to (`base_url`, or the SMTP host), you have to enter its secrets again. A config import or a revert cannot carry them, so it refuses such a change: make it on the connection itself. Webhook secrets are never sent and stay.
- **Max per minute**: pacing limit for campaign batches (default `40`; connections made before this default keep their number). On Cloudflare's free plan, 40 or less is best for services that take one message per call: SES, Mailgun and SendGrid ([why](03-install-cloudflare.md#the-schedule)).
- **Daily cap**: optional per-connection daily message limit.
- **Webhook URL**: `/api/webhooks/<connection_id>`, shown on the connection screen for adapters that support webhooks.

Press **Test** after saving to verify your credentials. Then run **Check** on each [sender](09-email-configuration.md#senders) that uses the connection.

## Adapter capabilities at a glance

| Adapter | Batch size | Max size | Idempotency | Status lookup | Webhooks & bounces |
| --- | --- | --- | --- | --- | --- |
| Outbox | 100 | 40 MB | Yes | No | No |
| Unsent | 1 | 3 MiB | Yes | Yes | Yes |
| Resend | 100 | 40 MiB | Yes | Yes | Yes |
| Postmark | 500 | 10 MB | No | Yes | Yes |
| Amazon SES | 1 | 40 MB | No | No | Yes (via SNS) |
| SendGrid | 1 | 30 MB | No | No | Yes |
| Mailgun | 1 | 25 MB | No | Yes | Yes |
| SMTP | 20 | 25 MB | No | No | No |

**Idempotency** means the service recognises a mail it already has, so Bydel can repeat one whose answer got lost. Without it, Bydel does not repeat such a campaign mail by itself, so that nobody gets it twice ([more](10-campaigns.md#when-the-provider-has-a-problem)).

## Outbox

**Outbox** is the built-in test adapter. It requires no settings, sends nothing over the network, and stores every message in the database so you can read it on each project's **Outbox** screen. New instances default to Outbox so you cannot mail real people by accident.

## Unsent

[Unsent](https://github.com/Rishi-Bhati/unsent) is a sibling self-hosted email queue and failover Worker.

### Settings

| Field | Secret | Notes |
| --- | --- | --- |
| `binding_name` | No | Cloudflare Workers service binding name (for example `UNSENT`) when Unsent runs on the same account, or `UNSENT` in Docker Compose with `UNSENT_URL`. Required if `base_url` is omitted. |
| `base_url` | No | HTTPS base URL of your Unsent Worker, for example `https://unsent.example.com`. Required if `binding_name` is omitted. |
| `api_key` | Yes | Unsent API key (a managed `unk_...` key restricted to your senders is recommended). |
| `api_secret` | Yes | Unsent API secret (`uns_...`) for HMAC-SHA256 request signing. Required unless Unsent runs in `api-key-only` mode. |
| `webhook_secret` | Yes | Signing secret (`whsec_...`) from your Unsent webhook endpoint. |
| `queue_high_water` | No | Campaign batches pause while Unsent's queue depth is above this number (default `500`). |
| `allow_http_dev` | No | Allow `http://` and loopback hosts for local testing only. Keep off in production. |

### Setup and webhooks

1. In Unsent, create a managed API key restricted to the sender addresses Bydel will use.
2. Copy `api_key` and `api_secret` into Bydel, plus either `binding_name` or `base_url`.
   If both run in one Cloudflare account on `workers.dev`, a `base_url` works only when Bydel's Wrangler config has `"compatibility_flags": ["global_fetch_strictly_public"]`. New installs have it; [add it to an older one](03-install-cloudflare.md#running-unsent-alongside-bydel). A `binding_name` works without it.
3. Press **Test**. Bydel probes Unsent's features and records its capabilities. (Older Unsent servers without custom header support cannot send `topic` or `important` categories because those require `List-Unsubscribe` headers.)
4. In Unsent under **Webhooks → Add Webhook**, paste `https://mail.example.com/api/webhooks/<connection_id>`, subscribe to `email.sent`, `email.failed`, `email.bounced`, `email.complained` and `email.delivered`, and copy the `whsec_...` secret into `webhook_secret`.

### Unsent 2.0.0 compatibility

- If Unsent reports `delivery_uncertain: true` (on the webhook or status lookup), Bydel records the mail as **May have arrived** (`unknown`) instead of `failed`. A later `delivered` or `bounced` event still replaces it. Older Unsent servers without that field work as before.
- Keep Unsent's `IDEMPOTENCY_TTL_HOURS` at `24` (the default) or higher. Bydel cannot read this value from Unsent and assumes keys stay valid for 23 hours; a lower value can cause duplicates on retry.
- Before sending, Bydel checks the From name (truncated to 200 characters as Unsent 2.0.0 does), From address, Reply-To and header values (including RFC 2919 `List-Id`) against Unsent 2.0.0's stricter rules and stops immediately with a clear error instead of retrying every 5 minutes.
- If a sender address in Unsent only has `direct_only` providers, **Check sender** now fails unless the sender has a matching **route** (`provider_id`) set in Bydel.

## Resend

Sends through [Resend](https://resend.com) (`https://api.resend.com`).

### Settings

| Field | Secret | Notes |
| --- | --- | --- |
| `api_key` | Yes | Resend API key from **Settings → API Keys** with sending permission (and domain read permission for sender checks). |
| `webhook_secret` | Yes | Svix signing secret (`whsec_...`) from your Resend webhook endpoint. |

### Setup and webhooks

1. Verify your sending domain under **Domains** in Resend.
2. Create an API key and paste it into Bydel. Press **Test**, then check your senders.
3. In Resend under **Webhooks → Add Webhook**, enter `https://mail.example.com/api/webhooks/<connection_id>` and subscribe to `email.sent`, `email.delivered`, `email.delivery_delayed`, `email.bounced`, `email.complained` and `email.failed` (plus `email.opened` and `email.clicked` if desired).
4. Copy the `whsec_...` signing secret into `webhook_secret`. Bydel verifies Svix HMAC-SHA256 signatures with a 5-minute timestamp window.

## Postmark

Sends through [Postmark](https://postmarkapp.com) (`https://api.postmarkapp.com`).

### Settings

| Field | Secret | Notes |
| --- | --- | --- |
| `server_token` | Yes | Postmark Server API token (**Servers → Server → API Tokens**). |
| `message_stream` | No | Default message stream id (`outbound` by default; use a broadcast stream such as `broadcast` for newsletters). A sender's `route` overrides this per message. |
| `account_token` | Yes | Optional Postmark Account API token (**Account → API Tokens**), needed for **Check** on senders and domains. |
| `webhook_username` | Yes | Basic Auth username for webhooks. |
| `webhook_password` | Yes | Basic Auth password for webhooks. |

### Setup and webhooks

1. Verify your domain (DKIM) or Sender Signature in Postmark.
2. Copy the Server API token (and optionally the Account API token) into Bydel and pick your default `message_stream`.
3. Choose a random `webhook_username` and `webhook_password` and save them on the connection.
4. In Postmark under **Servers → Server → Message Streams → Stream → Webhooks → Add webhook**, enter:

```text
https://<webhook_username>:<webhook_password>@mail.example.com/api/webhooks/<connection_id>
```

5. Enable **Delivery**, **Bounce**, **Spam Complaint** and **Subscription Change** (and optionally **Open** and **Click**).

## Amazon SES

Sends through the Amazon SES v2 API using AWS Signature Version 4. Delivery events arrive through Amazon SNS.

### Settings

| Field | Secret | Notes |
| --- | --- | --- |
| `region` | No | AWS region where your identities are verified, for example `eu-west-1`. |
| `access_key_id` | No | IAM access key id. |
| `secret_access_key` | Yes | IAM secret access key. |
| `configuration_set` | No | Optional SES configuration set name. Required for delivery events and tags. |
| `sns_topic_arn` | No | Optional SNS topic ARN. Strongly recommended so only your own topic can post events to the webhook. |

### Setup and webhooks

1. In the SES console, verify your sending domain (or address) in your chosen region. New AWS accounts start in the SES **sandbox** and can only mail verified addresses; request production access before sending to real lists.
2. Create an IAM user with this policy and generate an access key:

```json
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Effect": "Allow",
      "Action": ["ses:SendEmail", "ses:GetAccount", "ses:GetEmailIdentity"],
      "Resource": "*"
    }
  ]
}
```

3. For delivery events, create a standard **SNS topic** in the same region.
4. In SES, create a **configuration set** with an SNS event destination pointing to that topic, and select Send, Delivery, Bounce, Complaint, Reject and Delivery delays. Save the configuration set name in `configuration_set`.
5. Add an **HTTPS subscription** on the SNS topic pointing to `https://mail.example.com/api/webhooks/<connection_id>`. Bydel verifies SNS's signature and automatically confirms the subscription.
6. Copy the topic's ARN into `sns_topic_arn` on the connection.

## SendGrid

Sends through SendGrid's v3 Mail Send API.

### Settings

| Field | Secret | Notes |
| --- | --- | --- |
| `api_key` | Yes | SendGrid API key with **Mail Send** (plus **Sender Verification → Read** and **Domain Authentication → Read** for sender checks). |
| `event_webhook_public_key` | No | Base64 ECDSA P-256 verification key from SendGrid's **Signed Event Webhook** settings. |

### Setup and webhooks

1. Authenticate your domain or verify a Sender Identity in SendGrid.
2. Create an API key with the permissions above and save it in Bydel.
3. In SendGrid, configure a **Signed Event Webhook** pointing to `https://mail.example.com/api/webhooks/<connection_id>`.
4. Enable processed, delivered, deferred, bounce, dropped, spam report, open, click and unsubscribe events.
5. Copy SendGrid's verification public key into `event_webhook_public_key`. Bydel verifies `X-Twilio-Email-Event-Webhook-Signature` with a 5-minute timestamp window.

## Mailgun

Sends through Mailgun's v3 messages API and polls the v3 events API for status.

### Settings

| Field | Secret | Notes |
| --- | --- | --- |
| `api_key` | Yes | Mailgun private API key. |
| `domain` | No | Sending domain or sandbox domain, for example `mg.example.com` (no `https://` or path). |
| `region` | No | `us` (`api.mailgun.net`) or `eu` (`api.eu.mailgun.net`), matching where the domain lives. |
| `webhook_signing_key` | Yes | Your account's **HTTP webhook signing key** from **Settings → API Security** (not the API key). |

### Setup and webhooks

1. Verify your domain and DNS records in Mailgun (a sandbox domain works for testing with authorized recipients only).
2. Enter `api_key`, `domain` and `region` in Bydel and press **Test**.
3. In Mailgun under **Sending → Webhooks**, set `https://mail.example.com/api/webhooks/<connection_id>` for delivered, permanent failure, temporary failure, complained, unsubscribed, opened and clicked.
4. Copy the HTTP webhook signing key into `webhook_signing_key`. Bydel verifies HMAC-SHA256 signatures with a 15-minute timestamp window.

## SMTP

Direct SMTP delivery over TCP/TLS. Intended as the no-domain path for small lists, personal projects, or trying Bydel with an existing mailbox such as Gmail or Google Workspace.

### Settings

| Field | Secret | Notes |
| --- | --- | --- |
| `host` | No | Public SMTP hostname, for example `smtp.gmail.com`. Private and loopback addresses are rejected unless allowed on Node via `BYDEL_ALLOW_PRIVATE_HOSTS`. |
| `port` | No | `587` (STARTTLS) or `465` (implicit TLS). Port `25` is blocked. |
| `tls_mode` | No | `starttls` for port 587, `implicit` for port 465. |
| `username` | No | SMTP login username (usually your full email address). |
| `password` | Yes | SMTP password or App Password. |

### Limitations to keep in mind

- **No webhooks.** SMTP cannot receive asynchronous bounce or complaint notifications. Bydel only learns about hard bounces if the SMTP server rejects `RCPT TO` with a `5xx` error at send time. For growing lists, use a dedicated provider with webhooks so bad addresses are suppressed automatically.
- **Provider limits.** Personal Gmail allows roughly 500 recipients per day; Google Workspace allows roughly 2,000.
- **Sender check.** `checkSender` can only verify SMTP login, not whether a specific From address is authorized.
- **Gmail setup.** Turn on 2-Step Verification on your Google Account, create an **App Password**, and use `smtp.gmail.com`, port `587` (`starttls`), your full email address and the 16-character App Password.

## How webhooks protect your list

When a webhook arrives at `POST /api/webhooks/<connection_id>`:

1. Bydel verifies the provider's signature first. Invalid or missing signatures are rejected with `401`.
2. Duplicate webhook deliveries are ignored safely.
3. Delivery states are recorded on the matching message in the [Email dashboard](14-email-dashboard.md).
4. Hard bounces and spam complaints automatically add the address to the instance-wide [suppression list](14-email-dashboard.md#suppressions).
