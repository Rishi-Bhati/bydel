export type SubscriberStatus = "pending" | "subscribed" | "unsubscribed" | "bounced" | "complained";
export type Channel = "stable" | "beta";
export type Source = "website" | "linux" | "windows" | "android" | "unknown";
export type BuildChannel = "stable" | "beta" | "website" | "unknown";
export type ConsentMethod = "double_opt_in" | "single_opt_in" | "imported" | "admin";
export type ProjectStatus = "active" | "paused" | "archived";
export type CategoryType = "system" | "topic" | "important" | "transactional";
export type Priority = "immediate" | "normal" | "bulk";

export interface InstanceRow {
  id: string;
  name: string;
  public_url: string;
  setup_done_at: string | null;
  schema_version: number;
}

export interface ProjectRow {
  id: string;
  name: string;
  status: ProjectStatus;
  config: string;
  created_at: string;
  updated_at: string;
}

export interface ProjectHostRow {
  host: string;
  project_id: string;
  is_primary: number;
}

export type SuppressionReason = "failed" | "bounce" | "complaint" | "manual";

export interface SuppressionRow {
  email: string;
  reason: SuppressionReason;
  project_id: string | null;
  created_at: string;
}

export interface SenderRow {
  project_id: string;
  id: string;
  label: string;
  from_name: string;
  from_address: string;
  reply_to: string | null;
  connection_id: string | null;
  route: string | null;
  check_status: "unchecked" | "ok" | "rejected";
  check_detail: string | null;
  checked_at: string | null;
}

export interface CategoryRow {
  project_id: string;
  id: string;
  type: CategoryType;
  label: string;
  description: string;
  enabled: number;
  sender_id: string | null;
  reply_to: string | null;
  layout_id: string | null;
  default_audience: string | null;
  daily_share: number | null;
  priority: Priority;
  builtin: number;
}

export interface LayoutRow {
  project_id: string;
  id: string;
  name: string;
  html: string;
  text: string;
  updated_at: string;
}

export interface TemplateRow {
  project_id: string;
  category_id: string;
  subject: string;
  preheader: string;
  body_md: string;
  updated_at: string;
}

export interface ProjectApiKeyRow {
  project_id: string;
  id: string;
  label: string;
  key_prefix: string;
  key_hash: string;
  categories: string;
  /** JSON array of API key permissions: "send", "subscribers". */
  permissions: string;
  created_at: string;
  last_used_at: string | null;
  revoked_at: string | null;
}

export interface ConfigHistoryRow {
  id: number;
  project_id: string | null;
  entity: string;
  entity_id: string;
  before_json: string | null;
  after_json: string | null;
  changed_at: string;
}

export interface SubscriberRow {
  project_id: string;
  id: string;
  email: string;
  name: string | null;
  status: SubscriberStatus;
  channel: string;
  signup_build_channel: BuildChannel;
  source: string;
  signup_version: string | null;
  confirm_hash: string | null;
  confirm_expires_at: string | null;
  /** The only sign-up that may switch the pending confirmation link off. Null when nobody may. */
  confirm_signup_id: string | null;
  confirmed_at: string | null;
  unsubscribed_at: string | null;
  consent_method: ConsentMethod;
  consent_source: string;
  consent_at: string | null;
  consent_text_version: string | null;
  last_seen_at: string | null;
  created_at: string;
  updated_at: string;
}

/** One app install's latest sign-up (migration 0023, design 16.8). */
export interface InstallSignupRow {
  project_id: string;
  install_id: string;
  signup_id: string;
  next: "check_email" | "done";
  channel: string;
  subscriber_id: string | null;
  confirm_hash: string | null;
  proven_at: string | null;
  withdrawn_at: string | null;
  created_at: string;
}

export interface PageTextRow {
  project_id: string;
  page: string;
  key: string;
  value: string;
}

export interface BlockedOriginRow {
  project_id: string;
  origin: string;
  day: string;
  count: number;
  last_seen: string;
}

export interface PublicRequestLogRow {
  id: number;
  project_id: string;
  endpoint: string;
  platform: string | null;
  version: string | null;
  result: string;
  created_at: string;
}

export interface PublicRequestHourlyRow {
  hour: string;
  endpoint: string;
  result: string;
  count: number;
}

export interface ProjectAttackStateRow {
  project_id: string;
  manual_enabled: number;
  auto_active: number;
  auto_triggered_at: string | null;
  auto_reason: string | null;
  baseline_per_window: number;
  last_window_count: number;
  quiet_windows: number;
  updated_at: string;
}

export interface SignupRateWindowRow {
  project_id: string;
  window_start: number;
  count: number;
}

export interface DisposableDomainRow {
  domain: string;
  source: "builtin" | "custom";
  created_at: string;
}

