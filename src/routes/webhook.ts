import type { Env } from "../env";
import { now } from "../env";
import { fail, ok } from "../http";
import { applyGlobalBounceOrComplaint, recordDeliveryEvent } from "../data";

/** Svix signs `id.timestamp.body` and sends `v1,<base64>`; the secret is `whsec_<base64>`. */
async function verifySvix(env: Env, request: Request, rawBody: string): Promise<boolean> {
  const secret = env.RESEND_WEBHOOK_SECRET;
  if (!secret) return false;
  const id = request.headers.get("svix-id");
  const timestamp = request.headers.get("svix-timestamp");
  const signatures = request.headers.get("svix-signature");
  if (!id || !timestamp || !signatures) return false;

  const ts = Number.parseInt(timestamp, 10);
  if (!Number.isFinite(ts) || Math.abs(Date.now() / 1000 - ts) > 300) return false;

  const keyBytes = Uint8Array.from(atob(secret.replace(/^whsec_/, "")), (c) => c.charCodeAt(0));
  const key = await crypto.subtle.importKey("raw", keyBytes, { name: "HMAC", hash: "SHA-256" }, false, [
    "sign",
  ]);
  const signed = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(`${id}.${timestamp}.${rawBody}`));
  const expected = btoa(String.fromCharCode(...new Uint8Array(signed)));

  return signatures.split(" ").some((part) => {
    const [, value] = part.split(",", 2);
    return value === expected;
  });
}

interface ResendEvent {
  type?: string;
  data?: { email_id?: string; to?: string[] | string };
}

function mapResendEventType(
  raw: string,
): "sent" | "delivered" | "failed" | "bounced" | "complained" | "deferred" {
  switch (raw) {
    case "email.delivered":
      return "delivered";
    case "email.bounced":
      return "bounced";
    case "email.complained":
      return "complained";
    case "email.delivery_delayed":
      return "deferred";
    case "email.failed":
      return "failed";
    default:
      return "sent";
  }
}

export async function handleWebhook(request: Request, env: Env): Promise<Response> {
  if (request.method.toUpperCase() !== "POST") return fail("method_not_allowed", 405);
  const raw = await request.text();

  if (!(await verifySvix(env, request, raw))) return fail("invalid_signature", 401);

  let event: ResendEvent;
  try {
    event = JSON.parse(raw) as ResendEvent;
  } catch {
    return fail("invalid_json");
  }

  const type = event.type ?? "unknown";
  const providerId = event.data?.email_id ?? null;
  const recipients = event.data?.to;
  const to = Array.isArray(recipients) ? recipients[0] : recipients;

  await recordDeliveryEvent(env, {
    connectionId: "resend",
    messageId: null,
    type: mapResendEventType(type),
    detail: JSON.stringify({ provider_id: providerId, raw_type: type }),
    createdAt: now(),
  });

  if (to && (type === "email.bounced" || type === "email.complained")) {
    await applyGlobalBounceOrComplaint(env, String(to), type === "email.complained" ? "complained" : "bounced");
  }

  return ok();
}
