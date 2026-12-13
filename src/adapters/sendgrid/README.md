# SendGrid adapter

Sends through SendGrid's v3 Mail Send API and receives delivery events through the
signed Event Webhook. There is no status polling and no service-side idempotency.

## Settings

| Field | Secret | What it is |
|---|---|---|
| `api_key` | yes | A SendGrid API key with **Mail Send**. Sender checks also need Sender Verification read and Domain Authentication read. |
| `event_webhook_public_key` | no | The base64 ECDSA P-256 public key from the Event Webhook's **Signed Event Webhook** setting. Needed only for delivery events. |

## Capabilities

| Capability | Value | Why |
|---|---|---|
| Reply-To | yes | `reply_to` on the Mail Send request. |
| Custom headers | yes | The `headers` object; List-Unsubscribe and friends pass through. |
| Idempotency | no | SendGrid has no idempotency key on Mail Send. Bydel's own guard (7.6) applies. |
| Status lookup | no | The Email Activity Feed API needs the paid Extended Email Activity History add-on and the `email_activity.read` scope, so it is not available on a normal plan. |
| Webhooks | yes | Event Webhook. |
| Bounces and complaints | yes | `bounce` (hard) / `bounce` with `type: "blocked"` (soft), `spamreport`, `dropped`, `deferred`. |
| Priority | no | Mail Send has no priority field; priority is dropped. |
| Queue depth | no | No queue-depth endpoint. |
| Batch size | 1 | A batch endpoint exists for Marketing Campaigns, not a general transactional batch; this adapter sends one message per call. |
| Max message size | 30 MB | Mail Send's total message limit, including attachments. |

## How to get credentials

1. In SendGrid, go to **Settings → API Keys → Create API Key**.
2. Give it at least **Mail Send**; add **Sender Verification → Read** and **Domain Authentication → Read** so the from-address check can run.
3. Paste the key into Bydel. The key is a secret and is never logged.

The "Test" button calls `GET /v3/scopes`, which is a cheap authenticated request.
The sender check accepts either a verified Sender Identity (`GET /v3/verified_senders`)
or the from address's domain on an authenticated domain (`GET /v3/whitelabel/domains`).

## Webhook setup

1. Enable a **Signed Event Webhook** for the URL Bydel shows on the connection screen.
2. Select the delivery and engagement events: processed, delivered, deferred, bounce,
   dropped, spam report, open, click and unsubscribe.
3. Copy the **verification key** SendGrid displays into `event_webhook_public_key`.
4. Bydel verifies `X-Twilio-Email-Event-Webhook-Signature` (base64 DER ECDSA P-256,
   over `X-Twilio-Email-Event-Webhook-Timestamp` + the raw body) with `crypto.subtle`,
   converting the DER signature to raw `r || s`. Requests older than five minutes are
   rejected, and a bad or missing signature throws `WebhookSignatureError`.

The webhook's `sg_message_id` is the `X-Message-Id` returned by send plus a processing
suffix. The adapter stores and reports the part before the first dot, so events match the
message Bydel recorded as `handed`.

`unsubscribe` and `group_unsubscribe` have no matching `DeliveryEventType`; they are
reported as `complained` with `detail: "unsubscribed"` so Bydel suppresses the address
without counting it as a spam complaint.

## Tests

`test/adapters/sendgrid.test.ts` uses an injected fake fetch and generates an ECDSA P-256
key pair with `crypto.subtle` in the webhook tests. The live test is opt-in via
`BYDEL_LIVE_SENDGRID_API_KEY` and `BYDEL_LIVE_SENDGRID_SENDER` and is skipped by default.

## Docs checked

- <https://www.twilio.com/docs/sendgrid/api-reference/mail-send/mail-send>
- <https://www.twilio.com/docs/sendgrid/api-reference/mail-send> (30 MB limit)
- <https://www.twilio.com/docs/sendgrid/for-developers/tracking-events/getting-started-event-webhook-security-features>
- <https://www.twilio.com/docs/sendgrid/for-developers/tracking-events/event>
- <https://www.twilio.com/docs/sendgrid/api-reference/api-key-permissions/retrieve-a-list-of-scopes-for-which-this-user-has-access>
- <https://www.twilio.com/docs/sendgrid/api-reference/sender-verification/get-all-verified-senders>
- <https://www.twilio.com/docs/sendgrid/api-reference/domain-authentication/list-all-authenticated-domains>
- <https://www.twilio.com/docs/sendgrid/for-developers/sending-email/getting-started-email-activity-api> (paid add-on, why status is off)
