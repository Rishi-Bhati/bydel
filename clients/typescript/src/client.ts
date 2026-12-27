import { createFreshStorage, defaultUuidV4, parseAndMigrateStorage } from "./storage.js";
import type {
  BuildChannel,
  BydelHttpClient,
  BydelHttpRequest,
  BydelHttpResponse,
  BydelOptions,
  BydelStorage,
  EventName,
  ProjectConfig,
  PromptPolicy,
  PromptState,
  QueueItem,
  StorageData,
  SubscribeParams,
  SubscribeResult,
  SyncResult,
  UnsubscribeResult,
} from "./types.js";

const DAY_MS = 86_400_000;
const SYNC_INTERVAL_MS = DAY_MS;
const INITIAL_BACKOFF_MS = 60_000;
const MAX_BACKOFF_MS = DAY_MS;
const MAX_ATTEMPTS = 10;
const JITTER_RATIO = 0.2;
const MAX_QUEUE_SIZE = 50;
const REQUEST_TIMEOUT_MS = 30_000;
/** How long a tab waits for the others. A frozen tab may hold the lock for as long as it is open. */
const TAB_LOCK_TIMEOUT_MS = 60_000;
const TIMEOUT = "timeout";

const DEFAULT_POLICY: PromptPolicy = {
  first_ask_after_days: 0,
  reask_after_days: 30,
  max_asks: 2,
};

function normalizeEmail(raw: unknown): string | null {
  if (typeof raw !== "string" || /[\r\n]/.test(raw)) return null;
  const v = raw.trim().toLowerCase();
  if (!v || v.length > 254) return null;
  const at = v.indexOf("@");
  if (at <= 0 || at !== v.lastIndexOf("@")) return null;
  const local = v.slice(0, at);
  const domain = v.slice(at + 1);
  if (local.length > 64 || !domain || !domain.includes(".")) return null;
  if (/\s/.test(local) || !/^[a-z0-9.-]+$/.test(domain)) return null;
  if (domain.startsWith(".") || domain.endsWith(".") || domain.includes("..")) return null;
  return v;
}

function getHeader(
  headers: BydelHttpResponse["headers"],
  name: string,
): string | null {
  if (typeof (headers as { get?: unknown }).get === "function") {
    return (headers as { get(n: string): string | null }).get(name);
  }
  const target = name.toLowerCase();
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === target) return v;
  }
  return null;
}

function parseJsonObject(text: string): Record<string, unknown> | null {
  if (!text) return null;
  try {
    const parsed: unknown = JSON.parse(text);
    return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function parseRetryAfterSeconds(
  body: Record<string, unknown> | null,
  headers: BydelHttpResponse["headers"],
  nowMs: number,
): number | undefined {
  if (body && typeof body.retry_after === "number" && Number.isFinite(body.retry_after) && body.retry_after > 0) {
    return Math.ceil(body.retry_after);
  }
  const raw = getHeader(headers, "retry-after");
  if (!raw) return undefined;
  const trimmed = raw.trim();
  if (/^\d+$/.test(trimmed)) {
    const secs = Number.parseInt(trimmed, 10);
    return secs > 0 ? secs : undefined;
  }
  const dateMs = Date.parse(trimmed);
  if (Number.isFinite(dateMs)) {
    const secs = Math.ceil((dateMs - nowMs) / 1000);
    return secs > 0 ? secs : undefined;
  }
  return undefined;
}

function isRetryableStatus(status: number, body: Record<string, unknown> | null): boolean {
  if (status === 429 || status >= 500) return true;
  const err = body?.error;
  return (
    err === "rate_limited" ||
    err === "too_many_requests" ||
    err === "project_paused" ||
    err === "service_unavailable" ||
    err === "server_error"
  );
}

/** Bydel's own yes to a sign-up. The login page of some network also answers 200. */
function isSignupAccepted(status: number, body: Record<string, unknown> | null): boolean {
  return status >= 200 && status < 300 && body?.ok === true && (body.next === "check_email" || body.next === "done");
}

/** Later calls wait for earlier ones, so one request that never ends must not hold up the rest. */
async function withTimeout<T>(work: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      work,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(TIMEOUT)), REQUEST_TIMEOUT_MS);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/** Let one browser tab at a time run its calls, so that two never send the same queued sign-up. */
async function withTabLock<T>(name: string | undefined, run: () => Promise<T>): Promise<T> {
  let started = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const locks = globalThis.navigator?.locks;
    if (name && locks) {
      const waiting = new AbortController();
      timer = setTimeout(() => waiting.abort(), TAB_LOCK_TIMEOUT_MS);
      return await locks.request(name, { signal: waiting.signal }, () => {
        started = true;
        clearTimeout(timer);
        return run();
      });
    }
  } catch (err) {
    // Refused, for example in a sandboxed frame, or waited too long: go on without it.
    if (started) throw err;
  } finally {
    clearTimeout(timer);
  }
  return run();
}

