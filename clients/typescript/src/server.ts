/**
 * Server-side client for products that already have their own sign-up and login: tell Bydel who
 * ticked the newsletter box, and read or change that choice from your own account settings.
 *
 * Needs a project API key with the "subscribers" permission. Never ship that key to a browser or app.
 */

export interface BydelServerOptions {
  /** `https://news.example.com` or `https://bydel.example.com/p/example`. */
  projectUrl: string;
  /** Project API key (`bydel_sk_...`) with the "subscribers" permission. */
  apiKey: string;
  /** Give up on a call after this long. Default 10 seconds. */
  timeoutMs?: number;
  /** Defaults to the global `fetch`. */
  fetch?: typeof fetch;
}

export type SubscriberStatus = "pending" | "subscribed" | "unsubscribed" | "bounced" | "complained";

export interface ServerSubscriber {
  email: string;
  name: string | null;
  status: SubscriberStatus;
  /** True only when mail is being sent: confirmed and not unsubscribed. */
  subscribed: boolean;
  channel: string;
  /** Ids of the topics that are switched on. */
  topics: string[];
  created_at: string;
  confirmed_at: string | null;
  unsubscribed_at: string | null;
}

export interface ServerSubscribeParams {
  email: string;
  name?: string | null;
  /** Topics to switch on. Leave out for every topic. For someone already subscribed, these are added. */
  topics?: string[];
  channel?: string;
  /**
   * Set to true only when your app has checked that this person owns the address. Skips the
   * confirmation email if the project has "Trust addresses my app has verified" switched on.
   */
  emailVerified?: boolean;
  /** Your label for the wording next to the checkbox, stored as proof of consent. */
  consentVersion?: string;
  /** Where the signup came from, such as "signup" or "checkout". Default "api". */
  source?: string;
}

export interface ServerUpdateParams {
  email: string;
  name?: string | null;
  /** The full list of topics to leave on. Topics that are not listed are switched off. */
  topics?: string[];
  channel?: string;
}

export interface ServerSubscribeResult {
  /** "check_email": a confirmation email is needed first. "done": already subscribed. */
  next: "check_email" | "done";
  subscriber: ServerSubscriber;
}

/** Any refusal by Bydel, or a failure to reach it (`status` 0, code "network_error" or "timeout"). */
export class BydelServerError extends Error {
  readonly code: string;
  readonly status: number;
  /** Seconds to wait before trying again, when Bydel said so. */
  readonly retryAfter: number | null;

  constructor(code: string, status: number, message?: string, retryAfter: number | null = null) {
    super(message || `Bydel request failed: ${code}`);
    this.name = "BydelServerError";
    this.code = code;
    this.status = status;
    this.retryAfter = retryAfter;
  }
}

type Body = Record<string, unknown>;

/** Pages have `document`; browser workers do not, but every browser's user agent starts with "Mozilla/". */
function inBrowser(): boolean {
  const g = globalThis as { document?: unknown; navigator?: { userAgent?: unknown } };
  return typeof g.document !== "undefined" || String(g.navigator?.userAgent ?? "").startsWith("Mozilla/");
}

export class BydelServer {
  private readonly base: string;
  private readonly apiKey: string;
  private readonly timeoutMs: number;
  private readonly fetchImpl: typeof fetch;

  constructor(options: BydelServerOptions) {
    if (!options.projectUrl) throw new TypeError("projectUrl is required");
    if (!options.apiKey) throw new TypeError("apiKey is required");
    if (inBrowser()) {
      throw new Error("BydelServer must not run in a browser: it would expose your API key.");
    }
    this.base = `${options.projectUrl.replace(/\/+$/, "")}/v1/subscribers`;
    this.apiKey = options.apiKey;
    this.timeoutMs = options.timeoutMs ?? 10_000;
    this.fetchImpl = options.fetch ?? ((input, init) => fetch(input, init));
  }

  /** Subscribe someone who ticked the box. Safe to call again for the same person. */
  async subscribe(params: ServerSubscribeParams): Promise<ServerSubscribeResult> {
    const res = await this.post("", {
      email: params.email,
      name: params.name,
      topics: params.topics,
      channel: params.channel,
      email_verified: params.emailVerified,
      consent_version: params.consentVersion,
      source: params.source,
    });
    return { next: res.next as ServerSubscribeResult["next"], subscriber: res.subscriber as ServerSubscriber };
  }

  /** The person's current state, or null when they are not on the list. */
  async get(email: string): Promise<ServerSubscriber | null> {
    return (await this.post("/lookup", { email })).subscriber as ServerSubscriber | null;
  }

  /** Change name, channel or topics. Only call this for the signed-in owner of the address. */
  async update(params: ServerUpdateParams): Promise<ServerSubscriber> {
    const { email, name, topics, channel } = params;
    return (await this.post("/update", { email, name, topics, channel })).subscriber as ServerSubscriber;
  }

  /** Stop all list mail. Returns null when the person was never on the list. */
  async unsubscribe(email: string): Promise<ServerSubscriber | null> {
    return (await this.post("/unsubscribe", { email })).subscriber as ServerSubscriber | null;
  }

  /** Move a subscription to a new address that your app has verified. */
  async changeEmail(email: string, newEmail: string): Promise<ServerSubscriber> {
    return (await this.post("/change-email", { email, new_email: newEmail, email_verified: true }))
      .subscriber as ServerSubscriber;
  }

  /** Erase everything the project holds about the person, for example when they delete their account. */
  async delete(email: string): Promise<boolean> {
    return Boolean((await this.post("/delete", { email })).deleted);
  }

  private async post(path: string, body: Body): Promise<Body> {
    const signal = AbortSignal.timeout(this.timeoutMs);
    let status = 0;
    let data: Body | null = null;
    let retryAfter: number | null = null;
    try {
      const res = await this.fetchImpl(`${this.base}${path}`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${this.apiKey}` },
        body: JSON.stringify(body),
        // Never carry the key to wherever a redirect points.
        redirect: "error",
        signal,
      });
      status = res.status;
      const wait = Number(res.headers.get("retry-after"));
      retryAfter = Number.isFinite(wait) && wait > 0 ? wait : null;
      data = (await res.json().catch((err: unknown) => {
        if (signal.aborted) throw err;
        return null;
      })) as Body | null;
    } catch (err) {
      if (signal.aborted) throw new BydelServerError("timeout", 0, "Bydel did not answer in time.");
      throw new BydelServerError("network_error", 0, err instanceof Error ? err.message : undefined);
    }
    if (status < 200 || status >= 300 || data?.ok !== true) {
      const code = typeof data?.error === "string" ? data.error : "unexpected_response";
      throw new BydelServerError(code, status, typeof data?.message === "string" ? data.message : undefined, retryAfter);
    }
    return data;
  }
}
