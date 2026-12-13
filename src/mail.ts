import type { Env } from "./env";
import { DEFAULT_PROJECT_ID, getSentToday, incrementSendCounts } from "./data";
import { sendImmediateMessage, type PipelineOptions } from "./delivery";

export interface Message {
  to: string;
  subject: string;
  html: string;
  text: string;
  replyTo?: string;
  headers?: Record<string, string>;
  subscriberId?: string | null;
  idempotencyKey?: string;
  connectionId?: string;
}

export interface SendResult {
  ok: { to: string; providerId: string }[];
  failed: { to: string; error: string }[];
  transport: string;
}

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

export async function sendMessages(
  env: Env,
  messages: Message[],
  purpose = "other",
  projectId = DEFAULT_PROJECT_ID,
  opts?: PipelineOptions,
): Promise<SendResult> {
  let transport: string = mailMode(env);
  if (!messages.length) return { ok: [], failed: [], transport };

  const ok: { to: string; providerId: string }[] = [];
  const failed: { to: string; error: string }[] = [];

  for (const m of messages) {
    const outcome = await sendImmediateMessage(
      env,
      {
        projectId,
        categoryId: purpose,
        to: m.to,
        subject: m.subject,
        html: m.html,
        text: m.text,
        replyTo: m.replyTo,
        headers: m.headers,
        subscriberId: m.subscriberId,
        idempotencyKey: m.idempotencyKey,
        connectionId: m.connectionId,
      },
      opts,
    );
    if (outcome.adapterKind) transport = outcome.adapterKind;
    if (outcome.ok) {
      ok.push({ to: m.to, providerId: outcome.remoteId ?? outcome.messageId ?? "" });
    } else {
      failed.push({ to: m.to, error: outcome.error ?? outcome.code ?? "send_failed" });
    }
  }

  return { ok, failed, transport };
}

export async function sendMessage(
  env: Env,
  message: Message,
  purpose = "other",
  projectId = DEFAULT_PROJECT_ID,
  opts?: PipelineOptions,
): Promise<SendResult> {
  return sendMessages(env, [message], purpose, projectId, opts);
}