function isPromiseLike<T>(v: T | Promise<T>): v is Promise<T> {
  return v !== null && typeof v === "object" && typeof (v as PromiseLike<T>).then === "function";
}

function isSafeChallengeUrl(raw: string, projectUrl: string): boolean {
  let parsed: URL;
  let base: URL;
  try {
    parsed = new URL(raw);
    base = new URL(projectUrl);
  } catch {
    return false;
  }
  if (parsed.username || parsed.password) return false;
  if (parsed.origin !== base.origin) return false;
  if (parsed.protocol === "https:") return true;
  if (parsed.protocol === "http:") {
    const h = parsed.hostname.toLowerCase();
    return h === "localhost" || h === "127.0.0.1" || h === "::1" || h === "[::1]";
  }
  return false;
}

export class Bydel {
  private readonly projectUrl: string;
  private readonly platform: string;
  private readonly version?: string;
  private readonly buildChannel?: BuildChannel;
  private readonly storage: BydelStorage;
  private readonly eventsEnabled: boolean;
  private readonly openUrl?: (url: string) => void | Promise<void>;
  private readonly httpClient: BydelHttpClient;
  private readonly nowFn: () => number;
  private readonly rngFn: () => number;
  private readonly uuidFn: () => string;

  private data!: StorageData;
  /** What the storage held when this client last read or wrote it, to spot another tab's changes. */
  private lastRaw!: string | null;
  private initPromise: Promise<this>;
  private queueSeq = 0;
  /** The end of the line for `sync()`, `subscribe()` and `unsubscribe()`: one runs at a time. */
  private line: Promise<unknown> = Promise.resolve();
  /** With asynchronous storage: writes that have not finished. */
  private writes: Promise<void> = Promise.resolve();
  private writeCount = 0;
  private asyncStorage = false;

  readonly prompt: {
    shouldAsk: (ctx: { goodMoment: boolean }) => boolean;
    shown: () => void;
    subscribe: (params: SubscribeParams) => Promise<SubscribeResult>;
    later: () => void;
    never: () => void;
  };