export interface CampaignRow {
  project_id: string;
  id: string;
  category_id: string;
  layout_id: string | null;
  subject: string;
  preview: string;
  body_md: string;
  audience: "all" | "stable" | "beta";
  platform: string | null;
  status: "draft" | "queued" | "sending" | "sent" | "cancelled";
  total: number;
  sent_count: number;
  failed_count: number;
  scheduled_at: string | null;
  queued_at: string | null;
  sent_at: string | null;
  source_url: string | null;
  idempotency_key: string | null;
  created_at: string;
  updated_at: string;
}

export type ReconfirmCampaignStatus = "draft" | "sending" | "sent" | "completed" | "cancelled";
export type ReconfirmRecipientStatus = "pending" | "sent" | "confirmed" | "unsubscribed" | "failed";

export interface ReconfirmCampaignRow {
  project_id: string;
  id: string;
  subject: string;
  body_md: string;
  deadline_days: number;
  deadline_at: string;
  auto_unsubscribe: number;
  status: ReconfirmCampaignStatus;
  total: number;
  sent_count: number;
  confirmed_count: number;
  unsubscribed_count: number;
  created_at: string;
  updated_at: string;
  completed_at: string | null;
}

export interface ReconfirmRecipientRow {
  project_id: string;
  campaign_id: string;
  subscriber_id: string;
  email: string;
  token_hash: string;
  status: ReconfirmRecipientStatus;
  sent_at: string | null;
  confirmed_at: string | null;
  unsubscribed_at: string | null;
}

export interface OutboxRow {
  id: string;
  project_id: string;
  category_id: string;
  to_address: string;
  from_address: string;
  reply_to: string | null;
  subject: string;
  headers: string;
  html: string;
  text: string;
  created_at: string;
}

export type ConnectionStatus = "unchecked" | "ok" | "error";

export interface ConnectionRow {
  id: string;
  adapter: string;
  label: string;
  settings: string;
  secrets_enc: string | null;
  max_per_minute: number;
  daily_cap: number | null;
  queue_high_water: number | null;
  webhook_secret_enc: string | null;
  status: ConnectionStatus;
  status_detail: string | null;
  checked_at: string | null;
  is_default: number;
  created_at: string;
  updated_at: string;
}

export type MessageStatus =
  | "pending"
  | "sending"
  | "handed"
  | "queued"
  | "sent"
  | "delivered"
  | "failed"
  | "bounced"
  | "complained"
  | "unknown"
  | "outbox";

export interface MessageRow {
  id: string;
  project_id: string;
  category_id: string;
  campaign_id: string | null;
  subscriber_id: string | null;
  sender_id: string;
  connection_id: string;
  idempotency_key: string;
  remote_id: string | null;
  status: MessageStatus;
  error: string | null;
  attempts: number;
  to_address: string | null;
  subject: string | null;
  to_domain: string | null;
  handed_at: string | null;
  delivered_at: string | null;
  last_event_at: string | null;
  created_at: string;
  updated_at: string;
}

export type StoredDeliveryEventType =
  | "sent"
  | "delivered"
  | "failed"
  | "bounced"
  | "complained"
  | "deferred"
  | "opened"
  | "clicked"
  | "unsubscribed";

export interface DeliveryEventRow {
  id: number;
  connection_id: string;
  project_id: string | null;
  message_id: string | null;
  event_id: string | null;
  type: StoredDeliveryEventType;
  bounce_kind: "hard" | "soft" | null;
  detail: string | null;
  created_at: string;
}

export type MessageLatencyKind = "created_to_handed" | "handed_to_delivered" | "immediate_to_handed";

export type SequenceTrigger = "confirmed" | "channel_changed" | "topic_on" | "platform_seen" | "manual";
export type SequenceStatus = "draft" | "active" | "paused" | "archived";
export type SequenceEnrollmentStatus = "active" | "paused" | "finished" | "exited";
export type SequenceEndReason =
  | "finished"
  | "unsubscribed"
  | "suppressed"
  | "channel_changed"
  | "sequence_deleted"
  | "manual";

export interface SequenceRow {
  project_id: string;
  id: string;
  name: string;
  trigger: SequenceTrigger;
  trigger_filter: string | null;
  exit_channels: string | null;
  allow_reentry: number;
  status: SequenceStatus;
  paused_at: string | null;
  created_at: string;
  updated_at: string;
}

export interface SequenceStepRow {
  project_id: string;
  sequence_id: string;
  position: number;
  delay_minutes: number;
  category_id: string;
  subject: string;
  preheader: string;
  body_md: string;
  conditions: string | null;
}

export interface SequenceEnrollmentRow {
  project_id: string;
  sequence_id: string;
  subscriber_id: string;
  run_number: number;
  current_step: number;
  last_sent_step: number | null;
  next_due_at: string | null;
  status: SequenceEnrollmentStatus;
  started_at: string;
  ended_at: string | null;
  end_reason: SequenceEndReason | null;
}

