/**
 * Server-side subscriber API (design/16-integration.md 16.7, task I1).
 *
 * For products that already have their own sign-up and login: the app's backend tells Bydel who
 * ticked the newsletter box, shows and changes that choice in its own account settings, and removes
 * people when their account goes. Bydel stores subscribers and consent, never users or passwords.
 *
 * - Every call needs a project API key with the `subscribers` permission. There is no CORS: a key
 *   must never reach a browser.
 * - Addresses travel in the POST body, never in the URL, so they stay out of access logs.
 * - Because the caller is authenticated, the per-IP limits, bot checks and attack mode that guard
 *   public forms do not apply; a per-key limit does.
 */
import type { Env } from "../env";
import { now, uuid } from "../env";
import { resolveConfirmationForSource } from "../confirmation";
import {
  finalizeProjectPersonErasure,
  getInstanceDefaults,
  isSuppressed,
  normalizeEmail,
  normalizeName,
  scope,
  type ProjectScope,
  type SubscriberRow,
} from "../data";
import { canSendImmediateCategory } from "../delivery";
import { isBlockedDisposableEmail } from "../disposable";
import { fail, json, methodNotAllowed, readJson, type Json } from "../http";
import { checkConfirmationThrottle, checkSubjectRateLimit, releaseConfirmationThrottle } from "../ratelimit";
import type { ResolvedProject } from "../resolve";
import { requireApiKey } from "../send-api";
import {
  onSubscriberChannelChanged,
  onSubscriberConfirmed,
  onSubscriberTopicsChanged,
  onSubscriberUnsubscribed,
} from "../sequences";
import {
  deliverConfirmation,
  deliverWelcomeIfEnabled,
  issueConfirmation,
  recordConfirmDeliveryFailure,
  refreshPending,
  resolveChannelForSubscribe,
  restartSubscription,
  runMailTask,
} from "./public";

/** Per key, so one app's traffic (or one leaked key) cannot starve the instance. */
export const SUBSCRIBERS_API_LIMIT = 600;
export const SUBSCRIBERS_API_WINDOW_SECONDS = 60;

const CONSENT_SOURCE = "api";
const SOURCE_RE = /^[a-z0-9][a-z0-9_-]{0,19}$/;
const CONSENT_VERSION_RE = /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,63}$/;

interface Call {
  env: Env;
  url: URL;
  db: ProjectScope;
  resolved: ResolvedProject;
  body: Json;
  email: string;
  at: string;
  execCtx?: ExecutionContext;
}

type Handler = (call: Call) => Promise<Response>;

const HANDLERS: Record<string, Handler> = {
  "/v1/subscribers": subscribe,
  "/v1/subscribers/lookup": lookup,
  "/v1/subscribers/update": update,
  "/v1/subscribers/unsubscribe": unsubscribe,
  "/v1/subscribers/change-email": changeEmail,
  "/v1/subscribers/delete": remove,
};

export async function handleSubscribersApi(
  request: Request,
  env: Env,
  url: URL,
  resolved: ResolvedProject,
  path: string,
  execCtx?: ExecutionContext,
): Promise<Response> {
  const handler = Object.hasOwn(HANDLERS, path) ? HANDLERS[path] : undefined;
  if (!handler) return fail("not_found", 404);
  if (request.method.toUpperCase() !== "POST") return methodNotAllowed(["POST"]);

  const projectId = resolved.project.id;
  const auth = await requireApiKey(request, env, projectId, "subscribers");
  if (!auth.ok) return auth.response;

  const db = scope(env, projectId);
  const rl = await checkSubjectRateLimit(
    env,
    `key:${auth.keyRow.id}`,
    `${projectId}:subscribers_api`,
    SUBSCRIBERS_API_LIMIT,
    SUBSCRIBERS_API_WINDOW_SECONDS,
  );
  if (!rl.allowed) {
    return json({ ok: false, error: "rate_limited", retry_after: rl.retryAfter }, 429, {
      "retry-after": String(rl.retryAfter),
    });
  }

  const at = now();
  await db.touchApiKeyLastUsed(auth.keyRow.id, at);

  const response = await (async () => {
    const isJson = (request.headers.get("content-type") ?? "").toLowerCase().includes("application/json");
    const body = isJson ? await readJson(request) : null;
    if (!body) return fail("invalid_body", 400);
    const email = typeof body.email === "string" ? normalizeEmail(body.email) : null;
    if (!email) return fail("invalid_email", 400);
    return handler({ env, url, db, resolved, body, email, at, ...(execCtx ? { execCtx } : {}) });
  })();

  // Shows up in the Integrate page's live check. No address is recorded.
  await db.recordPublicRequest({
    endpoint: path.slice("/v1/".length),
    result: response.ok ? "ok" : await errorCode(response),
    at,
  });
  return response;
}