  constructor(options: BydelOptions) {
    // Both hold the `signup_token`: keep them out of console.log(client) and JSON.stringify(client).
    for (const key of ["data", "lastRaw"]) {
      Object.defineProperty(this, key, { value: null, writable: true, enumerable: false });
    }
    this.projectUrl = options.projectUrl.replace(/\/+$/, "");
    this.platform = options.platform;
    this.version = options.version;
    this.buildChannel = options.buildChannel;
    this.storage = options.storage;
    this.eventsEnabled = options.events !== false;
    this.openUrl = options.openUrl;
    this.nowFn = options.now ?? options.clock ?? Date.now;
    this.rngFn = options.random ?? options.rng ?? Math.random;
    this.uuidFn = options.uuid ?? defaultUuidV4;

    if (options.http) {
      this.httpClient = options.http;
    } else {
      const fetchImpl = options.fetch ?? globalThis.fetch;
      if (typeof fetchImpl !== "function") {
        throw new Error("Bydel requires global fetch or a custom fetch/http implementation");
      }
      this.httpClient = {
        async request(req) {
          const res = await fetchImpl.call(globalThis, req.url, {
            method: req.method,
            headers: req.headers,
            body: req.body,
            // Never pass the address and the token on to another host.
            ...(req.method === "POST" ? { redirect: "manual" as const } : {}),
          });
          return {
            // Browsers hide the status of a redirect.
            status: res.type === "opaqueredirect" ? 307 : res.status,
            headers: res.headers,
            bodyText: await res.text(),
          };
        },
      };
    }

    let raw: string | null | Promise<string | null> = null;
    let readable = true;
    try {
      raw = this.storage.get();
    } catch {
      readable = false;
    }
    if (isPromiseLike(raw)) {
      this.asyncStorage = true;
      this.data = createFreshStorage(this.nowFn(), this.uuidFn);
      this.initPromise = withTimeout(raw).then(
        async (resolved) => {
          this.lastRaw = resolved;
          const { data, shouldPersist } = parseAndMigrateStorage(resolved, this.nowFn(), this.uuidFn);
          this.data = data;
          if (shouldPersist) await this.persistAsync();
          return this;
        },
        // Unreadable right now: start empty, and write nothing over what may still be there.
        () => this,
      );
    } else {
      const { data, shouldPersist } = parseAndMigrateStorage(raw, this.nowFn(), this.uuidFn);
      this.data = data;
      this.lastRaw = raw;
      if (shouldPersist && readable) this.persist();
      this.initPromise = Promise.resolve(this);
    }

    this.prompt = {
      shouldAsk: (ctx) => this.shouldAskImpl(ctx),
      shown: () => this.shownImpl(),
      subscribe: (params) => this.subscribeImpl(params),
      later: () => this.laterImpl(),
      never: () => this.neverImpl(),
    };
  }

  /** Async factory for platforms with asynchronous storage adapters. */
  static async create(options: BydelOptions): Promise<Bydel> {
    const client = new Bydel(options);
    return client.init();
  }

  /** Wait for async storage initialization to complete. */
  init(): Promise<this> {
    return this.initPromise;
  }

  state(): PromptState {
    return this.data.state;
  }

  config(): ProjectConfig | null {
    return this.data.config;
  }

  installId(): string {
    return this.data.install_id;
  }

  settingsOpened(): void {
    this.reload();
    this.enqueueEvent("settings_opened");
  }

  /**
   * Whether `unsubscribe()` has a sign-up to end. False for people who finished signing up in the
   * browser or before the app could do this: point them to the link in any email instead.
   */
  canUnsubscribe(): boolean {
    this.reload();
    return this.data.signup_token !== null || this.data.queue.some((q) => q.kind === "subscribe");
  }

  /**
   * End the sign-up this install made: unsubscribe, or withdraw it while it waits to be confirmed.
   * Needs a connection; on failure nothing has changed and it can be called again.
   *
   * The one exception is `signup_uncertain`: a sign-up from this app got no answer. It is not sent again,
   * but it may have arrived, so point the person to the unsubscribe link in any email they get.
   */
  unsubscribe(): Promise<UnsubscribeResult> {
    return this.inLine(() => this.unsubscribeImpl());
  }

  private async unsubscribeImpl(): Promise<UnsubscribeResult> {
    if (!this.canUnsubscribe()) return { ok: false, error: "no_signup_token" };

    const token = this.data.signup_token;
    if (token) {
      // As plain text, so that a browser asks no permission first: a paused or archived project
      // refuses that question, because it carries no token (SPEC §2.6).
      const res = await this.postJson("/v1/unsubscribe", { signup_token: token }, "text/plain;charset=UTF-8");
      if (res.networkError) return { ok: false, error: "network_error" };
      // Only a clear yes counts: a login page of some network must not read as "unsubscribed".
      if (res.status !== 200 || res.body?.ok !== true) {
        const error = typeof res.body?.error === "string" ? res.body.error : `http_${res.status}`;
        const retryAfter = parseRetryAfterSeconds(res.body, res.headers, this.nowFn());
        if (error === "invalid_token" && this.data.signup_token === token) {
          this.data.signup_token = null;
          await this.persistAsync();
        }
        return { ok: false, error, ...(retryAfter !== undefined ? { retryAfter } : {}) };
      }
      // Another tab signed up again meanwhile: end that one too.
      if (this.data.signup_token && this.data.signup_token !== token) return this.unsubscribeImpl();
    }
    // A sign-up got no answer. The server may still have taken it, and its token never arrived here, so
    // this client cannot end it: stop sending it, and say so.
    const uncertain = this.data.signup_unanswered || this.data.queue.some((q) => q.kind === "subscribe");
    this.removeQueuedSubscribe();
    this.data.state = "never";
    this.data.signup_token = null;
    this.data.signup_unanswered = false;
    this.data.challenge_pending = false;
    this.data.pre_subscribe_state = null;
    await this.persistAsync();
    return uncertain ? { ok: false, error: "signup_uncertain" } : { ok: true };
  }

