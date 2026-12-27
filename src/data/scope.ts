/**
 * Project-scoped data layer (isolation rule 5.2).
 * Every query here automatically binds `project_id = projectId`.
 * No file outside `src/data/` may touch `env.DB`.
 */
import type { Env } from "../env";
import { now, uuid } from "../env";
import { chunkForIn, sqlPlaceholders } from "./sql";
import type {
  BlockedOriginRow,
  BuildChannel,
  CampaignRow,
  CategoryRow,
  ConsentMethod,
  DeliveryEventRow,
  InstallSignupRow,
  LayoutRow,
  MessageRow,
  OutboxRow,
  PageTextRow,
  PersonConsent,
  PersonDeleteCounts,
  PersonInstallEventRow,
  PersonInstallRow,
  PersonPacingRow,
  PersonPlatformRow,
  PersonReconfirmRecipientRow,
  PersonSequenceEnrollmentRow,
  PersonSubscriberRow,
  PersonTopicRow,
  ProjectApiKeyRow,
  ProjectAttackStateRow,
  ProjectPersonExport,
  PublicRequestHourlyRow,
  PublicRequestLogRow,
  ReconfirmCampaignRow,
  ReconfirmCampaignStatus,
  ReconfirmRecipientRow,
  SenderRow,
  SignupRateWindowRow,
  SubscriberRow,
  SubscriberStatus,
  SuppressionRow,
  TemplateRow,
} from "./types";

/** Put before a pending row's `confirm_hash` when its sign-up is withdrawn, so the emailed link stops working. */
const WITHDRAWN_HASH_PREFIX = "withdrawn:";

/** SQL: the pending row's link is switched off. */
const LINK_IS_OFF = `substr(confirm_hash, 1, ${WITHDRAWN_HASH_PREFIX.length}) = '${WITHDRAWN_HASH_PREFIX}'`;

export interface SubscriberFilterInput {
  query?: string;
  status?: SubscriberStatus;
  channel?: string;
  signupBuild?: string;
  source?: string;
  platform?: string;
  currentBuild?: string;
}

export interface SubscriberView extends Omit<SubscriberRow, "confirm_hash" | "confirm_signup_id"> {
  platforms: { platform: string; version: string | null; build: string | null; lastSeen: string | null }[];
  linkedInstalls: number;
}

export interface OverviewStats {
  counts: {
    subscribed: number;
    pending: number;
    unsubscribed: number;
    bounced: number;
    complained: number;
    beta_pref: number;
    beta_signup: number;
    website: number;
  } | null;
  skippedInstalls: number;
  promptEvents: { shown: number; skipped: number; subscribed: number } | null;
  currentBeta: number;
  platforms: { platform: string; n: number }[];
  series: { day: string; n: number }[];
  byBuild: { channel: string; n: number }[];
  recentCampaigns: CampaignRow[];
}

export interface OutboxInsert {
  id: string;
  categoryId: string;
  to: string;
  from: string;
  replyTo?: string | null;
  subject: string;
  headers?: Record<string, string>;
  html: string;
  text: string;
  createdAt: string;
}

const CAMPAIGN_SELECT = `project_id, id, category_id, layout_id, subject, preview, body_md, audience, platform,
  status, total, sent_count, failed_count, queued_at, sent_at, scheduled_at, source_url, idempotency_key, created_at, updated_at`;

export interface CampaignWaitingRow {
  code: string;
  n: number;
  since: string | null;
  last_try: string | null;
}

export interface CampaignWaitingSummary {
  not_tried: number;
  sending: number;
  busy: number;
  limited: number;
  uncertain: number;
  since: string | null;
  last_try: string | null;
}

const LIMITED_WAITING_CODES = new Set(["rate_limited", "bad_credentials", "batch_refused", "not_connected"]);

/**
 * Group raw waiting recipient codes into user-facing buckets without exposing raw error codes, server answers,
 * names, or email addresses. `since` and `last_try` cover only busy, limited, and uncertain recipients.
 */
export function summarizeCampaignWaiting(rows: CampaignWaitingRow[]): CampaignWaitingSummary {
  const summary: CampaignWaitingSummary = {
    not_tried: 0,
    sending: 0,
    busy: 0,
    limited: 0,
    uncertain: 0,
    since: null,
    last_try: null,
  };
  for (const row of rows) {
    if (row.code === "not_tried") {
      summary.not_tried += row.n;
    } else if (row.code === "sending") {
      summary.sending += row.n;
    } else {
      if (row.code === "recipient_busy") summary.busy += row.n;
      else if (LIMITED_WAITING_CODES.has(row.code)) summary.limited += row.n;
      else summary.uncertain += row.n;
      if (row.since && (summary.since === null || row.since < summary.since)) summary.since = row.since;
      if (row.last_try && (summary.last_try === null || row.last_try > summary.last_try)) summary.last_try = row.last_try;
    }
  }
  return summary;
}