async function errorCode(response: Response): Promise<string> {
  const body = (await response.clone().json().catch(() => null)) as { error?: unknown } | null;
  return typeof body?.error === "string" ? body.error : "error";
}

// ---------------------------------------------------------------------------
// Shared pieces
// ---------------------------------------------------------------------------

async function enabledTopicIds(db: ProjectScope): Promise<string[]> {
  return (await db.listCategories()).filter((c) => c.type === "topic" && c.enabled === 1).map((c) => c.id);
}

/** What the app gets back: enough to draw its own settings screen. */
async function view(db: ProjectScope, subscriber: SubscriberRow | null) {
  if (!subscriber) return null;
  const [topics, optedOut] = await Promise.all([
    enabledTopicIds(db),
    db.listSubscriberOptedOutTopics(subscriber.id),
  ]);
  const off = new Set(optedOut);
  return {
    email: subscriber.email,
    name: subscriber.name,
    status: subscriber.status,
    subscribed: subscriber.status === "subscribed",
    channel: subscriber.channel,
    topics: topics.filter((id) => !off.has(id)),
    created_at: subscriber.created_at,
    confirmed_at: subscriber.confirmed_at,
    unsubscribed_at: subscriber.unsubscribed_at,
  };
}

async function respond(db: ProjectScope, email: string, extra: Json = {}): Promise<Response> {
  return json({ ok: true, ...extra, subscriber: await view(db, await db.subscriberByEmail(email)) });
}

/** `undefined` when the field was not sent. */
function readName(body: Json): { ok: true; name: string | null | undefined } | { ok: false } {
  if (body.name === undefined) return { ok: true, name: undefined };
  if (body.name === null) return { ok: true, name: null };
  if (typeof body.name !== "string" || /[\r\n]/.test(body.name)) return { ok: false };
  return { ok: true, name: normalizeName(body.name) };
}

/** `undefined` when the field was not sent. Unknown or disabled topics are refused, not dropped. */
function readTopics(body: Json, enabled: string[]): { ok: true; topics: Set<string> | undefined } | { ok: false } {
  if (body.topics === undefined || body.topics === null) return { ok: true, topics: undefined };
  if (!Array.isArray(body.topics)) return { ok: false };
  if (body.topics.some((t) => typeof t !== "string" || !enabled.includes(t))) return { ok: false };
  return { ok: true, topics: new Set(body.topics as string[]) };
}

/**
 * Whether the app's word that the person owns the address is accepted: the app must say so on this
 * call, and an admin must have turned `confirmation.trust_verified_email` on for the project.
 */
function readTrusted(body: Json, resolved: ResolvedProject): { ok: true; trusted: boolean } | { ok: false } {
  if (body.email_verified !== undefined && typeof body.email_verified !== "boolean") return { ok: false };
  return {
    ok: true,
    trusted: body.email_verified === true && resolved.config.confirmation.trust_verified_email === true,
  };
}

function readConsentVersion(body: Json): { ok: true; version: string | null } | { ok: false } {
  const raw = body.consent_version;
  if (raw === undefined || raw === null || raw === "") return { ok: true, version: null };
  if (typeof raw !== "string" || !CONSENT_VERSION_RE.test(raw)) return { ok: false };
  return { ok: true, version: raw };
}

/** Replace the opted-out set and start any `topic_on` sequences for what was switched on. */
async function saveTopics(
  call: Call,
  subscriber: SubscriberRow,
  enabled: string[],
  chosen: Set<string>,
): Promise<void> {
  const { env, db, at } = call;
  const before = await db.listSubscriberOptedOutTopics(subscriber.id);
  // Keep opt-outs from topics that are disabled right now, so re-enabling one never opts people in.
  const optedOut = [...enabled.filter((id) => !chosen.has(id)), ...before.filter((id) => !enabled.includes(id))];
  await db.setSubscriberOptedOutTopics(subscriber.id, optedOut, at);
  const turnedOn = before.filter((id) => chosen.has(id));
  if (turnedOn.length && subscriber.status === "subscribed") {
    await onSubscriberTopicsChanged(env, db.projectId, subscriber.id, turnedOn, at);
  }
}

// ---------------------------------------------------------------------------
// POST /{p}/v1/subscribers
// ---------------------------------------------------------------------------