  sync(options?: { force?: boolean }): Promise<SyncResult> {
    return this.inLine(() => this.syncImpl(options?.force === true));
  }

  private async syncImpl(force: boolean): Promise<SyncResult> {
    const now = this.nowFn();

    let flushed = 0;
    let error: string | undefined;
    // From before the flush: a sign-up sent there leaves its first status check to the next sync().
    const lastSyncMs = this.data.last_sync_at ? Date.parse(this.data.last_sync_at) : Number.NaN;

    // 1. Flush eligible queued items in FIFO order.
    for (const { id, kind } of [...this.data.queue]) {
      // Other calls and other tabs may change the queue during a request: look the item up each time.
      const find = () => this.data.queue.find((q) => q.id === id && q.kind === kind);
      const waiting = find();
      if (!waiting) continue;
      if (!force) {
        const dueAt = Date.parse(waiting.next_retry_at);
        if (Number.isFinite(dueAt) && now < dueAt) continue;
      }

      const { payload } = waiting;
      const isSubscribe = kind === "subscribe";
      const result = await (isSubscribe ? this.postSignup(payload) : this.postJson("/v1/events", payload));
      const answered = !result.networkError && result.status >= 200 && result.status < 300;

      if (answered && (!isSubscribe || isSignupAccepted(result.status, result.body))) {
        this.removeQueued(id);
        flushed += 1;
        if (isSubscribe) {
          this.applySubscribeSuccess(
            result.body,
            typeof payload.channel === "string" ? payload.channel : undefined,
          );
        }
      } else {
        const item = find();
        if (!item) continue;
        const retry =
          result.networkError ||
          isRetryableStatus(result.status, result.body) ||
          // A redirect or a page that is not Bydel's, such as a network's login: it has not arrived.
          (result.status < 400 && result.body?.ok !== false);
        item.attempts += 1;
        if (retry && item.attempts < MAX_ATTEMPTS) {
          const retryAfter = result.networkError
            ? undefined
            : parseRetryAfterSeconds(result.body, result.headers, now);
          item.next_retry_at = new Date(
            now + this.computeBackoffMs(item.attempts, retryAfter),
          ).toISOString();
        } else {
          // Permanent 4xx (including challenge_required on queued subscribe): drop item.
          this.removeQueued(id);
          if (isSubscribe) this.revertOptimisticSubscribe();
        }
      }
      // Before the next request: if the app is closed during it, a token would be lost and its sign-up
      // would go out a second time without it.
      await this.persistAsync();
      if (result.networkError && result.error === TIMEOUT) {
        // Nobody answers. Do not keep a sign-up that waits for this call waiting for every other item.
        error = TIMEOUT;
        break;
      }
    }

    // 2. Daily refresh (config + conditional status).
    const refreshDue =
      !error &&
      (force ||
        !Number.isFinite(lastSyncMs) ||
        now - lastSyncMs >= SYNC_INTERVAL_MS ||
        lastSyncMs - now > SYNC_INTERVAL_MS);

    let synced = false;
    let ok = !error;

    if (refreshDue) {
      let configOk = false;
      let statusOk = false;

      const cfgHeaders: Record<string, string> = { Accept: "application/json" };
      if (this.data.config_etag) {
        cfgHeaders["If-None-Match"] = this.data.config_etag;
      }

      try {
        const res = await this.request({
          method: "GET",
          url: `${this.projectUrl}/v1/config`,
          headers: cfgHeaders,
        });
        if (res.status === 200) {
          const parsed = parseJsonObject(res.bodyText);
          if (parsed && parsed.ok !== false) {
            this.data.config = parsed as unknown as ProjectConfig;
            const etag = getHeader(res.headers, "etag");
            if (etag) this.data.config_etag = etag;
            configOk = true;
            await this.persistAsync();
          } else {
            error = typeof parsed?.error === "string" ? parsed.error : "invalid_response";
          }
        } else if (res.status === 304) {
          configOk = true;
        } else {
          const parsed = parseJsonObject(res.bodyText);
          error = typeof parsed?.error === "string" ? parsed.error : `http_${res.status}`;
        }
      } catch (err) {
        error = err instanceof Error ? err.message : "network_error";
      }

      if (
        error !== TIMEOUT &&
        (this.data.state === "pending" || this.data.state === "subscribed" || this.data.challenge_pending)
      ) {
        const token = this.data.signup_token;
        const statusRes = await this.postJson("/v1/status", this.metaFields({
          install_id: this.data.install_id,
        }));
        if (!statusRes.networkError && statusRes.status === 200 && statusRes.body && statusRes.body.ok !== false) {
          statusOk = true;
          // Older than a sign-up another tab made meanwhile: then it says nothing about that one.
          if (this.data.signup_token === token) this.reconcileStatus(statusRes.body);
        } else if (!configOk) {
          error = statusRes.networkError
            ? statusRes.error
            : (typeof statusRes.body?.error === "string" ? statusRes.body.error : `http_${statusRes.status}`);
        }
      }

      if (configOk || statusOk) {
        this.data.last_sync_at = new Date(this.nowFn()).toISOString();
        synced = true;
        error = undefined;
        await this.persistAsync();
      } else {
        ok = false;
      }
    }

    return {
      ok,
      synced,
      flushed,
      remaining: this.data.queue.length,
      ...(error !== undefined ? { error } : {}),
    };
  }

