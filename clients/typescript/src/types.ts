export type PromptState = "not_asked" | "later" | "never" | "pending" | "subscribed";

export type BuildChannel = "stable" | "beta" | "unknown";

export type EventName =
  | "prompt_shown"
  | "prompt_deferred"
  | "prompt_never"
  | "settings_opened"
  | "subscribed";

export interface Brand {
  wordmark: string;
  accent: string;
  logo_url: string | null;
  site_url: string | null;
  privacy_url: string | null;
}

export interface Channel {
  id: string;
  label: string;
  includes: string[];
  default: boolean;
  beta: boolean;
}

export interface Topic {
  id: string;
  label: string;
  description: string;
  default_audience: string;
}

export interface PromptPolicy {
  first_ask_after_days: number;
  reask_after_days: number;
  max_asks: number;
}

export interface ConfirmationConfig {
  app: boolean;
  website: boolean;
  hosted_page: boolean;
}

export interface TurnstileConfig {
  mode: "off" | "suspicious" | "always";
  site_key: string | null;
}

export interface ProjectConfig {
  ok?: boolean;
  api_version: number;
  project: {
    id: string;
    name: string;
    public_signup: boolean;
    brand: Brand;
  };
  channels: Channel[];
  topics: Topic[];
  platforms: string[];
  prompt_policy: PromptPolicy;
  confirmation: ConfirmationConfig;
  turnstile: TurnstileConfig;
  attack_mode?: boolean;
  texts: Record<string, string>;
  hosted_subscribe_url: string;
}

export interface StatusResponse {
  ok: boolean;
  state: "not_asked" | "pending" | "subscribed" | "unsubscribed";
  channel: string | null;
  prompt_policy?: PromptPolicy;
  channels?: Channel[];
  topics?: Topic[];
}

export interface BydelStorage {
  get(): string | null | Promise<string | null>;
  set(value: string): void | Promise<void>;
  /**
   * For a storage that several browser tabs share: a name for it, the same in every tab. Their calls
   * then wait for each other (Web Locks). `localStorageStorage()` sets it.
   */
  readonly lock?: string;
}

export interface BydelHttpRequest {
  method: "GET" | "POST";
  url: string;
  headers: Record<string, string>;
  body?: string;
}

export interface BydelHttpResponse {
  status: number;
  headers: Record<string, string> | { get(name: string): string | null };
  bodyText: string;
}

export interface BydelHttpClient {
  request(req: BydelHttpRequest): Promise<BydelHttpResponse>;
}

export interface BydelOptions {
  projectUrl: string;
  platform: string;
  version?: string;
  buildChannel?: BuildChannel;
  storage: BydelStorage;
  events?: boolean;
  openUrl?: (url: string) => void | Promise<void>;
  http?: BydelHttpClient;
  fetch?: typeof globalThis.fetch;
  now?: () => number;
  clock?: () => number;
  random?: () => number;
  rng?: () => number;
  uuid?: () => string;
}

export interface SubscribeParams {
  email: string;
  name?: string;
  channel?: string;
  topics?: string[];
  turnstileToken?: string;
}

export type SubscribeResult =
  | { ok: true; next: "check_email" | "done" | "queued"; queued: boolean }
  | { ok: false; error: string; challengeUrl?: string; retryAfter?: number };

export type UnsubscribeResult = { ok: true } | { ok: false; error: string; retryAfter?: number };

export interface SyncResult {
  ok: boolean;
  synced: boolean;
  flushed: number;
  remaining: number;
  error?: string;
}

export interface QueueItem {
  id: string;
  kind: "event" | "subscribe";
  payload: Record<string, unknown>;
  attempts: number;
  next_retry_at: string;
  created_at: string;
}

export interface StorageData {
  schema_version: number;
  install_id: string;
  state: PromptState;
  pre_subscribe_state: PromptState | null;
  challenge_pending: boolean;
  channel: string | null;
  first_seen_at: string;
  ask_count: number;
  last_asked_at: string | null;
  deferred_at: string | null;
  last_sync_at: string | null;
  config_etag: string | null;
  config: ProjectConfig | null;
  /** Proof of this install's latest sign-up, needed to unsubscribe from the app. */
  signup_token: string | null;
  /** A sign-up got no answer, so it may have reached the server without this install having its token. */
  signup_unanswered: boolean;
  queue: QueueItem[];
  [extra: string]: unknown;
}
