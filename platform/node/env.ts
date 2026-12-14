// Builds the Worker `Env` object from Node environment variables,
// including an optional trusted Unsent service-binding shim (`UNSENT_URL`).

import type { Env } from "../../src/env";

const BINDING_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

export interface BuildNodeEnvOptions {
  db: D1Database;
  assets: Fetcher;
  processEnv?: Record<string, string | undefined>;
  fetchImpl?: typeof fetch;
}

/**
 * Create a Fetcher-compatible binding pointing to a trusted, operator-configured
 * internal Unsent URL (e.g. `http://unsent:8787` on a private Docker network).
 *
 * This mirrors Cloudflare Service Bindings: `unsentAdapter` talks to `env.UNSENT`
 * when `binding_name: "UNSENT"` is selected, while admin-entered `base_url` values
 * continue to go through `checkOutboundUrl` with full SSRF protection.
 */
export function createTrustedUrlBinding(
  rawUrl: string,
  fetchImpl: typeof fetch = fetch,
): Fetcher {
  let targetBase: URL;
  try {
    targetBase = new URL(rawUrl.trim());
  } catch {
    throw new Error(`Invalid UNSENT_URL: "${rawUrl}" is not a valid URL.`);
  }
  if (targetBase.protocol !== "http:" && targetBase.protocol !== "https:") {
    throw new Error(`Invalid UNSENT_URL: protocol must be http: or https:, got "${targetBase.protocol}".`);
  }
  if (targetBase.username || targetBase.password) {
    throw new Error("Invalid UNSENT_URL: must not contain embedded credentials.");
  }

  const basePath = targetBase.pathname.replace(/\/+$/, "");

  const bindingFetch = async (
    input: RequestInfo | URL,
    init?: RequestInit,
  ): Promise<Response> => {
    const incomingUrl =
      input instanceof Request
        ? new URL(input.url)
        : input instanceof URL
          ? input
          : new URL(input);

    const rewritten = new URL(targetBase.origin);
    rewritten.pathname = `${basePath}${incomingUrl.pathname}`;
    rewritten.search = incomingUrl.search;

    if (input instanceof Request) {
      const forwarded = new Request(rewritten.toString(), input);
      return fetchImpl(forwarded, { ...init, redirect: init?.redirect ?? "manual" });
    }
    return fetchImpl(rewritten.toString(), { ...init, redirect: init?.redirect ?? "manual" });
  };

  return {
    fetch: bindingFetch as unknown as Fetcher["fetch"],
  } as Fetcher;
}

export function buildNodeEnv(opts: BuildNodeEnvOptions): Env {
  const src = opts.processEnv ?? process.env;

  const sessionSecret = src.SESSION_SECRET?.trim() ?? "";
  const manageSecret = src.MANAGE_SECRET?.trim() ?? "";
  if (!sessionSecret) {
    throw new Error("SESSION_SECRET environment variable is required.");
  }
  if (!manageSecret) {
    throw new Error("MANAGE_SECRET environment variable is required.");
  }

  const mailMode = src.MAIL_MODE === "resend" ? "resend" : "outbox";

  const env: Env = {
    DB: opts.db,
    ASSETS: opts.assets,
    ENVIRONMENT: src.ENVIRONMENT?.trim() || "production",
    SESSION_SECRET: sessionSecret,
    MANAGE_SECRET: manageSecret,
    ...(src.SECRETS_KEY?.trim() ? { SECRETS_KEY: src.SECRETS_KEY.trim() } : {}),
    ...(src.BYDEL_ENCRYPTION_KEY?.trim()
      ? { BYDEL_ENCRYPTION_KEY: src.BYDEL_ENCRYPTION_KEY.trim() }
      : {}),
    MAIL_MODE: mailMode,
    ...(src.RESEND_API_KEY?.trim() ? { RESEND_API_KEY: src.RESEND_API_KEY.trim() } : {}),
    ...(src.RESEND_WEBHOOK_SECRET?.trim()
      ? { RESEND_WEBHOOK_SECRET: src.RESEND_WEBHOOK_SECRET.trim() }
      : {}),
    ...(src.MAIL_FROM?.trim() ? { MAIL_FROM: src.MAIL_FROM.trim() } : {}),
    ...(src.MAIL_REPLY_TO?.trim() ? { MAIL_REPLY_TO: src.MAIL_REPLY_TO.trim() } : {}),
    ...(src.MAIL_FOOTER_ADDRESS?.trim()
      ? { MAIL_FOOTER_ADDRESS: src.MAIL_FOOTER_ADDRESS.trim() }
      : {}),
    ...(src.DAILY_SEND_LIMIT?.trim() ? { DAILY_SEND_LIMIT: src.DAILY_SEND_LIMIT.trim() } : {}),
    ...(src.PUBLIC_SIGNUP?.trim() ? { PUBLIC_SIGNUP: src.PUBLIC_SIGNUP.trim() } : {}),
    ...(src.SITE_ORIGIN?.trim() ? { SITE_ORIGIN: src.SITE_ORIGIN.trim() } : {}),
  };

  const unsentUrl = src.UNSENT_URL?.trim();
  if (unsentUrl) {
    const bindingName = src.UNSENT_BINDING_NAME?.trim() || "UNSENT";
    if (
      !BINDING_NAME_RE.test(bindingName) ||
      bindingName === "DB" ||
      bindingName === "ASSETS"
    ) {
      throw new Error(`Invalid UNSENT_BINDING_NAME: "${bindingName}".`);
    }
    (env as unknown as Record<string, unknown>)[bindingName] = createTrustedUrlBinding(
      unsentUrl,
      opts.fetchImpl,
    );
  }

  return env;
}