  private shouldAskImpl(ctx: { goodMoment: boolean }): boolean {
    if (ctx?.goodMoment !== true) return false;
    this.reload();
    if (this.data.config && this.data.config.project?.public_signup === false) return false;
    const state = this.data.state;
    if (state !== "not_asked" && state !== "later") return false;

    const policy = this.data.config?.prompt_policy;
    const firstAskDays = policy?.first_ask_after_days ?? DEFAULT_POLICY.first_ask_after_days;
    const reaskDays = policy?.reask_after_days ?? DEFAULT_POLICY.reask_after_days;
    const maxAsks = policy?.max_asks ?? DEFAULT_POLICY.max_asks;

    if (this.data.ask_count >= maxAsks) return false;

    const now = this.nowFn();
    if (state === "not_asked") {
      if (firstAskDays <= 0) return true;
      const firstSeen = Date.parse(this.data.first_seen_at);
      return Number.isFinite(firstSeen) && now - firstSeen >= firstAskDays * DAY_MS;
    }

    if (!this.data.deferred_at) return false;
    const deferred = Date.parse(this.data.deferred_at);
    return Number.isFinite(deferred) && now - deferred >= reaskDays * DAY_MS;
  }

  private shownImpl(): void {
    this.reload();
    if (this.data.state !== "not_asked" && this.data.state !== "later") return;
    const nowIso = new Date(this.nowFn()).toISOString();
    this.data.ask_count += 1;
    this.data.last_asked_at = nowIso;
    this.enqueueEvent("prompt_shown", nowIso, false);
    this.persist();
  }

  private laterImpl(): void {
    this.reload();
    if (this.data.state !== "not_asked" && this.data.state !== "later") return;
    const nowIso = new Date(this.nowFn()).toISOString();
    this.data.state = "later";
    this.data.deferred_at = nowIso;
    if (this.data.ask_count === 0) this.data.ask_count = 1;
    this.enqueueEvent("prompt_deferred", nowIso, false);
    this.persist();
  }

  private neverImpl(): void {
    this.reload();
    if (this.data.state !== "not_asked" && this.data.state !== "later") return;
    this.data.state = "never";
    this.enqueueEvent("prompt_never", undefined, false);
    this.persist();
  }

