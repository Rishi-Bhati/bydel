# Sequences

A sequence is an automatic series of emails sent over time, such as a welcome series after someone confirms or a short onboarding series when someone joins the beta channel. You define a trigger, a list of steps with delays, and optional exit rules, and Bydel's background job sends each step when it comes due.

## How a sequence works

Every sequence belongs to one project and has:

- A **trigger** that enrolls a subscriber.
- Up to 50 ordered **steps**, each with a delay in minutes, a category, a subject, optional preview text, a Markdown body and optional conditions.
- Optional **exit channels** and a **re-entry** setting.

When a subscriber is enrolled, Bydel records an **enrollment** starting at step 1 and calculates when that step is due. On each scheduled run, Bydel checks due enrollments, evaluates any step conditions, and sends the message through the same delivery pipeline as campaigns.

Each step's delay is measured from the previous step (or from enrollment for step 1), from `0` minutes up to `525600` minutes (one year).

## Triggers

| Trigger | When a subscriber is enrolled |
| --- | --- |
| `confirmed` | When a subscriber confirms their subscription (or subscribes directly if confirmation is off). |
| `channel_changed` | When a subscriber switches release channel (for example from `stable` to `beta`). |
| `topic_on` | When a subscriber switches a topic on. |
| `platform_seen` | When a subscriber's platform is first recorded. |
| `manual` | Only when an admin enrolls subscribers by hand or through the API. |

You can narrow a trigger with a **trigger filter** containing any combination of `channel`, `topic` and `platform`. For example, a `channel_changed` trigger with `{"channel":"beta"}` only enrolls people who move to `beta`.

## Built-in presets

New projects can copy three ready-made sequences from **Sequences** in the admin UI (or via `POST /api/admin/projects/{project}/sequences/presets/{preset}/copy`):

| Preset | Trigger | What it does |
| --- | --- | --- |
| `welcome` | `confirmed` | Four steps: day 0 welcome, day 2 tip, day 7 other devices, day 30 check-in. |
| `beta_onboarding` | `channel_changed` (`beta`) | Two steps: day 0 beta welcome, day 3 bug-reporting guide. Exits if the subscriber returns to `stable`. |
| `reconfirm` | `manual` | One-step sequence for single opt-in subscribers asking them to review or confirm their subscription. |

Copying a preset creates a draft in your project that you can edit freely before activating it.

## Steps, categories and conditions

Every step must use a `topic` or `important` category. System and transactional categories are not allowed in sequences, because sequence mail is list mail and must carry an unsubscribe link and respect topic preferences.

Each step can carry optional **conditions** checked right before sending:

| Condition | Meaning |
| --- | --- |
| `subscribed` | Must still be subscribed (`true`). |
| `channel` / `channel_not` | Subscriber's channel must equal (or not equal) this value. |
| `platform` / `platform_not` | Subscriber's platform must equal (or not equal) this value. |
| `topic` | Subscriber must have this topic switched on. |

If a step's conditions are not met when it comes due, that step is skipped and the enrollment moves on.

## Sequence status and lifecycle

A sequence moves through four states:

| Status | Meaning |
| --- | --- |
| `draft` | Being edited. Nobody is enrolled and nothing is sent. |
| `active` | Enrolling matching subscribers and sending due steps. |
| `paused` | No new enrollments; active enrollments are paused until you resume. |
| `archived` | Permanently stopped. |

- **Activate** moves a `draft` sequence to `active`.
- **Pause** pauses the sequence and its active enrollments. **Resume** picks them back up.
- **Delete** archives the sequence in one of two modes: `stop` (default, exits all active enrollments immediately) or `finish` (stops new enrollments while letting current ones finish).

Editing a `draft` sequence works with a `draft` API token. Editing an already-active or paused sequence, activating, pausing, resuming, deleting or managing enrollments requires `admin` scope.

## Exiting and re-entry

An enrollment ends automatically when:

- the subscriber finishes the last step (`finished`),
- the subscriber unsubscribes, bounces or complains (`exited`),
- the subscriber switches to one of the sequence's **exit channels** (for example leaving `beta` for `stable`), or
- an admin removes the enrollment manually.

By default, **allow re-entry** is off: a subscriber goes through a sequence at most once. Turning `allow_reentry` on lets the same subscriber be enrolled again later if the trigger fires again.

## Preview and test-run

Before activating a sequence:

1. Use **Preview** on any step to check the rendered HTML, plain text and resolved sender and layout.
2. Use **Test run** (or `bydel sequences test-run <id> --to you@example.com`) to send every step to a test address right away, ignoring delays, with the test banner attached.

## Manual enrollment

For `manual` sequences (or to add existing people to any active sequence), enroll subscribers from the sequence's **Enrollments** screen or via `POST /api/admin/projects/{project}/sequences/{id}/enrollments`. You can pass specific `subscriber_ids` or a `filter` (`channel`, `platform`, `consent_method`).

## Send windows and limits

Sequence steps follow the same pacing rules as [Campaigns](10-campaigns.md#how-fast-it-goes-out):

- They wait for the project's **send window** if one is set.
- They respect the instance, connection, project and category daily caps, leaving the immediate-send reserve untouched.
- Each step carries a deterministic idempotency key (`bydel:{instance}:{project}:seq:{sequence}:{step}:{subscriber}`), so retries never send the same step twice.

### When the mail service gives no clear answer

- **Providers without idempotency (SES, SMTP, Mailgun, SendGrid, Postmark):** if a step times out, drops the connection after handover, returns a 5xx or an empty/unreadable 2xx reply, or is interrupted before an answer is recorded, Bydel marks the message **May have arrived** (`unknown`), never resends it automatically, and moves the subscriber on to the next step.
- **Providers with idempotency (Resend, Unsent):** Bydel retries with the same key on the **same unchanged connection** for up to **23 hours** from the first attempt (provided Unsent's `IDEMPOTENCY_TTL_HOURS` is kept at its default `24` or higher; Bydel cannot read that setting from Unsent, so a shorter TTL can cause duplicates), respecting the send window. If the 23 hours pass — including while the send window is closed over a weekend — or if the connection is switched or its settings change, Bydel marks the message **May have arrived** (`unknown`), does not resend, and moves the subscriber on. Empty/unreadable 2xx replies are stored as `unknown` (never `failed`) and retried with the same key within 23 hours.
- **Clearly not handed over:** connection refused, DNS lookup failure, or an SMTP drop before message data is sent is retried later instead of being marked **May have arrived**.
- **Resending by hand:** open the message in the email dashboard to resend it. Bydel warns that it may have arrived and may be delivered twice, and waits for your confirmation. Two quick clicks send only one mail. After a resend, the original shows when it was sent again, and sending it again requires a new confirmation.
- **Definite refusals:** only refusals about this one recipient or message (invalid address, blocked recipient, message too large, validation error) stop immediately as `failed` and move on. Account, setup, quota and unknown refusal codes (such as `access_denied`, `account_suspended`, `sending_paused`, `forbidden`, `quota_exceeded`, `server_misconfigured`) keep the subscriber on the step and retry once an hour for up to 7 days, then stop as `failed` and appear under **Problems**. One failing connection does not hold up other projects or series in the same run.
- **Known limit:** the 23-hour unclear-retry window runs from the first try of any kind. Earlier setup-fault retries (for example wrong credentials fixed after 20+ hours) use up that time, so if a later lost reply runs out of time the mail is marked **May have arrived** instead of retrying; send it again by hand from the email dashboard if needed.

## Managing sequences from the CLI

See [Command-line tool](16-cli.md#sequences) for creating, activating, pausing, resuming and test-running sequences from a terminal.
