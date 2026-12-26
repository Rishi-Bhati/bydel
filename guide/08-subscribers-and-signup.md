# Subscribers and signup forms

This page covers how people get onto your list and how they leave it: signup forms, double opt-in, the preference and unsubscribe pages, suppression, and how to export or erase data. Bydel offers four ways to collect signups: a hosted page, an embed script for any website, an API for your own forms or apps, and a server-side API for a checkbox in the sign-up form your product already has.

## The subscriber lifecycle

```text
 signs up --> pending --(clicks confirm link)--> subscribed --(unsubscribes)--> unsubscribed
                                                    ^                            |
                                                    +---(confirms again)---------+
```

- **pending**: the person asked to subscribe and Bydel emailed them a confirmation link. A pending subscriber receives no campaigns.
- **subscribed**: confirmed. Receives campaign and sequence mail for the topics they have on.
- **unsubscribed**: opted out. Bydel will not mail them. They can come back only by signing up again and confirming through a new confirmation email.
- **bounced** and **complained**: the mailbox rejected mail permanently, or the person marked a message as spam. Bydel will not mail these addresses either.

If confirmation is turned off for a signup source, new subscribers from that source become subscribed at once.

## Double opt-in

By default every signup must be confirmed. The flow is:

1. The person submits the form. The API answers `{"ok":true,"next":"check_email"}`.
2. Bydel sends a **confirm** email with a link. The link is valid for 7 days.
3. The link opens a page with a button. Pressing the button confirms. (A button, not a bare link, so mail scanners that open links do not confirm for people. Pressing the button also checks the suppression list, so suppressed addresses cannot confirm even with an unexpired link.)
4. The person is now subscribed, and any sequence that starts when someone confirms begins.

Re-submitting the form for a pending address sends a new confirmation, but at most 1 per address per project and 3 per instance in 24 hours, to stop anyone using your server to spam an inbox.

Turning confirmation off is possible per source (website, hosted page, app, API) under **Settings**, and for the whole instance under **Instance**. Think carefully before you do: without confirmation anyone can subscribe anyone else's address. Bydel responds by switching on [Turnstile](15-security.md#turnstile) bot checks for those sources and starts to send a welcome email. If an address previously unsubscribed or complained, Bydel always asks it to confirm, whatever the setting. If nobody does, the address goes back to unsubscribed after 7 days, so a signup by somebody else never makes Bydel forget that a person left.

Public signups cannot prove where they come from: anyone can send `"source": "hosted_page"` from a script. So when confirmation is on for the website or for the hosted page, every signup without an API key has to confirm, whatever source it names. To switch it off for your public forms, switch it off for both. Your own server can still use the setting for app or API with a [key that has the **Subscribers** permission](18-api-reference.md).

## Hosted signup page

Every project has a ready-made page at `{p}/subscribe`. It asks for an email address and an optional name, and shows channel and topic choices when the project has them. Link to it from anywhere. You can change its wording under **Pages** and its colours under **Settings → Brand**.

Related hosted pages:

| Page | Address | Purpose |
| --- | --- | --- |
| Signup | `{p}/subscribe` | Join the list. |
| Confirm | `{p}/subscribe/confirm?t=...` | The target of the confirmation link. |
| Preferences | `{p}/manage?t=...` | Change name and topics, or unsubscribe. |
| Unsubscribe | `{p}/unsubscribe?t=...` | One-click opt-out. |

The `t` value is a signed token. Bydel puts the right one into every email's links. Confirmation tokens last 7 days. Preference and unsubscribe tokens never expire, so old emails keep working. Opening `{p}/manage` without a `t` token displays an info page (`200`) explaining how to open the personal preferences link from any recent email, with a link to `{p}/subscribe`.

## Embed script

Add a form to any website with two lines of HTML:

```html
<script src="https://mail.example.com/p/news/embed/v1.js" defer></script>
<div data-bydel-form></div>
```

The script draws the form inside a Shadow DOM, so your site's CSS cannot break it and it cannot break yours.

