# Unsent adapter

Delivers email through Unsent — a self-hosted email queue and failover Worker on Cloudflare — using the Unsent HTTP API (or a Cloudflare Workers service binding) with zero external dependencies.

## Settings

| Key | Secret | Required | Description |
|---|---|---|---|
| `binding_name` | no | conditional | Cloudflare Workers service binding name (e.g. `UNSENT`) when Unsent runs on the same account. Required if `base_url` is omitted. |
| `base_url` | no | conditional | HTTPS base URL of your Unsent Worker (e.g. `https://mail.example.com`). Required if `binding_name` is omitted; also used by `unsentMessageUrl()` for the Email dashboard's "Open in Unsent" link. |
| `allow_http_dev` | no | no | Allow `http://` and loopback hosts (`localhost`, `127.0.0.1`, `[::1]`) for local development. Default `false`; keep off in production. |
| `queue_high_water` | no | no | Non-negative integer. Campaign batches wait while `queueDepth()` exceeds this count (default `500`). |
| `api_key` | yes | yes | Unsent API key (`unk_...` managed key recommended, or root `API_KEY`). |
| `api_secret` | yes | no | Unsent API secret (`uns_...` or root `API_SECRET`) used for HMAC-SHA256 signing of `POST /api/send` (`X-Timestamp`, `X-Nonce`, `X-Signature`). Required unless Unsent runs in `api-key-only` mode. |
| `webhook_secret` | yes | no | Signing secret (`whsec_...`) from your Unsent webhook endpoint (U4). Required to verify inbound status, bounce, and complaint webhooks. |

## Capabilities

Against an Unsent server implementing contract v1.1 (U1–U6):

- `replyTo`: `true` (`reply_to`, U1)
- `customHeaders`: `true` (allowlisted `List-Unsubscribe`, `List-Unsubscribe-Post`, `List-Id`, U1)
- `idempotency`: `true` (`idempotency_key` in the signed JSON body). Bydel repeats a newsletter mail for up to 23 hours, so keep Unsent's `IDEMPOTENCY_TTL_HOURS` at 24 (the default) or more
- `statusLookup`: `true` (`GET /api/emails/{id}`, including provider events from U4)
- `webhooks`: `true` (U4 HMAC-SHA256 verification via `Unsent-Webhook-Id`, `Unsent-Webhook-Timestamp`, `Unsent-Signature` with 5-minute tolerance and secret-rotation support)
- `bounces`: `true` (`email.bounced` with `hard`/`soft` kind, `email.complained`, `email.delivered`, `email.sent`, `email.failed`, U4)
- `priority`: `true` (`high`, `normal`, `bulk`, U3)
- `queueDepth`: `true` (`GET /api/status` → `queued`)
- `batchSize`: `1` (no batch API)
- `maxMessageBytes`: `3145728` (3 MiB JSON request limit)

## Older Unsent servers and rule 11.4.2

Older Unsent deployments (before U1–U6) do not support `reply_to`, allowlisted `headers`, `GET /api/senders`, `priority`, `metadata`, or U4 webhooks.

- `testConnection(conn)` and the exported `detectUnsentFeatures(conn)` probe `/api/health`, `/api/senders` (U2/U6), and `/api/status` (U3) and return the server's detected `features` (`u1`–`u6`) and effective `capabilities`.
- **Delivery core (H3) requirement**: store and enforce the effective capabilities returned by `detectUnsentFeatures(conn)` (or `testConnection(conn).details.capabilities`) for each Unsent connection instead of assuming the static `unsentAdapter.capabilities`.
- When `customHeaders` is `false` (server lacks U1), H3 **must refuse `topic` and `important` categories** on that connection per **rule 11.4.2**, because those categories require `List-Unsubscribe` and `List-Unsubscribe-Post` headers. `system` and `transactional` categories remain allowed.
- When `replyTo` is `false`, senders on that connection cannot set `reply_to`.
- When U2 (`GET /api/senders`) is missing, `checkSender()` returns `code: "sender_check_unsupported"` with `details.requiresTestSend: true`, instructing the operator to verify the sender with a test send.

## Credentials and sender setup

1. In the Unsent dashboard, create a dedicated **managed API key** (U6) for this Bydel instance and restrict `allowed_from` to the sender addresses Bydel will use.
2. Copy the generated key (`unk_...`) and secret (`uns_...`) into Bydel's **API key** and **API secret** fields.
3. If Bydel and Unsent run on the same Cloudflare account, attach a service binding (e.g. `UNSENT`) in `wrangler.jsonc` and enter its name in **Service binding name**; otherwise enter Unsent's HTTPS **Base URL**.
4. Configure your sending providers in Unsent. `checkSender` queries `GET /api/senders` and confirms the address is active and allowed for your key. If all providers for an address are `direct_only`, set the provider's ID as the sender's **route** in Bydel.

## Webhook setup (U4)

1. Copy the Bydel connection webhook URL (`/api/webhooks/{connection_id}`).
2. In the Unsent dashboard under **Webhooks → Add Webhook**, paste the URL, scope it to this Bydel instance's `api_key_id`, and subscribe to:
   - `email.sent`
   - `email.failed`
   - `email.bounced`
   - `email.complained`
   - `email.delivered`
3. Copy the `whsec_...` signing secret into the connection's **Webhook signing secret** setting.
4. For bounce and complaint forwarding, also configure each upstream provider's inbound webhook secret in Unsent so provider events reach `/api/provider-events/{provider_id}`.