async function subscribe(call: Call): Promise<Response> {
  const { env, url, db, resolved, body, email, at, execCtx } = call;

  const nameCheck = readName(body);
  if (!nameCheck.ok) return fail("invalid_name", 400);
  const trust = readTrusted(body, resolved);
  if (!trust.ok) return fail("invalid_email_verified", 400);
  const consent = readConsentVersion(body);
  if (!consent.ok) return fail("invalid_consent_version", 400);
  const channelCheck = resolveChannelForSubscribe(resolved.config, body.channel, "unknown");
  if (!channelCheck.ok) return fail("invalid_channel", 400);
  const enabled = await enabledTopicIds(db);
  const topicCheck = readTopics(body, enabled);
  if (!topicCheck.ok) return fail("invalid_topics", 400);
  let source = CONSENT_SOURCE;
  if (body.source !== undefined && body.source !== null && body.source !== "") {
    if (typeof body.source !== "string" || !SOURCE_RE.test(body.source)) return fail("invalid_source", 400);
    source = body.source;
  }

  const instanceDefaults = await getInstanceDefaults(env);
  if (await isBlockedDisposableEmail(env, email, resolved.config, instanceDefaults)) {
    return fail("disposable_email", 400);
  }
  if (await isSuppressed(env, email)) return fail("suppressed", 422);

  const { name } = nameCheck;
  const { topics } = topicCheck;

  let existing = await db.subscriberByEmail(email);
  if (!existing) {
    const confirmRequired =
      !trust.trusted && resolveConfirmationForSource(resolved.config, instanceDefaults.confirmation, CONSENT_SOURCE);
    const id = uuid();
    const confirmation = confirmRequired ? await issueConfirmation(env, db.projectId, id) : null;
    try {
      await db.createSubscriber({
        id,
        email,
        name: name ?? null,
        status: confirmRequired ? "pending" : "subscribed",
        channel: channelCheck.channel,
        signupBuildChannel: "unknown",
        source,
        signupVersion: null,
        confirmHash: confirmation?.hash ?? null,
        confirmExpiresAt: confirmation?.expiresAt ?? null,
        confirmedAt: confirmRequired ? null : at,
        consentMethod: confirmRequired ? "double_opt_in" : "single_opt_in",
        consentSource: CONSENT_SOURCE,
        consentAt: confirmRequired ? null : at,
        consentTextVersion: consent.version,
        at,
      });
    } catch (err) {
      // Two calls for one new address at once: the other one won, so carry on with its row.
      existing = await db.subscriberByEmail(email);
      if (!existing) throw err;
    }

    if (!existing) {
      if (topics) {
        await db.setSubscriberOptedOutTopics(id, enabled.filter((t) => !topics.has(t)), at);
      }
      if (confirmation) {
        const ready = await canSendImmediateCategory(env, db.projectId, "confirm");
        if (!ready.ok) {
          await recordConfirmDeliveryFailure(env, db, db.projectId, ready.error || ready.code);
        } else {
          const throttle = await checkConfirmationThrottle(env, db.projectId, email);
          if (throttle.allowed) {
            await runMailTask(env, execCtx, async () => {
              const sent = await deliverConfirmation(env, url, resolved, email, confirmation.token, id);
              if (!sent) await releaseConfirmationThrottle(env, throttle.token);
            });
          }
        }
      } else {
        await runMailTask(env, execCtx, () => deliverWelcomeIfEnabled(env, url, resolved, email, id, name ?? null));
        await onSubscriberConfirmed(env, db.projectId, id, at);
      }
      return respond(db, email, { next: confirmation ? "check_email" : "done" });
    }
  }

  if (existing.status === "bounced") return fail("suppressed", 422);

  if (existing.status === "subscribed") {
    // Only a trusted call may touch someone already on the list: otherwise typing another person's
    // address into the app's sign-up form would change what that person gets. Topics are added,
    // never removed; `update` replaces them.
    if (trust.trusted) {
      if (name && !existing.name) await db.refreshSubscribedSubscriber(existing.id, name, at);
      if (topics) {
        const off = new Set(await db.listSubscriberOptedOutTopics(existing.id));
        await saveTopics(call, existing, enabled, new Set(enabled.filter((t) => !off.has(t) || topics.has(t))));
      }
    }
    return respond(db, email, { next: "done" });
  }

  // Rule 11.4.7: someone who left comes back only through a confirmation email, whatever the app
  // says. A pending row may be exactly such a person, so it is never promoted here either.
  if (existing.status === "pending") {
    await refreshPending(env, url, db, resolved, existing, at, execCtx);
  } else {
    await restartSubscription(env, url, db, resolved, existing, at, CONSENT_SOURCE, consent.version, execCtx);
  }
  return respond(db, email, { next: "check_email" });
}

// ---------------------------------------------------------------------------
// lookup, update, unsubscribe, change-email, delete
// ---------------------------------------------------------------------------

/** An address that is not on the list is an answer (`subscriber: null`), not an error. */
async function lookup({ db, email }: Call): Promise<Response> {
  return respond(db, email);
}