Before it works on your site, add the site's address to the project's **Allowed websites** under **Integrate**. Use the full origin, for example `https://www.example.com`. The Integrate page also shows requests that were blocked and has a live check.

Customise it with attributes on the `div`:

| Attribute | Effect |
| --- | --- |
| `data-theme` | Colour scheme: `auto` (the default), `light` or `dark`. |
| `data-name="off"` | Hide the name field. |
| `data-topics="off"` | Hide topic choices. |
| `data-channel="off"` | Hide the stable and beta choice. |
| `data-brand="off"` | Hide the brand line. |
| `data-platform` | Record which platform the signup came from. |
| `data-source` | Record a source label for the signup. |
| `data-project-url` | Override the project address the form talks to. |

Style it with CSS variables on the page or the `div`:

```html
<style>
  [data-bydel-form] {
    --bydel-accent: #0b7285;
    --bydel-radius: 8px;
    --bydel-font: system-ui, sans-serif;
  }
</style>
```

### Use your own form

If you already have a styled form, mark it and let Bydel handle the submit:

```html
<form data-bydel action="https://mail.example.com/p/news/v1/subscribe" method="post">
  <input type="email" name="email" required>
  <input type="text" name="name">
  <button type="submit">Subscribe</button>
</form>
<script src="https://mail.example.com/p/news/embed/v1.js" defer></script>
```

With JavaScript the form submits in place. Without JavaScript the browser posts the form normally. Bydel then sends the person back to your site if its origin is in your allowed list, or shows the hosted result page.

## Signup API

```bash
curl -X POST https://mail.example.com/p/news/v1/subscribe \
  -H 'content-type: application/json' \
  -d '{"email":"reader@example.com","name":"Sam Reader","topics":["updates"]}'
```

