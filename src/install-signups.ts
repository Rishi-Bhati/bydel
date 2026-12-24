/**
 * What an app install learns about, and may do with, the sign-up it made (design 16.8).
 *
 * Anyone can type anyone's address into a sign-up, so an install is only trusted with an address once
 * its owner has clicked the link that install's own sign-up sent ("proven"). Until then `/v1/status`
 * describes the sign-up, never the address: a new, pending, subscribed, unsubscribed, bounced or
 * suppressed address all look the same.
 */
import { uuid, type Env } from "./env";
import type { InstallSignupRow, ProjectScope, SubscriberRow } from "./data";
import { newSignupToken, parseSignupToken } from "./tokens";

/** How long an emailed confirmation link works. */
export const SIGNUP_TTL_MS = 7 * 86_400_000;

/**
 * How long a sign-up reads `pending`. Clients stop asking after one `not_asked`, so it must not come
 * while the link can still be clicked. The link is made a moment after the sign-up is recorded.
 */
export const SIGNUP_PENDING_MS = SIGNUP_TTL_MS + 3_600_000;

/**
 * The link this install's previous sign-up caused to be sent, when nobody clicked it yet. Also after that
 * sign-up was withdrawn: signing up again needs the same link, and withdrawing again has to switch it off.
 */
export function heldConfirmation(signup: InstallSignup | null | undefined, subscriberId: string): string | null {
  const previous = signup?.previous;
  if (!previous || previous.subscriber_id !== subscriberId) return null;
  return previous.proven_at ? null : previous.confirm_hash;
}

export type PublicSubscriptionState = "not_asked" | "pending" | "subscribed" | "unsubscribed";

export interface InstallState {
  state: PublicSubscriptionState;
  channel: string | null;
  /** Set only when the install is one of this person's own, so its visits count as theirs. */
  subscriber: SubscriberRow | null;
}

/** The sign-up a request is making. */
export interface InstallSignup {
  signupId: string;
  installId: string;
  /** The one it replaces, only when the request carried its `signup_token`. */
  previous: InstallSignupRow | null;
  /** The subscription this install proves is its own with its last `signup_token`, for the same address. */
  ownSubscriberId: string | null;
}

/** Bounced and complained read as "unsubscribed" so delivery states never leak (SPEC §2.4). */
function publicState(status: SubscriberRow["status"]): PublicSubscriptionState {
  return status === "pending" || status === "subscribed" ? status : "unsubscribed";
}

const NOT_ASKED: InstallState = { state: "not_asked", channel: null, subscriber: null };

export async function installState(db: ProjectScope, installId: string, nowMs = Date.now()): Promise<InstallState> {
  const [signup, linkedId] = await Promise.all([
    db.installSignup(installId),
    db.findInstallSubscriber(installId),
  ]);

  if (signup && (!signup.proven_at || signup.withdrawn_at)) {
    const reply = (state: PublicSubscriptionState): InstallState => ({
      state,
      channel: signup.channel,
      subscriber: null,
    });
    if (signup.next === "check_email" && !signup.proven_at) {
      if (Date.parse(signup.created_at) + SIGNUP_PENDING_MS <= nowMs) return NOT_ASKED;
      return reply(signup.withdrawn_at ? "unsubscribed" : "pending");
    }
    if (signup.withdrawn_at) return reply("unsubscribed");
    // Single opt-in answered "done" for an address this install did not add. Follow it exactly like
    // one it did add; a suppressed or bounced address has nothing to follow and stays as answered.
    if (!signup.subscriber_id) return reply("subscribed");
    const subscriber = await db.subscriberById(signup.subscriber_id);
    return subscriber ? reply(publicState(subscriber.status)) : NOT_ASKED;
  }

  const subscriber = linkedId ? await db.subscriberById(linkedId) : null;
  return subscriber
    ? { state: publicState(subscriber.status), channel: subscriber.channel, subscriber }
    : NOT_ASKED;
}

/**
 * Read what is needed to make a sign-up for this install. Depends on the install, not on the address's state.
 *
 * An `install_id` is no secret, so it gives no claim on the install's current sign-up, confirmed or
 * still waiting. That takes its `signup_token`. Without it the request counts as anybody's sign-up, and
 * the reply does not say so.
 */
export async function prepareInstallSignup(
  env: Env,
  db: ProjectScope,
  installId: string,
  email: string,
  presentedToken: string,
): Promise<{ signup: InstallSignup; token: string }> {
  const signupId = uuid();
  const [current, presentedId, token] = await Promise.all([
    db.installSignup(installId),
    presentedToken ? parseSignupToken(env, db.projectId, presentedToken) : null,
    newSignupToken(env, db.projectId, signupId),
  ]);
  const previous = current && presentedId === current.signup_id ? current : null;
  const proven = previous !== null && previous.proven_at !== null && previous.withdrawn_at === null;
  const linked = proven && previous.subscriber_id ? await db.subscriberById(previous.subscriber_id) : null;
  const own = linked && linked.email === email && linked.status === "subscribed" ? linked.id : null;
  return { signup: { signupId, installId, previous, ownSubscriberId: own }, token };
}
