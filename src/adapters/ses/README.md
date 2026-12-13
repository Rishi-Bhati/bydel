# Amazon SES adapter

Sends through the Amazon SES v2 API (`POST /v2/email/outbound-emails`), signed with a small SigV4 signer
(`sigv4.ts`, Web Crypto only). Delivery events come back through Amazon SNS.

| File | What it does |
|---|---|
| `index.ts` | The adapter: settings, `validate`, `testConnection`, `checkSender`, `send`, `parseWebhook`. |
| `map.ts` | `OutgoingMessage` to the SES request; SES failures to `SendResult`. |
| `sigv4.ts` | AWS Signature Version 4. |
| `webhook.ts` | SNS signature check (SHA1withRSA and SHA256withRSA), a minimal X.509 reader, SES event mapping. |

## Settings

| Field | Where | Notes |
|---|---|---|
| `region` | setting | The region where your identities are verified, for example `eu-west-1`. |
| `access_key_id` | setting | An IAM user's access key id. |
| `secret_access_key` | **secret** | Masked after saving. |
| `configuration_set` | setting, optional | Attached to every send. Needed for delivery events and for tags to appear in them. |
| `sns_topic_arn` | setting, optional | When set, SNS messages from any other topic are rejected. Recommended: a valid SNS signature only proves the message came from *some* SNS topic, and anyone can create one. |

## Capabilities

| | |
|---|---|
| Reply-to | yes (`ReplyToAddresses`) |
| Custom headers | yes: `Content.Simple.Headers`, up to 15 headers, ASCII values under 996 characters. A header SES would refuse fails the send with `invalid_header` instead of being dropped. |
| Idempotency | no (Bydel's own guard applies, design 7.6) |
| Status lookup | no (events only) |
| Webhooks, bounces, complaints | yes, through SNS |
| Batch | no (`batchSize` 1) |
| Priority, queue depth, `route` | no (dropped) |
| Max message size | 40 MB after base64 (SES v2 API); Bydel sends no attachments |

Tags (`project`, `category`, `campaign`, ...) go out as `EmailTags`. SES allows only letters, digits, `_` and `-`
(256 characters), so any other character becomes `_`.

Subject, HTML and text are sent with `Charset: UTF-8`. A non-ASCII display name in `from` or `reply_to` is encoded
as an RFC 2047 word.

## Getting credentials

1. In the SES console, **verify an identity** in your region: a domain (recommended) or one address.
2. New accounts start in the **sandbox**: they can only send to verified addresses. Request production access
   before real sends. The connection test says which mode the account is in.
3. In IAM, create a user (or role) with this policy and make an access key:

   ```json
   {
     "Version": "2012-10-17",
     "Statement": [
       { "Effect": "Allow", "Action": ["ses:SendEmail", "ses:GetAccount", "ses:GetEmailIdentity"], "Resource": "*" }
     ]
   }
   ```

   `ses:GetAccount` powers the **Test** button and `ses:GetEmailIdentity` the sender check. A send-only key
   still sends but fails those two checks with `access_denied`.

## Webhook setup (delivery events)

1. Create an **SNS topic** (standard) in the same region.
2. In SES, create a **configuration set** and add an **event destination** of type Amazon SNS that publishes to
   that topic. Choose the events you want: Send, Delivery, Bounce, Complaint, Reject, Delivery delays (open and
   click are mapped too, if you enable them). Put the configuration set's name in the connection's settings.
3. Add an **HTTPS subscription** to the topic with the connection's webhook URL from the admin
   (`/api/webhooks/{connection_id}`).
4. SNS then posts a `SubscriptionConfirmation`. The adapter verifies its signature and returns one event whose
   `detail` is `sns_subscription_confirmation <SubscribeURL>` (the URL is checked to be an SNS host). The
   delivery core must visit that URL; `confirmSnsSubscription(conn, url)` in `webhook.ts` does it. You can also
   confirm by hand in the SNS console.
5. Set `sns_topic_arn` so other topics cannot post to the URL.

How the signature is checked: the message type decides which fields form the string to sign
(`Key\nValue\n` in byte order); `SignatureVersion` 1 is SHA1withRSA and 2 is SHA256withRSA. The signing
certificate is downloaded only over HTTPS from `sns.<region>.amazonaws.com` (or `.amazonaws.com.cn`) and must
be a `.pem` file, with no redirects, no port and no credentials in the URL. The adapter reads the public key out of the X.509 PEM
with a small ASN.1 walk, checks the certificate's validity dates, and keeps the key in memory for six hours.
It does **not** check the certificate chain against a CA bundle; the host restriction plus `sns_topic_arn` carry
that trust.

### Event mapping

| SES event | `DeliveryEvent` |
|---|---|
| Send | `sent` |
| Delivery | `delivered` |
| Bounce, `Permanent` (including `Suppressed`) | `bounced`, `bounce_kind: "hard"` |
| Bounce, `Transient` or `Undetermined` | `bounced`, `bounce_kind: "soft"` |
| Complaint | `complained` |
| Reject | `failed` |
| DeliveryDelay | `deferred` |
| Open, Click | `opened`, `clicked` |
| Rendering Failure | `failed` |

One event is made per recipient. `event_id` is the SNS `MessageId` plus the address, so SNS redelivery is
de-duplicated. SES's account-level suppression list does not fail the API call: the send is accepted and a
`Permanent/Suppressed` bounce arrives later.

## Errors

| SES | Result |
|---|---|
| 429, `TooManyRequestsException`, `ThrottlingException` | `rate_limited`, retryable |
| `LimitExceededException` (daily quota) | `quota_exceeded`, retryable |
| 5xx, network error | `service_error` / `unreachable`, retryable |
| `MessageRejected` "not verified", `MailFromDomainNotVerifiedException` | `sender_not_verified` |
| `MessageRejected` or `BadRequestException` for an illegal address | `rejected` with `permanent_recipient_failure` |
| Other `MessageRejected` | `rejected` |
| `AccountSuspendedException`, `SendingPausedException` | `account_suspended`, `sending_paused` |
| `NotFoundException` (for example a missing configuration set) | `not_found` |
| 403 bad key or signature | `bad_credentials`; `AccessDeniedException` is `access_denied` |

## Docs checked (2026-12-14)

- https://docs.aws.amazon.com/ses/latest/APIReference-V2/API_SendEmail.html
- https://docs.aws.amazon.com/ses/latest/APIReference-V2/API_Message.html, `API_MessageHeader.html`, `API_MessageTag.html`
- https://docs.aws.amazon.com/ses/latest/APIReference-V2/API_GetEmailIdentity.html, `API_GetAccount.html`
- https://docs.aws.amazon.com/ses/latest/dg/quotas.html
- https://docs.aws.amazon.com/ses/latest/dg/event-publishing-retrieving-sns-contents.html
- https://docs.aws.amazon.com/sns/latest/dg/sns-verify-signature-of-message.html and `...-verify-message-signature.html`
- https://docs.aws.amazon.com/IAM/latest/UserGuide/reference_sigv.html (and the `aws-sig-v4-test-suite` vectors used in the tests)

## Tests

`npx vitest run test/adapters/ses.test.ts`. An opt-in live test (reads the account only, never sends) runs when
`BYDEL_LIVE_SES` is set, with `BYDEL_LIVE_SES_REGION`, `BYDEL_LIVE_SES_ACCESS_KEY_ID` and
`BYDEL_LIVE_SES_SECRET_ACCESS_KEY`.