async function update(call: Call): Promise<Response> {
  const { env, db, resolved, body, email, at } = call;
  const nameCheck = readName(body);
  if (!nameCheck.ok) return fail("invalid_name", 400);
  const enabled = await enabledTopicIds(db);
  const topicCheck = readTopics(body, enabled);
  if (!topicCheck.ok) return fail("invalid_topics", 400);
  let channel: string | undefined;
  if (body.channel !== undefined && body.channel !== null) {
    const check = resolveChannelForSubscribe(resolved.config, body.channel, "unknown");
    if (!check.ok || body.channel === "") return fail("invalid_channel", 400);
    channel = check.channel;
  }
  if (nameCheck.name === undefined && channel === undefined && topicCheck.topics === undefined) {
    return fail("nothing_to_update", 400);
  }

  const existing = await db.subscriberByEmail(email);
  if (!existing) return fail("not_found", 404);

  if (nameCheck.name !== undefined || channel !== undefined) {
    await db.updateSubscriberPreferences(
      existing.id,
      nameCheck.name !== undefined ? nameCheck.name : existing.name,
      channel ?? existing.channel,
      at,
    );
    if (channel !== undefined && channel !== existing.channel) {
      await onSubscriberChannelChanged(env, db.projectId, existing.id, existing.channel, channel, at);
    }
  }
  if (topicCheck.topics) await saveTopics(call, existing, enabled, topicCheck.topics);
  return respond(db, email);
}

async function unsubscribe({ env, db, email, at }: Call): Promise<Response> {
  const existing = await db.subscriberByEmail(email);
  // Bounced and complained rows already get no mail, and say more than "unsubscribed" would.
  if (existing && (existing.status === "subscribed" || existing.status === "pending")) {
    await db.unsubscribeSubscriber(existing.id, at);
    await onSubscriberUnsubscribed(env, db.projectId, existing.id, at);
  }
  return respond(db, email);
}

/**
 * Move a subscription to a new address. The new address gets its own row and the old one is erased:
 * links in mail sent to the old address (which never expire) must not open the new one.
 */
async function changeEmail(call: Call): Promise<Response> {
  const { env, db, resolved, body, email, at } = call;
  const trust = readTrusted(body, resolved);
  if (!trust.ok) return fail("invalid_email_verified", 400);
  const newEmail = typeof body.new_email === "string" ? normalizeEmail(body.new_email) : null;
  if (!newEmail) return fail("invalid_new_email", 400);
  if (!trust.trusted) {
    return fail("verified_email_required", 403, {
      message:
        "Send email_verified: true for the new address, and turn on 'Trust addresses my app has verified' for this project. Otherwise unsubscribe the old address and subscribe the new one.",
    });
  }

  const existing = await db.subscriberByEmail(email);
  if (!existing) return fail("not_found", 404);
  if (newEmail === email) return respond(db, email);
  if (existing.status !== "subscribed") return fail("not_subscribed", 409);
  if (await isBlockedDisposableEmail(env, newEmail, resolved.config, await getInstanceDefaults(env))) {
    return fail("disposable_email", 400);
  }
  if (await isSuppressed(env, newEmail)) return fail("suppressed", 422);
  if (await db.subscriberByEmail(newEmail)) return fail("subscriber_exists", 409);

  const id = uuid();
  const optedOut = await db.listSubscriberOptedOutTopics(existing.id);
  try {
    await db.createSubscriber({
      id,
      email: newEmail,
      name: existing.name,
      status: "subscribed",
      channel: existing.channel,
      signupBuildChannel: existing.signup_build_channel,
      source: existing.source,
      signupVersion: existing.signup_version,
      confirmHash: null,
      confirmExpiresAt: null,
      confirmedAt: at,
      consentMethod: "single_opt_in",
      consentSource: CONSENT_SOURCE,
      consentAt: at,
      consentTextVersion: existing.consent_text_version,
      at,
    });
  } catch (err) {
    if (await db.subscriberByEmail(newEmail)) return fail("subscriber_exists", 409);
    throw err;
  }
  await db.setSubscriberOptedOutTopics(id, optedOut, at);
  await erase(env, db, existing.id);
  return respond(db, newEmail);
}

async function remove({ env, db, email }: Call): Promise<Response> {
  const existing = await db.subscriberByEmail(email);
  if (existing) await erase(env, db, existing.id);
  return json({ ok: true, deleted: Boolean(existing) });
}

async function erase(env: Env, db: ProjectScope, id: string): Promise<void> {
  const email = await db.deleteSubscriber(id);
  if (email) await finalizeProjectPersonErasure(env, db.projectId, email);
}
