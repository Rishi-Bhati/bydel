import type { Env } from "../env";
import { now, siteOrigin, uuid } from "../env";
import {
  buildChannelFromVersion,
  DEFAULT_PROJECT_ID,
  LIMITS,
  normalizeChannel,
  normalizeEmail,
  normalizeName,
  normalizeSource,
  scope,
  type BuildChannel,
  type Channel,
  type ProjectScope,
  type Source,
  type SubscriberRow,
} from "../data";
import type { ResolvedProject } from "../resolve";
import { fail, html, methodNotAllowed, ok, readJson, str, type Json } from "../http";
import { sendImmediateMessage } from "../delivery";
import {
  confirmPage,
  confirmResultPage,
  managePage,
  manageSavedPage,
  resendPage,
  simplePage,
  unsubscribePage,
  unsubscribedPage,
} from "../pages";
import { allow } from "../ratelimit";
import { mailConfig } from "../settings";
import { renderSystemEmail } from "../template";
import {
  linkToken,
  newConfirmToken,
  nonceHash,
  parseLinkToken,
  randomNonce,
  splitConfirmToken,
} from "../tokens";

const DAY_MS = 86_400_000;
const CONFIRM_TTL_MS = 7 * DAY_MS;
const CONFIRM_RECENT_MS = 10 * 60_000;
const ALREADY_SUBSCRIBED_WINDOW_MS = 10 * 60_000;
const TOKEN_MAX = 256;
const INSTALL_ID_RE = /^[a-zA-Z0-9-]{8,64}$/;

type ObservedBuildChannel = "stable" | "beta" | "unknown";
type Platform = "linux" | "windows" | "android" | "website";
type InstallEvent = "prompt_shown" | "deferred" | "never" | "settings_opened" | "subscribed";

const INSTALL_EVENTS: readonly InstallEvent[] = [
  "prompt_shown",
  "deferred",
  "never",
  "settings_opened",
  "subscribed",
];

export async function handlePublic(
  request: Request,
  env: Env,
  url: URL,
  resolved: ResolvedProject,
): Promise<Response> {
  const path = resolved.subpath;
  const method = request.method.toUpperCase();
  const db = scope(env, resolved.project.id);

  if (path === "/api/newsletter/subscribe" || path === "/v1/subscribe") {
    if (method !== "POST") return methodNotAllowed(["POST"]);
    return subscribe(request, env, db, resolved);
  }

  if (path === "/api/newsletter/events" || path === "/v1/events") {
    if (method !== "POST") return methodNotAllowed(["POST"]);
    return recordEvent(request, env, db);
  }

  if (path === "/api/newsletter/status" || path === "/v1/status") {
    if (method !== "POST") return methodNotAllowed(["POST"]);
    return status(request, db);
  }

  if (path === "/subscribe/confirm") {
    if (method === "GET") return confirmGet(env, db, url);
    if (method === "POST") return confirmPost(request, env, db, url, resolved);
    return methodNotAllowed(["GET", "POST"]);
  }

  if (path === "/subscribe/unsubscribe") {
    if (method === "GET") return unsubscribeGet(env, db, url);
    if (method === "POST") return unsubscribePost(request, env, db, url);
    return methodNotAllowed(["GET", "POST"]);
  }

  if (path === "/subscribe/manage") {
    if (method === "GET") return manageGet(env, db, url);
    if (method === "POST") return managePost(request, env, db, url);
    return methodNotAllowed(["GET", "POST"]);
  }

  if (path.startsWith("/subscribe/")) {
    return pageResponse(
      simplePage({
        origin: siteOrigin(env),
        title: "Page not found",
        heading: "Page not found",
        body: "That subscription page does not exist.",
      }),
      404,
    );
  }

  return fail("not_found", 404);
}

function pageResponse(body: string, status = 200): Response {
  return html(body, status, { "x-robots-tag": "noindex, nofollow" });
}

function validInstallId(raw: unknown): string | null {
  const value = str(raw, 64);
  return INSTALL_ID_RE.test(value) ? value : null;
}

function normalizePlatform(raw: unknown): Platform | null {
  const value = str(raw, 20).toLowerCase();
  return value === "linux" || value === "windows" || value === "android" || value === "website"
    ? value
    : null;
}

