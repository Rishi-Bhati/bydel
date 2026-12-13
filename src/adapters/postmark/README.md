# Postmark adapter

Delivers email through [Postmark](https://postmarkapp.com) using the REST API (`https://api.postmarkapp.com`).

## Settings

| Key | Secret | Required | Description |
|---|---|---|---|
| `server_token` | yes | yes | Postmark Server API token (`Server → API Tokens`). |
| `message_stream` | no | no | Default Message Stream ID (`outbound` by default; use a broadcast stream such as `broadcast` for marketing). Overridden per message by `OutgoingMessage.route`. |
| `account_token` | yes | no | Postmark Account API token (`Account → API Tokens`). Used by `checkSender` to verify Sender Signatures and Domains. |
| `webhook_username` | yes | no | Basic Auth username configured on your Postmark webhook URL. |
| `webhook_password` | yes | no | Basic Auth password configured on your Postmark webhook URL. |

## Capabilities

Checked against the Postmark public API docs (`https://postmarkapp.com/developer`):

- `replyTo`: `true` (`ReplyTo`)
- `customHeaders`: `true` (`Headers` array `[{ Name, Value }]`)
- `idempotency`: `false` (Postmark has no idempotency key; Bydel applies its own guard)
- `statusLookup`: `true` (`GET /messages/outbound/{messageid}/details`)
- `webhooks`: `true` (HTTP Basic Auth verified in constant time)
- `bounces`: `true` (`Delivery`, `Bounce`, `SpamComplaint`, `SubscriptionChange`, `Open`, `Click`)
- `priority`: `false`
- `queueDepth`: `false`
- `batchSize`: `500` (`POST /email/batch` accepts up to 500 messages, 50 MB total payload)
- `maxMessageBytes`: `10485760` (10 MB total message size including attachments; 5 MB each for text/HTML bodies)

## Credentials and sender setup

1. Copy your Server API token from **Servers → <Server> → API Tokens**.
2. Set **Default message stream** to `outbound` for transactional mail or a broadcast stream ID (e.g. `broadcast`) for marketing. A sender's `route` overrides this per message.
3. For `checkSender`, copy your Account API token from **Account → API Tokens** (Postmark's `/domains` and `/senders` endpoints require `X-Postmark-Account-Token`) and verify either the sending domain (DKIM) or individual Sender Signature.

## Webhook setup

1. Generate a random username and password and save them as `webhook_username` and `webhook_password` on the connection.
2. In Postmark under **Servers → <Server> → Message Streams → <Stream> → Webhooks → Add webhook**, enter:
   `https://<username>:<password>@<your-bydel-host>/api/webhooks/<connection_id>`
3. Enable **Delivery**, **Bounce**, **Spam Complaint**, and **Subscription Change** (plus **Open** and **Click** if desired).
