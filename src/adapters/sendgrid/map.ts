// OutgoingMessage -> SendGrid v3 Mail Send request body (design 7.1).
// Docs: https://www.twilio.com/docs/sendgrid/api-reference/mail-send/mail-send

import type { OutgoingMessage } from "../types";
import { assertSingleRecipientAddress } from "../net";

export interface Mailbox {
  email: string;
  name?: string;
}

/** `Jane Doe <jane@example.com>` or a bare address. */
export function parseMailbox(raw: string): Mailbox {
  const value = raw.trim();
  const angled = /^(.*)<([^>]+)>\s*$/.exec(value);
  if (!angled) return { email: value };
  const name = angled[1]!.trim().replace(/^"(.*)"$/, "$1").trim();
  const email = angled[2]!.trim();
  return name ? { email, name } : { email };
}

export function tagValues(tags: OutgoingMessage["tags"]): string[] {
  if (!tags) return [];
  const values = Object.values(tags).filter(
    (value): value is string => typeof value === "string" && value.trim() !== "",
  );
  return [...new Set(values.map((value) => value.trim()))];
}

/** SendGrid's categories are limited to 10 values of at most 255 characters. */
function categories(tags: OutgoingMessage["tags"]): string[] {
  return tagValues(tags)
    .slice(0, 10)
    .map((value) => value.slice(0, 255));
}

/** Tags also travel as custom arguments, which the event webhook returns per event. */
function customArgs(tags: OutgoingMessage["tags"]): Record<string, string> {
  if (!tags) return {};
  const args: Record<string, string> = {};
  for (const [key, value] of Object.entries(tags)) {
    if (typeof value === "string" && value !== "") args[key] = value;
  }
  return args;
}

export function mapMessage(msg: OutgoingMessage): Record<string, unknown> {
  const to = assertSingleRecipientAddress(msg.to);
  const personalization: Record<string, unknown> = {
    to: [parseMailbox(to)],
  };
  const args = customArgs(msg.tags);
  if (Object.keys(args).length > 0) personalization.custom_args = args;

  const content: { type: string; value: string }[] = [];
  if (typeof msg.text === "string" && msg.text !== "") {
    content.push({ type: "text/plain", value: msg.text });
  }
  if (typeof msg.html === "string" && msg.html !== "") {
    content.push({ type: "text/html", value: msg.html });
  }
  if (content.length === 0) content.push({ type: "text/plain", value: "" });

  const body: Record<string, unknown> = {
    personalizations: [personalization],
    from: parseMailbox(msg.from),
    subject: msg.subject,
    content,
  };
  if (msg.reply_to) body.reply_to = parseMailbox(msg.reply_to);
  if (msg.headers && Object.keys(msg.headers).length > 0) body.headers = { ...msg.headers };

  const categoryList = categories(msg.tags);
  if (categoryList.length > 0) body.categories = categoryList;

  // No service idempotency: idempotency_key, priority and route are dropped
  // (capabilities.idempotency, .priority and the lack of a route setting).
  return body;
}
