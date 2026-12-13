# Mailgun adapter

Sends through Mailgun's v3 messages API, polls the events API for status, and receives
signed webhooks for delivery events. There is no service-side idempotency.

## Settings

| Field | Secret | What it is |
|---|---|---|
| `api_key` | yes | A Mailgun private API key. Requests authenticate as user `api`. |
| `domain` | no | The sending domain or sandbox domain, like `mg.example.com` (no scheme or path). |
| `region` | no | `us` (`api.mailgun.net`) or `eu` (`api.eu.mailgun.net`). The domain must live in that region. |
| `webhook_signing_key` | yes | The account's HTTP webhook signing key from **Settings → API Security**, not the API key. Needed only for webhooks. |

## Capabilities

| Capability | Value | Why |
|---|---|---|
| Reply-To | yes | Sent as the `h:Reply-To` header. |
| Custom headers | yes | Every header goes as `h:<name>`. |
| Idempotency | no | The messages API has no idempotency key. Bydel's own guard (7.6) applies. |
| Status lookup | yes | `GET /v3/{domain}/events?message-id=...`; the adapter keeps the newest delivery state per message. |
| Webhooks | yes | Signed event webhooks. |
| Bounces and complaints | yes | `failed` with `severity: permanent` is a hard bounce, `temporary` is a soft bounce/deferral, plus `complained`. |
| Priority | no | Mailgun has no send-priority field; priority is dropped. |
| Queue depth | no | `sending_queues` reports sizes but this adapter does not pace on it. |
| Batch size | 1 | One message per request; recipient variables are not used by Bydel's pipeline. |
| Max message size | 25 MB | Mailgun's send limit. |

## How to get credentials

1. In Mailgun, go to **Settings → API Keys** and copy a private API key (or create one).
2. Note the region the sending domain was created in: **US** or **EU**.
3. Copy the domain from **Sending → Domains**. A sandbox domain works for testing but
   only sends to authorised recipients.
4. For webhooks, copy the **HTTP webhook signing key** from **Settings → API Security**.

The "Test" button calls `GET /v4/domains/{domain}`, which checks both the key and the
domain. The sender check requires the domain to be `active` and, for a custom domain,
all `sending_dns_records` to be `valid`; the from address must be on that exact domain.
A sandbox domain skips the DNS check.

## Webhook setup

1. In Mailgun, open **Sending → Webhooks** and set the Bydel URL for delivered,
   permanent failure, temporary failure, complained, unsubscribed, opened and clicked.
2. Paste the HTTP webhook signing key into the connection's `webhook_signing_key`.
3. Bydel reads `signature.timestamp`, `signature.token` and `signature.signature` from
   the JSON body, computes `HMAC-SHA256(timestamp + token)` with the signing key, and
   compares the hex value in constant time. Timestamps more than 15 minutes from now
   are rejected; a bad or missing signature throws `WebhookSignatureError`.

`unsubscribed` has no matching `DeliveryEventType`; it is reported as `complained` with
`detail: "unsubscribed"` so Bydel suppresses the address without counting a spam complaint.

## Tests

`test/adapters/mailgun.test.ts` uses an injected fake fetch, inspects the multipart body,
and signs webhook payloads with `crypto.subtle` in the tests. The live test is opt-in via
`BYDEL_LIVE_MAILGUN_API_KEY` and `BYDEL_LIVE_MAILGUN_DOMAIN` (and optionally
`BYDEL_LIVE_MAILGUN_REGION`) and is skipped by default.

## Docs checked

- <https://documentation.mailgun.com/docs/mailgun/api-reference/send/mailgun/messages/post-v3--domain-name--messages>
- <https://documentation.mailgun.com/docs/mailgun/user-manual/sending-messages/send-http> (25 MB limit, regions)
- <https://documentation.mailgun.com/docs/mailgun/api-reference/send/mailgun/events/get-v3-domain_name-events>
- <https://documentation.mailgun.com/docs/mailgun/user-manual/events/event-types>
- <https://documentation.mailgun.com/docs/mailgun/api-reference/send/mailgun/domains/get-v4-domains--name->
- <https://documentation.mailgun.com/docs/mailgun/user-manual/webhooks/securing-webhooks>
- <https://documentation.mailgun.com/docs/mailgun/user-manual/webhooks/webhook-payloads>
- <https://documentation.mailgun.com/docs/mailgun/api-reference/api-overview> (US/EU base URLs)
