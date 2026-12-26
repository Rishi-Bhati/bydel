import type { BydelStorage, ProjectConfig, PromptState, QueueItem, StorageData } from "./types.js";

const VALID_STATES = new Set<PromptState>(["not_asked", "later", "never", "pending", "subscribed"]);
export const INSTALL_ID_RE = /^[a-zA-Z0-9-]{8,64}$/;

/** In-memory storage adapter, useful for tests and ephemeral sessions. */
export function memoryStorage(initial: string | null = null): BydelStorage {
  let value: string | null = initial;
  return {
    get: () => value,
    set: (next: string) => {
      value = next;
    },
  };
}

/** Browser `localStorage` adapter, safe in restricted/SSR environments. */
export function localStorageStorage(key = "bydel_state"): BydelStorage {
  return {
    lock: `bydel:${key}`,
    get(): string | null {
      try {
        return globalThis.localStorage?.getItem(key) ?? null;
      } catch {
        return null;
      }
    },
    set(value: string): void {
      try {
        globalThis.localStorage?.setItem(key, value);
      } catch {
        // Ignore storage quota or security errors in restricted contexts.
      }
    },
  };
}

/** Alias matching SPEC §7.2 naming. */
export const localStorageAdapter = localStorageStorage;

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function validState(v: unknown): PromptState | null {
  return typeof v === "string" && VALID_STATES.has(v as PromptState) ? (v as PromptState) : null;
}

function validIso(v: unknown): string | null {
  return typeof v === "string" && Number.isFinite(Date.parse(v)) ? v : null;
}

function validQueueItem(v: unknown): QueueItem | null {
  if (!isPlainObject(v)) return null;
  if (typeof v.id !== "string" || (v.kind !== "event" && v.kind !== "subscribe")) return null;
  if (!isPlainObject(v.payload)) return null;
  const attempts =
    typeof v.attempts === "number" && Number.isInteger(v.attempts) && v.attempts >= 0 ? v.attempts : 0;
  const nextRetry = validIso(v.next_retry_at);
  const createdAt = validIso(v.created_at) ?? nextRetry;
  if (!nextRetry || !createdAt) return null;
  return {
    id: v.id,
    kind: v.kind,
    payload: v.payload,
    attempts,
    next_retry_at: nextRetry,
    created_at: createdAt,
  };
}

export function defaultUuidV4(): string {
  const c = globalThis.crypto;
  if (c && typeof c.randomUUID === "function") {
    return c.randomUUID();
  }
  const b = new Uint8Array(16);
  if (c && typeof c.getRandomValues === "function") {
    c.getRandomValues(b);
  } else {
    throw new Error("Secure crypto RNG is required to generate install_id");
  }
  b[6] = ((b[6] ?? 0) & 0x0f) | 0x40;
  b[8] = ((b[8] ?? 0) & 0x3f) | 0x80;
  const hex = Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

export function createFreshStorage(nowMs: number, uuidFn: () => string): StorageData {
  return {
    schema_version: 1,
    install_id: uuidFn(),
    state: "not_asked",
    pre_subscribe_state: null,
    challenge_pending: false,
    channel: null,
    first_seen_at: new Date(nowMs).toISOString(),
    ask_count: 0,
    last_asked_at: null,
    deferred_at: null,
    last_sync_at: null,
    config_etag: null,
    config: null,
    signup_token: null,
    signup_unanswered: false,
    queue: [],
  };
}

export function parseAndMigrateStorage(
  raw: string | null,
  nowMs: number,
  uuidFn: () => string,
): { data: StorageData; shouldPersist: boolean } {
  if (!raw) {
    return { data: createFreshStorage(nowMs, uuidFn), shouldPersist: true };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { data: createFreshStorage(nowMs, uuidFn), shouldPersist: true };
  }
  if (!isPlainObject(parsed)) {
    return { data: createFreshStorage(nowMs, uuidFn), shouldPersist: true };
  }

  const version = typeof parsed.schema_version === "number" ? parsed.schema_version : 0;
  const isFuture = version > 1;
  const isLegacy = version < 1;

  const installId =
    typeof parsed.install_id === "string" && INSTALL_ID_RE.test(parsed.install_id)
      ? parsed.install_id
      : uuidFn();
  const state = validState(parsed.state) ?? "not_asked";
  const preSubscribeState = validState(parsed.pre_subscribe_state);
  const askCount =
    typeof parsed.ask_count === "number" && Number.isInteger(parsed.ask_count) && parsed.ask_count >= 0
      ? parsed.ask_count
      : state === "later"
        ? 1
        : 0;

  const queue = Array.isArray(parsed.queue)
    ? parsed.queue.map(validQueueItem).filter((x): x is QueueItem => x !== null)
    : [];

  const normalized: StorageData = {
    ...(isFuture ? parsed : {}),
    schema_version: isFuture ? version : 1,
    install_id: installId,
    state,
    pre_subscribe_state: preSubscribeState,
    challenge_pending: typeof parsed.challenge_pending === "boolean" ? parsed.challenge_pending : false,
    channel: typeof parsed.channel === "string" ? parsed.channel : null,
    first_seen_at: validIso(parsed.first_seen_at) ?? new Date(nowMs).toISOString(),
    ask_count: askCount,
    last_asked_at: validIso(parsed.last_asked_at),
    deferred_at: validIso(parsed.deferred_at),
    last_sync_at: validIso(parsed.last_sync_at),
    config_etag: typeof parsed.config_etag === "string" ? parsed.config_etag : null,
    config: isPlainObject(parsed.config) ? (parsed.config as unknown as ProjectConfig) : null,
    signup_token: typeof parsed.signup_token === "string" ? parsed.signup_token : null,
    signup_unanswered: parsed.signup_unanswered === true,
    queue,
  };

  const stateChanged = isFuture && validState(parsed.state) === null;
  return { data: normalized, shouldPersist: isLegacy || stateChanged };
}
