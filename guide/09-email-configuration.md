# Email configuration

Every project decides what its emails look like and what kinds of email it sends. This page covers senders, categories, layouts, templates, the hosted-page wording and the Markdown you write messages in. Set these up before your first campaign.

## How a message is put together

A message is built from five parts:

| Part | Where it is set | What it controls |
| --- | --- | --- |
| **Sender** | Senders | From name, From address and Reply-To. |
| **Category** | Categories | What kind of mail it is and who may receive it. |
| **Layout** | Layouts | The HTML and text frame: header, footer, unsubscribe links. |
| **Template** | Templates | The subject and Markdown body of system and transactional messages. |
| **Campaign** | Campaigns | The subject and Markdown body of a one-off newsletter. |

When a setting can come from several places, Bydel uses the most specific one in this order: **campaign, category, sender, project defaults, instance default**. If no layout is found anywhere, a plain built-in layout is used.

## Senders

A sender is a From name, a From address and an optional Reply-To address, for example `Example Letters <news@example.com>`.

Each sender can also be tied to a **connection** (the delivery provider) so that, for example, transactional mail leaves through a different provider than newsletters.

### Sender checks

Before Bydel will send real mail from a sender, the sender must pass a **check**. The check asks the delivery provider's adapter whether it will accept this From address. A sender that has not passed (`sender_not_checked`) or that the provider rejected (`sender_rejected`) cannot send real mail. Test sends are exempt, so you can still try a layout. Run **Check** after you create a sender and after you change its address. If it fails, fix the domain or address verification at your provider and check again.

Mail providers also judge you by DNS records on your sending domain (SPF, DKIM and DMARC). Each provider's own setup guide explains which records to add. See [Delivery connections](13-delivery-connections.md).

## Categories

A category is a kind of email. Every message belongs to exactly one. Categories are how Bydel decides who receives a message and which safety rules apply.