  private async subscribeImpl(params: SubscribeParams): Promise<SubscribeResult> {
    const result = await this.inLine(() => this.sendSubscribe(params));
    // Not in line: the app may call the client from here.
    if (!result.ok && result.challengeUrl && this.openUrl) {
      await this.openUrl(result.challengeUrl);
    }
    return result;
  }

  private async sendSubscribe(params: SubscribeParams): Promise<SubscribeResult> {
    const email = normalizeEmail(params?.email);
    if (!email) {
      return { ok: false, error: "invalid_email" };
    }

    const payload: Record<string, unknown> = this.metaFields({
      email,
      install_id: this.data.install_id,
    });
    if (params.name !== undefined) payload.name = params.name;
    if (params.channel !== undefined) payload.channel = params.channel;
    if (params.topics !== undefined) payload.topics = params.topics;
    if (params.turnstileToken !== undefined) payload.turnstile_token = params.turnstileToken;

    const res = await this.postSignup(payload);
    const now = this.nowFn();

    if (res.networkError || isRetryableStatus(res.status, res.body)) {
      if (this.data.state !== "pending") {
        this.data.pre_subscribe_state = this.data.state;
      }
      this.data.state = "pending";
      const retryAfter = res.networkError ? undefined : parseRetryAfterSeconds(res.body, res.headers, now);
      const nextRetryAt = new Date(now + this.computeBackoffMs(1, retryAfter)).toISOString();
      this.enqueueSubscribe(payload, now, nextRetryAt);
      await this.persistAsync();
      return { ok: true, next: "queued", queued: true };
    }

    if (isSignupAccepted(res.status, res.body)) {
      this.removeQueuedSubscribe();
      this.applySubscribeSuccess(res.body, params.channel);
      await this.persistAsync();
      const next = res.body?.next === "done" ? "done" : "check_email";
      return { ok: true, next, queued: false };
    }

    const errCode =
      typeof res.body?.error === "string"
        ? res.body.error
        : res.status >= 200 && res.status < 300
          ? "invalid_response"
          : `http_${res.status}`;
    if (res.status === 403 && errCode === "challenge_required") {
      this.data.challenge_pending = true;
      await this.persistAsync();
      const rawChallengeUrl = typeof res.body?.challenge_url === "string" ? res.body.challenge_url : undefined;
      const challengeUrl =
        rawChallengeUrl && isSafeChallengeUrl(rawChallengeUrl, this.projectUrl) ? rawChallengeUrl : undefined;
      return { ok: false, error: "challenge_required", ...(challengeUrl ? { challengeUrl } : {}) };
    }

    return { ok: false, error: errCode };
  }

  /**
   * Shows the server the sign-up this install made before, so that signing up the same address again
   * keeps an existing subscription as it is. Added at the last moment: a queued sign-up may wait long.
   */
  private async postSignup(payload: Record<string, unknown>) {
    const offline = globalThis.navigator?.onLine === false;
    const token = this.data.signup_token;
    const res = await this.postJson("/v1/subscribe", token ? { ...payload, signup_token: token } : payload);
    // It may have arrived. A later answer is about a later sign-up, so only unsubscribe() clears this.
    if (res.networkError ? !offline : res.status >= 500) this.data.signup_unanswered = true;
    return res;
  }

  private applySubscribeSuccess(body: Record<string, unknown> | null, channel?: string): void {
    this.data.state = body?.next === "done" ? "subscribed" : "pending";
    this.data.signup_token = typeof body?.signup_token === "string" ? body.signup_token : null;
    this.data.challenge_pending = false;
    this.data.pre_subscribe_state = null;
    // The server answers `check_email` for every address, also one that stays subscribed: let the next
    // sync() ask, instead of telling the person to check their inbox until tomorrow.
    this.data.last_sync_at = null;
    if (typeof channel === "string") {
      this.data.channel = channel;
    }
  }

  private revertOptimisticSubscribe(): void {
    this.data.state = this.data.pre_subscribe_state ?? "not_asked";
    this.data.pre_subscribe_state = null;
  }

