/** Helpers for tests that sign people up the way an app does, and follow the emails it causes. */
import { env } from "cloudflare:test";
import { expect } from "vitest";
import { addSuppression, getProject, updateProject } from "../src/data";
import { parseProjectConfig } from "../src/config";
import { formPost, jsonPost, type ClashContext } from "./clash-helpers";

type Fetch = ClashContext["fetchA"];

export const CONFIRM_OFF = {
  default: "off",
  website: "off",
  hosted_page: "off",
  app: "off",
  api: "off",
  attack_fallback: false,
} as const;

let ip = 0;
/** A new address each time, so per-IP limits never decide a test. */
export function freshIp(): Record<string, string> {
  ip += 1;
  return { "cf-connecting-ip": `198.19.${Math.floor(ip / 250) % 250}.${(ip % 250) + 1}` };
}

export async function turnOffConfirmation(projectId: string): Promise<void> {
  const project = await getProject(env, projectId);
  const config = { ...parseProjectConfig(project!.config), confirmation: CONFIRM_OFF };
  await updateProject(env, projectId, { config: JSON.stringify(config) });
}

export interface SignUpReply {
  status: number;
  headers: [string, string][];
  text: string;
  body: { ok: boolean; next?: string; signup_token?: string; error?: string };
}

async function read(res: Response): Promise<SignUpReply> {
  const text = await res.text();
  return { status: res.status, headers: [...res.headers].sort(), text, body: JSON.parse(text) };
}

export async function signUp(fetch: Fetch, email: string, installId?: string, extra: object = {}): Promise<SignUpReply> {
  const body = { email, source: "app", ...(installId ? { install_id: installId } : {}), ...extra };
  return read(await fetch("/v1/subscribe", jsonPost(body, freshIp())));
}

export async function status(fetch: Fetch, installId: string): Promise<{ state: string; channel: string | null }> {
  const res = await fetch("/v1/status", jsonPost({ install_id: installId }, freshIp()));
  expect(res.status).toBe(200);
  return (await res.json()) as { state: string; channel: string | null };
}

export async function unsubscribe(fetch: Fetch, token: unknown): Promise<SignUpReply> {
  return read(await fetch("/v1/unsubscribe", jsonPost({ signup_token: token }, freshIp())));
}

export async function mailsTo(db: ClashContext["scopeA"], email: string): Promise<{ id: string; purpose: string }[]> {
  return (await db.listOutbox(200)).filter((m) => m.to_address === email).map(({ id, purpose }) => ({ id, purpose }));
}

/** The confirmation token in the newest confirmation email to this address. */
export async function confirmToken(db: ClashContext["scopeA"], email: string): Promise<string> {
  const mail = (await mailsTo(db, email)).find((m) => m.purpose === "confirm");
  const item = await db.getOutboxItem(mail!.id);
  return decodeURIComponent(/\/subscribe\/confirm\?t=([^\s]+)/.exec(item!.text)![1]!);
}

/** The link in the newest email of any kind that ends an app's wait for this address. */
export async function linkForApp(db: ClashContext["scopeA"], email: string): Promise<string> {
  for (const { id } of await mailsTo(db, email)) {
    const link = /\/subscribe\/confirm\?t=([^\s]+)/.exec((await db.getOutboxItem(id))!.text)?.[1];
    if (link) return decodeURIComponent(link);
  }
  throw new Error(`no confirmation link was mailed to ${email}`);
}

/** What the person does: press the button on the page the emailed link opens. */
export async function confirm(fetch: Fetch, token: string): Promise<Response> {
  return fetch("/subscribe/confirm", formPost({ t: token }));
}

export const ADDRESS_STATES = [
  "new",
  "pending",
  "subscribed",
  "unsubscribed",
  "complained",
  "bounced",
  "suppressed",
] as const;
export type AddressState = (typeof ADDRESS_STATES)[number];

/** Put an address in one of the states an outsider must not be able to tell apart. */
export async function seedAddress(ctx: ClashContext, state: AddressState): Promise<string> {
  const email = `is-${state}@example.com`;
  if (state === "new") return email;
  if (state === "suppressed") {
    await addSuppression(env, email, "manual", ctx.fixture.projectA);
    return email;
  }
  const at = new Date(Date.now() - 3 * 86_400_000).toISOString();
  await ctx.scopeA.createSubscriber({
    id: crypto.randomUUID(),
    email,
    name: "Someone",
    status: state,
    // Not what the probes ask for, so a leak of the person's own channel shows.
    channel: "beta",
    signupBuildChannel: "website",
    source: "website",
    signupVersion: null,
    confirmHash: state === "pending" ? "0".repeat(64) : null,
    confirmExpiresAt: state === "pending" ? new Date(Date.now() + 4 * 86_400_000).toISOString() : null,
    confirmedAt: state === "pending" ? null : at,
    consentAt: state === "pending" ? null : at,
    at,
  });
  return email;
}