export function scope(env: Env, projectId: string) {
  const db = env.DB;

  const one = async <T>(sql: string, ...args: unknown[]): Promise<T | null> =>
    (await db.prepare(sql).bind(...args).first<T>()) ?? null;

  const all = async <T>(sql: string, ...args: unknown[]): Promise<T[]> => {
    const res = await db.prepare(sql).bind(...args).all<T>();
    return (res.results ?? []) as T[];
  };

  const run = (sql: string, ...args: unknown[]): Promise<D1Result> =>
    db.prepare(sql).bind(...args).run();

  const topicOptOuts = (subscriberId: string, categoryIds: string[], at: string): D1PreparedStatement[] =>
    [...new Set(categoryIds)].map((categoryId) =>
      db
        .prepare(
          `INSERT OR IGNORE INTO subscriber_topics (project_id, subscriber_id, category_id, opted_out_at)
           VALUES (?, ?, ?, ?)`,
        )
        .bind(projectId, subscriberId, categoryId, at),
    );

  // An unproven sign-up outlives the subscriber it was about, minus every trace of them: an install
  // must not see its sign-up end early because the address it typed was erased.
  const FORGET_UNPROVEN_SIGNUPS = `UPDATE install_signups SET subscriber_id = NULL, confirm_hash = NULL
     WHERE proven_at IS NULL AND next = 'check_email' AND project_id = ? AND subscriber_id`;

  /**
   * Somebody who left is coming back: whatever sign-ups were about their earlier subscription must not
   * carry over to the next one (16.8). Installs that had proof lose it and read `unsubscribed`; those
   * still waiting forget the person, so their old links stay dead, and keep waiting like any other.
   * Runs before the status changes, and does nothing for somebody who never left.
   */
  function endEarlierSignups(id: string, at: string): D1PreparedStatement[] {
    const about = `subscriber_id = ? AND EXISTS (
      SELECT 1 FROM subscribers WHERE project_id = ? AND id = ? AND status NOT IN ('pending', 'subscribed'))`;
    return [
      db
        .prepare(
          `UPDATE install_signups SET withdrawn_at = COALESCE(withdrawn_at, ?)
           WHERE project_id = ? AND (proven_at IS NOT NULL OR next = 'done') AND ${about}`,
        )
        .bind(at, projectId, id, projectId, id),
      db
        .prepare(
          `UPDATE install_signups SET subscriber_id = NULL, confirm_hash = NULL
           WHERE project_id = ? AND proven_at IS NULL AND next = 'check_email' AND ${about}`,
        )
        .bind(projectId, id, projectId, id),
      db.prepare(`DELETE FROM subscriber_installs WHERE project_id = ? AND ${about}`).bind(projectId, id, projectId, id),
    ];
  }

  /** Installs whose latest sign-up is about these subscribers. `ids` must fit one IN list. */
  async function installsSignedUpAs(ids: string[]): Promise<string[]> {
    const rows = await all<{ install_id: string }>(
      `SELECT install_id FROM install_signups
       WHERE project_id = ? AND subscriber_id IN (${sqlPlaceholders(ids.length)})`,
      projectId,
      ...ids,
    );
    return rows.map((row) => row.install_id);
  }

  /**
   * Erase everything one project stores about these subscriber rows (design 13, 17.2 and 21.9):
   * subscriber-keyed tables, messages and their delivery events, outbox bodies (which carry live
   * manage/unsubscribe tokens), install history, re-confirm recipients, and this project's
   * suppression audit entries. The global suppression row is handled by
   * `finalizeProjectPersonErasure()` in `people.ts`, which every caller runs next (it needs a
   * cross-project read, so it does not belong in this project scope).
   * Returns the normalized addresses removed.
   */
  async function purgeSubscriberData(ids: string[]): Promise<string[]> {
    if (!ids.length) return [];
    const rows: Array<{ id: string; email: string }> = [];
    for (const chunk of chunkForIn(ids, 1)) {
      rows.push(
        ...(await all<{ id: string; email: string }>(
          `SELECT id, email FROM subscribers WHERE project_id = ? AND id IN (${sqlPlaceholders(chunk.length)})`,
          projectId,
          ...chunk,
        )),
      );
    }
    if (!rows.length) return [];
    const emails = [...new Set(rows.map((row) => row.email.trim().toLowerCase()).filter(Boolean))];

    const installIdSet = new Set<string>();
    for (const chunk of chunkForIn(ids, 1)) {
      const installs = await all<{ install_id: string }>(
        `SELECT DISTINCT install_id FROM subscriber_installs
         WHERE project_id = ? AND subscriber_id IN (${sqlPlaceholders(chunk.length)})`,
        projectId,
        ...chunk,
      );
      for (const row of installs) installIdSet.add(row.install_id);
      for (const id of await installsSignedUpAs(chunk)) installIdSet.add(id);
    }
    const installIds = [...installIdSet];

    const messageIdSet = new Set<string>();
    for (const chunk of chunkForIn(ids, 1)) {
      const rowsBySub = await all<{ id: string }>(
        `SELECT id FROM messages WHERE project_id = ? AND subscriber_id IN (${sqlPlaceholders(chunk.length)})`,
        projectId,
        ...chunk,
      );
      for (const row of rowsBySub) messageIdSet.add(row.id);
    }
    for (const chunk of chunkForIn(emails, 1)) {
      const rowsByEmail = await all<{ id: string }>(
        `SELECT id FROM messages WHERE project_id = ? AND lower(to_address) IN (${sqlPlaceholders(chunk.length)})`,
        projectId,
        ...chunk,
      );
      for (const row of rowsByEmail) messageIdSet.add(row.id);
    }
    const messageIds = [...messageIdSet];

    const statements: D1PreparedStatement[] = [];
    const pushIn = (
      prefix: string,
      values: string[],
      suffix = "",
      prefixArgs: unknown[] = [projectId],
    ) => {
      for (const chunk of chunkForIn(values, prefixArgs.length)) {
        statements.push(
          db
            .prepare(`${prefix} IN (${sqlPlaceholders(chunk.length)})${suffix}`)
            .bind(...prefixArgs, ...chunk),
        );
      }
    };

    // Delivery events first: they point at messages that are deleted below. Match by message id
    // only (messages.id is a global primary key, and older event rows carry no project_id).
    pushIn("DELETE FROM delivery_events WHERE message_id", messageIds, "", []);
    pushIn("DELETE FROM messages WHERE project_id = ? AND id", messageIds);
    pushIn("DELETE FROM mail_outbox WHERE project_id = ? AND lower(to_address)", emails);
    pushIn("DELETE FROM install_events WHERE project_id = ? AND install_id", installIds);
    pushIn("DELETE FROM reconfirm_recipients WHERE project_id = ? AND subscriber_id", ids);
    pushIn("DELETE FROM reconfirm_recipients WHERE project_id = ? AND lower(email)", emails);
    pushIn("DELETE FROM sequence_enrollments WHERE project_id = ? AND subscriber_id", ids);
    pushIn("DELETE FROM sequence_pacing WHERE project_id = ? AND subscriber_id", ids);
    pushIn("DELETE FROM campaign_recipients WHERE project_id = ? AND subscriber_id", ids);
    pushIn("DELETE FROM subscriber_platforms WHERE project_id = ? AND subscriber_id", ids);
    pushIn("DELETE FROM subscriber_installs WHERE project_id = ? AND subscriber_id", ids);
    pushIn(FORGET_UNPROVEN_SIGNUPS, ids);
    pushIn("DELETE FROM install_signups WHERE project_id = ? AND subscriber_id", ids);
    pushIn("DELETE FROM subscriber_topics WHERE project_id = ? AND subscriber_id", ids);
    pushIn(
      "DELETE FROM config_history WHERE entity = 'suppression' AND project_id = ? AND lower(entity_id)",
      emails,
    );
    pushIn("DELETE FROM subscribers WHERE project_id = ? AND id", ids);

    for (let i = 0; i < statements.length; i += 40) {
      await db.batch(statements.slice(i, i + 40));
    }
    return emails;
  }

  function buildSubscriberWhere(filter: SubscriberFilterInput): { clause: string; args: unknown[] } {
    const where: string[] = ["s.project_id = ?"];
    const args: unknown[] = [projectId];

    if (filter.query) {
      where.push("(s.email LIKE ? OR COALESCE(s.name,'') LIKE ?)");
      args.push(`%${filter.query}%`, `%${filter.query}%`);
    }
    if (filter.status) {
      where.push("s.status = ?");
      args.push(filter.status);
    }
    if (filter.channel) {
      where.push("s.channel = ?");
      args.push(filter.channel);
    }
    if (filter.signupBuild) {
      where.push("s.signup_build_channel = ?");
      args.push(filter.signupBuild);
    }
    if (filter.source) {
      where.push("s.source = ?");
      args.push(filter.source);
    }
    if (filter.platform) {
      where.push(
        "EXISTS (SELECT 1 FROM subscriber_platforms p WHERE p.project_id = s.project_id AND p.subscriber_id = s.id AND p.platform = ?)",
      );
      args.push(filter.platform);
    }
    if (filter.currentBuild) {
      where.push(
        "EXISTS (SELECT 1 FROM subscriber_platforms p WHERE p.project_id = s.project_id AND p.subscriber_id = s.id AND p.last_build_channel = ?)",
      );
      args.push(filter.currentBuild);
    }
    return { clause: `WHERE ${where.join(" AND ")}`, args };
  }

  return {
    projectId,

    // --- Subscribers ------------------------------------------------------

    subscriberByEmail(email: string): Promise<SubscriberRow | null> {
      return one<SubscriberRow>(
        "SELECT * FROM subscribers WHERE project_id = ? AND email = ?",
        projectId,
        email,
      );
    },

    subscriberById(id: string): Promise<SubscriberRow | null> {
      return one<SubscriberRow>(
        "SELECT * FROM subscribers WHERE project_id = ? AND id = ?",
        projectId,
        id,
      );
    },

    async createSubscriber(input: {
      id: string;
      email: string;
      name: string | null;
      status?: SubscriberStatus;
      channel: string;
      signupBuildChannel: BuildChannel;
      source: string;
      signupVersion: string | null;
      confirmHash: string | null;
      confirmExpiresAt: string | null;
      /** The install sign-up that caused the confirmation link, and so may switch it off. */
      confirmSignupId?: string | null;
      confirmedAt?: string | null;
      consentMethod?: ConsentMethod;
      consentSource?: string;
      consentAt?: string | null;
      consentTextVersion?: string | null;
      /** Topics declined at sign-up. Saved together with the subscriber, so they cannot get lost. */
      optedOutTopics?: string[] | null;
      at: string;
    }): Promise<void> {
      const insert = db.prepare(
        `INSERT INTO subscribers
           (project_id, id, email, name, status, channel, signup_build_channel, source, signup_version,
            confirm_hash, confirm_expires_at, confirm_signup_id, confirmed_at, unsubscribed_at,
            consent_method, consent_source, consent_at, consent_text_version,
            last_seen_at, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, NULL, ?, ?)`,
      ).bind(
        projectId,
        input.id,
        input.email,
        input.name,
        input.status ?? "pending",
        input.channel,
        input.signupBuildChannel,
        input.source,
        input.signupVersion,
        input.confirmHash,
        input.confirmExpiresAt,
        input.confirmSignupId ?? null,
        input.confirmedAt ?? null,
        input.consentMethod ?? "double_opt_in",
        input.consentSource ?? (input.source === "website" ? "website" : "app"),
        input.consentAt ?? null,
        input.consentTextVersion ?? null,
        input.at,
        input.at,
      );
      await db.batch([insert, ...topicOptOuts(input.id, input.optedOutTopics ?? [], input.at)]);
    },

    /**
     * Move a `subscribed` row to a new address in one transaction: copy it to `newId` with the
     * topic opt-outs, and take the old row off the list. Returns false, changing nothing, when the
     * old row is no longer `subscribed` (it was unsubscribed or moved in the meantime). Throws when
     * the new address is taken. The caller erases the old row afterwards.
     */
    async moveSubscribedToEmail(input: {
      oldId: string;
      newId: string;
      newEmail: string;
      consentSource: string;
      at: string;
    }): Promise<boolean> {
      const { oldId, newId, newEmail, consentSource, at } = input;
      const [copied] = await db.batch([
        db
          .prepare(
            `INSERT INTO subscribers
               (project_id, id, email, name, status, channel, signup_build_channel, source, signup_version,
                confirm_hash, confirm_expires_at, confirmed_at, unsubscribed_at,
                consent_method, consent_source, consent_at, consent_text_version,
                last_seen_at, created_at, updated_at)
             SELECT project_id, ?, ?, name, 'subscribed', channel, signup_build_channel, source, signup_version,
                    NULL, NULL, ?, NULL, 'single_opt_in', ?, ?, consent_text_version, last_seen_at, ?, ?
             FROM subscribers WHERE project_id = ? AND id = ? AND status = 'subscribed'`,
          )
          .bind(newId, newEmail, at, consentSource, at, at, at, projectId, oldId),
        db
          .prepare(
            `INSERT INTO subscriber_topics (project_id, subscriber_id, category_id, opted_out_at)
             SELECT t.project_id, s.id, t.category_id, t.opted_out_at
             FROM subscriber_topics t JOIN subscribers s ON s.project_id = t.project_id AND s.id = ?
             WHERE t.project_id = ? AND t.subscriber_id = ?`,
          )
          .bind(newId, projectId, oldId),
        db
          .prepare(
            `UPDATE subscribers SET status = 'unsubscribed', unsubscribed_at = ?, updated_at = ?
             WHERE project_id = ? AND id = ? AND status = 'subscribed'`,
          )
          .bind(at, at, projectId, oldId),
      ]);
      return (copied?.meta.changes ?? 0) > 0;
    },

    async updateSubscriberFields(
      id: string,
      patch: {
        name?: string | null;
        channel?: string;
        status?: SubscriberStatus;
        at: string;
      },
    ): Promise<boolean> {
      const sets: string[] = [];
      const args: unknown[] = [];

      if (patch.name !== undefined) {
        sets.push("name = ?");
        args.push(patch.name);
      }
      if (patch.channel !== undefined) {
        sets.push("channel = ?");
        args.push(patch.channel);
      }
      if (patch.status !== undefined) {
        sets.push("status = ?");
        args.push(patch.status);
        if (patch.status === "subscribed") {
          sets.push("confirmed_at = COALESCE(confirmed_at, ?)");
          args.push(patch.at);
          sets.push("consent_at = COALESCE(consent_at, ?)");
          args.push(patch.at);
        }
        if (patch.status === "unsubscribed") {
          sets.push("unsubscribed_at = ?");
          args.push(patch.at);
        }
      }
      if (!sets.length) return false;
      sets.push("updated_at = ?");
      args.push(patch.at, projectId, id);
      const update = db
        .prepare(`UPDATE subscribers SET ${sets.join(", ")} WHERE project_id = ? AND id = ?`)
        .bind(...args);
      const comesBack = patch.status === "subscribed" || patch.status === "pending";
      await db.batch(comesBack ? [...endEarlierSignups(id, patch.at), update] : [update]);
      return true;
    },

    /** Delete a subscriber and every row this project stores about them. Returns their email. */
    async deleteSubscriber(id: string): Promise<string | null> {
      const emails = await purgeSubscriberData([id]);
      return emails[0] ?? null;
    },

    /**
     * Clean up pending subscribers that were not confirmed within 7 days (design/17-security.md 17.2).
     * Somebody who had left before goes back to `unsubscribed`, so that anyone typing their address
     * cannot make this project forget that they opted out (rule 11.4.7). All others are deleted with
     * everything this project stores about them. Returns the erased addresses so the caller can finish
     * with `finalizeProjectPersonErasure()`.
     */
    async cleanupExpiredPending(nowIso = now(), limit = 500): Promise<string[]> {
      const nowMs = Date.parse(nowIso);
      const effectiveNowMs = Number.isFinite(nowMs) ? nowMs : Date.now();
      const cutoffNow = new Date(effectiveNowMs).toISOString();
      const sevenDaysAgo = new Date(effectiveNowMs - 7 * 86_400_000).toISOString();
      const expired = `project_id = ? AND status = 'pending'
           AND (
             (confirm_expires_at IS NOT NULL AND confirm_expires_at <= ?)
             OR (confirm_expires_at IS NULL AND updated_at <= ?)
           )`;
      const rows = await all<{ id: string; unsubscribed_at: string | null }>(
        `SELECT id, unsubscribed_at FROM subscribers
         WHERE ${expired}
         ORDER BY updated_at ASC
         LIMIT ?`,
        projectId,
        cutoffNow,
        sevenDaysAgo,
        limit,
      );
      if (!rows.length) return [];

      const optedOut = rows.filter((r) => r.unsubscribed_at !== null).map((r) => r.id);
      for (const chunk of chunkForIn(optedOut, 4)) {
        const ids = `id IN (${sqlPlaceholders(chunk.length)})`;
        await db.batch([
          db
            .prepare(
              `UPDATE subscribers
               SET status = 'unsubscribed', confirm_hash = NULL, confirm_expires_at = NULL,
                   confirm_signup_id = NULL, updated_at = ?
               WHERE ${expired} AND ${ids}`,
            )
            .bind(cutoffNow, projectId, cutoffNow, sevenDaysAgo, ...chunk),
          db
            .prepare(
              `${FORGET_UNPROVEN_SIGNUPS} IN (
                 SELECT id FROM subscribers WHERE project_id = ? AND status = 'unsubscribed' AND ${ids})`,
            )
            .bind(projectId, projectId, ...chunk),
        ]);
      }

      const ids = rows.filter((r) => r.unsubscribed_at === null).map((r) => r.id);
      const emails: string[] = [];
      for (const chunk of chunkForIn(ids, 1)) {
        emails.push(...(await purgeSubscriberData(chunk)));
      }
      return emails;
    },

    async listSubscribers(
      filter: SubscriberFilterInput,
      limit: number,
      offset: number,
    ): Promise<{ total: number; rows: SubscriberRow[] }> {
      const { clause, args } = buildSubscriberWhere(filter);
      const total = await one<{ n: number }>(`SELECT COUNT(*) AS n FROM subscribers s ${clause}`, ...args);
      const rows = await all<SubscriberRow>(
        `SELECT s.* FROM subscribers s ${clause} ORDER BY s.created_at DESC LIMIT ? OFFSET ?`,
        ...args,
        limit,
        offset,
      );
      return { total: total?.n ?? 0, rows };
    },

    async decorateSubscribers(rows: SubscriberRow[]): Promise<SubscriberView[]> {
      if (!rows.length) return [];
      const ids = rows.map((r) => r.id);
      const platforms: Array<{
        subscriber_id: string;
        platform: string;
        last_version: string | null;
        last_build_channel: string | null;
        last_seen_at: string | null;
      }> = [];
      const installCount = new Map<string, number>();
      for (const chunk of chunkForIn(ids, 1)) {
        const placeholders = sqlPlaceholders(chunk.length);
        platforms.push(
          ...(await all<{
            subscriber_id: string;
            platform: string;
            last_version: string | null;
            last_build_channel: string | null;
            last_seen_at: string | null;
          }>(
            `SELECT subscriber_id, platform, last_version, last_build_channel, last_seen_at
             FROM subscriber_platforms
             WHERE project_id = ? AND subscriber_id IN (${placeholders})
             ORDER BY platform`,
            projectId,
            ...chunk,
          )),
        );
        const installs = await all<{ subscriber_id: string; n: number }>(
          `SELECT subscriber_id, COUNT(*) AS n FROM subscriber_installs
           WHERE project_id = ? AND subscriber_id IN (${placeholders})
           GROUP BY subscriber_id`,
          projectId,
          ...chunk,
        );
        for (const item of installs) {
          installCount.set(item.subscriber_id, (installCount.get(item.subscriber_id) ?? 0) + item.n);
        }
      }

      return rows.map(({ confirm_hash: _hash, confirm_signup_id: _signup, ...row }) => ({
        ...row,
        platforms: platforms
          .filter((p) => p.subscriber_id === row.id)
          .map((p) => ({
            platform: p.platform,
            version: p.last_version,
            build: p.last_build_channel,
            lastSeen: p.last_seen_at,
          })),
        linkedInstalls: installCount.get(row.id) ?? 0,
      }));
    },

    async touchPlatform(
      subscriberId: string,
      platform: string,
      version: string | null,
      buildChannel: string | null,
      seenAt: string,
    ): Promise<void> {
      await run(
        `INSERT INTO subscriber_platforms
           (project_id, subscriber_id, platform, last_version, last_build_channel, last_seen_at)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(project_id, subscriber_id, platform) DO UPDATE SET
           last_version = excluded.last_version,
           last_build_channel = excluded.last_build_channel,
           last_seen_at = excluded.last_seen_at`,
        projectId,
        subscriberId,
        platform,
        version,
        buildChannel,
        seenAt,
      );
    },

    async touchSeenPlatform(
      subscriberId: string,
      platform: string,
      version: string | null,
      buildChannel: string | null,
      seenAt: string,
    ): Promise<{ inserted: boolean }> {
      const existing = await one<{ hit: number }>(
        `SELECT 1 AS hit FROM subscriber_platforms
         WHERE project_id = ? AND subscriber_id = ? AND platform = ?`,
        projectId,
        subscriberId,
        platform,
      );
      await run(
        `INSERT INTO subscriber_platforms
           (project_id, subscriber_id, platform, last_version, last_build_channel, last_seen_at)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(project_id, subscriber_id, platform) DO UPDATE SET
           last_version = COALESCE(excluded.last_version, subscriber_platforms.last_version),
           last_build_channel = COALESCE(excluded.last_build_channel, subscriber_platforms.last_build_channel),
           last_seen_at = excluded.last_seen_at`,
        projectId,
        subscriberId,
        platform,
        version,
        buildChannel,
        seenAt,
      );
      return { inserted: !existing };
    },

    async listSubscriberPlatforms(subscriberId: string): Promise<string[]> {
      const rows = await all<{ platform: string }>(
        "SELECT platform FROM subscriber_platforms WHERE project_id = ? AND subscriber_id = ? ORDER BY platform",
        projectId,
        subscriberId,
      );
      return rows.map((r) => r.platform);
    },

    async linkInstall(
      installId: string,
      subscriberId: string,
      platform: string | null,
      version: string | null,
      buildChannel: string | null,
      linkedAt: string,
    ): Promise<void> {
      await run(
        `INSERT INTO subscriber_installs (project_id, install_id, subscriber_id, linked_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(project_id, install_id) DO UPDATE SET
           subscriber_id = excluded.subscriber_id,
           linked_at = excluded.linked_at`,
        projectId,
        installId,
        subscriberId,
        linkedAt,
      );
      await run(
        `INSERT OR IGNORE INTO install_events
           (project_id, install_id, event, platform, version, build_channel, created_at)
         VALUES (?, ?, 'subscribed', ?, ?, ?, ?)`,
        projectId,
        installId,
        platform,
        version,
        buildChannel,
        linkedAt,
      );
    },

    async findInstallSubscriber(installId: string): Promise<string | null> {
      const row = await one<{ subscriber_id: string }>(
        "SELECT subscriber_id FROM subscriber_installs WHERE project_id = ? AND install_id = ?",
        projectId,
        installId,
      );
      return row?.subscriber_id ?? null;
    },

    // --- Install sign-ups (16.8) -------------------------------------------

    installSignup(installId: string): Promise<InstallSignupRow | null> {
      return one<InstallSignupRow>(
        "SELECT * FROM install_signups WHERE project_id = ? AND install_id = ?",
        projectId,
        installId,
      );
    },

    /**
     * Record this install's sign-up in place of its previous one. Unless the sign-up is `proven`,
     * the install also stops being linked to whoever it was linked to, so its status changes in the
     * same way for every address.
     */
    async startInstallSignup(input: {
      installId: string;
      signupId: string;
      next: "check_email" | "done";
      channel: string;
      subscriberId: string | null;
      proven: boolean;
      at: string;
    }): Promise<void> {
      const statements = [
        db
          .prepare(
            `INSERT INTO install_signups
               (project_id, install_id, signup_id, next, channel, subscriber_id, proven_at, created_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?)
             ON CONFLICT(project_id, install_id) DO UPDATE SET
               signup_id = excluded.signup_id, next = excluded.next, channel = excluded.channel,
               subscriber_id = excluded.subscriber_id, confirm_hash = NULL,
               proven_at = excluded.proven_at, withdrawn_at = NULL, created_at = excluded.created_at`,
          )
          .bind(
            projectId,
            input.installId,
            input.signupId,
            input.next,
            input.channel,
            input.subscriberId,
            input.proven ? input.at : null,
            input.at,
          ),
      ];
      if (!input.proven) {
        statements.push(
          db
            .prepare("DELETE FROM subscriber_installs WHERE project_id = ? AND install_id = ?")
            .bind(projectId, input.installId),
        );
      }
      await db.batch(statements);
    },

    /**
     * Tie a sign-up to the subscriber and the confirmation link it waits on. Returns false when the
     * sign-up was withdrawn in the meantime and its link must not be mailed. A link that is still on
     * must be: somebody else relies on it by now.
     */
    async attachInstallSignup(
      signupId: string,
      input: { subscriberId: string; confirmHash: string },
    ): Promise<boolean> {
      const [attached, , linkOn] = await db.batch<{ withdrawn_at: string | null }>([
        db
          .prepare(
            `UPDATE install_signups SET subscriber_id = ?, confirm_hash = ?
             WHERE project_id = ? AND signup_id = ? AND proven_at IS NULL
             RETURNING withdrawn_at`,
          )
          .bind(input.subscriberId, input.confirmHash, projectId, signupId),
        db
          .prepare(
            `UPDATE subscribers SET confirm_hash = ? || confirm_hash
             WHERE project_id = ? AND id = ? AND status = 'pending' AND confirm_hash = ? AND confirm_signup_id = ?
               AND EXISTS (SELECT 1 FROM install_signups
                           WHERE project_id = ? AND signup_id = ? AND withdrawn_at IS NOT NULL)`,
          )
          .bind(
            WITHDRAWN_HASH_PREFIX,
            projectId,
            input.subscriberId,
            input.confirmHash,
            signupId,
            projectId,
            signupId,
          ),
        db
          .prepare(
            "SELECT 1 AS found FROM subscribers WHERE project_id = ? AND id = ? AND status = 'pending' AND confirm_hash = ?",
          )
          .bind(projectId, input.subscriberId, input.confirmHash),
      ]);
      return !attached?.results?.[0]?.withdrawn_at || Boolean(linkOn?.results?.length);
    },

    /**
     * A sign-up is about to rely on this subscriber's confirmation link, or replace it. It becomes the
     * one that may switch the link off only if nobody else depends on it: there is no working link, or
     * the link is its own or its install's `previousSignupId`. Otherwise nobody may any more.
     *
     * Has to run before the mail limit decides who sends, so that of two sign-ups at once neither can
     * take the link from the other.
     */
    async claimConfirmation(
      subscriberId: string,
      signupId: string | null,
      previousSignupId: string | null,
      at: string,
    ): Promise<void> {
      await run(
        `UPDATE subscribers SET confirm_signup_id = CASE
           WHEN status <> 'pending' OR confirm_hash IS NULL OR ${LINK_IS_OFF}
             OR confirm_expires_at IS NULL OR confirm_expires_at <= ?
             OR confirm_signup_id = ? OR confirm_signup_id = ? THEN ?
           ELSE NULL END
         WHERE project_id = ? AND id = ?`,
        at,
        signupId,
        previousSignupId,
        signupId,
        projectId,
        subscriberId,
      );
    },

    /**
     * No new email goes out, so the sign-up depends on the link already sent: switch it back on if it
     * was withdrawn, and let nobody switch it off but the sign-up that claimed it. One statement, so a
     * withdrawal cannot slip in between. A click on it does not prove this sign-up: the email was
     * caused by another one.
     */
    async relyOnConfirmation(subscriberId: string, signupId: string | null, at: string): Promise<void> {
      await run(
        `UPDATE subscribers SET
           confirm_hash = CASE WHEN status = 'pending' AND ${LINK_IS_OFF} THEN substr(confirm_hash, ?) ELSE confirm_hash END,
           updated_at = CASE WHEN status = 'pending' AND ${LINK_IS_OFF} THEN ? ELSE updated_at END,
           confirm_signup_id = CASE WHEN confirm_signup_id = ? THEN confirm_signup_id END
         WHERE project_id = ? AND id = ?`,
        WITHDRAWN_HASH_PREFIX.length + 1,
        at,
        signupId,
        projectId,
        subscriberId,
      );
    },

    /**
     * The address's owner asked for their link again: whoever waited on the old one waits on the new
     * one, for as long as that one works. Returns whether anybody does.
     */
    async replaceConfirmation(subscriberId: string, oldHash: string, newHash: string, at: string): Promise<boolean> {
      const row = await one<{ install_id: string }>(
        `UPDATE install_signups SET confirm_hash = ?, created_at = ?
         WHERE project_id = ? AND subscriber_id = ? AND confirm_hash = ?
           AND proven_at IS NULL AND withdrawn_at IS NULL
         RETURNING install_id`,
        newHash,
        at,
        projectId,
        subscriberId,
        oldHash,
      );
      return row !== null;
    },

    /** Whether a sign-up made after `createdAfter` still waits for its owner to click this link. */
    async awaitsConfirmation(subscriberId: string, confirmHash: string, createdAfter: string): Promise<boolean> {
      const row = await one<{ found: number }>(
        `SELECT 1 AS found FROM install_signups
         WHERE project_id = ? AND subscriber_id = ? AND confirm_hash = ?
           AND proven_at IS NULL AND withdrawn_at IS NULL AND created_at > ?`,
        projectId,
        subscriberId,
        confirmHash,
        createdAfter,
      );
      return row !== null;
    },

    /**
     * The address's owner clicked this confirmation link. Returns the install whose sign-up sent it,
     * which may now be linked to the subscriber, or null.
     */
    async proveInstallSignup(subscriberId: string, confirmHash: string, at: string): Promise<string | null> {
      const row = await one<{ install_id: string }>(
        `UPDATE install_signups SET proven_at = ?
         WHERE project_id = ? AND subscriber_id = ? AND confirm_hash = ?
           AND proven_at IS NULL AND withdrawn_at IS NULL
         RETURNING install_id`,
        at,
        projectId,
        subscriberId,
        confirmHash,
      );
      return row?.install_id ?? null;
    },

    /**
     * Undo one sign-up: unsubscribe the subscription it proved, or switch off the confirmation link
     * only it relies on. Anything another sign-up started is left alone.
     *
     * Always the same statements in one transaction, whatever the sign-up turns out to be, so neither
     * the reply nor the time it takes says whether the address was on the list. Running it again
     * changes nothing.
     */
    async endInstallSignup(
      signupId: string,
      at: string,
    ): Promise<{ unsubscribedId: string | null; notSubscribedByIt: string | null }> {
      const mine = `FROM install_signups WHERE project_id = ? AND signup_id = ? AND withdrawn_at IS NULL`;
      const results = await db.batch<Record<string, unknown>>([
        db
          .prepare(
            `UPDATE subscribers SET status = 'unsubscribed', unsubscribed_at = ?, updated_at = ?
             WHERE project_id = ? AND status = 'subscribed'
               AND id = (SELECT subscriber_id ${mine} AND proven_at IS NOT NULL)
             RETURNING id`,
          )
          .bind(at, at, projectId, projectId, signupId),
        db
          .prepare(
            `UPDATE subscribers SET confirm_hash = ? || confirm_hash, updated_at = ?
             WHERE project_id = ? AND status = 'pending' AND confirm_signup_id = ?
               AND id = (SELECT subscriber_id ${mine} AND proven_at IS NULL)
               AND confirm_hash = (SELECT confirm_hash ${mine} AND proven_at IS NULL)`,
          )
          .bind(WITHDRAWN_HASH_PREFIX, at, projectId, signupId, projectId, signupId, projectId, signupId),
        db
          .prepare(
            `DELETE FROM subscriber_installs WHERE project_id = ? AND install_id = (SELECT install_id ${mine})`,
          )
          .bind(projectId, projectId, signupId),
        db
          .prepare(
            `UPDATE install_signups SET withdrawn_at = ?
             WHERE project_id = ? AND signup_id = ? AND withdrawn_at IS NULL
             RETURNING next, subscriber_id, proven_at`,
          )
          .bind(at, projectId, signupId),
      ]);
      const unsubscribed = results[0]?.results?.[0] as { id: string } | undefined;
      const ended = results[3]?.results?.[0] as
        | Pick<InstallSignupRow, "next" | "subscriber_id" | "proven_at">
        | undefined;
      return {
        unsubscribedId: unsubscribed?.id ?? null,
        notSubscribedByIt: ended && !ended.proven_at && ended.next === "done" ? ended.subscriber_id : null,
      };
    },

    async recordInstallEvent(input: {
      installId: string;
      event: string;
      platform: string | null;
      version: string | null;
      buildChannel: string | null;
      at: string;
    }): Promise<void> {
      await run(
        `INSERT OR IGNORE INTO install_events
           (project_id, install_id, event, platform, version, build_channel, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
        projectId,
        input.installId,
        input.event,
        input.platform,
        input.version,
        input.buildChannel,
        input.at,
      );
    },

    async touchSubscriberLastSeen(id: string, at: string): Promise<void> {
      await run("UPDATE subscribers SET last_seen_at = ? WHERE project_id = ? AND id = ?", at, projectId, id);
    },

    async updateSubscriberName(id: string, name: string | null, at: string): Promise<void> {
      await run(
        "UPDATE subscribers SET name = COALESCE(?, name), updated_at = ? WHERE project_id = ? AND id = ?",
        name,
        at,
        projectId,
        id,
      );
    },

    async updatePendingConfirmation(
      id: string,
      name: string | null,
      confirmHash: string,
      confirmExpiresAt: string,
      at: string,
      onlyIfPending = false,
      signupId: string | null = null,
    ): Promise<void> {
      // Only a sign-up that still holds its claim may switch the new link off later.
      const sql = onlyIfPending
        ? `UPDATE subscribers
           SET confirm_hash = ?, confirm_expires_at = ?, updated_at = ?,
               confirm_signup_id = CASE WHEN confirm_signup_id = ? THEN confirm_signup_id END
           WHERE project_id = ? AND id = ? AND status = 'pending'`
        : `UPDATE subscribers
           SET name = COALESCE(?, name), confirm_hash = ?, confirm_expires_at = ?, updated_at = ?,
               confirm_signup_id = CASE WHEN confirm_signup_id = ? THEN confirm_signup_id END
           WHERE project_id = ? AND id = ?`;
      if (onlyIfPending) {
        await run(sql, confirmHash, confirmExpiresAt, at, signupId, projectId, id);
      } else {
        await run(sql, name, confirmHash, confirmExpiresAt, at, signupId, projectId, id);
      }
    },

    async refreshSubscribedSubscriber(id: string, name: string | null, at: string): Promise<void> {
      await run(
        "UPDATE subscribers SET name = COALESCE(?, name), last_seen_at = ?, updated_at = ? WHERE project_id = ? AND id = ?",
        name,
        at,
        at,
        projectId,
        id,
      );
    },

    /**
     * Somebody who left signs up again and has to confirm. `unsubscribed_at` stays until they do, so
     * the opt-out survives a sign-up that nobody confirms.
     */
    async restartSubscriber(
      id: string,
      name: string | null,
      confirmHash: string,
      confirmExpiresAt: string,
      at: string,
      opts: { consentSource?: string; consentTextVersion?: string | null; signupId?: string | null } = {},
    ): Promise<void> {
      await db.batch([
        ...endEarlierSignups(id, at),
        db
          .prepare(
            `UPDATE subscribers
             SET name = COALESCE(?, name), status = 'pending', confirmed_at = NULL,
                 unsubscribed_at = COALESCE(unsubscribed_at, ?), confirm_hash = ?, confirm_expires_at = ?,
                 confirm_signup_id = CASE WHEN confirm_signup_id = ? THEN confirm_signup_id END,
                 consent_method = 'double_opt_in',
                 consent_source = COALESCE(?, consent_source),
                 consent_at = NULL,
                 consent_text_version = COALESCE(?, consent_text_version),
                 updated_at = ?
             WHERE project_id = ? AND id = ?`,
          )
          .bind(
            name,
            at,
            confirmHash,
            confirmExpiresAt,
            opts.signupId ?? null,
            opts.consentSource ?? null,
            opts.consentTextVersion ?? null,
            at,
            projectId,
            id,
          ),
      ]);
    },

    async promotePendingToSubscribed(
      id: string,
      name: string | null,
      consentSource: string,
      at: string,
      consentTextVersion: string | null = null,
    ): Promise<void> {
      await run(
        `UPDATE subscribers
         SET name = COALESCE(?, name), status = 'subscribed', confirmed_at = ?,
             consent_method = 'single_opt_in', consent_source = ?, consent_at = ?,
             consent_text_version = COALESCE(?, consent_text_version),
             unsubscribed_at = NULL, confirm_hash = NULL, confirm_expires_at = NULL,
             confirm_signup_id = NULL, updated_at = ?
         WHERE project_id = ? AND id = ? AND status = 'pending'`,
        name,
        at,
        consentSource,
        at,
        consentTextVersion,
        at,
        projectId,
        id,
      );
    },

    async confirmSubscriber(id: string, at: string): Promise<void> {
      await run(
        `UPDATE subscribers
         SET status = 'subscribed', confirmed_at = ?, consent_at = COALESCE(consent_at, ?),
             unsubscribed_at = NULL, confirm_hash = NULL, confirm_expires_at = NULL,
             confirm_signup_id = NULL, updated_at = ?
         WHERE project_id = ? AND id = ? AND status = 'pending'`,
        at,
        at,
        at,
        projectId,
        id,
      );
    },

    async unsubscribeSubscriber(id: string, at: string): Promise<void> {
      await run(
        "UPDATE subscribers SET status = 'unsubscribed', unsubscribed_at = ?, updated_at = ? WHERE project_id = ? AND id = ?",
        at,
        at,
        projectId,
        id,
      );
    },

    async updateSubscriberPreferences(id: string, name: string | null, channel: string, at: string): Promise<void> {
      await run(
        "UPDATE subscribers SET name = ?, channel = ?, updated_at = ? WHERE project_id = ? AND id = ?",
        name,
        channel,
        at,
        projectId,
        id,
      );
    },

    // --- Subscriber topics ------------------------------------------------

    async listSubscriberOptedOutTopics(subscriberId: string): Promise<string[]> {
      const rows = await all<{ category_id: string }>(
        "SELECT category_id FROM subscriber_topics WHERE project_id = ? AND subscriber_id = ? ORDER BY category_id ASC",
        projectId,
        subscriberId,
      );
      return rows.map((r) => r.category_id);
    },

    async setSubscriberOptedOutTopics(
      subscriberId: string,
      optedOutCategoryIds: string[],
      at: string,
    ): Promise<void> {
      await db.batch([
        db
          .prepare("DELETE FROM subscriber_topics WHERE project_id = ? AND subscriber_id = ?")
          .bind(projectId, subscriberId),
        ...topicOptOuts(subscriberId, optedOutCategoryIds, at),
      ]);
    },

    /**
     * Topics declined in a sign-up for an address that is already known but not subscribed. They are only
     * ever added: anybody can sign an address up, and must not switch a topic back on that way.
     */
    async addOptedOutTopics(subscriberId: string, categoryIds: string[], at: string): Promise<void> {
      const statements = topicOptOuts(subscriberId, categoryIds, at);
      if (statements.length) await db.batch(statements);
    },

    // --- Page texts -------------------------------------------------------

    listPageTexts(): Promise<PageTextRow[]> {
      return all<PageTextRow>(
        "SELECT project_id, page, key, value FROM page_texts WHERE project_id = ? ORDER BY page, key",
        projectId,
      );
    },

    async setPageText(page: string, key: string, value: string): Promise<void> {
      await run(
        `INSERT INTO page_texts (project_id, page, key, value) VALUES (?, ?, ?, ?)
         ON CONFLICT(project_id, page, key) DO UPDATE SET value = excluded.value`,
        projectId,
        page,
        key,
        value,
      );
    },

    async deletePageText(page: string, key: string): Promise<boolean> {
      const res = await run(
        "DELETE FROM page_texts WHERE project_id = ? AND page = ? AND key = ?",
        projectId,
        page,
        key,
      );
      return (res.meta.changes ?? 0) > 0;
    },

    consentSplit(): Promise<{ method: string; n: number }[]> {
      return all<{ method: string; n: number }>(
        `SELECT consent_method AS method, COUNT(*) AS n
         FROM subscribers
         WHERE project_id = ? AND status = 'subscribed'
         GROUP BY consent_method
         ORDER BY n DESC`,
        projectId,
      );
    },

    async listProjectSuppressions(
      opts: { query?: string; reason?: string; limit?: number; offset?: number } = {},
    ): Promise<{ total: number; rows: SuppressionRow[] }> {
      const limit = Math.min(Math.max(opts.limit ?? 50, 1), 200);
      const offset = Math.max(opts.offset ?? 0, 0);
      const where: string[] = [
        "(s.project_id = ? OR EXISTS (SELECT 1 FROM subscribers sub WHERE sub.project_id = ? AND sub.email = s.email))",
      ];
      const args: unknown[] = [projectId, projectId];
      const q = opts.query?.trim().toLowerCase();
      if (q) {
        where.push("s.email LIKE ?");
        args.push(`%${q}%`);
      }
      if (opts.reason) {
        where.push("s.reason = ?");
        args.push(opts.reason);
      }
      const clause = `WHERE ${where.join(" AND ")}`;
      const totalRow = await one<{ n: number }>(
        `SELECT COUNT(*) AS n FROM suppressions s ${clause}`,
        ...args,
      );
      const rows = await all<SuppressionRow>(
        `SELECT s.email, s.reason,
                CASE WHEN s.project_id = ? THEN s.project_id ELSE NULL END AS project_id,
                s.created_at
         FROM suppressions s ${clause}
         ORDER BY s.created_at DESC
         LIMIT ? OFFSET ?`,
        projectId,
        ...args,
        limit,
        offset,
      );
      return { total: totalRow?.n ?? 0, rows };
    },

    // --- Blocked-origin log & Public request log (16.4) -------------------

    async recordBlockedOrigin(origin: string, at = now()): Promise<void> {
      const day = at.slice(0, 10);
      await run(
        `INSERT INTO blocked_origins (project_id, origin, day, count, last_seen)
         VALUES (?, ?, ?, 1, ?)
         ON CONFLICT(project_id, origin, day) DO UPDATE SET
           count = count + 1,
           last_seen = excluded.last_seen`,
        projectId,
        origin,
        day,
        at,
      );
    },

    listBlockedOrigins(limit = 50): Promise<BlockedOriginRow[]> {
      return all<BlockedOriginRow>(
        `SELECT project_id, origin, day, count, last_seen
         FROM blocked_origins
         WHERE project_id = ?
         ORDER BY last_seen DESC
         LIMIT ?`,
        projectId,
        limit,
      );
    },

    async recordPublicRequest(
      input: {
        endpoint: string;
        platform?: string | null;
        version?: string | null;
        result: string;
        at?: string;
      },
      maxEntries = 50,
    ): Promise<void> {
      const at = input.at ?? now();
      await run(
        `INSERT INTO public_request_log (project_id, endpoint, platform, version, result, created_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
        projectId,
        input.endpoint,
        input.platform ?? null,
        input.version ?? null,
        input.result,
        at,
      );
      // Hourly rollup for the security monitoring screens (S5); survives the 50-row trim below.
      await run(
        `INSERT INTO public_request_hourly (project_id, hour, endpoint, result, count)
         VALUES (?, ?, ?, ?, 1)
         ON CONFLICT (project_id, hour, endpoint, result) DO UPDATE SET count = count + 1`,
        projectId,
        at.slice(0, 13),
        input.endpoint,
        input.result,
      );
      await run(
        `DELETE FROM public_request_log
         WHERE project_id = ?
           AND id NOT IN (
             SELECT id FROM public_request_log
             WHERE project_id = ?
             ORDER BY id DESC
             LIMIT ?
           )`,
        projectId,
        projectId,
        maxEntries,
      );
    },

    /** Hourly public request counts since `sinceHour` ('YYYY-MM-DDTHH'), for S5 monitoring. */
    listPublicRequestHourly(sinceHour: string): Promise<PublicRequestHourlyRow[]> {
      return all<PublicRequestHourlyRow>(
        `SELECT hour, endpoint, result, count
         FROM public_request_hourly
         WHERE project_id = ? AND hour >= ?
         ORDER BY hour ASC`,
        projectId,
        sinceHour,
      );
    },

    /** Confirmations per hour since `sinceIso`, from subscribers.confirmed_at (double opt-in only). */
    listConfirmationsHourly(sinceIso: string): Promise<{ hour: string; n: number }[]> {
      return all<{ hour: string; n: number }>(
        `SELECT substr(confirmed_at, 1, 13) AS hour, COUNT(*) AS n
         FROM subscribers
         WHERE project_id = ? AND confirmed_at IS NOT NULL AND confirmed_at >= ?
           AND consent_method = 'double_opt_in'
         GROUP BY hour
         ORDER BY hour ASC`,
        projectId,
        sinceIso,
      );
    },

    listPublicRequests(limit = 20): Promise<PublicRequestLogRow[]> {
      return all<PublicRequestLogRow>(
        `SELECT id, project_id, endpoint, platform, version, result, created_at
         FROM public_request_log
         WHERE project_id = ?
         ORDER BY id DESC
         LIMIT ?`,
        projectId,
        limit,
      );
    },

    // --- Turnstile per-project secrets, hosts & token replay guard (17.3, S2) ---

    async listHosts(): Promise<string[]> {
      const rows = await all<{ host: string }>(
        "SELECT host FROM project_hosts WHERE project_id = ? ORDER BY is_primary DESC, host ASC",
        projectId,
      );
      return rows.map((r) => r.host);
    },

    async getTurnstileSecretEnc(): Promise<string | null> {
      const row = await one<{ secret_key_enc: string | null }>(
        "SELECT secret_key_enc FROM project_turnstile WHERE project_id = ?",
        projectId,
      );
      return row?.secret_key_enc ?? null;
    },

    async setTurnstileSecretEnc(secretKeyEnc: string | null, at = now()): Promise<void> {
      if (secretKeyEnc === null) {
        await run("DELETE FROM project_turnstile WHERE project_id = ?", projectId);
        return;
      }
      await run(
        `INSERT INTO project_turnstile (project_id, secret_key_enc, updated_at)
         VALUES (?, ?, ?)
         ON CONFLICT(project_id) DO UPDATE SET
           secret_key_enc = excluded.secret_key_enc,
           updated_at = excluded.updated_at`,
        projectId,
        secretKeyEnc,
        at,
      );
    },

    async hasUsedTurnstileToken(tokenHash: string, sinceSec: number): Promise<boolean> {
      const row = await one<{ ok: number }>(
        "SELECT 1 AS ok FROM turnstile_used_tokens WHERE project_id = ? AND token_hash = ? AND used_at >= ?",
        projectId,
        tokenHash,
        sinceSec,
      );
      return row?.ok === 1;
    },

    async recordUsedTurnstileToken(tokenHash: string, usedAtSec: number): Promise<boolean> {
      const res = await run(
        `INSERT OR IGNORE INTO turnstile_used_tokens (project_id, token_hash, used_at)
         VALUES (?, ?, ?)`,
        projectId,
        tokenHash,
        usedAtSec,
      );
      return (res.meta.changes ?? 0) > 0;
    },

    async cleanupUsedTurnstileTokens(olderThanSec: number): Promise<void> {
      await run(
        "DELETE FROM turnstile_used_tokens WHERE project_id = ? AND used_at < ?",
        projectId,
        olderThanSec,
      );
    },

    // --- Attack mode state & signup rate windows (17.3, S3) ---------------

    getAttackState(): Promise<ProjectAttackStateRow | null> {
      return one<ProjectAttackStateRow>(
        `SELECT project_id, manual_enabled, auto_active, auto_triggered_at, auto_reason,
                baseline_per_window, last_window_count, quiet_windows, updated_at
         FROM project_attack_state
         WHERE project_id = ?`,
        projectId,
      );
    },

    async upsertAttackState(input: {
      manualEnabled: boolean;
      autoActive: boolean;
      autoTriggeredAt: string | null;
      autoReason: string | null;
      baselinePerWindow: number;
      lastWindowCount: number;
      quietWindows: number;
      updatedAt: string;
    }): Promise<void> {
      await run(
        `INSERT INTO project_attack_state
           (project_id, manual_enabled, auto_active, auto_triggered_at, auto_reason,
            baseline_per_window, last_window_count, quiet_windows, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(project_id) DO UPDATE SET
           manual_enabled = excluded.manual_enabled,
           auto_active = excluded.auto_active,
           auto_triggered_at = excluded.auto_triggered_at,
           auto_reason = excluded.auto_reason,
           baseline_per_window = excluded.baseline_per_window,
           last_window_count = excluded.last_window_count,
           quiet_windows = excluded.quiet_windows,
           updated_at = excluded.updated_at`,
        projectId,
        input.manualEnabled ? 1 : 0,
        input.autoActive ? 1 : 0,
        input.autoTriggeredAt,
        input.autoReason,
        input.baselinePerWindow,
        input.lastWindowCount,
        input.quietWindows,
        input.updatedAt,
      );
    },

    async recordSignupRateHit(windowStart: number): Promise<number> {
      await run(
        `INSERT INTO signup_rate_windows (project_id, window_start, count)
         VALUES (?, ?, 1)
         ON CONFLICT(project_id, window_start) DO UPDATE SET count = count + 1`,
        projectId,
        windowStart,
      );
      const row = await one<{ count: number }>(
        "SELECT count FROM signup_rate_windows WHERE project_id = ? AND window_start = ?",
        projectId,
        windowStart,
      );
      return row?.count ?? 1;
    },

    listSignupRateWindows(sinceWindowStart: number): Promise<SignupRateWindowRow[]> {
      return all<SignupRateWindowRow>(
        `SELECT project_id, window_start, count
         FROM signup_rate_windows
         WHERE project_id = ? AND window_start >= ?
         ORDER BY window_start ASC`,
        projectId,
        sinceWindowStart,
      );
    },

    async cleanupSignupRateWindows(olderThanWindowStart: number): Promise<void> {
      await run(
        "DELETE FROM signup_rate_windows WHERE project_id = ? AND window_start < ?",
        projectId,
        olderThanWindowStart,
      );
    },

    // --- Overview ---------------------------------------------------------

    async overviewStats(since: string): Promise<OverviewStats> {
      const counts = await one<NonNullable<OverviewStats["counts"]>>(
        `SELECT
           SUM(CASE WHEN status = 'subscribed' THEN 1 ELSE 0 END) AS subscribed,
           SUM(CASE WHEN status = 'pending' THEN 1 ELSE 0 END) AS pending,
           SUM(CASE WHEN status = 'unsubscribed' THEN 1 ELSE 0 END) AS unsubscribed,
           SUM(CASE WHEN status = 'bounced' THEN 1 ELSE 0 END) AS bounced,
           SUM(CASE WHEN status = 'complained' THEN 1 ELSE 0 END) AS complained,
           SUM(CASE WHEN status = 'subscribed' AND channel = 'beta' THEN 1 ELSE 0 END) AS beta_pref,
           SUM(CASE WHEN status = 'subscribed' AND signup_build_channel = 'beta' THEN 1 ELSE 0 END) AS beta_signup,
           SUM(CASE WHEN status = 'subscribed' AND signup_build_channel = 'website' THEN 1 ELSE 0 END) AS website
         FROM subscribers WHERE project_id = ?`,
        projectId,
      );

      const skipped = await one<{ n: number }>(
        `SELECT COUNT(*) AS n FROM (
           SELECT install_id FROM install_events
           WHERE project_id = ?
             AND event IN ('deferred','never')
             AND install_id NOT IN (SELECT install_id FROM subscriber_installs WHERE project_id = ?)
             AND install_id NOT IN (SELECT install_id FROM install_signups WHERE project_id = ?)
           GROUP BY install_id)`,
        projectId,
        projectId,
        projectId,
      );

      const promptEvents = await one<{ shown: number; skipped: number; subscribed: number }>(
        `SELECT
           SUM(CASE WHEN event = 'prompt_shown' THEN 1 ELSE 0 END) AS shown,
           SUM(CASE WHEN event IN ('deferred','never') THEN 1 ELSE 0 END) AS skipped,
           SUM(CASE WHEN event = 'subscribed' THEN 1 ELSE 0 END) AS subscribed
         FROM install_events WHERE project_id = ?`,
        projectId,
      );

      const currentBeta = await one<{ n: number }>(
        `SELECT COUNT(DISTINCT p.subscriber_id) AS n FROM subscriber_platforms p
         JOIN subscribers s ON s.project_id = p.project_id AND s.id = p.subscriber_id
         WHERE p.project_id = ? AND p.last_build_channel = 'beta' AND s.status = 'subscribed'`,
        projectId,
      );

      const platforms = await all<{ platform: string; n: number }>(
        `SELECT p.platform AS platform, COUNT(*) AS n FROM subscriber_platforms p
         JOIN subscribers s ON s.project_id = p.project_id AND s.id = p.subscriber_id
         WHERE p.project_id = ? AND s.status = 'subscribed'
         GROUP BY p.platform ORDER BY n DESC`,
        projectId,
      );

      const series = await all<{ day: string; n: number }>(
        `SELECT substr(created_at, 1, 10) AS day, COUNT(*) AS n FROM subscribers
         WHERE project_id = ? AND status = 'subscribed' AND substr(created_at, 1, 10) >= ?
         GROUP BY day ORDER BY day`,
        projectId,
        since,
      );

      const byBuild = await all<{ channel: string; n: number }>(
        `SELECT signup_build_channel AS channel, COUNT(*) AS n FROM subscribers
         WHERE project_id = ? AND status = 'subscribed'
         GROUP BY signup_build_channel`,
        projectId,
      );

      const recentCampaigns = await all<CampaignRow>(
        `SELECT ${CAMPAIGN_SELECT} FROM campaigns WHERE project_id = ? ORDER BY created_at DESC LIMIT 5`,
        projectId,
      );

      return {
        counts,
        skippedInstalls: skipped?.n ?? 0,
        promptEvents,
        currentBeta: currentBeta?.n ?? 0,
        platforms,
        series,
        byBuild,
        recentCampaigns,
      };
    },

    // --- Campaigns --------------------------------------------------------

    listCampaigns(limit = 100, categoryId?: string): Promise<CampaignRow[]> {
      if (categoryId) {
        return all<CampaignRow>(
          `SELECT ${CAMPAIGN_SELECT} FROM campaigns WHERE project_id = ? AND category_id = ? ORDER BY created_at DESC LIMIT ?`,
          projectId,
          categoryId,
          limit,
        );
      }
      return all<CampaignRow>(
        `SELECT ${CAMPAIGN_SELECT} FROM campaigns WHERE project_id = ? ORDER BY created_at DESC LIMIT ?`,
        projectId,
        limit,
      );
    },

    getCampaign(id: string): Promise<CampaignRow | null> {
      return one<CampaignRow>(
        `SELECT ${CAMPAIGN_SELECT} FROM campaigns WHERE project_id = ? AND id = ?`,
        projectId,
        id,
      );
    },

    getCampaignByIdempotencyKey(key: string): Promise<CampaignRow | null> {
      return one<CampaignRow>(
        `SELECT ${CAMPAIGN_SELECT} FROM campaigns WHERE project_id = ? AND idempotency_key = ?`,
        projectId,
        key,
      );
    },

    async createCampaign(input: {
      id: string;
      categoryId?: string;
      layoutId?: string | null;
      subject: string;
      preview: string;
      bodyMd: string;
      audience: CampaignRow["audience"];
      platform: string | null;
      scheduledAt?: string | null;
      sourceUrl?: string | null;
      idempotencyKey?: string | null;
      at: string;
    }): Promise<void> {
      await run(
        `INSERT INTO campaigns
           (project_id, id, category_id, layout_id, subject, preview, body_md, audience, platform, scheduled_at, status,
            source_url, idempotency_key, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'draft', ?, ?, ?, ?)`,
        projectId,
        input.id,
        input.categoryId ?? "updates",
        input.layoutId ?? null,
        input.subject,
        input.preview,
        input.bodyMd,
        input.audience,
        input.platform,
        input.scheduledAt ?? null,
        input.sourceUrl ?? null,
        input.idempotencyKey ?? null,
        input.at,
        input.at,
      );
    },

    async updateCampaignFields(
      id: string,
      sets: string[],
      args: unknown[],
      at: string,
    ): Promise<CampaignRow | null> {
      await run(
        `UPDATE campaigns SET ${[...sets, "updated_at = ?"].join(", ")} WHERE project_id = ? AND id = ?`,
        ...args,
        at,
        projectId,
        id,
      );
      return one<CampaignRow>(
        `SELECT ${CAMPAIGN_SELECT} FROM campaigns WHERE project_id = ? AND id = ?`,
        projectId,
        id,
      );
    },

    async deleteCampaign(id: string): Promise<void> {
      await db.batch([
        db.prepare("DELETE FROM campaign_recipients WHERE project_id = ? AND campaign_id = ?").bind(projectId, id),
        db.prepare("DELETE FROM campaigns WHERE project_id = ? AND id = ?").bind(projectId, id),
      ]);
    },

    async cancelCampaign(id: string, at: string): Promise<number> {
      await run(
        "UPDATE campaigns SET status = 'cancelled', scheduled_at = NULL, updated_at = ? WHERE project_id = ? AND id = ?",
        at,
        projectId,
        id,
      );
      const res = await run(
        `UPDATE campaign_recipients SET status = 'skipped'
         WHERE project_id = ? AND campaign_id = ? AND status = 'queued'`,
        projectId,
        id,
      );
      return res.meta.changes ?? 0;
    },

    async estimateAudience(audience: CampaignRow["audience"], platform: string | null): Promise<number> {
      const where = ["s.project_id = ?", "s.status = 'subscribed'"];
      const args: unknown[] = [projectId];
      if (audience === "beta") where.push("s.channel = 'beta'");
      else if (audience === "stable") where.push("s.channel = 'stable'");
      if (platform) {
        where.push(
          "EXISTS (SELECT 1 FROM subscriber_platforms p WHERE p.project_id = s.project_id AND p.subscriber_id = s.id AND p.platform = ?)",
        );
        args.push(platform);
      }
      const row = await one<{ n: number }>(
        `SELECT COUNT(*) AS n FROM subscribers s WHERE ${where.join(" AND ")}`,
        ...args,
      );
      return row?.n ?? 0;
    },

    async queueCampaignRecipients(
      campaignId: string,
      audience: CampaignRow["audience"],
      platform: string | null,
      at: string,
      scheduledAt?: string | null,
    ): Promise<number> {
      const where = ["s.project_id = ?", "s.status = 'subscribed'"];
      const args: unknown[] = [projectId];
      if (audience === "beta") where.push("s.channel = 'beta'");
      if (audience === "stable") where.push("s.channel = 'stable'");
      if (platform) {
        where.push(
          "EXISTS (SELECT 1 FROM subscriber_platforms p WHERE p.project_id = s.project_id AND p.subscriber_id = s.id AND p.platform = ?)",
        );
        args.push(platform);
      }

      const recipients = await all<{ id: string }>(
        `SELECT s.id FROM subscribers s WHERE ${where.join(" AND ")} ORDER BY s.created_at ASC`,
        ...args,
      );

      // Clear previously un-sent recipients if re-queuing a cancelled campaign. Whoever has a message keeps it: that
      // mail may be under way, or may have arrived although the provider did not answer.
      await db.batch([
        db.prepare(
          `DELETE FROM campaign_recipients
           WHERE project_id = ? AND campaign_id = ? AND status IN ('queued', 'skipped') AND message_id IS NULL`,
        ).bind(projectId, campaignId),
        db.prepare(
          "UPDATE campaign_recipients SET status = 'skipped' WHERE project_id = ? AND campaign_id = ? AND status = 'queued'",
        ).bind(projectId, campaignId),
      ]);

      const stmt = db.prepare(
        `INSERT INTO campaign_recipients (project_id, campaign_id, subscriber_id, status)
         VALUES (?, ?, ?, 'queued')
         ON CONFLICT(project_id, campaign_id, subscriber_id) DO UPDATE SET status = 'queued' WHERE status = 'skipped'`,
      );
      for (let i = 0; i < recipients.length; i += 50) {
        const chunk = recipients.slice(i, i + 50);
        await db.batch(chunk.map((r) => stmt.bind(projectId, campaignId, r.id)));
      }

      if (scheduledAt !== undefined) {
        await run(
          `UPDATE campaigns SET status = 'queued', queued_at = ?, scheduled_at = ?, total = ?, sent_count = 0,
             failed_count = 0, sent_at = NULL, updated_at = ?
           WHERE project_id = ? AND id = ?`,
          at,
          scheduledAt,
          recipients.length,
          at,
          projectId,
          campaignId,
        );
      } else {
        await run(
          `UPDATE campaigns SET status = 'queued', queued_at = ?, total = ?, sent_count = 0,
             failed_count = 0, sent_at = NULL, updated_at = ?
           WHERE project_id = ? AND id = ?`,
          at,
          recipients.length,
          at,
          projectId,
          campaignId,
        );
      }
      return recipients.length;
    },

    getPendingRecipients(
      campaignId: string,
      limit: number,
    ): Promise<{ subscriber_id: string; email: string; message_id: string | null }[]> {
      return all<{ subscriber_id: string; email: string; message_id: string | null }>(
        `SELECT r.subscriber_id, s.email, r.message_id
         FROM campaign_recipients r
         JOIN subscribers s ON s.project_id = r.project_id AND s.id = r.subscriber_id
         WHERE r.project_id = ? AND r.campaign_id = ? AND r.status = 'queued'
         ORDER BY r.rowid LIMIT ?`,
        projectId,
        campaignId,
        limit,
      );
    },

    async markRecipientsSkipped(campaignId: string, subscriberIds: string[]): Promise<void> {
      if (!subscriberIds.length) return;
      const stmt = db.prepare(
        `UPDATE campaign_recipients SET status = 'skipped'
         WHERE project_id = ? AND campaign_id = ? AND subscriber_id = ?`,
      );
      for (let i = 0; i < subscriberIds.length; i += 50) {
        await db.batch(subscriberIds.slice(i, i + 50).map((id) => stmt.bind(projectId, campaignId, id)));
      }
    },

    async setCampaignStatus(
      campaignId: string,
      status: CampaignRow["status"],
      at: string,
      counts?: { sent: number; failed: number },
    ): Promise<void> {
      if (counts) {
        await run(
          `UPDATE campaigns SET sent_count = ?, failed_count = ?, status = ?,
             sent_at = CASE WHEN ? = 'sent' THEN ? ELSE sent_at END, updated_at = ?
           WHERE project_id = ? AND id = ?`,
          counts.sent,
          counts.failed,
          status,
          status,
          at,
          at,
          projectId,
          campaignId,
        );
      } else {
        await run(
          `UPDATE campaigns SET status = ?,
             sent_at = CASE WHEN ? = 'sent' THEN ? ELSE sent_at END, updated_at = ?
           WHERE project_id = ? AND id = ?`,
          status,
          status,
          at,
          at,
          projectId,
          campaignId,
        );
      }
    },

    async recordRecipientSendOutcome(input: {
      campaignId: string;
      categoryId: string;
      subscriberId: string;
      existingMessageId: string | null;
      providerId?: string;
      error?: string;
      connectionId: string;
      senderId: string;
      at: string;
    }): Promise<void> {
      const msgId = input.existingMessageId ?? uuid();
      const existing = input.existingMessageId
        ? await one<{ attempts: number }>(
            "SELECT attempts FROM messages WHERE id = ? AND project_id = ?",
            msgId,
            projectId,
          )
        : null;
      const attempts = (existing?.attempts ?? 0) + 1;
      const ok = Boolean(input.providerId);
      const msgStatus = ok ? "sent" : "failed";
      const recStatus = ok ? "sent" : attempts >= 5 ? "failed" : "queued";

      if (existing) {
        await run(
          `UPDATE messages SET remote_id = COALESCE(?, remote_id), status = ?, error = ?, attempts = ?, updated_at = ?
           WHERE id = ? AND project_id = ?`,
          input.providerId ?? null,
          msgStatus,
          ok ? null : (input.error ?? "send failed"),
          attempts,
          input.at,
          msgId,
          projectId,
        );
      } else {
        await run(
          `INSERT INTO messages
             (id, project_id, category_id, campaign_id, subscriber_id, sender_id, connection_id,
              idempotency_key, remote_id, status, error, attempts, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          msgId,
          projectId,
          input.categoryId,
          input.campaignId,
          input.subscriberId,
          input.senderId,
          input.connectionId,
          `bydel:local:${projectId}:${input.categoryId}:${msgId}`,
          input.providerId ?? null,
          msgStatus,
          ok ? null : (input.error ?? "send failed"),
          attempts,
          input.at,
          input.at,
        );
      }

      await run(
        `UPDATE campaign_recipients SET status = ?, message_id = ?
         WHERE project_id = ? AND campaign_id = ? AND subscriber_id = ? AND status = 'queued'`,
        recStatus,
        msgId,
        projectId,
        input.campaignId,
        input.subscriberId,
      );
    },

    async getCampaignRecipientCounts(
      campaignId: string,
    ): Promise<{ sent: number; failed: number; skipped: number; left: number }> {
      const counts = await one<{ sent: number; failed: number; skipped: number; left: number }>(
        `SELECT
           SUM(CASE WHEN status IN ('handed','sent') THEN 1 ELSE 0 END) AS sent,
           SUM(CASE WHEN status = 'failed' THEN 1 ELSE 0 END) AS failed,
           SUM(CASE WHEN status = 'skipped' THEN 1 ELSE 0 END) AS skipped,
           SUM(CASE WHEN status = 'queued' THEN 1 ELSE 0 END) AS left
         FROM campaign_recipients WHERE project_id = ? AND campaign_id = ?`,
        projectId,
        campaignId,
      );
      return {
        sent: counts?.sent ?? 0,
        failed: counts?.failed ?? 0,
        skipped: counts?.skipped ?? 0,
        left: counts?.left ?? 0,
      };
    },

    getCampaignBreakdown(campaignId: string): Promise<{ status: string; n: number }[]> {
      return all<{ status: string; n: number }>(
        `SELECT status, COUNT(*) AS n FROM campaign_recipients
         WHERE project_id = ? AND campaign_id = ? GROUP BY status`,
        projectId,
        campaignId,
      );
    },

    getCampaignWaiting(campaignId: string): Promise<CampaignWaitingRow[]> {
      return all<CampaignWaitingRow>(
        `SELECT CASE WHEN m.id IS NULL THEN 'not_tried' WHEN m.status = 'sending' THEN 'sending'
             WHEN instr(m.error, ':') > 0 THEN substr(m.error, 1, instr(m.error, ':') - 1)
             ELSE COALESCE(m.error, 'unknown') END AS code,
           COUNT(*) AS n, MIN(m.created_at) AS since, MAX(m.updated_at) AS last_try
         FROM campaign_recipients r LEFT JOIN messages m ON m.id = r.message_id
         WHERE r.project_id = ? AND r.campaign_id = ? AND r.status = 'queued' GROUP BY 1`,
        projectId,
        campaignId,
      );
    },

    // --- Outbox -----------------------------------------------------------

    async insertOutbox(entries: OutboxInsert[]): Promise<void> {
      if (!entries.length) return;
      const stmt = db.prepare(
        `INSERT INTO mail_outbox
           (id, project_id, category_id, to_address, from_address, reply_to, subject, headers, html, text, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      await db.batch(
        entries.map((e) =>
          stmt.bind(
            e.id,
            projectId,
            e.categoryId,
            e.to,
            e.from,
            e.replyTo ?? null,
            e.subject,
            JSON.stringify(e.headers ?? {}),
            e.html,
            e.text,
            e.createdAt,
          ),
        ),
      );
    },

    listOutbox(limit = 50): Promise<
      { id: string; to_address: string; subject: string; purpose: string; created_at: string }[]
    > {
      return all<{ id: string; to_address: string; subject: string; purpose: string; created_at: string }>(
        `SELECT id, to_address, subject, category_id AS purpose, created_at
         FROM mail_outbox WHERE project_id = ? ORDER BY created_at DESC LIMIT ?`,
        projectId,
        limit,
      );
    },

    getOutboxItem(id: string): Promise<OutboxRow | null> {
      return one<OutboxRow>(
        "SELECT * FROM mail_outbox WHERE project_id = ? AND id = ?",
        projectId,
        id,
      );
    },

    async clearOutbox(): Promise<void> {
      await run("DELETE FROM mail_outbox WHERE project_id = ?", projectId);
    },

    // --- Senders, layouts, categories, templates --------------------------

    listSenders(): Promise<SenderRow[]> {
      return all<SenderRow>("SELECT * FROM senders WHERE project_id = ? ORDER BY id ASC", projectId);
    },

    getSender(id: string): Promise<SenderRow | null> {
      return one<SenderRow>("SELECT * FROM senders WHERE project_id = ? AND id = ?", projectId, id);
    },

    getCategory(id: string): Promise<CategoryRow | null> {
      return one<CategoryRow>("SELECT * FROM categories WHERE project_id = ? AND id = ?", projectId, id);
    },

    async isTopicOptedOut(subscriberId: string, categoryId: string): Promise<boolean> {
      const row = await one<{ hit: number }>(
        "SELECT 1 AS hit FROM subscriber_topics WHERE project_id = ? AND subscriber_id = ? AND category_id = ?",
        projectId,
        subscriberId,
        categoryId,
      );
      return row?.hit === 1;
    },

    async countTopicOptOuts(categoryId: string): Promise<number> {
      const row = await one<{ n: number }>(
        "SELECT COUNT(*) AS n FROM subscriber_topics WHERE project_id = ? AND category_id = ?",
        projectId,
        categoryId,
      );
      return row?.n ?? 0;
    },

    async hasSentCampaignsForCategory(categoryId: string): Promise<boolean> {
      const row = await one<{ hit: number }>(
        `SELECT 1 AS hit FROM campaigns
         WHERE project_id = ? AND category_id = ? AND (status IN ('queued','sending','sent') OR sent_count > 0)
         LIMIT 1`,
        projectId,
        categoryId,
      );
      return row?.hit === 1;
    },

    async getCategoryComplaintStats(
      categoryId: string,
      sinceIso?: string | null,
    ): Promise<{ sent: number; complained: number }> {
      const sql = sinceIso
        ? `SELECT
             SUM(CASE WHEN status IN ('handed','sent','delivered','bounced','complained','outbox') THEN 1 ELSE 0 END) AS sent,
             SUM(CASE WHEN status = 'complained' THEN 1 ELSE 0 END) AS complained
           FROM messages
           WHERE project_id = ? AND category_id = ? AND created_at >= ?`
        : `SELECT
             SUM(CASE WHEN status IN ('handed','sent','delivered','bounced','complained','outbox') THEN 1 ELSE 0 END) AS sent,
             SUM(CASE WHEN status = 'complained' THEN 1 ELSE 0 END) AS complained
           FROM messages
           WHERE project_id = ? AND category_id = ?`;
      const row = sinceIso
        ? await one<{ sent: number | null; complained: number | null }>(sql, projectId, categoryId, sinceIso)
        : await one<{ sent: number | null; complained: number | null }>(sql, projectId, categoryId);
      return {
        sent: row?.sent ?? 0,
        complained: row?.complained ?? 0,
      };
    },

    async createSender(input: {
      id: string;
      label: string;
      fromName: string;
      fromAddress: string;
      replyTo?: string | null;
      connectionId?: string | null;
      route?: string | null;
      checkStatus?: "unchecked" | "ok" | "rejected";
      checkDetail?: string | null;
      checkedAt?: string | null;
    }): Promise<void> {
      await run(
        `INSERT INTO senders
           (project_id, id, label, from_name, from_address, reply_to, connection_id, route, check_status, check_detail, checked_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        projectId,
        input.id,
        input.label,
        input.fromName,
        input.fromAddress,
        input.replyTo ?? null,
        input.connectionId ?? null,
        input.route ?? null,
        input.checkStatus ?? "ok",
        input.checkDetail ?? null,
        input.checkedAt ?? null,
      );
    },

    async updateSender(
      id: string,
      patch: {
        label?: string;
        fromName?: string;
        fromAddress?: string;
        replyTo?: string | null;
        connectionId?: string | null;
        route?: string | null;
        resetCheck?: boolean;
      },
    ): Promise<SenderRow | null> {
      const sets: string[] = [];
      const args: unknown[] = [];
      if (patch.label !== undefined) {
        sets.push("label = ?");
        args.push(patch.label);
      }
      if (patch.fromName !== undefined) {
        sets.push("from_name = ?");
        args.push(patch.fromName);
      }
      if (patch.fromAddress !== undefined) {
        sets.push("from_address = ?");
        args.push(patch.fromAddress);
      }
      if (patch.replyTo !== undefined) {
        sets.push("reply_to = ?");
        args.push(patch.replyTo);
      }
      if (patch.connectionId !== undefined) {
        sets.push("connection_id = ?");
        args.push(patch.connectionId);
      }
      if (patch.route !== undefined) {
        sets.push("route = ?");
        args.push(patch.route);
      }
      if (patch.resetCheck) {
        sets.push("check_status = 'unchecked'", "check_detail = NULL", "checked_at = NULL");
      }
      if (!sets.length) return one<SenderRow>("SELECT * FROM senders WHERE project_id = ? AND id = ?", projectId, id);
      args.push(projectId, id);
      await run(`UPDATE senders SET ${sets.join(", ")} WHERE project_id = ? AND id = ?`, ...args);
      return one<SenderRow>("SELECT * FROM senders WHERE project_id = ? AND id = ?", projectId, id);
    },

    async recordSenderCheck(
      id: string,
      status: "unchecked" | "ok" | "rejected",
      detail: string | null,
      checkedAt: string,
    ): Promise<SenderRow | null> {
      await run(
        `UPDATE senders SET check_status = ?, check_detail = ?, checked_at = ?
         WHERE project_id = ? AND id = ?`,
        status,
        detail,
        checkedAt,
        projectId,
        id,
      );
      return one<SenderRow>("SELECT * FROM senders WHERE project_id = ? AND id = ?", projectId, id);
    },

    async deleteSender(id: string): Promise<boolean> {
      const res = await run("DELETE FROM senders WHERE project_id = ? AND id = ?", projectId, id);
      return (res.meta.changes ?? 0) > 0;
    },

    listLayouts(): Promise<LayoutRow[]> {
      return all<LayoutRow>("SELECT * FROM layouts WHERE project_id = ? ORDER BY id ASC", projectId);
    },

    getLayout(id: string): Promise<LayoutRow | null> {
      return one<LayoutRow>("SELECT * FROM layouts WHERE project_id = ? AND id = ?", projectId, id);
    },

    async createLayout(input: { id: string; name: string; html: string; text: string; at?: string }): Promise<void> {
      await run(
        `INSERT INTO layouts (project_id, id, name, html, text, updated_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
        projectId,
        input.id,
        input.name,
        input.html,
        input.text,
        input.at ?? now(),
      );
    },

    async updateLayout(
      id: string,
      patch: { name?: string; html?: string; text?: string; at?: string },
    ): Promise<LayoutRow | null> {
      const sets: string[] = [];
      const args: unknown[] = [];
      if (patch.name !== undefined) {
        sets.push("name = ?");
        args.push(patch.name);
      }
      if (patch.html !== undefined) {
        sets.push("html = ?");
        args.push(patch.html);
      }
      if (patch.text !== undefined) {
        sets.push("text = ?");
        args.push(patch.text);
      }
      if (!sets.length) return one<LayoutRow>("SELECT * FROM layouts WHERE project_id = ? AND id = ?", projectId, id);
      sets.push("updated_at = ?");
      args.push(patch.at ?? now(), projectId, id);
      await run(`UPDATE layouts SET ${sets.join(", ")} WHERE project_id = ? AND id = ?`, ...args);
      return one<LayoutRow>("SELECT * FROM layouts WHERE project_id = ? AND id = ?", projectId, id);
    },

    async deleteLayout(id: string): Promise<boolean> {
      const res = await run("DELETE FROM layouts WHERE project_id = ? AND id = ?", projectId, id);
      return (res.meta.changes ?? 0) > 0;
    },

    listCategories(): Promise<CategoryRow[]> {
      return all<CategoryRow>("SELECT * FROM categories WHERE project_id = ? ORDER BY builtin DESC, id ASC", projectId);
    },

    async createCategory(input: {
      id: string;
      type: CategoryRow["type"];
      label: string;
      description?: string;
      enabled?: boolean;
      senderId?: string | null;
      replyTo?: string | null;
      layoutId?: string | null;
      defaultAudience?: string | null;
      dailyShare?: number | null;
      priority?: CategoryRow["priority"];
      builtin?: boolean;
    }): Promise<void> {
      await run(
        `INSERT INTO categories
           (project_id, id, type, label, description, enabled, sender_id, reply_to, layout_id,
            default_audience, daily_share, priority, builtin)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        projectId,
        input.id,
        input.type,
        input.label,
        input.description ?? "",
        input.enabled === false ? 0 : 1,
        input.senderId ?? null,
        input.replyTo ?? null,
        input.layoutId ?? null,
        input.defaultAudience ?? null,
        input.dailyShare ?? null,
        input.priority ?? "normal",
        input.builtin ? 1 : 0,
      );
    },

    async updateCategory(
      id: string,
      patch: {
        type?: CategoryRow["type"];
        label?: string;
        description?: string;
        enabled?: boolean;
        senderId?: string | null;
        replyTo?: string | null;
        layoutId?: string | null;
        defaultAudience?: string | null;
        dailyShare?: number | null;
        priority?: CategoryRow["priority"];
      },
    ): Promise<CategoryRow | null> {
      const sets: string[] = [];
      const args: unknown[] = [];
      if (patch.type !== undefined) {
        sets.push("type = ?");
        args.push(patch.type);
      }
      if (patch.label !== undefined) {
        sets.push("label = ?");
        args.push(patch.label);
      }
      if (patch.description !== undefined) {
        sets.push("description = ?");
        args.push(patch.description);
      }
      if (patch.enabled !== undefined) {
        sets.push("enabled = ?");
        args.push(patch.enabled ? 1 : 0);
      }
      if (patch.senderId !== undefined) {
        sets.push("sender_id = ?");
        args.push(patch.senderId);
      }
      if (patch.replyTo !== undefined) {
        sets.push("reply_to = ?");
        args.push(patch.replyTo);
      }
      if (patch.layoutId !== undefined) {
        sets.push("layout_id = ?");
        args.push(patch.layoutId);
      }
      if (patch.defaultAudience !== undefined) {
        sets.push("default_audience = ?");
        args.push(patch.defaultAudience);
      }
      if (patch.dailyShare !== undefined) {
        sets.push("daily_share = ?");
        args.push(patch.dailyShare);
      }
      if (patch.priority !== undefined) {
        sets.push("priority = ?");
        args.push(patch.priority);
      }
      if (!sets.length) {
        return one<CategoryRow>("SELECT * FROM categories WHERE project_id = ? AND id = ?", projectId, id);
      }
      args.push(projectId, id);
      await run(`UPDATE categories SET ${sets.join(", ")} WHERE project_id = ? AND id = ?`, ...args);
      return one<CategoryRow>("SELECT * FROM categories WHERE project_id = ? AND id = ?", projectId, id);
    },

    async deleteCategory(id: string): Promise<boolean> {
      const res = await run("DELETE FROM categories WHERE project_id = ? AND id = ?", projectId, id);
      return (res.meta.changes ?? 0) > 0;
    },

    listTemplates(): Promise<TemplateRow[]> {
      return all<TemplateRow>("SELECT * FROM templates WHERE project_id = ? ORDER BY category_id ASC", projectId);
    },

    getTemplate(categoryId: string): Promise<TemplateRow | null> {
      return one<TemplateRow>(
        "SELECT * FROM templates WHERE project_id = ? AND category_id = ?",
        projectId,
        categoryId,
      );
    },

    async upsertTemplate(input: {
      categoryId: string;
      subject: string;
      preheader?: string;
      bodyMd: string;
      at?: string;
    }): Promise<TemplateRow> {
      const at = input.at ?? now();
      await run(
        `INSERT INTO templates (project_id, category_id, subject, preheader, body_md, updated_at)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(project_id, category_id) DO UPDATE SET
           subject = excluded.subject,
           preheader = excluded.preheader,
           body_md = excluded.body_md,
           updated_at = excluded.updated_at`,
        projectId,
        input.categoryId,
        input.subject,
        input.preheader ?? "",
        input.bodyMd,
        at,
      );
      return (await one<TemplateRow>(
        "SELECT * FROM templates WHERE project_id = ? AND category_id = ?",
        projectId,
        input.categoryId,
      ))!;
    },

    async deleteTemplate(categoryId: string): Promise<boolean> {
      const res = await run(
        "DELETE FROM templates WHERE project_id = ? AND category_id = ?",
        projectId,
        categoryId,
      );
      return (res.meta.changes ?? 0) > 0;
    },

    // --- Project Send API Keys (design/12-send-api.md, H15) ---------------

    listApiKeys(): Promise<ProjectApiKeyRow[]> {
      return all<ProjectApiKeyRow>(
        `SELECT project_id, id, label, key_prefix, key_hash, categories, permissions, created_at, last_used_at, revoked_at
         FROM project_api_keys
         WHERE project_id = ?
         ORDER BY created_at DESC, id ASC`,
        projectId,
      );
    },

    getApiKey(id: string): Promise<ProjectApiKeyRow | null> {
      return one<ProjectApiKeyRow>(
        `SELECT project_id, id, label, key_prefix, key_hash, categories, permissions, created_at, last_used_at, revoked_at
         FROM project_api_keys
         WHERE project_id = ? AND id = ?`,
        projectId,
        id,
      );
    },

    findApiKeyByHash(keyHash: string): Promise<ProjectApiKeyRow | null> {
      return one<ProjectApiKeyRow>(
        `SELECT project_id, id, label, key_prefix, key_hash, categories, permissions, created_at, last_used_at, revoked_at
         FROM project_api_keys
         WHERE project_id = ? AND key_hash = ?`,
        projectId,
        keyHash,
      );
    },

    async createApiKey(input: {
      id: string;
      label: string;
      keyPrefix: string;
      keyHash: string;
      categories: string[];
      permissions?: string[];
      at?: string;
    }): Promise<void> {
      await run(
        `INSERT INTO project_api_keys
           (project_id, id, label, key_prefix, key_hash, categories, permissions, created_at, last_used_at, revoked_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL)`,
        projectId,
        input.id,
        input.label,
        input.keyPrefix,
        input.keyHash,
        JSON.stringify(input.categories),
        JSON.stringify(input.permissions ?? ["send"]),
        input.at ?? now(),
      );
    },

    async updateApiKey(
      id: string,
      patch: { label?: string; categories?: string[]; permissions?: string[] },
    ): Promise<ProjectApiKeyRow | null> {
      const sets: string[] = [];
      const args: unknown[] = [];
      if (patch.label !== undefined) {
        sets.push("label = ?");
        args.push(patch.label);
      }
      if (patch.categories !== undefined) {
        sets.push("categories = ?");
        args.push(JSON.stringify(patch.categories));
      }
      if (patch.permissions !== undefined) {
        sets.push("permissions = ?");
        args.push(JSON.stringify(patch.permissions));
      }
      if (!sets.length) {
        return one<ProjectApiKeyRow>(
          `SELECT project_id, id, label, key_prefix, key_hash, categories, permissions, created_at, last_used_at, revoked_at
           FROM project_api_keys
           WHERE project_id = ? AND id = ?`,
          projectId,
          id,
        );
      }
      args.push(projectId, id);
      await run(`UPDATE project_api_keys SET ${sets.join(", ")} WHERE project_id = ? AND id = ?`, ...args);
      return one<ProjectApiKeyRow>(
        `SELECT project_id, id, label, key_prefix, key_hash, categories, permissions, created_at, last_used_at, revoked_at
         FROM project_api_keys
         WHERE project_id = ? AND id = ?`,
        projectId,
        id,
      );
    },

    async touchApiKeyLastUsed(id: string, at = now()): Promise<void> {
      await run(
        "UPDATE project_api_keys SET last_used_at = ? WHERE project_id = ? AND id = ?",
        at,
        projectId,
        id,
      );
    },

    async revokeApiKey(id: string, at = now()): Promise<ProjectApiKeyRow | null> {
      await run(
        "UPDATE project_api_keys SET revoked_at = COALESCE(revoked_at, ?) WHERE project_id = ? AND id = ?",
        at,
        projectId,
        id,
      );
      return one<ProjectApiKeyRow>(
        `SELECT project_id, id, label, key_prefix, key_hash, categories, permissions, created_at, last_used_at, revoked_at
         FROM project_api_keys
         WHERE project_id = ? AND id = ?`,
        projectId,
        id,
      );
    },

    async deleteApiKey(id: string): Promise<boolean> {
      const res = await run(
        "DELETE FROM project_api_keys WHERE project_id = ? AND id = ?",
        projectId,
        id,
      );
      return (res.meta.changes ?? 0) > 0;
    },

    // --- Re-confirm campaigns (design/11-email-config.md 11.5, S6) --------

    async countSingleOptInSubscribers(): Promise<number> {
      const row = await one<{ n: number }>(
        `SELECT COUNT(*) AS n FROM subscribers
         WHERE project_id = ? AND status = 'subscribed' AND consent_method = 'single_opt_in'`,
        projectId,
      );
      return row?.n ?? 0;
    },

    listSingleOptInSubscribers(limit = 5000): Promise<SubscriberRow[]> {
      return all<SubscriberRow>(
        `SELECT * FROM subscribers
         WHERE project_id = ? AND status = 'subscribed' AND consent_method = 'single_opt_in'
         ORDER BY created_at ASC
         LIMIT ?`,
        projectId,
        limit,
      );
    },

    listReconfirmCampaigns(limit = 50): Promise<ReconfirmCampaignRow[]> {
      return all<ReconfirmCampaignRow>(
        `SELECT * FROM reconfirm_campaigns
         WHERE project_id = ?
         ORDER BY created_at DESC
         LIMIT ?`,
        projectId,
        limit,
      );
    },

    getReconfirmCampaign(id: string): Promise<ReconfirmCampaignRow | null> {
      return one<ReconfirmCampaignRow>(
        "SELECT * FROM reconfirm_campaigns WHERE project_id = ? AND id = ?",
        projectId,
        id,
      );
    },

    async listReconfirmRecipients(
      campaignId: string,
      limit = 100,
      offset = 0,
    ): Promise<{ total: number; rows: ReconfirmRecipientRow[] }> {
      const total = await one<{ n: number }>(
        "SELECT COUNT(*) AS n FROM reconfirm_recipients WHERE project_id = ? AND campaign_id = ?",
        projectId,
        campaignId,
      );
      const rows = await all<ReconfirmRecipientRow>(
        `SELECT * FROM reconfirm_recipients
         WHERE project_id = ? AND campaign_id = ?
         ORDER BY email ASC
         LIMIT ? OFFSET ?`,
        projectId,
        campaignId,
        limit,
        offset,
      );
      return { total: total?.n ?? 0, rows };
    },

    getReconfirmRecipient(campaignId: string, subscriberId: string): Promise<ReconfirmRecipientRow | null> {
      return one<ReconfirmRecipientRow>(
        "SELECT * FROM reconfirm_recipients WHERE project_id = ? AND campaign_id = ? AND subscriber_id = ?",
        projectId,
        campaignId,
        subscriberId,
      );
    },

    async createReconfirmCampaign(input: {
      id: string;
      subject: string;
      bodyMd: string;
      deadlineDays: number;
      deadlineAt: string;
      autoUnsubscribe: boolean;
      status: ReconfirmCampaignStatus;
      total: number;
      at: string;
    }): Promise<void> {
      await run(
        `INSERT INTO reconfirm_campaigns
           (project_id, id, subject, body_md, deadline_days, deadline_at, auto_unsubscribe,
            status, total, sent_count, confirmed_count, unsubscribed_count, created_at, updated_at, completed_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 0, 0, ?, ?, NULL)`,
        projectId,
        input.id,
        input.subject,
        input.bodyMd,
        input.deadlineDays,
        input.deadlineAt,
        input.autoUnsubscribe ? 1 : 0,
        input.status,
        input.total,
        input.at,
        input.at,
      );
    },

    async addReconfirmRecipients(
      campaignId: string,
      recipients: { subscriberId: string; email: string; tokenHash: string }[],
    ): Promise<void> {
      if (!recipients.length) return;
      const stmt = db.prepare(
        `INSERT OR IGNORE INTO reconfirm_recipients
           (project_id, campaign_id, subscriber_id, email, token_hash, status)
         VALUES (?, ?, ?, ?, ?, 'pending')`,
      );
      const batch: D1PreparedStatement[] = [];
      for (const r of recipients) {
        batch.push(stmt.bind(projectId, campaignId, r.subscriberId, r.email, r.tokenHash));
        if (batch.length >= 100) {
          await db.batch(batch.splice(0, batch.length));
        }
      }
      if (batch.length) await db.batch(batch);
    },

    async markReconfirmRecipientSent(campaignId: string, subscriberId: string, at: string): Promise<void> {
      await run(
        `UPDATE reconfirm_recipients
         SET status = 'sent', sent_at = ?
         WHERE project_id = ? AND campaign_id = ? AND subscriber_id = ? AND status = 'pending'`,
        at,
        projectId,
        campaignId,
        subscriberId,
      );
    },

    async markReconfirmRecipientFailed(campaignId: string, subscriberId: string): Promise<void> {
      await run(
        `UPDATE reconfirm_recipients
         SET status = 'failed'
         WHERE project_id = ? AND campaign_id = ? AND subscriber_id = ? AND status = 'pending'`,
        projectId,
        campaignId,
        subscriberId,
      );
    },

    async updateReconfirmCampaignState(
      campaignId: string,
      patch: { status?: ReconfirmCampaignStatus; sentCount?: number; completedAt?: string | null; at: string },
    ): Promise<void> {
      const sets: string[] = [];
      const args: unknown[] = [];
      if (patch.status !== undefined) {
        sets.push("status = ?");
        args.push(patch.status);
      }
      if (patch.sentCount !== undefined) {
        sets.push("sent_count = ?");
        args.push(patch.sentCount);
      }
      if (patch.completedAt !== undefined) {
        sets.push("completed_at = ?");
        args.push(patch.completedAt);
      }
      sets.push("updated_at = ?");
      args.push(patch.at, projectId, campaignId);
      await run(`UPDATE reconfirm_campaigns SET ${sets.join(", ")} WHERE project_id = ? AND id = ?`, ...args);
    },

    /**
     * Record a subscriber's one-click re-confirmation ("Yes, keep me subscribed").
     * Upgrades their consent_method from single_opt_in to double_opt_in with the new consent_at timestamp.
     */
    async confirmReconfirmRecipient(
      campaignId: string,
      subscriberId: string,
      at: string,
    ): Promise<"confirmed" | "already" | "not_found" | "blocked"> {
      const rec = await one<ReconfirmRecipientRow>(
        "SELECT * FROM reconfirm_recipients WHERE project_id = ? AND campaign_id = ? AND subscriber_id = ?",
        projectId,
        campaignId,
        subscriberId,
      );
      if (!rec) return "not_found";
      if (rec.status === "confirmed") return "already";

      // A re-confirm link is bound to the state it was issued for: a still-subscribed single-opt-in
      // person and an open recipient row (security audit 4, F5). A stale link must never undo a
      // later unsubscribe, promote a pending (restarted) row, or touch a bounced/complained one.
      if (rec.status !== "pending" && rec.status !== "sent") return "blocked";
      const sub = await one<{ status: string; consent_method: string; unsubscribed_at: string | null }>(
        "SELECT status, consent_method, unsubscribed_at FROM subscribers WHERE project_id = ? AND id = ?",
        projectId,
        subscriberId,
      );
      if (!sub) return "not_found";
      if (sub.status !== "subscribed") return "blocked";
      // Already double opt-in by another path (for example unsubscribe, then a confirmed restart):
      // nothing for this link to change.
      if (sub.consent_method !== "single_opt_in") return "already";
      const issuedAt = rec.sent_at;
      // Unsubscribed after the link went out, even if an admin has since set the row back.
      if (issuedAt && sub.unsubscribed_at !== null && sub.unsubscribed_at > issuedAt) return "blocked";

      const updates = await db.batch([
        db
          .prepare(
            `UPDATE reconfirm_recipients
             SET status = 'confirmed', confirmed_at = ?
             WHERE project_id = ? AND campaign_id = ? AND subscriber_id = ? AND status IN ('pending', 'sent')
               AND EXISTS (
                 SELECT 1 FROM subscribers
                 WHERE project_id = ? AND id = ? AND status = 'subscribed' AND consent_method = 'single_opt_in'
               )`,
          )
          .bind(at, projectId, campaignId, subscriberId, projectId, subscriberId),
        db
          .prepare(
            `UPDATE subscribers
             SET status = 'subscribed', consent_method = 'double_opt_in',
                 consent_at = ?, confirmed_at = ?, unsubscribed_at = NULL, updated_at = ?
             WHERE project_id = ? AND id = ? AND status = 'subscribed' AND consent_method = 'single_opt_in'`,
          )
          .bind(at, at, at, projectId, subscriberId),
      ]);
      if ((updates[1]?.meta.changes ?? 0) === 0) return "blocked";

      await db
        .prepare(
          `UPDATE reconfirm_campaigns
           SET confirmed_count = (
             SELECT COUNT(*) FROM reconfirm_recipients
             WHERE project_id = ? AND campaign_id = ? AND status = 'confirmed'
           ), updated_at = ?
           WHERE project_id = ? AND id = ?`,
        )
        .bind(projectId, campaignId, at, projectId, campaignId)
        .run();
      return "confirmed";
    },

    /**
     * Finalize a re-confirm campaign: move all non-confirmed recipients who are still
     * single_opt_in subscribers to `unsubscribed`, and mark the campaign `completed`.
     */
    async finalizeReconfirmCampaign(
      campaignId: string,
      at: string,
    ): Promise<{ unsubscribed: number; confirmed: number }> {
      const nonConfirmed = await all<{ subscriber_id: string }>(
        `SELECT subscriber_id FROM reconfirm_recipients
         WHERE project_id = ? AND campaign_id = ? AND status IN ('pending', 'sent')`,
        projectId,
        campaignId,
      );

      let unsubscribed = 0;
      const updateSub = db.prepare(
        `UPDATE subscribers
         SET status = 'unsubscribed', unsubscribed_at = ?, updated_at = ?
         WHERE project_id = ? AND id = ? AND status = 'subscribed' AND consent_method = 'single_opt_in'`,
      );
      const updateRec = db.prepare(
        `UPDATE reconfirm_recipients
         SET status = 'unsubscribed', unsubscribed_at = ?
         WHERE project_id = ? AND campaign_id = ? AND subscriber_id = ? AND status IN ('pending', 'sent')`,
      );

      for (const row of nonConfirmed) {
        const res = await updateSub.bind(at, at, projectId, row.subscriber_id).run();
        await updateRec.bind(at, projectId, campaignId, row.subscriber_id).run();
        if ((res.meta.changes ?? 0) > 0) unsubscribed += 1;
      }

      const counts = await one<{ confirmed: number; unsub: number }>(
        `SELECT
           SUM(CASE WHEN status = 'confirmed' THEN 1 ELSE 0 END) AS confirmed,
           SUM(CASE WHEN status = 'unsubscribed' THEN 1 ELSE 0 END) AS unsub
         FROM reconfirm_recipients
         WHERE project_id = ? AND campaign_id = ?`,
        projectId,
        campaignId,
      );

      await run(
        `UPDATE reconfirm_campaigns
         SET status = 'completed',
             confirmed_count = ?,
             unsubscribed_count = ?,
             completed_at = ?,
             updated_at = ?
         WHERE project_id = ? AND id = ?`,
        counts?.confirmed ?? 0,
        unsubscribed,
        at,
        at,
        projectId,
        campaignId,
      );

      return { unsubscribed, confirmed: counts?.confirmed ?? 0 };
    },

    async cancelReconfirmCampaign(campaignId: string, at: string): Promise<boolean> {
      const res = await run(
        `UPDATE reconfirm_campaigns
         SET status = 'cancelled', updated_at = ?
         WHERE project_id = ? AND id = ? AND status IN ('draft', 'sending', 'sent')`,
        at,
        projectId,
        campaignId,
      );
      return (res.meta.changes ?? 0) > 0;
    },

    // --- Per-person export & deletion (design/13-admin.md) ----------------
    // Every query below carries `project_id = ?`: one project's copy of a person, never another's.

    async exportPerson(email: string): Promise<ProjectPersonExport> {
      const normalized = email.trim().toLowerCase();
      const sub = await one<SubscriberRow>(
        "SELECT * FROM subscribers WHERE project_id = ? AND email = ?",
        projectId,
        normalized,
      );
      const subscriberId = sub?.id ?? null;

      // Messages may exist for an address that never subscribed (transactional sends).
      const messageArgs: unknown[] = [projectId, normalized];
      let messageWhere = "project_id = ? AND (lower(to_address) = ?";
      if (subscriberId) {
        messageWhere += " OR subscriber_id = ?";
        messageArgs.push(subscriberId);
      }
      messageWhere += ")";
      const messages = await all<MessageRow>(
        `SELECT * FROM messages WHERE ${messageWhere} ORDER BY created_at ASC, id ASC`,
        ...messageArgs,
      );

      const messageIds = messages.map((m) => m.id);
      const deliveryEvents: DeliveryEventRow[] = [];
      for (const chunk of chunkForIn(messageIds, 0)) {
        deliveryEvents.push(
          ...(await all<DeliveryEventRow>(
            `SELECT * FROM delivery_events WHERE message_id IN (${sqlPlaceholders(chunk.length)}) ORDER BY id ASC`,
            ...chunk,
          )),
        );
      }

      const platforms = subscriberId
        ? await all<PersonPlatformRow>(
            `SELECT platform, last_version, last_build_channel, last_seen_at
             FROM subscriber_platforms WHERE project_id = ? AND subscriber_id = ?
             ORDER BY platform ASC`,
            projectId,
            subscriberId,
          )
        : [];

      const installs = subscriberId
        ? await all<PersonInstallRow>(
            `SELECT install_id, MIN(at) AS linked_at FROM (
               SELECT install_id, linked_at AS at FROM subscriber_installs WHERE project_id = ? AND subscriber_id = ?
               UNION ALL
               SELECT install_id, created_at FROM install_signups WHERE project_id = ? AND subscriber_id = ?)
             GROUP BY install_id
             ORDER BY linked_at ASC, install_id ASC`,
            projectId,
            subscriberId,
            projectId,
            subscriberId,
          )
        : [];

      const installEvents: PersonInstallEventRow[] = [];
      const installIds = installs.map((r) => r.install_id);
      for (const chunk of chunkForIn(installIds, 1)) {
        installEvents.push(
          ...(await all<PersonInstallEventRow>(
            `SELECT install_id, event, platform, version, build_channel, created_at
             FROM install_events WHERE project_id = ? AND install_id IN (${sqlPlaceholders(chunk.length)})
             ORDER BY created_at ASC, install_id ASC, event ASC`,
            projectId,
            ...chunk,
          )),
        );
      }

      const topics = subscriberId
        ? await all<PersonTopicRow>(
            `SELECT t.category_id, c.label, t.opted_out_at
             FROM subscriber_topics t
             LEFT JOIN categories c ON c.project_id = t.project_id AND c.id = t.category_id
             WHERE t.project_id = ? AND t.subscriber_id = ?
             ORDER BY t.category_id ASC`,
            projectId,
            subscriberId,
          )
        : [];

      const enrollments = subscriberId
        ? await all<PersonSequenceEnrollmentRow>(
            `SELECT e.*, q.name AS sequence_name
             FROM sequence_enrollments e
             LEFT JOIN sequences q ON q.project_id = e.project_id AND q.id = e.sequence_id
             WHERE e.project_id = ? AND e.subscriber_id = ?
             ORDER BY e.started_at ASC, e.sequence_id ASC`,
            projectId,
            subscriberId,
          )
        : [];

      const pacing = subscriberId
        ? await all<PersonPacingRow>(
            `SELECT day, sent_count FROM sequence_pacing
             WHERE project_id = ? AND subscriber_id = ?
             ORDER BY day ASC`,
            projectId,
            subscriberId,
          )
        : [];

      const reconfirmArgs: unknown[] = [projectId, normalized];
      let reconfirmWhere = "project_id = ? AND (lower(email) = ?";
      if (subscriberId) {
        reconfirmWhere += " OR subscriber_id = ?";
        reconfirmArgs.push(subscriberId);
      }
      reconfirmWhere += ")";
      const reconfirmRecipients = await all<PersonReconfirmRecipientRow>(
        `SELECT project_id, campaign_id, subscriber_id, email, status, sent_at, confirmed_at, unsubscribed_at
         FROM reconfirm_recipients WHERE ${reconfirmWhere}
         ORDER BY campaign_id ASC, subscriber_id ASC`,
        ...reconfirmArgs,
      );

      const outbox = await all<OutboxRow>(
        `SELECT * FROM mail_outbox WHERE project_id = ? AND lower(to_address) = ?
         ORDER BY created_at ASC, id ASC`,
        projectId,
        normalized,
      );

      const suppressions = await all<SuppressionRow>(
        `SELECT email, reason, project_id, created_at FROM suppressions
         WHERE project_id = ? AND email = ?
         ORDER BY created_at ASC`,
        projectId,
        normalized,
      );

      let subscriber: PersonSubscriberRow | null = null;
      let consent: PersonConsent | null = null;
      if (sub) {
        const { confirm_hash: _confirmHash, confirm_signup_id: _confirmSignup, ...rest } = sub;
        subscriber = rest;
        consent = {
          method: sub.consent_method,
          source: sub.consent_source,
          at: sub.consent_at,
          text_version: sub.consent_text_version,
          confirmed_at: sub.confirmed_at,
          unsubscribed_at: sub.unsubscribed_at,
        };
      }

      const hasData =
        sub !== null ||
        messages.length > 0 ||
        deliveryEvents.length > 0 ||
        platforms.length > 0 ||
        installs.length > 0 ||
        installEvents.length > 0 ||
        topics.length > 0 ||
        enrollments.length > 0 ||
        pacing.length > 0 ||
        reconfirmRecipients.length > 0 ||
        outbox.length > 0 ||
        suppressions.length > 0;

      return {
        project_id: projectId,
        subscriber,
        consent,
        platforms,
        installs,
        install_events: installEvents,
        topics,
        messages,
        delivery_events: deliveryEvents,
        sequence_enrollments: enrollments,
        sequence_pacing: pacing,
        reconfirm_recipients: reconfirmRecipients,
        outbox,
        suppressions,
        has_data: hasData,
      };
    },

    /** Erase one project's copy of a person. Returns rows deleted per table. */
    async erasePerson(email: string): Promise<PersonDeleteCounts> {
      const normalized = email.trim().toLowerCase();
      const subscribers = await all<{ id: string }>(
        "SELECT id FROM subscribers WHERE project_id = ? AND email = ?",
        projectId,
        normalized,
      );
      const subscriberIds = subscribers.map((r) => r.id);

      const messageIdSet = new Set<string>();
      const messagesByAddr = await all<{ id: string }>(
        "SELECT id FROM messages WHERE project_id = ? AND lower(to_address) = ?",
        projectId,
        normalized,
      );
      for (const row of messagesByAddr) messageIdSet.add(row.id);
      for (const chunk of chunkForIn(subscriberIds, 1)) {
        const messagesBySub = await all<{ id: string }>(
          `SELECT id FROM messages WHERE project_id = ? AND subscriber_id IN (${sqlPlaceholders(chunk.length)})`,
          projectId,
          ...chunk,
        );
        for (const row of messagesBySub) messageIdSet.add(row.id);
      }
      const messageIds = [...messageIdSet];

      const installIdSet = new Set<string>();
      for (const chunk of chunkForIn(subscriberIds, 1)) {
        const installs = await all<{ install_id: string }>(
          `SELECT install_id FROM subscriber_installs WHERE project_id = ? AND subscriber_id IN (${sqlPlaceholders(chunk.length)})`,
          projectId,
          ...chunk,
        );
        for (const row of installs) installIdSet.add(row.install_id);
        for (const id of await installsSignedUpAs(chunk)) installIdSet.add(id);
      }
      const installIds = [...installIdSet];

      const stmts: { label: string; stmt: D1PreparedStatement }[] = [];
      const pushChunked = (
        label: string,
        sqlPrefix: string,
        sqlSuffix: string,
        values: string[],
        prefixArgs: unknown[] = [],
      ) => {
        for (const chunk of chunkForIn(values, prefixArgs.length)) {
          stmts.push({
            label,
            stmt: db
              .prepare(`${sqlPrefix} IN (${sqlPlaceholders(chunk.length)})${sqlSuffix}`)
              .bind(...prefixArgs, ...chunk),
          });
        }
      };

      // Delivery events first: they point at messages that are deleted below.
      pushChunked("delivery_events", "DELETE FROM delivery_events WHERE message_id", "", messageIds);
      pushChunked("messages", "DELETE FROM messages WHERE id", "", messageIds);
      stmts.push({
        label: "mail_outbox",
        stmt: db
          .prepare("DELETE FROM mail_outbox WHERE project_id = ? AND lower(to_address) = ?")
          .bind(projectId, normalized),
      });
      stmts.push({
        label: "reconfirm_recipients",
        stmt: db
          .prepare("DELETE FROM reconfirm_recipients WHERE project_id = ? AND lower(email) = ?")
          .bind(projectId, normalized),
      });
      if (subscriberIds.length) {
        pushChunked(
          "reconfirm_recipients",
          "DELETE FROM reconfirm_recipients WHERE project_id = ? AND subscriber_id",
          "",
          subscriberIds,
          [projectId],
        );
      }
      pushChunked(
        "install_events",
        "DELETE FROM install_events WHERE project_id = ? AND install_id",
        "",
        installIds,
        [projectId],
      );
      if (subscriberIds.length) {
        pushChunked(
          "sequence_enrollments",
          "DELETE FROM sequence_enrollments WHERE project_id = ? AND subscriber_id",
          "",
          subscriberIds,
          [projectId],
        );
        pushChunked(
          "sequence_pacing",
          "DELETE FROM sequence_pacing WHERE project_id = ? AND subscriber_id",
          "",
          subscriberIds,
          [projectId],
        );
        pushChunked(
          "campaign_recipients",
          "DELETE FROM campaign_recipients WHERE project_id = ? AND subscriber_id",
          "",
          subscriberIds,
          [projectId],
        );
        pushChunked(
          "subscriber_platforms",
          "DELETE FROM subscriber_platforms WHERE project_id = ? AND subscriber_id",
          "",
          subscriberIds,
          [projectId],
        );
        pushChunked(
          "subscriber_installs",
          "DELETE FROM subscriber_installs WHERE project_id = ? AND subscriber_id",
          "",
          subscriberIds,
          [projectId],
        );
        pushChunked("install_signups", FORGET_UNPROVEN_SIGNUPS, "", subscriberIds, [projectId]);
        pushChunked(
          "install_signups",
          "DELETE FROM install_signups WHERE project_id = ? AND subscriber_id",
          "",
          subscriberIds,
          [projectId],
        );
        pushChunked(
          "subscriber_topics",
          "DELETE FROM subscriber_topics WHERE project_id = ? AND subscriber_id",
          "",
          subscriberIds,
          [projectId],
        );
      }
      stmts.push({
        label: "subscribers",
        stmt: db.prepare("DELETE FROM subscribers WHERE project_id = ? AND email = ?").bind(projectId, normalized),
      });
      stmts.push({
        label: "suppressions",
        stmt: db.prepare("DELETE FROM suppressions WHERE project_id = ? AND email = ?").bind(projectId, normalized),
      });

      const counts: PersonDeleteCounts = {};
      for (let i = 0; i < stmts.length; i += 40) {
        const chunk = stmts.slice(i, i + 40);
        const results = await db.batch(chunk.map((c) => c.stmt));
        chunk.forEach((c, idx) => {
          counts[c.label] = (counts[c.label] ?? 0) + (results[idx]?.meta.changes ?? 0);
        });
      }
      return counts;
    },
  };
}

export type ProjectScope = ReturnType<typeof scope>;
