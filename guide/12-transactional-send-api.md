# Transactional send API

The transactional send API lets your own backend send one-recipient emails — receipts, password resets, login alerts or notifications — through Bydel using a project-scoped API key. Messages go out immediately using a template you manage in Bydel, and every send shows up in the email dashboard.

## Before you start

You need four things inside your project:

1. A verified **sender** (see [Email configuration](09-email-configuration.md#senders)).
2. A **transactional** category (type `transactional`, switched on).
3. A **template** for that category, written in Markdown with any `{{vars.*}}` placeholders you need.
4. A **send API key** that allows that category.

## Layouts for transactional mail

The built-in `default` layout includes **Manage preferences** and **Unsubscribe** links for newsletter subscribers. Transactional messages go to a single recipient who may not be a subscriber, so those links are blank and out of place.

Create a clean layout under **Layouts** without `{{manage_url}}` or `{{unsubscribe_url}}`:

```html
<!doctype html>
<html lang="en">
  <head><meta charset="utf-8"><title>{{subject}}</title></head>
  <body style="font-family: sans-serif; max-width: 600px; margin: 0 auto;">
    {{test_banner}}
    <h1 style="color: {{brand.accent}};">{{brand.wordmark}}</h1>
    {{content}}
    <hr>
    <p style="font-size: 12px; color: #666;">{{footer_address}}</p>
  </body>
</html>
```

Assign this layout to your transactional categories.

## Create a send API key

In the admin UI, open your project and go to **Integrate → API keys**. Give the key a label (for example `billing-backend`), tick **Send**, choose the **transactional categories** this key is allowed to send, and click **Create key**. Leave **Subscribers** off unless the same server also [manages subscribers](08-subscribers-and-signup.md#add-a-checkbox-to-your-own-sign-up-form).

Bydel generates a key starting with `bydel_sk_` and shows it **once**. Copy it to your server's secret store immediately. Bydel stores only a SHA-256 hash of the key and cannot show the full value again.

You can also manage send API keys through the Admin API (requires `admin` scope for writes):

| Request | Purpose |
| --- | --- |
| `GET /api/admin/projects/{project}/send-keys` | List keys (prefix, label, permissions, categories, last used, active/revoked). |
| `POST /api/admin/projects/{project}/send-keys` | Create a key. Body: `{"label":"...","permissions":["send"],"categories":["receipt"]}`. `permissions` can hold `send` and `subscribers`; without it the key can only send. |
| `GET /api/admin/projects/{project}/send-keys/{id}` | Inspect one key. |
| `PATCH /api/admin/projects/{project}/send-keys/{id}` | Change `label`, `permissions` or `categories`. |
| `POST /api/admin/projects/{project}/send-keys/{id}/revoke` | Revoke a key immediately without deleting its record. |
| `DELETE /api/admin/projects/{project}/send-keys/{id}` | Delete a key record. |

A key with the `send` permission must list at least one `transactional` category (up to 100). A key without it lists none. Bydel refuses `topic`, `important` and `system` categories when creating or updating a key.

## Send a message

Send a `POST` request to `{p}/v1/send` with your key in `Authorization: Bearer <key>` (or `X-Api-Key: <key>`):

```bash
curl -X POST https://mail.example.com/p/app/v1/send \
  -H 'authorization: Bearer bydel_sk_replace_with_your_key' \
  -H 'content-type: application/json' \
  -d '{
    "to": "buyer@example.com",
    "category": "receipt",
    "idempotency_key": "order-1042",
    "vars": {
      "order_id": "1042",
      "amount": "$19.00",
      "customer": {
        "name": "Sam"
      }
    }
  }'
```

### Request fields

| Field | Required | Meaning |
| --- | --- | --- |
| `to` | yes | A single email address. Arrays and comma-separated lists are rejected. |
| `category` | yes | The id of an enabled `transactional` category allowed by this key. |
| `vars` | no | JSON object of template variables. Values may be strings, numbers, booleans, null or nested objects (up to 3 levels deep, 50 values total, 4,000 characters per value). Reference them in the template as `{{vars.order_id}}` or `{{vars.customer.name}}`. |
| `idempotency_key` | no | Printable ASCII string (1 to 128 characters). Prevents duplicate sends when your server retries a timed-out request. |

### Success response

```json
{
  "ok": true,
  "message_id": "msg_01...",
  "status": "handed",
  "idempotent": false
}
```

If you repeat the same `idempotency_key` for the same project and category, Bydel returns the earlier result with `"idempotent": true` instead of sending a second email.

## Rules enforced by the send API

- **Single recipient only.** Every call sends to exactly one `to` address.
- **Transactional categories only.** Passing a `topic`, `important` or `system` category returns `403 category_not_transactional`.
- **Per-key category allowlist.** Passing a category not listed on the key returns `403 category_not_allowed`.
- **Suppression still applies.** Hard-bounced and complained addresses are never mailed (`422 suppressed`).
- **Immediate reserve.** Transactional mail uses the immediate-send path and can still go out after campaigns have used the rest of the day's cap, up to the instance's daily cap. It is not delayed by a project's send window.
- **Auth failure rate limit.** More than 30 failed key checks from one IP within 10 minutes returns `429 rate_limited`.

## Error responses

| Status | Error code | Meaning |
| --- | --- | --- |
| `400` | `invalid_body`, `invalid_category`, `invalid_email`, `transactional_single_recipient_only`, `invalid_vars`, `invalid_idempotency_key`, `template_not_configured` | Fix the request or create the category's template. |
| `401` | `unauthorized`, `invalid_api_key`, `api_key_revoked` | Missing, wrong or revoked key. |
| `403` | `category_not_transactional`, `category_disabled`, `category_not_allowed` | Category type, state or key permission does not allow sending. |
| `404` | `category_not_found`, `unknown_project` | Unknown category or project. |
| `409` | `in_flight`, `unknown_not_resent` | A request with this `idempotency_key` is still running or ended in an unknown state. |
| `422` | `suppressed`, `sender_missing`, `sender_not_checked`, `sender_rejected`, `message_too_large` | Recipient is suppressed, sender needs checking, or message exceeds the adapter's size limit. |
| `429` | `daily_limit_reached`, `rate_limited` | Daily send cap hit or too many failed auth attempts. |
| `502` | `send_failed` | The delivery provider rejected or could not be reached. |

## Rotating keys safely

1. Create a new send API key with the same categories.
2. Deploy the new key to your backend and verify sends succeed.
3. Revoke the old key under **Integrate → API keys**.