function platformFromSource(source: Source): Platform | null {
  return source === "linux" || source === "windows" || source === "android" || source === "website"
    ? source
    : null;
}

function observedBuild(raw: unknown, version: string): ObservedBuildChannel {
  const value = str(raw, 12).toLowerCase();
  if (value === "stable" || value === "beta" || value === "unknown") return value;
  const derived = buildChannelFromVersion(version);
  return derived === "beta" ? "beta" : derived === "stable" ? "stable" : "unknown";
}

function optionalObservedBuild(raw: unknown, version: string): ObservedBuildChannel | null {
  const value = str(raw, 12).toLowerCase();
  if (value === "stable" || value === "beta" || value === "unknown") return value;
  return version ? observedBuild(raw, version) : null;
}

function formValue(body: Json | null, url: URL, name: string): string {
  return str(body?.[name], TOKEN_MAX) || str(url.searchParams.get(name), TOKEN_MAX);
}

interface IssuedConfirmation {
  token: string;
  hash: string;
  expiresAt: string;
}

async function issueConfirmation(subscriberId: string): Promise<IssuedConfirmation> {
  const nonce = randomNonce();
  return {
    token: newConfirmToken(subscriberId, nonce),
    hash: await nonceHash(nonce),
    expiresAt: new Date(Date.now() + CONFIRM_TTL_MS).toISOString(),
  };
}

async function deliverConfirmation(
  env: Env,
  resolved: ResolvedProject,
  to: string,
  token: string,
  subscriberId?: string,
): Promise<boolean> {
  const origin = siteOrigin(env);
  const config = await mailConfig(env);
  const rendered = renderSystemEmail({
    heading: "Confirm your Bydel subscription",
    body: "One click and you are on the list. If you did not ask for this, ignore the email and nothing happens.",
    actionLabel: "Confirm subscription",
    actionUrl: `${origin}${resolved.basePath}/subscribe/confirm?t=${encodeURIComponent(token)}`,
    footnote: "This link works for 7 days.",
    footerAddress: config.footerAddress,
    reason: "You asked to confirm this address for Bydel news.",
  });
  try {
    const result = await sendImmediateMessage(env, {
      projectId: resolved.project.id,
      categoryId: "confirm",
      to,
      subject: "Confirm your Bydel subscription",
      html: rendered.html,
      text: rendered.text,
      subscriberId: subscriberId ?? null,
    });
    return result.ok;
  } catch {
    return false;
  }
}

async function deliverAlreadySubscribed(
  env: Env,
  resolved: ResolvedProject,
  subscriber: SubscriberRow,
): Promise<void> {
  const origin = siteOrigin(env);
  const config = await mailConfig(env);
  const manageUrl = `${origin}${resolved.basePath}/subscribe/manage?t=${await linkToken(env, subscriber.id, "manage")}`;
  const rendered = renderSystemEmail({
    heading: "You're already subscribed",
    body: "This address is already on the Bydel list. You can change what you get at any time.",
    actionLabel: "Manage preferences",
    actionUrl: manageUrl,
    footnote: "You can unsubscribe from the preferences page at any time.",
    footerAddress: config.footerAddress,
    reason: "This address is on the Bydel newsletter list.",
  });
  try {
    await sendImmediateMessage(env, {
      projectId: resolved.project.id,
      categoryId: "already_subscribed",
      to: subscriber.email,
      subject: "You're already subscribed to Bydel",
      html: rendered.html,
      text: rendered.text,
      subscriberId: subscriber.id,
    });
  } catch {
    // The public response must not reveal whether this address exists or whether mail was sent.
  }
}