| Field | Meaning |
| --- | --- |
| `email` | Required. Up to 254 characters. Some throwaway-address domains are refused. |
| `name` | Optional, up to 100 characters. |
| `channel` | `stable` or `beta`, for projects with release categories. |
| `topics` | Topic category ids to switch on. |
| `install_id` | A random id (8 to 64 letters, digits or hyphens) for app signups. |
| `signup_token` | The token this app got for its last signup, if it has one. See [Let people unsubscribe from your app](#let-people-unsubscribe-from-your-app). |
| `platform`, `source`, `version`, `build_channel` | Optional labels for where the signup came from. |
| `turnstile_token` | The token from a Turnstile widget, when the project uses one. |
| `hp` | A hidden "honeypot" field. Leave it empty. Real users never fill it in. Bots do. |
| `elapsed_ms` | How long the form was open, in milliseconds, measured in the browser (`performance.now()`). Forms submitted faster than `min_submit_ms` (default 1500) are treated as bots and get a success answer without being signed up. |
| `started_at` | When the form was shown, in milliseconds since 1970. Prefer `elapsed_ms`: a visitor's clock may be wrong. Without `elapsed_ms`, a form that looks too fast gets `403 challenge_required`, and a time in the future is ignored. |

Answers:

| Response | Meaning |
| --- | --- |
| `200 {"ok":true,"next":"check_email"}` | Confirmation email sent (always returned when confirmation is on; also returned in single opt-in mode when the address is still `pending` or previously `unsubscribed`/`complained` and must confirm). Tell the person to check their inbox. |
| `200 {"ok":true,"next":"done"}` | Subscribed immediately (when confirmation is off for this source, for new, already-subscribed or bounced/suppressed addresses). |
| `403 challenge_required` with `challenge_url` | A bot check is needed. Send the person to `challenge_url`, or add a Turnstile token and try again. |
| `403 origin_not_allowed` | The request came from a website that is not in **Allowed websites**. |
| `403 signup_closed` | Public signup is switched off for the project. |
| `400 invalid_email`, `disposable_email`, `invalid_channel`, `invalid_topics` and so on | Fix the input. |
| `429 rate_limited` | Too many requests. See the `Retry-After` header. |

If an address is already subscribed, Bydel sends it an "already subscribed" email instead of changing anything. The API gives the same answer either way, so a stranger cannot find out who is on your list. When the signup came from an app, that email asks "was it you?": the **Yes, it was me** link connects the app to the subscription, just as the confirmation link does for a new address.

Emails and pages with such a link say what the click allows: "The app this sign-up came from can then see and end your subscription, and is counted as one of your devices." That ends when the person unsubscribes. If they subscribe again later, the app has to sign up and be confirmed again.

With confirmation switched off, one difference remains: an address that is waiting for confirmation, unsubscribed or marked mail as spam still has to confirm and gets `check_email`, while others get `done`. Keep confirmation on if that matters to you.

Other public endpoints:

- `GET {p}/v1/config` returns what a form needs to know: channels, topics, confirmation and Turnstile settings, wording and the hosted signup address.
- `POST {p}/v1/events` records an anonymous prompt event from an app install, such as `prompt_shown`, `prompt_deferred`, `prompt_never`, `settings_opened` or `subscribed`. It uses a random `install_id`, never an email.
- `POST {p}/v1/status` tells an app how the sign-up its `install_id` made is doing. It never returns an email address, and until the person confirms through the email that sign-up sent, it answers `pending` for every address, whether or not it was on the list before.
- `POST {p}/v1/unsubscribe` ends a sign-up from inside the app. See the next section.

See the [API reference](18-api-reference.md) and the [client SDKs](17-client-sdks.md).

## Let people unsubscribe from your app

A signup that sends an `install_id` gets a `signup_token` back. It is the app's proof that it made that signup:

```json
{ "ok": true, "next": "check_email", "signup_token": "v1.news.0b6f7c1e-….signup.Wm9…" }
```

Store it with the `install_id`, and replace it whenever a new signup succeeds. For an "Unsubscribe" or "Cancel" button, send it back:

```bash
curl -X POST https://mail.example.com/p/news/v1/unsubscribe \
  -H 'content-type: application/json' \
  -d '{"signup_token":"v1.news.0b6f7c1e-….signup.Wm9…"}'
```

- If the person has confirmed, they are unsubscribed.
- If they have not, the signup is withdrawn: the link in the email stops working and the address is deleted with other expired signups (or goes back to unsubscribed, if the person had left before). Signing up again within a day makes the same link work again. Send the last token with it as `signup_token` (see below). Without it the link still subscribes the person, but it no longer belongs to the app: the app keeps reading `pending`, and withdrawing again does not stop the link.
- The answer is `200 {"ok":true}` for every token your project issued, also an old or used one, so it is safe to repeat. Only a token your project did not issue gets `400 invalid_token`.
- It also works while the project is [paused or archived](07-projects.md#project-status).

From a web page on another site, send the same JSON as `content-type: text/plain`. With `application/json` the browser first asks whether it may, and a paused or archived project refuses that question. `@bydel/client` does this for you.

Send the stored token as `signup_token` with the app's next signup, too. If the same address signs up again from the same app, the token proves that the subscription is already theirs: `/v1/status` stays `subscribed` and no email goes out. Without it, or with one that no longer counts, the signup works like any other, and the app reads `pending` until the person clicks the link in their email. Bydel sends one such email per address and day, so an app that signs up twice in a day without the token keeps reading `pending` even after the click. The `install_id` alone is no proof, because it can end up in logs and browser histories. The clients send the token for you from the next version on. `@bydel/client` 0.2.0, the Rust and Kotlin clients 0.1.0, and older versions do not.

The token only ends what its own signup started. If someone types an address that is already subscribed, their token does nothing to that subscription, and the answer does not say so. Only the owner of the address can change that, by confirming the app from the email they get.

An app has no token when the person finished signing up in the browser after a bot check, or signed up before you added this. Point them to the link in any email then.

## Add a checkbox to your own sign-up form

If your product already has accounts, keep them. Put a newsletter checkbox in your own sign-up form and let your server tell Bydel who ticked it. Bydel stores the subscriber and their consent. It never stores your users, passwords or sessions.

1. Under **Integrate → API keys**, create a key with the **Subscribers** permission. Save it as `BYDEL_API_KEY` in your server's secrets. Never put it in a website or app.
2. Add the checkbox. Leave it unticked: in many countries a pre-ticked box does not count as consent.

   ```html
   <label>
     <input type="checkbox" name="newsletter" value="yes">
     Email me news and updates
   </label>
   ```

3. After you create the account, call Bydel from your server:

   ```js
   if (form.newsletter === "yes") {
     // Never let a newsletter problem block the sign-up: log it and carry on.
     const res = await fetch("https://mail.example.com/p/news/v1/subscribers", {
       method: "POST",
       headers: {
         "content-type": "application/json",
         authorization: `Bearer ${process.env.BYDEL_API_KEY}`,
       },
       body: JSON.stringify({
         email: user.email,
         name: user.name,
         // True only if your app has checked the address.
         email_verified: user.emailVerified,
         // Your label for the wording next to the box.
         consent_version: "signup-checkbox-1",
       }),
       signal: AbortSignal.timeout(5000),
     }).catch(() => null);
     if (!res?.ok) console.error("Newsletter signup failed", res?.status, await res?.text());
   }
   ```

The [TypeScript client](17-client-sdks.md#on-your-server-bydelserver) wraps the same calls.

### Skip the second confirmation email

By default Bydel sends its own confirmation email, even to people whose address your app has already checked. To avoid asking twice, turn on **Settings → Trust addresses my app has verified** and send `email_verified: true` for addresses you have verified. Those people are subscribed at once.

Two things stay the same with the switch on. People you do not mark as verified still get a confirmation email, and so does anyone who unsubscribed before or whose signup is still waiting for its first confirmation. The switch is off by default because it makes the key more powerful: whoever holds it can subscribe an address without that person confirming.

### Newsletter choices in your account settings

All of these are `POST` requests with the key and a JSON body. Addresses are never part of the web address, so they stay out of access logs.

| Endpoint | Body | What it does |
| --- | --- | --- |
| `{p}/v1/subscribers` | `email`, and optionally `name`, `topics`, `channel`, `email_verified`, `consent_version`, `source` | Subscribe someone. Safe to repeat. For someone already subscribed, a verified call adds the listed topics and fills in a missing name. An unverified call changes nothing. |
| `{p}/v1/subscribers/lookup` | `email` | Read their current state. `subscriber` is `null` when they are not on the list. |
| `{p}/v1/subscribers/update` | `email`, and `name`, `topics` or `channel` | Change their choices. `topics` is the full list to leave on. |
| `{p}/v1/subscribers/unsubscribe` | `email` | Stop all list mail from this project. |
| `{p}/v1/subscribers/change-email` | `email`, `new_email`, `email_verified: true` | Move the subscription to a new address. Needs the trust switch. The old address and its mail history are erased, so links in old mail stop working. Sequences that were running for the old address stop. |
| `{p}/v1/subscribers/delete` | `email` | Erase the person from this project, for example when they delete their account. This also forgets that they unsubscribed. |

Only call `update` and `change-email` for the signed-in owner of the address. Each answer except `delete` has the person's current state:

```json
{
  "ok": true,
  "next": "done",
  "subscriber": {
    "email": "reader@example.com",
    "name": "Sam Reader",
    "status": "subscribed",
    "subscribed": true,
    "channel": "stable",
    "topics": ["updates"],
    "created_at": "2026-12-24T09:00:00.000Z",
    "confirmed_at": "2026-12-24T09:00:00.000Z",
    "unsubscribed_at": null
  }
}
```

`next` is only in the answer to a subscribe call: `check_email` means the person has to press the button in a confirmation email first, `done` means they are subscribed. Bydel sends at most one confirmation email per address per project in 24 hours, so someone who switches the newsletter off and on again the same day may have to wait for the next one.

Bydel does not call your app when someone unsubscribes from an email. Use `lookup` when you draw your settings page instead of storing a copy of the choice.

| Error | Meaning |
| --- | --- |
| `401 unauthorized`, `invalid_api_key`, `api_key_revoked` | The key is missing, wrong for this project, or revoked. |
| `403 permission_denied` | The key does not have the Subscribers permission. |
| `403 verified_email_required` | `change-email` without `email_verified: true`, or with the trust switch off. |
| `404 not_found` | `update` or `change-email` for someone who is not on the list. |
| `409 not_subscribed`, `subscriber_exists` | `change-email` for someone who is not subscribed, or to an address that is already on the list. |
| `422 suppressed` | The address bounced or complained before, or was blocked by an admin. |
| `400 invalid_email`, `invalid_topics` and so on | Fix the input. |
| `429 rate_limited` | More than 600 calls a minute with one key. Wait for `Retry-After`. |

The limits and bot checks for public forms do not apply to these calls, and they work even when **Public signup** is off.

### With a login service

The pattern is the same whatever handles your logins: find out on your server who ticked the box, then make the call.

- **Your own login or a library such as Auth.js or Better Auth**: make the call in the server code that handles your sign-up form. For sign-in with Google or similar there is no form, so ask on the first page after sign-up and use the email address from the session.
- **Clerk**: pass the choice as `unsafeMetadata: { newsletter: true }` when the user signs up. In your `user.created` webhook, check the webhook signature, read `unsafe_metadata.newsletter`, and take the primary address from `email_addresses`. Send `email_verified: true` only when its `verification.status` is `"verified"`.
- **Supabase Auth**: pass the choice in `options.data` when you call `signUp`. After the person confirms their address, read `user_metadata.newsletter` on your server. Get the user with `auth.getUser()`, not from the browser, and send `email_verified: true` only when `email_confirmed_at` is set.

People can change metadata like this themselves. That is fine for a newsletter choice, but always take the email address and whether it is verified from the login service.

## Channels and topics

A **channel** says which release track a subscriber follows: `stable` or `beta`. It matters only for projects made with the `release` preset or with release categories, where a campaign's audience can be `all`, `stable` or `beta`. A **topic** is a category subscribers can switch on or off for themselves on the preferences page.

## Preferences and unsubscribing

Every campaign email has a **Manage preferences** link and an **Unsubscribe** link, and the mail carries `List-Unsubscribe` headers so Gmail, Apple Mail and others show their own unsubscribe button.

On the preferences page a subscriber can change their name, switch topics on or off, or unsubscribe. Switching one topic off keeps the person subscribed to the rest. **Unsubscribe** opts them out of the project completely.

## Adding and editing subscribers by hand

On **Subscribers**, add a person with an email address, an optional name, a channel (`stable` or `beta`) and a status. Bydel refuses an address that is on the suppression list. You can also edit names and statuses or delete a subscriber from the same screen.

There is no CSV import in the admin. To load a list, use `bydel subscribers add --consented` from the [CLI](16-cli.md#subscribers), call the admin API once per address (see [API reference overview](18-api-reference.md)), or have people sign up themselves. You should only import people who consented to hear from you.

## Suppression

A suppressed address is never mailed. An address becomes suppressed when:

- its mailbox bounces permanently (a hard bounce), or
- the person marks a message as spam (a complaint), or
- your provider takes three messages in a row for it and then reports each as failed.

Those three are instance-wide. An **unsubscribe** only blocks the address in the project it came from. You can also add an address to the suppression list by hand. See the [email dashboard](14-email-dashboard.md#suppressions).

## Exporting and erasing data

### Export a project's subscribers

On **Subscribers** choose **Export CSV**. You get a CSV of the project's subscribers, following the filters you have set.

### Everything about one person

Under **Instance → People**, enter an email address to look up everything Bydel holds about it across all projects. You can **export** it as a JSON file in the format `bydel-person-export-v1`, or **erase** it.

Erasing removes the person from every project. Bydel keeps only a keyed hash of the address, so it can still stop itself from mailing that address if it was suppressed. The hash cannot be turned back into the address.

To remove someone from just one project, delete them on that project's **Subscribers** screen.

## Tips

- Always send a test signup through your real form before launching.
- Keep **Allowed websites** as short as possible.
- Leave confirmation on unless you have a strong reason and Turnstile in place.
