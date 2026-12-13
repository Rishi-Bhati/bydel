import type { Env } from "./env";
import { now, uuid } from "./env";
import { DEFAULT_PROJECT_ID, getSentToday, incrementSendCounts, scope } from "./data";
import { oneLine } from "./markdown";
import { mailConfig } from "./settings";

export interface Message {
  to: string;
  subject: string;
  html: string;
  text: string;
  replyTo?: string;
  headers?: Record<string, string>;
}

export interface SendResult {
  ok: { to: string; providerId: string }[];
  failed: { to: string; error: string }[];
  transport: "resend" | "outbox";
}

const BATCH = 50;

export const mailMode = (env: Env): "resend" | "outbox" =>
  env.MAIL_MODE === "resend" && env.RESEND_API_KEY ? "resend" : "outbox";

/** Records today's sends so the provider cap cannot be exceeded by any sender. */
export async function countSent(
  env: Env,
  n: number,
  projectId = DEFAULT_PROJECT_ID,
  categoryId?: string,
): Promise<void> {
  const scopes = [projectId];
  if (categoryId) scopes.push(`${projectId}:${categoryId}`);
  await incrementSendCounts(env, n, scopes);
}

export async function sentToday(env: Env, scopeKey = "*"): Promise<number> {
  return getSentToday(env, scopeKey);
}

async function storeInOutbox(
  env: Env,
  messages: Message[],
  purpose: string,
  projectId: string,
): Promise<SendResult> {
  const result: SendResult = { ok: [], failed: [], transport: "outbox" };
  const config = await mailConfig(env);
  const from = `${config.fromName} <${config.fromAddress}>`;
  const at = now();
  const entries = messages.map((m) => {
    const id = uuid();
    result.ok.push({ to: m.to, providerId: id });
    return {
      id,
      categoryId: purpose,
      to: m.to,
      from,
      replyTo: m.replyTo ?? config.replyTo,
      subject: oneLine(m.subject),
      headers: m.headers,
      html: m.html,
      text: m.text,
      createdAt: at,
    };
  });
  if (entries.length) {
    await scope(env, projectId).insertOutbox(entries);
    await countSent(env, messages.length, projectId, purpose);
  }
  return result;
}

interface ResendResponse {
  data?: { id?: string }[];
  id?: string;
  message?: string;
  name?: string;
}

async function sendWithResend(
  env: Env,
  messages: Message[],
  purpose: string,
  projectId: string,
): Promise<SendResult> {
  const result: SendResult = { ok: [], failed: [], transport: "resend" };
  const config = await mailConfig(env);
  const from = `${config.fromName} <${config.fromAddress}>`;
  const replyTo = config.replyTo;

  for (let i = 0; i < messages.length; i += BATCH) {
    const chunk = messages.slice(i, i + BATCH);
    const payload = chunk.map((m) => ({
      from,
      to: [m.to],
      subject: oneLine(m.subject, 200),
      html: m.html,
      text: m.text,
      reply_to: m.replyTo ?? replyTo,
      ...(m.headers ? { headers: m.headers } : {}),
    }));

    try {
      const res = await fetch("https://api.resend.com/emails/batch", {
        method: "POST",
        headers: {
          authorization: `Bearer ${env.RESEND_API_KEY}`,
          "content-type": "application/json",
          "idempotency-key": `bydel-${projectId}-${purpose}-${chunk.map((m) => m.to).join(",").length}-${chunk[0]?.to ?? ""}-${Math.floor(Date.now() / 1000)}`,
        },
        body: JSON.stringify(payload),
      });

      if (!res.ok) {
        const detail = await res.text().catch(() => "");
        const error = `${res.status} ${detail.slice(0, 300)}`;
        for (const m of chunk) result.failed.push({ to: m.to, error });
        continue;
      }

      const body = (await res.json().catch(() => ({}))) as ResendResponse;
      const ids = body.data ?? [];
      chunk.forEach((m, idx) => {
        const id = ids[idx]?.id;
        if (id) result.ok.push({ to: m.to, providerId: id });
        else result.failed.push({ to: m.to, error: body.message ?? "no provider id" });
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : "network error";
      for (const m of chunk) result.failed.push({ to: m.to, error: message });
    }
  }

  if (result.ok.length) await countSent(env, result.ok.length, projectId, purpose);
  return result;
}

export async function sendMessages(
  env: Env,
  messages: Message[],
  purpose = "other",
  projectId = DEFAULT_PROJECT_ID,
): Promise<SendResult> {
  if (!messages.length) return { ok: [], failed: [], transport: mailMode(env) };
  if (mailMode(env) === "resend") return sendWithResend(env, messages, purpose, projectId);
  return storeInOutbox(env, messages, purpose, projectId);
}

export async function sendMessage(
  env: Env,
  message: Message,
  purpose = "other",
  projectId = DEFAULT_PROJECT_ID,
): Promise<SendResult> {
  return sendMessages(env, [message], purpose, projectId);
}