async function subscribe(
  request: Request,
  env: Env,
  db: ProjectScope,
  resolved: ResolvedProject,
): Promise<Response> {
  if (!(await allow(env, request, `${db.projectId}:subscribe`, 10, 600))) {
    return fail("too_many_requests", 429);
  }
  const signupOpen =
    resolved.project.id === DEFAULT_PROJECT_ID
      ? (await mailConfig(env)).publicSignup
      : resolved.config.public_signup;
  if (!signupOpen) return fail("signup_closed", 403);

  const body = await readJson(request);
  if (!body) return fail("invalid_body");

  const email = normalizeEmail(body.email);
  if (!email) return fail("invalid_email");

  const name = normalizeName(body.name);
  const source = normalizeSource(body.source, str(body.platform, 20));
  const version = str(body.version, LIMITS.version);
  const observed = observedBuild(body.build_channel, version);
  const signupBuild: BuildChannel = source === "website" ? "website" : observed;
  const channel = normalizeChannel(body.channel, observed === "beta" ? "beta" : "stable");
  const installId = validInstallId(body.install_id);
  const at = now();
  const platform = platformFromSource(source);

  const existing = await db.subscriberByEmail(email);
  if (existing) {
    if (existing.status === "pending") {
      await refreshPending(env, db, resolved, existing, name, at);
    } else if (existing.status === "subscribed") {
      await refreshSubscribed(env, db, resolved, existing, name, at);
    } else if (existing.status === "unsubscribed") {
      await restartSubscription(env, db, resolved, existing, name, at);
    }
    // bounced and complained are accepted silently and never mailed again.

    if (existing.status !== "bounced" && existing.status !== "complained" && platform) {
      await db.touchPlatform(existing.id, platform, version || null, observed, at);
    }
    if (installId) {
      await db.linkInstall(installId, existing.id, platform, version || null, observed, at);
    }
    return ok();
  }

  const id = uuid();
  const confirmation = await issueConfirmation(id);
  await db.createSubscriber({
    id,
    email,
    name,
    channel,
    signupBuildChannel: signupBuild,
    source,
    signupVersion: version || null,
    confirmHash: confirmation.hash,
    confirmExpiresAt: confirmation.expiresAt,
    at,
  });

  if (platform) {
    await db.touchPlatform(id, platform, version || null, observed, at);
  }
  if (installId) {
    await db.linkInstall(installId, id, platform, version || null, observed, at);
  }
  await deliverConfirmation(env, resolved, email, confirmation.token, id);
  return ok();
}

async function refreshPending(
  env: Env,
  db: ProjectScope,
  resolved: ResolvedProject,
  subscriber: SubscriberRow,
  name: string | null,
  at: string,
): Promise<void> {
  const expiresAt = subscriber.confirm_expires_at ? Date.parse(subscriber.confirm_expires_at) : Number.NaN;
  const recentlySent =
    Number.isFinite(expiresAt) && expiresAt > Date.now() + CONFIRM_TTL_MS - CONFIRM_RECENT_MS;
  if (recentlySent) {
    await db.updateSubscriberName(subscriber.id, name, at);
    return;
  }

  const confirmation = await issueConfirmation(subscriber.id);
  await db.updatePendingConfirmation(subscriber.id, name, confirmation.hash, confirmation.expiresAt, at);
  await deliverConfirmation(env, resolved, subscriber.email, confirmation.token, subscriber.id);
}

async function refreshSubscribed(
  env: Env,
  db: ProjectScope,
  resolved: ResolvedProject,
  subscriber: SubscriberRow,
  name: string | null,
  at: string,
): Promise<void> {
  const lastSeen = subscriber.last_seen_at ? Date.parse(subscriber.last_seen_at) : Number.NaN;
  const maySend = !Number.isFinite(lastSeen) || Date.now() - lastSeen >= ALREADY_SUBSCRIBED_WINDOW_MS;
  await db.refreshSubscribedSubscriber(subscriber.id, name, at);
  if (maySend) await deliverAlreadySubscribed(env, resolved, subscriber);
}

async function restartSubscription(
  env: Env,
  db: ProjectScope,
  resolved: ResolvedProject,
  subscriber: SubscriberRow,
  name: string | null,
  at: string,
): Promise<void> {
  const confirmation = await issueConfirmation(subscriber.id);
  await db.restartSubscriber(subscriber.id, name, confirmation.hash, confirmation.expiresAt, at);
  await deliverConfirmation(env, resolved, subscriber.email, confirmation.token, subscriber.id);
}