  private reconcileStatus(body: Record<string, unknown>): void {
    const serverState = body.state;
    const serverChannel = typeof body.channel === "string" || body.channel === null ? body.channel : undefined;
    // The stored token ended with its sign-up, or was replaced by one finished in the browser.
    if (
      serverState === "unsubscribed" ||
      serverState === "not_asked" ||
      (this.data.challenge_pending && (serverState === "pending" || serverState === "subscribed"))
    ) {
      this.data.signup_token = null;
    }

    if (serverState === "subscribed") {
      this.data.state = "subscribed";
      if (serverChannel !== undefined) this.data.channel = serverChannel;
      this.data.challenge_pending = false;
      this.data.pre_subscribe_state = null;
    } else if (serverState === "pending") {
      if (this.data.state === "not_asked" || this.data.state === "later") {
        this.data.state = "pending";
        if (serverChannel !== undefined) this.data.channel = serverChannel;
      }
      this.data.challenge_pending = false;
    } else if (serverState === "unsubscribed") {
      this.data.state = "never";
      this.data.challenge_pending = false;
      this.data.pre_subscribe_state = null;
    } else if (serverState === "not_asked") {
      if (this.data.state === "pending" && !this.data.queue.some((q) => q.kind === "subscribe")) {
        // An open browser check outlives the earlier sign-up: keep asking until it is finished.
        this.data.state = "not_asked";
      }
    }

    if (this.data.config) {
      if (typeof body.prompt_policy === "object" && body.prompt_policy !== null) {
        this.data.config.prompt_policy = body.prompt_policy as PromptPolicy;
      }
      if (Array.isArray(body.channels)) {
        this.data.config.channels = body.channels as ProjectConfig["channels"];
      }
      if (Array.isArray(body.topics)) {
        this.data.config.topics = body.topics as ProjectConfig["topics"];
      }
    }
  }

  private metaFields(base: Record<string, unknown>): Record<string, unknown> {
    const out: Record<string, unknown> = {
      ...base,
      platform: this.platform,
    };
    if (this.version !== undefined) out.version = this.version;
    if (this.buildChannel !== undefined) out.build_channel = this.buildChannel;
    return out;
  }

  private nextQueueId(nowMs: number): string {
    this.queueSeq += 1;
    let id = `q-${nowMs}-${this.queueSeq}`;
    while (this.data.queue.some((q) => q.id === id)) {
      this.queueSeq += 1;
      id = `q-${nowMs}-${this.queueSeq}`;
    }
    return id;
  }

  private enqueueEvent(eventName: EventName, occurredAtIso?: string, persistNow = true): void {
    if (!this.eventsEnabled) return;
    if (this.data.queue.some((q) => q.kind === "event" && q.payload.event === eventName)) {
      return;
    }
    const nowMs = this.nowFn();
    const nowIso = occurredAtIso ?? new Date(nowMs).toISOString();
    this.enforceQueueCap();
    const item: QueueItem = {
      id: this.nextQueueId(nowMs),
      kind: "event",
      payload: this.metaFields({
        install_id: this.data.install_id,
        event: eventName,
        occurred_at: nowIso,
      }),
      attempts: 0,
      next_retry_at: nowIso,
      created_at: nowIso,
    };
    this.data.queue.push(item);
    if (persistNow) this.persist();
  }

  private enqueueSubscribe(payload: Record<string, unknown>, nowMs: number, nextRetryAt: string): void {
    this.removeQueuedSubscribe();
    this.enforceQueueCap();
    const nowIso = new Date(nowMs).toISOString();
    this.data.queue.push({
      id: this.nextQueueId(nowMs),
      kind: "subscribe",
      payload,
      attempts: 1,
      next_retry_at: nextRetryAt,
      created_at: nowIso,
    });
  }

  private removeQueuedSubscribe(): void {
    this.data.queue = this.data.queue.filter((q) => q.kind !== "subscribe");
  }

  private removeQueued(id: string): void {
    this.data.queue = this.data.queue.filter((q) => q.id !== id);
  }

  private enforceQueueCap(): void {
    while (this.data.queue.length >= MAX_QUEUE_SIZE) {
      const eventIdx = this.data.queue.findIndex((q) => q.kind === "event");
      if (eventIdx !== -1) {
        this.data.queue.splice(eventIdx, 1);
      } else {
        break;
      }
    }
  }

