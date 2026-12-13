# Resend adapter

Delivers email through [Resend](https://resend.com) using the REST API (`https://api.resend.com`).

## Settings

| Key | Secret | Required | Description |
|---|---|---|---|
| `api_key` | yes | yes | Resend API key (`Settings → API Keys`). |
| `webhook_secret` | yes | no | Svix signing secret (`whsec_...`) from your Resend webhook endpoint. Required to verify delivery webhooks. |

## Capabilities

Checked against the Resend public API docs (`https://resend.com/docs`):

- `replyTo`: `true` (`reply_to`)
- `customHeaders`: `true` (`headers`, including `List-Unsubscribe`, `List-Unsubscribe-Post`, `List-Id`)
- `idempotency`: `true` (`Idempotency-Key` header, up to 256 chars, retained 24h on both `/emails` and `/emails/batch`)
- `statusLookup`: `true` (`GET /emails/{id}`, maps `last_event`)
- `webhooks`: `true` (Svix HMAC-SHA256 signature verification with 5-minute timestamp tolerance)
- `bounces`: `true` (`email.bounced`, `email.complained`, `email.delivery_delayed`, `email.failed`)
- `priority`: `false`
- `queueDepth`: `false`
- `batchSize`: `100` (`POST /emails/batch` accepts up to 100 emails)
- `maxMessageBytes`: `41943040` (40 MiB total message size after Base64 encoding)

## Credentials and sender setup

1. Create an API key in Resend under **Settings → API Keys** with sending permission (and domain read permission if using `checkSender` / `testConnection`).
2. Add and verify your sending domain under **Domains** in Resend. `checkSender` checks that the sender's domain has `status: "verified"` in `GET /domains`.

## Webhook setup

1. Copy the Bydel connection webhook URL (`/api/webhooks/{connection_id}`).
2. In Resend under **Webhooks → Add Webhook**, paste the URL and subscribe to:
   - `email.sent`
   - `email.delivered`
   - `email.delivery_delayed`
   - `email.bounced`
   - `email.complained`
   - `email.failed`
   - `email.opened` / `email.clicked` (optional)
3. Copy the `whsec_...` signing secret into the connection's **Webhook signing secret** setting.