async function recordEvent(request: Request, env: Env, db: ProjectScope): Promise<Response> {
  if (!(await allow(env, request, `${db.projectId}:events`, 120, 600))) {
    return fail("too_many_requests", 429);
  }
  const body = await readJson(request);
  if (!body) return fail("invalid_body");

  const installId = validInstallId(body.install_id);
  if (!installId) return fail("invalid_install_id");

  const event = str(body.event, 30) as InstallEvent;
  if (!INSTALL_EVENTS.includes(event)) return fail("invalid_event");

  const version = str(body.version, LIMITS.version);
  await db.recordInstallEvent({
    installId,
    event,
    platform: normalizePlatform(body.platform),
    version: version || null,
    buildChannel: optionalObservedBuild(body.build_channel, version),
    at: now(),
  });
  return ok();
}

async function status(request: Request, db: ProjectScope): Promise<Response> {
  const body = (await readJson(request)) ?? {};
  const installId = validInstallId(body.install_id);
  if (!installId) return ok({ state: "not_asked" });

  const subscriberId = await db.findInstallSubscriber(installId);
  if (!subscriberId) return ok({ state: "not_asked" });

  const subscriber = await db.subscriberById(subscriberId);
  if (!subscriber) return ok({ state: "not_asked" });

  const at = now();
  const platform = normalizePlatform(body.platform);
  const version = str(body.version, LIMITS.version);
  const buildChannel = optionalObservedBuild(body.build_channel, version);
  if (platform) {
    await db.touchSeenPlatform(subscriber.id, platform, version || null, buildChannel, at);
  }
  await db.touchSubscriberLastSeen(subscriber.id, at);

  return ok({ state: subscriber.status, channel: subscriber.channel });
}

function timingSafeEqual(left: string, right: string): boolean {
  let diff = left.length ^ right.length;
  const length = Math.max(left.length, right.length);
  for (let i = 0; i < length; i++) {
    diff |= (left.charCodeAt(i) || 0) ^ (right.charCodeAt(i) || 0);
  }
  return diff === 0;
}

function confirmExpired(subscriber: SubscriberRow): boolean {
  const expiry = subscriber.confirm_expires_at ? Date.parse(subscriber.confirm_expires_at) : Number.NaN;
  return !Number.isFinite(expiry) || expiry <= Date.now();
}

interface ConfirmationLookup {
  subscriber: SubscriberRow;
  hash: string;
  hashMatches: boolean;
}

async function lookupConfirmation(db: ProjectScope, token: string): Promise<ConfirmationLookup | null> {
  const parsed = splitConfirmToken(token);
  if (!parsed) return null;
  const subscriber = await db.subscriberById(parsed.id);
  if (!subscriber) return null;
  const hash = await nonceHash(parsed.nonce);
  const hashMatches = subscriber.confirm_hash ? timingSafeEqual(hash, subscriber.confirm_hash) : false;
  return { subscriber, hash, hashMatches };
}

async function confirmGet(env: Env, db: ProjectScope, url: URL): Promise<Response> {
  const origin = siteOrigin(env);
  const token = formValue(null, url, "t");
  const lookup = await lookupConfirmation(db, token);
  if (
    lookup?.hashMatches &&
    lookup.subscriber.status === "pending" &&
    !confirmExpired(lookup.subscriber)
  ) {
    return pageResponse(confirmPage({ origin, token }));
  }

  const expired = Boolean(lookup && lookup.hashMatches && confirmExpired(lookup.subscriber));
  return pageResponse(resendPage({ origin, token, state: expired ? "expired" : "invalid" }), 400);
}

async function confirmPost(
  request: Request,
  env: Env,
  db: ProjectScope,
  url: URL,
  resolved: ResolvedProject,
): Promise<Response> {
  const origin = siteOrigin(env);
  const body = await readJson(request);
  const token = formValue(body, url, "t");
  const wantsResend = formValue(body, url, "resend") === "1";
  const lookup = await lookupConfirmation(db, token);

  if (wantsResend) {
    if (!lookup?.hashMatches || lookup.subscriber.status !== "pending") {
      return pageResponse(resendPage({ origin, token, state: "invalid" }), 400);
    }
    const confirmation = await issueConfirmation(lookup.subscriber.id);
    await db.updatePendingConfirmation(
      lookup.subscriber.id,
      null,
      confirmation.hash,
      confirmation.expiresAt,
      now(),
      true,
    );
    await deliverConfirmation(env, resolved, lookup.subscriber.email, confirmation.token, lookup.subscriber.id);
    return pageResponse(resendPage({ origin, token, state: "sent" }));
  }

  if (!lookup?.hashMatches) {
    return pageResponse(resendPage({ origin, token, state: "invalid" }), 400);
  }

  if (lookup.subscriber.status === "subscribed") {
    const manageUrl = `${origin}${resolved.basePath}/subscribe/manage?t=${await linkToken(env, lookup.subscriber.id, "manage")}`;
    return pageResponse(confirmResultPage({ origin, kind: "already", manageHref: manageUrl }));
  }

  if (lookup.subscriber.status !== "pending") {
    return pageResponse(resendPage({ origin, token, state: "invalid" }), 400);
  }

  if (confirmExpired(lookup.subscriber)) {
    return pageResponse(resendPage({ origin, token, state: "expired" }), 400);
  }

  await db.confirmSubscriber(lookup.subscriber.id, now());

  const manageUrl = `${origin}${resolved.basePath}/subscribe/manage?t=${await linkToken(env, lookup.subscriber.id, "manage")}`;
  return pageResponse(confirmResultPage({ origin, kind: "success", manageHref: manageUrl }));
}

