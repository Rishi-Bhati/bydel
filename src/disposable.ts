/**
 * Disposable-address domain list and matcher (design/17-security.md 17.3, task S3).
 *
 * Operators can opt into blocking disposable email domains per project or via instance defaults,
 * edit the instance-wide list through the admin API, and override per-project allow/block lists.
 */
import type { Env } from "./env";
import type { ProjectConfig } from "./config";
import {
  addDisposableDomains,
  hasAnyDisposableDomain,
  listDisposableDomains,
  removeDisposableDomain,
  replaceDisposableDomains,
  type DisposableDomainRow,
} from "./data";

const DOMAIN_RE = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;

/** Curated built-in list of well-known throwaway/disposable email domains. */
export const DEFAULT_DISPOSABLE_DOMAINS: readonly string[] = [
  "10minutemail.com",
  "10minutemail.net",
  "burnermail.io",
  "discard.email",
  "dispostable.com",
  "emailondeck.com",
  "fakeinbox.com",
  "getairmail.com",
  "getnada.com",
  "guerrillamail.biz",
  "guerrillamail.com",
  "guerrillamail.de",
  "guerrillamail.net",
  "guerrillamail.org",
  "guerrillamailblock.com",
  "harakirimail.com",
  "inboxbear.com",
  "mailcatch.com",
  "maildrop.cc",
  "mailinator.com",
  "mailinator.net",
  "mailnesia.com",
  "mintemail.com",
  "mohmal.com",
  "mytemp.email",
  "nada.email",
  "pokemail.net",
  "sharklasers.com",
  "spam4.me",
  "spambox.us",
  "spamgourmet.com",
  "temp-mail.io",
  "temp-mail.org",
  "tempail.com",
  "tempinbox.com",
  "tempmail.com",
  "tempmail.net",
  "tempmailaddress.com",
  "throwaway.email",
  "throwawaymail.com",
  "tmpmail.net",
  "tmpmail.org",
  "trashmail.com",
  "trashmail.me",
  "trashmail.net",
  "yopmail.com",
  "yopmail.fr",
  "yopmail.net",
];

/** Normalize and validate a domain name (lowercase, no leading/trailing dots, valid labels). */
export function normalizeDomain(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const cleaned = raw.trim().toLowerCase().replace(/^@+/, "").replace(/\.+$/, "");
  if (!cleaned || cleaned.length > 253) return null;
  return DOMAIN_RE.test(cleaned) ? cleaned : null;
}

/** Extract the normalized domain portion from an email address. */
export function emailDomain(email: string): string | null {
  const at = email.lastIndexOf("@");
  if (at < 1) return null;
  return normalizeDomain(email.slice(at + 1));
}

/**
 * Expand a domain into itself and all parent domains with at least two labels.
 * Example: "a.b.example.com" -> ["a.b.example.com", "b.example.com", "example.com"].
 */
export function domainCandidates(domain: string): string[] {
  const parts = domain.split(".");
  const out: string[] = [];
  for (let i = 0; i <= parts.length - 2; i++) {
    out.push(parts.slice(i).join("."));
  }
  return out;
}

function matchesDomainList(candidates: string[], list: readonly string[] | undefined): boolean {
  if (!list?.length) return false;
  const set = new Set(list.map((d) => d.toLowerCase()));
  return candidates.some((c) => set.has(c));
}

/**
 * Resolve whether disposable-domain blocking is enabled for this project.
 * Project `security.block_disposable_domains` overrides instance default (`block_disposable_domains`).
 */
export function isDisposableBlockingEnabled(
  config: ProjectConfig,
  instanceDefaults: Record<string, string>,
): boolean {
  const projChoice = config.security?.block_disposable_domains;
  if (typeof projChoice === "boolean") return projChoice;
  return instanceDefaults.block_disposable_domains === "on";
}

/**
 * Check whether an email address belongs to a blocked disposable domain for a project.
 *
 * Precedence:
 * 1. Project `security.disposable_allow` explicitly allows the domain (or parent domain).
 * 2. Project `security.disposable_block` explicitly blocks the domain (or parent domain),
 *    even if global disposable blocking is off.
 * 3. If disposable blocking is enabled (project or instance default), checks the editable
 *    instance-wide `disposable_domains` table (exact or parent domain match).
 */
export async function isBlockedDisposableEmail(
  env: Env,
  email: string,
  config: ProjectConfig,
  instanceDefaults: Record<string, string>,
): Promise<boolean> {
  const domain = emailDomain(email);
  if (!domain) return false;
  const candidates = domainCandidates(domain);

  if (matchesDomainList(candidates, config.security?.disposable_allow)) {
    return false;
  }
  if (matchesDomainList(candidates, config.security?.disposable_block)) {
    return true;
  }
  if (!isDisposableBlockingEnabled(config, instanceDefaults)) {
    return false;
  }
  return hasAnyDisposableDomain(env, candidates);
}

export async function getDisposableDomains(
  env: Env,
  opts: { query?: string; limit?: number; offset?: number } = {},
): Promise<{ total: number; rows: DisposableDomainRow[] }> {
  return listDisposableDomains(env, opts);
}

export async function upsertCustomDisposableDomains(
  env: Env,
  rawDomains: unknown[],
): Promise<{ added: string[]; invalid: string[] }> {
  const added: string[] = [];
  const invalid: string[] = [];
  const seen = new Set<string>();

  for (const raw of rawDomains) {
    const norm = normalizeDomain(raw);
    if (!norm) {
      invalid.push(String(raw ?? ""));
      continue;
    }
    if (!seen.has(norm)) {
      seen.add(norm);
      added.push(norm);
    }
  }

  if (added.length) {
    await addDisposableDomains(env, added, "custom");
  }
  return { added, invalid };
}

export async function deleteDisposableDomain(env: Env, rawDomain: string): Promise<boolean> {
  const norm = normalizeDomain(rawDomain);
  if (!norm) return false;
  return removeDisposableDomain(env, norm);
}

export async function resetDisposableDomains(env: Env): Promise<number> {
  return replaceDisposableDomains(env, [...DEFAULT_DISPOSABLE_DOMAINS], "builtin");
}
