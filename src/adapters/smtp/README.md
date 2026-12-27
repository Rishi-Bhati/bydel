# SMTP Adapter

Direct SMTP delivery over Cloudflare Workers TCP sockets (`cloudflare:sockets`).
Intended as the **no-domain path** (design section 18) for small lists, personal projects, or trying Bydel out with an existing mailbox such as Gmail or Google Workspace.

## Settings

| Key | Type | Required | Description |
|---|---|---|---|
| `host` | text | yes | Public SMTP hostname (e.g. `smtp.gmail.com`). Private, loopback, and metadata addresses are rejected. |
| `port` | number | yes | `587` (STARTTLS) or `465` (implicit TLS). Port `25` is blocked on Cloudflare Workers and refused during validation. |
| `tls_mode` | select | yes | `starttls` for port 587, `implicit` for port 465. |
| `username` | text | yes | SMTP login username (usually your full email address). |
| `password` | password (secret) | yes | SMTP password or App Password. Never logged or returned. |

## Capabilities

| Capability | Value | Notes |
|---|---|---|
| `replyTo` | `true` | Emits RFC 5322 `Reply-To` header. |
| `customHeaders` | `true` | Emits allowlisted `List-Unsubscribe`, `List-Unsubscribe-Post`, and `List-Id` headers. |
| `idempotency` | `false` | SMTP has no server-side idempotency; Bydel's own guard applies (design 7.6). |
| `statusLookup` | `false` | No post-handoff status polling. |
| `webhooks` | `false` | No inbound webhooks. |
| `bounces` | `false` | No async bounce/complaint feeds. Suppression only learns from hard send-time `5xx` `RCPT TO` rejections. |
| `priority` | `false` | Handled by Bydel's own queue ordering. |
| `queueDepth` | `false` | Paced by Bydel's per-minute and daily caps. |
| `batchSize` | `20` | Reuses a single TLS+AUTH connection with `RSET` between messages within `sendBatch`. |
| `maxMessageBytes` | `26214400` (25 MB) | Matches Gmail / Google Workspace and common SMTP relay limits. |

## Getting credentials

### Gmail / Google Workspace
1. Turn on 2-Step Verification on your Google Account.
2. Create an **App Password** at your Google Account security settings (under App passwords).
3. Configure Bydel with:
   - Host: `smtp.gmail.com`
   - Port: `587` with `tls_mode: starttls` (or `465` with `tls_mode: implicit`)
   - Username: your full Gmail or Google Workspace address
   - Password: the 16-character App Password

### Sending limits to keep in mind
- Personal Gmail accounts allow roughly **500 recipients/day**; Google Workspace allows roughly **2,000 recipients/day**.
- SMTP has no async bounce or complaint webhooks. Lists can degrade over time without bounce feedback; for serious or growing lists, use a dedicated provider or Unsent.
- `checkSender` can only test SMTP login because SMTP does not verify whether a specific `From` address is authorized without sending a message.

## What an answer means for a newsletter

| What happened | Code | What Bydel does |
|---|---|---|
| `4xx` to `RCPT TO` | `recipient_busy` | Tries this person again about every half hour, on their own |
| `4xx` at any other step | `rate_limited` | Nothing was taken: the person waits |
| `535` (or `530`, `534` at login) | `bad_credentials` | Everybody waits until the login is right |
| `5xx` to `RCPT TO` | `recipient_rejected` | This person counts as `failed` at once |
| Another `5xx` to this person's mail | `rejected` | This person counts as `failed` at once |
| No connection, a `5xx` before the first mail or to `RSET`, no `STARTTLS` | `not_connected` | Nothing was taken: everybody waits |
| The connection breaks, or an answer cannot be read, during a mail | `unreachable`, `timeout`, `protocol_error` | Not repeated, because the server may have the mail: this person counts as `failed`. The others in the connection wait |

## Protocol & MIME details
- Connects over `cloudflare:sockets` (`secureTransport: "starttls"` + `startTls()` on 587, or `"on"` on 465).
- Supports `EHLO` (with `HELO` fallback), multi-line replies, `STARTTLS` followed by a second `EHLO` (RFC 3207), `AUTH PLAIN` and `AUTH LOGIN`, `MAIL FROM`, `RCPT TO`, `DATA` with RFC 5321 dot-stuffing, `RSET`, and `QUIT`.
- Builds UTF-8 `multipart/alternative` (text + HTML) MIME messages with quoted-printable bodies (lines <= 76 chars, well under SMTP's 998-char limit), RFC 2047 encoded-word headers for non-ASCII subjects and display names, `Date`, `Message-ID` on the `From` domain, `Reply-To`, and allowlisted list headers.
- Blind-copy invariant: each message carries only the single recipient in `To` and never emits a `Bcc` header.
