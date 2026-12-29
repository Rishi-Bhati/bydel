# Campaigns

A campaign is a one-off message that goes to many subscribers, such as a newsletter issue or a release announcement. You write it in Markdown, preview it, send yourself a test, then send it now or schedule it. This page walks through the whole life of a campaign and explains the limits that decide how fast it goes out.

## Create a draft

Open **Campaigns** in a project and start a new campaign. Fill in:

| Field | Meaning |
| --- | --- |
| **Subject** | The subject line. |
| **Preview text** | The short text many inboxes show after the subject. |
| **Category** | Which kind of mail this is. Only `topic` and `important` categories can be used for campaigns. This decides who receives it. |
| **Layout** | The frame around the message. Leave it to use the category's or the project's layout. |
| **Body** | The message, in [Markdown](09-email-configuration.md#writing-in-markdown). |
| **Schedule** | Optional. A date and time in UTC (ISO-8601, for example `2027-01-15T09:00:00Z`). It must be in the future and at most one year ahead. Leave it blank to send as soon as you queue it. |
| **Audience** | `all`, `stable` or `beta`. Only shown for projects that have release categories. |
| **Platform** | Limits the campaign to subscribers of one platform. Only shown for projects with release categories. |

![The campaign editor with a draft](images/admin-campaign.png)

**Save draft** keeps your work. Nothing is sent. A draft can be edited and deleted freely.

### Who receives it

A campaign goes to subscribers who are **subscribed**, are not suppressed, and:

- for a `topic` category: have that topic switched on,
- for an `important` category: every subscribed address,
- optionally narrowed by audience and platform.

Addresses on the suppression list are skipped.

## Preview

**Preview** renders the message with the chosen layout and shows both the HTML and the text version, plus the final values Bydel resolved for sender, layout and category. Check that the unsubscribe and footer lines are present and that links work.

## Test sends

**Send test** delivers the message to an address you choose with a banner marking it as a test. Test sends do not need the sender to have passed its check. If you use an Outbox connection, find the result on the project's **Outbox** screen.

Always send yourself a test before you queue a campaign.

## Queue and send

**Queue** locks in the audience and puts the campaign in line. Its status moves through:

| Status | Meaning |
| --- | --- |
| `draft` | Being written. Nothing sent. |
| `queued` | Accepted. Waiting for its turn or for its scheduled time. |
| `sending` | Messages are going out. |
| `sent` | Every recipient has been handled. |
| `cancelled` | Stopped before it finished. |

If the audience turns out to be empty, Bydel refuses to queue the campaign (`409 no_recipients`). The API accepts `allow_empty` if you really want that.

You can **cancel** a campaign that has not finished. Messages already handed to the provider cannot be recalled, and a request under way is finished. A campaign that is already `sent` cannot be cancelled.

### How fast it goes out

Bydel does not send everything at once. A background job runs and sends a batch each time it runs. How much goes out is limited by:

- **The connection's pace.** Each connection has a `max_per_minute` setting, 40 by default. The job sends up to that many through each connection per run. On Cloudflare the job runs every five minutes, so expect roughly 40 messages per connection every five minutes, about 480 an hour. On Node and Docker it runs every minute.
- **The daily cap.** The instance has a daily limit (default 90 messages, raised under **Instance**). Each connection has its own daily cap, and each project and category can have a share of it. Part of the cap is held back for immediate mail (confirmations and transactional messages), so a big campaign cannot starve them.
- **The send window**, described next.

When a limit stops a campaign, it carries on as soon as the limit allows again.

### When the provider has a problem

- **It is down, or does not answer.** That run stops, and those not reached yet stay in line. With Resend and Unsent, Bydel repeats the mails that got no clear answer for up to 23 hours, in a way that lets the service recognise a mail it already has. After that they count as `failed`. The 23 hours also run while the send window is closed or the daily cap is used up. If nothing may be sent until they are over, for example from Friday evening to Monday morning, these people count as `failed` without a second try. When the cap gets short, what is left is kept for these repeats first, before new people and before those the service refused. This also holds between campaigns that send through the same connection. Under a short cap, a campaign that gets no clear answer can therefore keep the others waiting for new people, for about a day. Several such campaigns can do so one after the other. Once the repeats of a campaign have run out, it keeps no more places from the others until one of its new mails gets through. Until then its later repeats can run out too when others use up the cap. The other services cannot recognise a repeat, so the people tried in that run count as `failed` at once: five at most, one batch with Postmark, or with SMTP the one person whose mail was under way when the connection broke. Everybody else in that SMTP connection stays in line.
- **It refuses the key, or your quota there is used up.** Nobody is lost. The campaign stays `sending` and carries on when the key or the quota is in order again. This also goes for an SMTP server that is not ready or asks to come back later before it has a recipient or after the text (any answer from `400` to `499`). An SMTP server may report a used up quota differently, see the next points.
- **It refuses a whole batch**, which Resend and Postmark can do because of one bad address. Bydel then mails those people one by one, up to 25 per run, and only the bad address counts as `failed`. Exception: if that batch already had an unanswered try earlier, it cannot be split, so the whole batch counts as `failed` (including good addresses in it) and can be resent by hand.
- **Known limits on repeats and caps:**
  - **Repeats of a campaign that gave up:** once a campaign has given up on earlier repeats, the room-keeping check skips it, though its remaining repeats still run. After an outage over 23 hours ending just after midnight UTC with a short daily cap, those repeats can use places that a newer campaign needs for its own repeats.
  - **Very small pace:** while new people wait, repeats get at most half of each round even in their last hour. At very low per-minute pace (well below the default 40), repeats can pass 23 hours and end as `failed`.
  - **Unanswered tries and daily caps:** daily caps count answered mails only, so mails the service took without returning an answer do not count against the cap. The service's own quota can therefore be passed during hours of lost replies; nobody is mailed twice.
- **An SMTP server refuses somebody for now** (any answer from `400` to `499` to the recipient's address, such as `421`, `450` or `452`). A full mailbox, a used up quota and a server that turns away every new sender at first can all look the same, so Bydel never gives these people up. It tries each of them again about every half hour (less often if many wait), and mails everybody else meanwhile. The campaign stays `sending` until the server has taken the last mail. One mailbox that stays full therefore keeps its campaign open; other campaigns and single mails are not affected. The campaign page says how many it waits for and why, and **See who** lists them. To end the campaign, cancel it: whoever still waits does not get it.
- **An SMTP server refuses somebody for good** (`500` to `599` to the recipient's address, for example because the mailbox does not exist). That person counts as `failed` at once.

Somebody who counts as `failed` or `unknown` may have got the mail after all. You can [resend it](14-email-dashboard.md#resending-a-failed-message) person by person.

Do not change the project's delivery connection while a campaign is `sending`. The new service cannot know what the old one already took, so people whose last try got no clear answer may get the mail twice.

> **Note:** The default daily cap of 90 is a deliberately cautious starting point. If you have a list of a few thousand people, raise **Instance → daily cap** and the connection's own daily cap first, and warm up gradually with your provider.

### Send windows

A **send window** says when campaigns and sequences may go out, so that mail does not land at 3 a.m. Set it in **Settings → Send window**:

- the days of the week (0 is Sunday through 6 is Saturday),
- a start hour and an end hour,
- a time zone, such as `Europe/Oslo` (an IANA name).

Outside the window, campaigns and sequence steps wait. They continue when the window opens. The window does **not** delay transactional mail, confirmations or test sends.

## Scheduling

Set **Schedule** before you queue. The campaign stays `queued` until that time. If a send window is on, sending waits for the window to open.

## Re-confirmation campaigns

If some of your subscribers joined without double opt-in (added by hand, or through a source where confirmation was off), you can ask those people to confirm that they still want your mail. A **re-confirm campaign** sends each such subscriber a personal confirmation link and a deadline. People who confirm are kept. When the deadline passes, whoever has not confirmed can be unsubscribed.

Re-confirm campaigns are available through the admin API:

| Request | Purpose |
| --- | --- |
| `POST /api/admin/projects/{project}/reconfirm` | Start one. Body fields: `subject`, `body_md`, `deadline_days` (1 to 90, default 14) and `auto_unsubscribe` (true or false). |
| `GET /api/admin/projects/{project}/reconfirm` | List them. |
| `GET /api/admin/projects/{project}/reconfirm/{id}` | See progress. |
| `POST /api/admin/projects/{project}/reconfirm/{id}/finalize` | Unsubscribe everyone who did not confirm. Refused before the deadline unless the body says `{"force":true}`. |
| `POST /api/admin/projects/{project}/reconfirm/{id}/cancel` | Cancel it. |

It targets subscribers who joined without double opt-in, up to 5,000 per run. With `auto_unsubscribe` on, Bydel finalizes it for you after the deadline.

## Campaigns from the command line

You can write campaign files and push them from a terminal or a script. See [Command-line tool](16-cli.md#campaigns).

## Checklist before you press Queue

1. The sender has passed its check.
2. The layout shows an unsubscribe link and your postal address.
3. You read the preview and the test email.
4. The daily cap is high enough for the audience.
5. The connection is a real provider, not Outbox, unless you are testing.
