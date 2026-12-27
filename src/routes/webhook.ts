import type { Env } from "../env";
import { fail, ok } from "../http";
import {
  createConnection,
  DEFAULT_MAX_PER_MINUTE,
  getConnection,
} from "../data";
import {
  encryptSecrets,
  encryptString,
  ensureEnvResendConnection,
  handleConnectionWebhook,
} from "../delivery";

/**
 * Handles `POST /api/webhooks/{connection_id}` and legacy `POST /api/webhooks/resend`.
 * Signature verification is performed FIRST by each adapter's `parseWebhook` (401 on failure).
 */
export async function handleWebhook(
  request: Request,
  env: Env,
  connectionId = "resend",
): Promise<Response> {
  if (request.method.toUpperCase() !== "POST") return fail("method_not_allowed", 405);

  const id = connectionId.trim();
  if (!id) return fail("not_found", 404);

  // Backward compatibility for `/api/webhooks/resend`: ensure the env-backed Resend connection exists.
  if (id === "resend") {
    const ensured = await ensureEnvResendConnection(env);
    if (!ensured && !(await getConnection(env, "resend")) && env.RESEND_WEBHOOK_SECRET) {
      const secretsEnc = await encryptSecrets(env, {
        api_key: env.RESEND_API_KEY ?? "re_webhook_only",
        webhook_secret: env.RESEND_WEBHOOK_SECRET,
      });
      const webhookSecretEnc = await encryptString(env, env.RESEND_WEBHOOK_SECRET);
      try {
        await createConnection(env, {
          id: "resend",
          adapter: "resend",
          label: "Resend (env)",
          settings: "{}",
          secretsEnc,
          maxPerMinute: DEFAULT_MAX_PER_MINUTE,
          dailyCap: null,
          queueHighWater: null,
          webhookSecretEnc,
          isDefault: false,
        });
      } catch {
        // Concurrent insert race; proceed.
      }
    }
  }

  const result = await handleConnectionWebhook(env, id, request);
  if (!result.ok) {
    return fail(result.error ?? "webhook_failed", result.status);
  }
  return ok({
    processed: result.processed ?? 0,
    duplicates: result.duplicates ?? 0,
    ...(result.snsConfirmed ? { sns_confirmed: true } : {}),
  });
}
