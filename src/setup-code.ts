// First-run claim (design 14.3, 17.6).
//
// A new instance has no admin password. The first sign-in needs the instance's one-time setup code
// instead of a well-known default, so a stranger who finds a fresh instance's address before its owner
// cannot claim it. The code is derived from SESSION_SECRET, which only the deployer has:
//
//   code = first 16 hex characters of HMAC-SHA256(key = SESSION_SECRET, "bydel-setup-code:v1:<generation>")
//
// shown as four groups of four (`1a2b-3c4d-5e6f-7a8b`, 64 bits). The installer, `npm run setup-code`, the
// Node runtime's start-up log and the Worker log print it; nothing in Bydel stores it, and no endpoint
// returns it. `<generation>` is the admin session generation (0 on a new instance). Setting the first
// password bumps it, so the code stops working once used, and `reset-password` (which keeps the generation)
// makes a fresh one. Anyone holding SESSION_SECRET can compute the code by hand:
//
//   printf 'bydel-setup-code:v1:0' | openssl dgst -sha256 -hmac "$SESSION_SECRET"
//
// and take the first 16 hex characters of the digest.
import type { Env } from "./env";
import { normalizePublicOrigin, requireSecret } from "./env";

export const SETUP_CODE_CONTEXT = "bydel-setup-code:v1:";
export const SETUP_CODE_HEX_LENGTH = 16;

const enc = new TextEncoder();

function toHex(bytes: Uint8Array): string {
  return [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function groupCode(hex: string): string {
  return hex.match(/.{1,4}/g)!.join("-");
}

/** Derive the setup code for a SESSION_SECRET and admin session generation. Throws if the secret is missing. */
export async function deriveSetupCode(sessionSecret: string | undefined, generation: number): Promise<string> {
  const secret = requireSecret(sessionSecret, "SESSION_SECRET");
  const gen = Number.isFinite(generation) && generation > 0 ? Math.floor(generation) : 0;
  const key = await crypto.subtle.importKey("raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, [
    "sign",
  ]);
  const mac = new Uint8Array(await crypto.subtle.sign("HMAC", key, enc.encode(`${SETUP_CODE_CONTEXT}${gen}`)));
  return groupCode(toHex(mac).slice(0, SETUP_CODE_HEX_LENGTH));
}

/** Lower-case hex digits only: people may type the code with or without dashes or spaces. */
export function normalizeSetupCode(input: string): string {
  return input.toLowerCase().replace(/[\s-]/g, "");
}

async function digest(value: string): Promise<Uint8Array> {
  return new Uint8Array(await crypto.subtle.digest("SHA-256", enc.encode(value)));
}

/**
 * Constant-time check of a typed setup code. Both sides are hashed first, so neither the length nor the
 * position of the first wrong character shows in the timing. False when SESSION_SECRET is missing or weak
 * (fail closed: without the deployer's secret nobody can claim the instance).
 */
export async function checkSetupCode(env: Env, generation: number, given: string): Promise<boolean> {
  let expected: string;
  try {
    expected = normalizeSetupCode(await deriveSetupCode(env.SESSION_SECRET, generation));
  } catch {
    return false;
  }
  const [a, b] = await Promise.all([
    digest(`bydel:setup-code-check:${normalizeSetupCode(given)}`),
    digest(`bydel:setup-code-check:${expected}`),
  ]);
  let diff = a.length ^ b.length;
  for (let i = 0; i < a.length; i++) diff |= a[i]! ^ b[i]!;
  return diff === 0;
}

let lastLogged: string | null = null;

/**
 * Print the setup code to the runtime log so the deployer can find it (Cloudflare: Workers Logs in the
 * dashboard or `wrangler tail`; Node and Docker: the process output). Called only while no admin password
 * is set; logs each code at most once per isolate or process.
 */
export async function logSetupCodeOnce(env: Env, generation: number, requestOrigin?: string): Promise<void> {
  let code: string;
  try {
    code = await deriveSetupCode(env.SESSION_SECRET, generation);
  } catch {
    return;
  }
  const marker = `${generation}:${code}`;
  if (lastLogged === marker) return;
  lastLogged = marker;
  const configuredOrigin = normalizePublicOrigin(env.SITE_ORIGIN);
  const origin =
    (configuredOrigin && configuredOrigin !== "https://example.com" ? configuredOrigin : null) ??
    normalizePublicOrigin(requestOrigin) ??
    null;
  const setupPath = origin ? `${origin}/setup` : "/setup";
  const docsPath = origin ? `${origin}/docs` : "/docs";
  console.log(
    `[bydel] First-run setup code: ${code} (sign in with it at ${setupPath} and choose your admin password; ` +
      `it stops working once a password is set). Docs: ${docsPath}`,
  );
}
