// OutgoingMessage -> Mailgun v3 messages request (multipart/form-data).
// Docs: https://documentation.mailgun.com/docs/mailgun/api-reference/send/mailgun/messages/post-v3--domain-name--messages

import type { OutgoingMessage } from "../types";
import { assertSingleRecipientAddress } from "../net";

export function tagValues(tags: OutgoingMessage["tags"]): string[] {
  if (!tags) return [];
  const values = Object.values(tags).filter(
    (value): value is string => typeof value === "string" && value.trim() !== "",
  );
  return [...new Set(values.map((value) => value.trim()))];
}

/**
 * Mailgun takes Reply-To and any custom header with an `h:` prefix, tags with
 * `o:tag`, and metadata variables with `v:`. The API key is not part of the body.
 */
export function mapMessage(msg: OutgoingMessage): FormData {
  const to = assertSingleRecipientAddress(msg.to);
  const form = new FormData();
  form.append("from", msg.from);
  form.append("to", to);
  form.append("subject", msg.subject);
  if (typeof msg.text === "string" && msg.text !== "") form.append("text", msg.text);
  if (typeof msg.html === "string" && msg.html !== "") form.append("html", msg.html);
  if (!msg.text && !msg.html) form.append("text", "");

  if (msg.reply_to) form.append("h:Reply-To", msg.reply_to);
  for (const [name, value] of Object.entries(msg.headers ?? {})) {
    form.append(`h:${name}`, value);
  }

  if (msg.tags) {
    for (const [key, value] of Object.entries(msg.tags)) {
      if (typeof value === "string" && value !== "") form.append(`v:${key}`, value);
    }
  }
  for (const tag of tagValues(msg.tags)) form.append("o:tag", tag);

  // No service idempotency and no send priority or route: idempotency_key,
  // priority and route are dropped (capabilities.idempotency, .priority).
  return form;
}