| Type | Receives it | Typical use |
| --- | --- | --- |
| `topic` | Subscribers who have the topic switched on | Newsletter, product updates, promotions. Subscribers can opt out of a topic from their preferences page. |
| `important` | Every subscribed address | Security notices, changes to terms. Bydel pauses an `important` category automatically if complaints get too high (see the complaint threshold on [Instance settings](06-admin-tour.md#instance-settings-in-detail)). |
| `transactional` | One recipient, through the [send API](12-transactional-send-api.md) | Receipts, password resets, alerts. Cannot be used for campaigns. |
| `system` | The person who just did something | Confirmation and similar messages. Built in. |

A category also has a label, a description, an on/off switch, an optional sender and layout of its own, a default audience, a priority (`normal` or `bulk`) and an optional **daily share**, a daily message cap (1 to 100,000) for that category.

### Categories a new project starts with

Every project gets these **system** categories: `confirm`, `already_subscribed`, `welcome`, `preferences_saved`, `unsubscribed` and `test`. Only `confirm`, `already_subscribed` and `test` are on at first. `welcome` is off until you turn it on. Today Bydel sends `confirm`, `welcome`, `already_subscribed` and `test`. The other two are reserved for future use.

The standard presets add:

| Id | Type | Label |
| --- | --- | --- |
| `updates` | topic | Updates |
| `promotions` | topic | Promotions |
| `marketing` | topic | Marketing |
| `important` | important | Important |
| `misc` | topic | Misc |

A project created with the `release` preset also gets `release` (stable releases) and `beta_release` (default audience: beta).

You can create more categories, edit them and turn them off. Built-in system categories cannot be deleted.

### Safety rules

These rules are enforced when you save and again when you send. Bydel refuses to proceed if one is broken:

- A layout used for a `topic` or `important` category must contain `{{unsubscribe_url}}` and `{{footer_address}}`, in both the HTML and the text version.
- A connection used for `topic` or `important` mail must be able to forward the `List-Unsubscribe` headers. Adapters that cannot are refused for those categories.
- Suppressed addresses are never mailed.
- The send API refuses `topic`, `important` and `system` categories.

## Layouts

A layout is the frame around a message. It has an HTML version and a plain-text version. Every layout must contain `{{content}}`, where the message body goes.

Placeholders are written with double curly braces. Unknown placeholders are rejected when you save.

| Placeholder | Becomes |
| --- | --- |
| `{{content}}` | The message body (required). |
| `{{subject}}` | The subject line. |
| `{{preheader}}` | The preview text shown next to the subject in many inboxes. |
| `{{unsubscribe_url}}` | A one-click unsubscribe link for this subscriber. |
| `{{topic_unsubscribe_url}}` | A link that turns off just this topic. |
| `{{manage_url}}` | The preferences page link. |
| `{{confirm_url}}` | The confirmation link (in confirmation mail). |
| `{{footer_address}}` | Your postal address for the footer. |
| `{{test_banner}}` | A banner added to test sends. Empty on real sends. |
| `{{brand.wordmark}}`, `{{brand.accent}}`, `{{brand.logo_url}}`, `{{brand.site_url}}`, `{{brand.privacy_url}}`, `{{brand.footer_address}}` | Values from **Settings → Brand**. |
| `{{subscriber.email}}`, `{{subscriber.name}}`, `{{subscriber.channel}}` | The recipient. |
| `{{category.id}}`, `{{category.label}}`, `{{category.description}}` | The message's category. |

A small example for the HTML part:

```html
<!doctype html>
<html lang="en">
  <head><meta charset="utf-8"><title>{{subject}}</title></head>
  <body style="font-family: sans-serif; max-width: 600px; margin: 0 auto;">
    {{test_banner}}
    <h1 style="color: {{brand.accent}};">{{brand.wordmark}}</h1>
    {{content}}
    <hr>
    <p style="font-size: 12px; color: #666;">
      <a href="{{manage_url}}">Manage preferences</a> |
      <a href="{{unsubscribe_url}}">Unsubscribe</a><br>
      {{footer_address}}
    </p>
  </body>
</html>
```

And the matching text part:

```text
{{content}}

--
Manage preferences: {{manage_url}}
Unsubscribe: {{unsubscribe_url}}
{{footer_address}}
```

Use **Preview** on the Layouts screen to see the result with sample data before you save.

> **Note:** The `default` layout includes Manage preferences and Unsubscribe lines. For transactional categories there is no subscriber to unsubscribe, so those links would be empty. Create a second layout without them and assign it to your transactional categories. See [Transactional send API](12-transactional-send-api.md#layouts-for-transactional-mail).

## Templates

A template is the subject, preview text and Markdown body for one category. Bydel uses templates for:

- the `confirm` message,
- the `welcome` message,
- every message sent through the [send API](12-transactional-send-api.md).

Campaigns carry their own subject and body, so they do not use templates.

Templates can use the same placeholders as layouts, except `{{content}}` and `{{test_banner}}`. In a `transactional` category you can also use your own values from the API call as `{{vars.name}}`, `{{vars.order_id}}` and so on. Use **Preview** and **Send test** on the Templates screen to check one.

## Writing in Markdown

Message bodies use a small, safe subset of Markdown:

| You write | You get |
| --- | --- |
| `# Big`, `## Medium`, `### Small` | Headings |
| `**bold**`, `*italic*`, `~~strike~~` | Emphasis |
| `` `code` `` | Inline code |
| `[text](https://example.com)` | A link. Only `http`, `https` and `mailto` links are allowed. |
| `- item` and `1. item` | Lists |
| `> quote` | A quotation |
| `---` | A horizontal rule |

Images, tables and fenced code blocks are not supported. Raw HTML is not rendered. It is shown as plain text, so nobody can slip in a script or a tracking pixel. For design-heavy mail, put the design in the layout.

## Pages

The **Pages** screen changes the words on the hosted pages and the in-app prompt: the signup page, the confirmation page, the unsubscribe page, the preferences page and the app prompt. Each text has a sensible default. Edit only the ones you want to change. You can delete an edit to go back to the default.

The look of those pages follows **Settings → Brand**: wordmark, accent colour, logo, site link and privacy link.

## A sensible order for setting up

1. Create the **sender** and run its check.
2. Decide which **categories** you need. Turn off the presets you will not use.
3. Edit the **layout**: your name, colours, footer address.
4. Turn on and edit the **confirm** template, and the **welcome** template if you want one.
5. Send yourself a test of each. See [Campaigns](10-campaigns.md#test-sends).