  private computeBackoffMs(attempts: number, retryAfterSeconds?: number): number {
    const baseMs = Math.min(MAX_BACKOFF_MS, INITIAL_BACKOFF_MS * 2 ** (attempts - 1));
    const effectiveBase =
      retryAfterSeconds !== undefined && retryAfterSeconds > 0
        ? Math.min(MAX_BACKOFF_MS, Math.max(baseMs, retryAfterSeconds * 1000))
        : baseMs;
    const rand = this.rngFn();
    const jitterFactor = 1 - JITTER_RATIO + 2 * JITTER_RATIO * rand;
    return Math.round(effectiveBase * jitterFactor);
  }

  private async postJson(
    endpoint: string,
    payload: Record<string, unknown>,
    contentType = "application/json; charset=utf-8",
  ): Promise<
    | { networkError: true; error: string }
    | {
        networkError: false;
        status: number;
        headers: BydelHttpResponse["headers"];
        body: Record<string, unknown> | null;
      }
  > {
    try {
      const res = await this.request({
        method: "POST",
        url: `${this.projectUrl}${endpoint}`,
        headers: {
          Accept: "application/json",
          "Content-Type": contentType,
        },
        body: JSON.stringify(payload),
      });
      return {
        networkError: false,
        status: res.status,
        headers: res.headers,
        body: parseJsonObject(res.bodyText),
      };
    } catch (err) {
      return {
        networkError: true,
        error: err instanceof Error ? err.message : "network_error",
      };
    }
  }

  private async request(req: BydelHttpRequest): Promise<BydelHttpResponse> {
    try {
      return await withTimeout(this.httpClient.request(req));
    } finally {
      await this.pull();
    }
  }

  /** Run after everything already in line, on the newest stored state. */
  private inLine<T>(run: () => Promise<T>): Promise<T> {
    const result = this.line.then(async () => {
      await this.initPromise;
      return withTabLock(this.storage.lock, async () => {
        await this.pull();
        return run();
      });
    });
    this.line = result.catch(() => undefined);
    return result;
  }

  /** Take over what another tab or process stored since the last look. */
  private async pull(): Promise<void> {
    if (!this.asyncStorage) return this.reload();
    await this.writes;
    const count = this.writeCount;
    try {
      const raw = await withTimeout(Promise.resolve(this.storage.get()));
      // Read before a change made here meanwhile: that change is newer.
      if (count === this.writeCount) this.adopt(raw);
    } catch {
      // Unreadable right now: go on with the state in memory.
    }
  }

  /** The same without waiting, so only for synchronous storage. */
  private reload(): void {
    if (this.asyncStorage) return;
    try {
      this.adopt(this.storage.get() as string | null);
    } catch {
      // As above.
    }
  }

  private adopt(raw: string | null): void {
    if (raw === this.lastRaw || !raw || typeof parseJsonObject(raw)?.install_id !== "string") return;
    this.lastRaw = raw;
    this.data = parseAndMigrateStorage(raw, this.nowFn(), this.uuidFn).data;
  }

  private persist(): void {
    void this.persistAsync();
  }

  /**
   * Never rejects: when storage fails (a full disk, say), the state stays in memory and the next write
   * tries again. Writes to an asynchronous storage follow one another, so the newest one wins.
   */
  private persistAsync(): Promise<void> {
    const value = JSON.stringify(this.data);
    this.writeCount += 1;
    if (this.asyncStorage) {
      this.writes = this.writes
        .then(async () => {
          await withTimeout(Promise.resolve(this.storage.set(value)));
          this.wrote(value, await withTimeout(Promise.resolve(this.storage.get())));
        })
        .catch(() => undefined);
      return this.writes;
    }
    try {
      // A synchronous `get` may come with a `set` that fails later.
      Promise.resolve(this.storage.set(value)).catch(() => undefined);
      this.wrote(value, this.storage.get() as string | null);
    } catch {
      // As above.
    }
    return Promise.resolve();
  }

  /** A storage may drop a write without a word. The old value there must not pass for a newer state. */
  private wrote(value: string, stored: string | null): void {
    if (stored !== this.lastRaw) this.lastRaw = value;
  }
}