async function subscriberForLink(
  env: Env,
  db: ProjectScope,
  token: string,
  purpose: "unsubscribe" | "manage",
): Promise<SubscriberRow | null> {
  const subscriberId = await parseLinkToken(env, token, purpose);
  if (!subscriberId) return null;
  return db.subscriberById(subscriberId);
}

async function unsubscribeGet(env: Env, db: ProjectScope, url: URL): Promise<Response> {
  const origin = siteOrigin(env);
  const token = formValue(null, url, "t");
  const subscriber = await subscriberForLink(env, db, token, "unsubscribe");
  if (!subscriber) {
    return pageResponse(
      simplePage({
        origin,
        title: "Unsubscribe link not valid",
        heading: "That link is not valid",
        body: "Open the unsubscribe link from a recent Bydel email and try again.",
      }),
      400,
    );
  }
  return pageResponse(unsubscribePage({ origin, token }));
}

async function unsubscribePost(
  request: Request,
  env: Env,
  db: ProjectScope,
  url: URL,
): Promise<Response> {
  const origin = siteOrigin(env);
  const body = await readJson(request);
  const token = formValue(body, url, "t");
  const subscriber = await subscriberForLink(env, db, token, "unsubscribe");
  if (!subscriber) {
    return pageResponse(
      simplePage({
        origin,
        title: "Unsubscribe link not valid",
        heading: "That link is not valid",
        body: "Open the unsubscribe link from a recent Bydel email and try again.",
      }),
      400,
    );
  }
  await db.unsubscribeSubscriber(subscriber.id, now());
  return pageResponse(unsubscribedPage({ origin }));
}

async function manageGet(env: Env, db: ProjectScope, url: URL): Promise<Response> {
  const origin = siteOrigin(env);
  const token = formValue(null, url, "t");
  const subscriber = await subscriberForLink(env, db, token, "manage");
  if (!subscriber) {
    return pageResponse(
      simplePage({
        origin,
        title: "Preferences link not valid",
        heading: "That link is not valid",
        body: "Open the preferences link from a recent Bydel email and try again.",
      }),
      400,
    );
  }
  return pageResponse(
    managePage({ origin, token, name: subscriber.name ?? "", channel: subscriber.channel }),
  );
}

async function managePost(
  request: Request,
  env: Env,
  db: ProjectScope,
  url: URL,
): Promise<Response> {
  const origin = siteOrigin(env);
  const body = await readJson(request);
  const token = formValue(body, url, "t");
  const subscriber = await subscriberForLink(env, db, token, "manage");
  if (!subscriber) {
    return pageResponse(
      simplePage({
        origin,
        title: "Preferences link not valid",
        heading: "That link is not valid",
        body: "Open the preferences link from a recent Bydel email and try again.",
      }),
      400,
    );
  }

  if (str(body?.action, 20) === "unsubscribe") {
    await db.unsubscribeSubscriber(subscriber.id, now());
    return pageResponse(unsubscribedPage({ origin }));
  }

  const name = normalizeName(body?.name);
  const channel: Channel = normalizeChannel(body?.channel);
  await db.updateSubscriberPreferences(subscriber.id, name, channel, now());
  return pageResponse(manageSavedPage({ origin, token, name: name ?? "", channel }));
}