export interface SequenceStepStatsRow {
  project_id: string;
  sequence_id: string;
  position: number;
  sent_count: number;
  skipped_count: number;
  unsubscribed_count: number;
  enrolled: number;
  active: number;
  completed: number;
  exited: number;
}

// --- Per-person export & deletion (design/13-admin.md) --------------------

/** Subscriber row as exported: the confirmation hash is never part of a person export. */
export type PersonSubscriberRow = Omit<SubscriberRow, "confirm_hash" | "confirm_signup_id">;

export interface PersonConsent {
  method: ConsentMethod;
  source: string;
  at: string | null;
  text_version: string | null;
  confirmed_at: string | null;
  unsubscribed_at: string | null;
}

export interface PersonTopicRow {
  category_id: string;
  label: string | null;
  opted_out_at: string;
}

export interface PersonPlatformRow {
  platform: string;
  last_version: string | null;
  last_build_channel: string | null;
  last_seen_at: string;
}

export interface PersonInstallRow {
  install_id: string;
  linked_at: string;
}

export interface PersonInstallEventRow {
  install_id: string;
  event: string;
  platform: string | null;
  version: string | null;
  build_channel: string | null;
  created_at: string;
}

export interface PersonSequenceEnrollmentRow extends SequenceEnrollmentRow {
  sequence_name: string | null;
}

export interface PersonPacingRow {
  day: string;
  sent_count: number;
}

/** Reconfirm recipient as exported: the confirmation token hash is never part of a person export. */
export type PersonReconfirmRecipientRow = Omit<ReconfirmRecipientRow, "token_hash">;

/** Everything stored about one address inside one project. */
export interface ProjectPersonExport {
  project_id: string;
  subscriber: PersonSubscriberRow | null;
  consent: PersonConsent | null;
  platforms: PersonPlatformRow[];
  installs: PersonInstallRow[];
  install_events: PersonInstallEventRow[];
  topics: PersonTopicRow[];
  messages: MessageRow[];
  delivery_events: DeliveryEventRow[];
  sequence_enrollments: PersonSequenceEnrollmentRow[];
  sequence_pacing: PersonPacingRow[];
  reconfirm_recipients: PersonReconfirmRecipientRow[];
  outbox: OutboxRow[];
  suppressions: SuppressionRow[];
  has_data: boolean;
}

/** Rows deleted per table, by the project-scoped eraser. */
export type PersonDeleteCounts = Record<string, number>;

export interface PersonProjectDeletion {
  project_id: string;
  counts: PersonDeleteCounts;
}

/** Derive the build channel from a version string when the client did not send one. */
export function buildChannelFromVersion(version: string, fallback: BuildChannel = "unknown"): BuildChannel {
  if (!version) return fallback;
  return /-beta[.\-]/i.test(version) ? "beta" : "stable";
}

export const LIMITS = {
  email: 254,
  name: 100,
  subject: 200,
  preview: 250,
  body: 100_000,
  version: 60,
} as const;

export function normalizeEmail(raw: unknown): string | null {
  const value = String(raw ?? "").trim().toLowerCase();
  // eslint-disable-next-line no-control-regex
  if (!value || value.length > LIMITS.email || /[\u0000-\u001f\u007f]/.test(value)) return null;
  const parts = value.split("@");
  if (parts.length !== 2) return null;
  const [local, domain] = parts as [string, string];
  if (!local || !domain || local.length > 64) return null;
  // RFC 5322 dot-atom local part: excludes , ; < > " ( ) [ ] \ : and whitespace.
  if (!/^[a-z0-9.!#$%&'*+/=?^_`{|}~-]+$/.test(local)) return null;
  if (local.startsWith(".") || local.endsWith(".") || local.includes("..")) return null;
  if (!domain.includes(".") || !/^[a-z0-9.-]+$/.test(domain)) return null;
  if (domain.startsWith(".") || domain.endsWith(".") || domain.includes("..")) return null;
  const tld = domain.split(".").pop() ?? "";
  if (tld.length < 2) return null;
  return value;
}

export function normalizeName(raw: unknown): string | null {
  const value = String(raw ?? "")
    // Control characters would corrupt headers and display.
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001f\u007f]/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, LIMITS.name);
  return value || null;
}

export function normalizeSource(raw: unknown, platform = ""): Source {
  const value = String(raw ?? "").trim().toLowerCase();
  if (value === "website" || value === "linux" || value === "windows" || value === "android") return value;
  const p = platform.trim().toLowerCase();
  if (p === "linux" || p === "windows" || p === "android") return p;
  return "unknown";
}

export function normalizeChannel(raw: unknown, fallback: Channel = "stable"): Channel {
  const value = String(raw ?? "").trim().toLowerCase();
  return value === "beta" ? "beta" : value === "stable" ? "stable" : fallback;
}
