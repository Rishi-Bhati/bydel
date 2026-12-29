// Delivery adapter contract (design section 7.1). Every adapter in src/adapters/<kind>/ implements `Adapter`.
// Adapters are pure: they use `fetch` (or the Workers sockets API for SMTP) and never touch the database.
// The delivery core (task H3) owns connections, the registry, pacing, the idempotency guard and webhooks routing.

/** What a service can do. Bydel never relies on a field the adapter drops (7.3). */
export interface Capabilities {
  replyTo: boolean;
  /** List-Unsubscribe, List-Unsubscribe-Post, List-Id. */
  customHeaders: boolean;
  /** The service itself drops repeated sends that carry one idempotency key. */
  idempotency: boolean;
  /** `status()` exists. */
  statusLookup: boolean;
  /** `parseWebhook()` exists. */
  webhooks: boolean;
  /** Events include bounces and complaints. */
  bounces: boolean;
  priority: boolean;
  queueDepth: boolean;
  /** 1 means no batch API. */
  batchSize: number;
  maxMessageBytes: number;
}

/** One field of the admin form for a connection. Secret fields are masked after saving and never returned. */
export interface FieldSpec {
  key: string;
  label: string;
  type: "text" | "url" | "number" | "select" | "password" | "boolean";
  secret?: boolean;
  required?: boolean;
  help?: string;
  placeholder?: string;
  /** For `select`. */
  options?: { value: string; label: string }[];
  default?: string | number | boolean;
}

/** A validation problem for one settings field. */
export interface Problem {
  field: string;
  code: string;
  message: string;
}

/** Non-secret settings, as entered in the admin. */
export type ConnectionSettings = Record<string, string | number | boolean | undefined>;
/** Decrypted secrets. Only the delivery core decrypts them; adapters must never log them. */
export type ConnectionSecrets = Record<string, string | undefined>;

/** What an adapter receives for every call. */
export interface Connection {
  id: string;
  kind: string;
  settings: ConnectionSettings;
  secrets: ConnectionSecrets;
  /** Injected for tests; defaults to the global fetch. */
  fetch?: typeof fetch;
  /** Workers service binding, when the connection uses one (Unsent). */
  binding?: { fetch: typeof fetch };
  /** Called when the runtime refuses to start another outside call in this invocation. */
  onCallLimit?: () => void;
}

export interface CheckResult {
  ok: boolean;
  /** Stable code, e.g. `ok`, `bad_credentials`, `unreachable`, `sender_not_verified`. */
  code: string;
  message: string;
  details?: Record<string, unknown>;
}

export type Priority = "high" | "normal" | "bulk";

/** Same shape for every adapter. Each adapter maps it to its service and drops what the service cannot take. */
export interface OutgoingMessage {
  to: string;
  /** `Name <address@example.com>` or a bare address. */
  from: string;
  reply_to?: string;
  subject: string;
  html?: string;
  text?: string;
  /** Only allowlisted headers reach adapters: List-Unsubscribe, List-Unsubscribe-Post, List-Id. */
  headers?: Record<string, string>;
  /** `bydel:{instance}:{project}:{category}:{message id}` (rule 5.9). */
  idempotency_key: string;
  priority?: Priority;
  /** Optional service-side route or stream (e.g. a Postmark message stream). */
  route?: string;
  tags?: { project?: string; category?: string; campaign?: string; [key: string]: string | undefined };
}

export interface SendResult {
  ok: boolean;
  /** The service's id for the message, when accepted. */
  remote_id?: string;
  /** Stable error code when not ok, e.g. `rejected`, `rate_limited`, `bad_credentials`, `unreachable`. */
  code?: string;
  message?: string;
  /** True when trying again later may succeed (network errors, 429, 5xx). */
  retryable?: boolean;
  /** True when the address itself was refused (hard bounce at send time): suppress it. */
  permanent_recipient_failure?: boolean;
  /** True when the service already took other content under this idempotency key: this mail must not go out again. */
  already_accepted?: boolean;
  /** From `sendBatch`: the service refused the request as a whole, so this says nothing about this one mail. */
  whole_request?: boolean;
}

/** `code` of a passing refusal that may concern only this one person: a full mailbox, for example. Nothing was taken. */
export const RECIPIENT_BUSY = "recipient_busy";
/** `code` when no mail of this person was under way: the connection did not open or broke before their turn. */
export const NOT_CONNECTED = "not_connected";

export type MessageState = "handed" | "sent" | "delivered" | "bounced" | "complained" | "failed" | "deferred";

export interface StatusUpdate {
  remote_id: string;
  state: MessageState;
  at?: string;
  detail?: string;
  /** True when the provider returned `failed` with `delivery_uncertain: true` (mail may have arrived). */
  delivery_uncertain?: boolean;
}

export type DeliveryEventType = "sent" | "delivered" | "bounced" | "complained" | "failed" | "deferred" | "opened" | "clicked";

export interface DeliveryEvent {
  type: DeliveryEventType;
  remote_id?: string;
  /** The recipient address, when the service says it. */
  email?: string;
  /** ISO time. */
  at: string;
  /** Hard bounce vs soft bounce, when known. */
  bounce_kind?: "hard" | "soft";
  detail?: string;
  /** The service's own event id, for de-duplication. */
  event_id?: string;
  /** True when `failed` means delivery is uncertain (mail may have arrived). */
  delivery_uncertain?: boolean;
}

/** Thrown (or returned as a 401 by the router) when a webhook signature does not verify. */
export class WebhookSignatureError extends Error {
  code = "bad_signature";
}

export interface Adapter {
  /** 'unsent', 'resend', 'postmark', 'ses', 'sendgrid', 'mailgun', 'smtp', 'outbox'. */
  kind: string;
  /** 'Unsent (recommended)'. */
  label: string;
  capabilities: Capabilities;
  /** Drives the admin form. */
  settingsSchema: FieldSpec[];
  /** Before saving. Empty array means valid. */
  validate(settings: ConnectionSettings, secrets: ConnectionSecrets): Problem[];
  /** The "Test" button: reach the service and check credentials. */
  testConnection(conn: Connection): Promise<CheckResult>;
  /** Is this from address allowed to send? */
  checkSender(conn: Connection, sender: string, opts?: { route?: string | null }): Promise<CheckResult>;
  send(conn: Connection, msg: OutgoingMessage): Promise<SendResult>;
  /**
   * When the service has a batch API (capabilities.batchSize > 1). Results are in input order.
   * `idempotencyKey` stands for this whole batch. It stays the same when the batch is repeated, even if somebody has
   * left it since. With `capabilities.idempotency`, a retryable error must apply to all messages of the batch.
   */
  sendBatch?(conn: Connection, msgs: OutgoingMessage[], opts?: { idempotencyKey?: string }): Promise<SendResult[]>;
  /** Polling (capabilities.statusLookup). */
  status?(conn: Connection, remoteIds: string[]): Promise<StatusUpdate[]>;
  /** For pacing (capabilities.queueDepth). */
  queueDepth?(conn: Connection): Promise<number>;
  /** Verifies the signature FIRST, then parses (capabilities.webhooks). Throws WebhookSignatureError. */
  parseWebhook?(conn: Connection, request: Request): Promise<DeliveryEvent[]>;
}
