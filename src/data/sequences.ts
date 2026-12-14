/**
 * Scoped data layer for sequences (design/19-sequences.md, isolation rule 5.2).
 * All D1 queries for sequences, steps, enrollments, stats, and per-person pacing live here.
 */
import type { Env } from "../env";
import { now } from "../env";
import type {
  SequenceEndReason,
  SequenceEnrollmentRow,
  SequenceEnrollmentStatus,
  SequenceRow,
  SequenceStatus,
  SequenceStepRow,
  SequenceStepStatsRow,
  SequenceTrigger,
} from "./types";

export interface SequenceStepInput {
  position: number;
  delayMinutes: number;
  categoryId: string;
  subject: string;
  preheader: string;
  bodyMd: string;
  conditions: string | null;
}

export interface SequenceEnrollmentView extends SequenceEnrollmentRow {
  email: string;
  name: string | null;
  subscriber_status: string;
  channel: string;
}

export interface SequenceSummaryRow extends SequenceRow {
  step_count: number;
  active_enrollments: number;
  paused_enrollments: number;
  finished_enrollments: number;
  exited_enrollments: number;
}

export interface DueSequenceEnrollmentRow {
  project_id: string;
  sequence_id: string;
  subscriber_id: string;
  run_number: number;
  current_step: number;
  last_sent_step: number | null;
  next_due_at: string;
  started_at: string;
  sequence_status: SequenceStatus;
  subscriber_email: string;
  subscriber_name: string | null;
  subscriber_status: string;
  subscriber_channel: string;
  is_suppressed: number;
}

export interface ManualEnrollmentFilter {
  channel?: string;
  platform?: string;
  consent_method?: string;
  status?: string;
}

export function sequenceScope(env: Env, projectId: string) {
  const one = async <T>(sql: string, ...args: unknown[]): Promise<T | null> =>
    env.DB.prepare(sql).bind(...args).first<T>();

  const all = async <T>(sql: string, ...args: unknown[]): Promise<T[]> => {
    const { results } = await env.DB.prepare(sql).bind(...args).all<T>();
    return (results ?? []) as T[];
  };

  const run = async (sql: string, ...args: unknown[]) => env.DB.prepare(sql).bind(...args).run();

  return {
    projectId,

    async listSequences(): Promise<SequenceSummaryRow[]> {
      return all<SequenceSummaryRow>(
        `SELECT s.*,
                (SELECT COUNT(*) FROM sequence_steps st
                 WHERE st.project_id = s.project_id AND st.sequence_id = s.id) AS step_count,
                (SELECT COUNT(*) FROM sequence_enrollments e
                 WHERE e.project_id = s.project_id AND e.sequence_id = s.id AND e.status = 'active') AS active_enrollments,
                (SELECT COUNT(*) FROM sequence_enrollments e
                 WHERE e.project_id = s.project_id AND e.sequence_id = s.id AND e.status = 'paused') AS paused_enrollments,
                (SELECT COUNT(*) FROM sequence_enrollments e
                 WHERE e.project_id = s.project_id AND e.sequence_id = s.id AND e.status = 'finished') AS finished_enrollments,
                (SELECT COUNT(*) FROM sequence_enrollments e
                 WHERE e.project_id = s.project_id AND e.sequence_id = s.id AND e.status = 'exited') AS exited_enrollments
         FROM sequences s
         WHERE s.project_id = ?
         ORDER BY s.created_at DESC, s.id ASC`,
        projectId,
      );
    },

    async getSequence(id: string): Promise<SequenceRow | null> {
      return one<SequenceRow>("SELECT * FROM sequences WHERE project_id = ? AND id = ?", projectId, id);
    },

    async listActiveSequencesByTrigger(trigger: SequenceTrigger): Promise<SequenceRow[]> {
      return all<SequenceRow>(
        `SELECT * FROM sequences
         WHERE project_id = ? AND status = 'active' AND trigger = ?
         ORDER BY created_at ASC, id ASC`,
        projectId,
        trigger,
      );
    },

    async createSequence(input: {
      id: string;
      name: string;
      trigger: SequenceTrigger;
      triggerFilter: string | null;
      exitChannels: string | null;
      allowReentry: boolean;
      status: SequenceStatus;
      at?: string;
    }): Promise<void> {
      const at = input.at ?? now();
      await run(
        `INSERT INTO sequences
           (project_id, id, name, trigger, trigger_filter, exit_channels, allow_reentry, status, paused_at, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?)`,
        projectId,
        input.id,
        input.name,
        input.trigger,
        input.triggerFilter,
        input.exitChannels,
        input.allowReentry ? 1 : 0,
        input.status,
        at,
        at,
      );
    },

    async updateSequence(
      id: string,
      patch: {
        name?: string;
        trigger?: SequenceTrigger;
        triggerFilter?: string | null;
        exitChannels?: string | null;
        allowReentry?: boolean;
        status?: SequenceStatus;
        pausedAt?: string | null;
        at?: string;
      },
    ): Promise<boolean> {
      const sets: string[] = [];
      const args: unknown[] = [];
      if (patch.name !== undefined) {
        sets.push("name = ?");
        args.push(patch.name);
      }
      if (patch.trigger !== undefined) {
        sets.push("trigger = ?");
        args.push(patch.trigger);
      }
      if (patch.triggerFilter !== undefined) {
        sets.push("trigger_filter = ?");
        args.push(patch.triggerFilter);
      }
      if (patch.exitChannels !== undefined) {
        sets.push("exit_channels = ?");
        args.push(patch.exitChannels);
      }
      if (patch.allowReentry !== undefined) {
        sets.push("allow_reentry = ?");
        args.push(patch.allowReentry ? 1 : 0);
      }
      if (patch.status !== undefined) {
        sets.push("status = ?");
        args.push(patch.status);
      }
      if (patch.pausedAt !== undefined) {
        sets.push("paused_at = ?");
        args.push(patch.pausedAt);
      }
      if (!sets.length) return false;
      sets.push("updated_at = ?");
      args.push(patch.at ?? now(), projectId, id);
      const res = await run(
        `UPDATE sequences SET ${sets.join(", ")} WHERE project_id = ? AND id = ?`,
        ...args,
      );
      return (res.meta?.changes ?? 0) > 0;
    },

    async replaceSequenceSteps(sequenceId: string, steps: SequenceStepInput[]): Promise<void> {
      const stmts: D1PreparedStatement[] = [
        env.DB.prepare("DELETE FROM sequence_steps WHERE project_id = ? AND sequence_id = ?").bind(
          projectId,
          sequenceId,
        ),
      ];
      for (const s of steps) {
        stmts.push(
          env.DB.prepare(
            `INSERT INTO sequence_steps
               (project_id, sequence_id, position, delay_minutes, category_id, subject, preheader, body_md, conditions)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          ).bind(
            projectId,
            sequenceId,
            s.position,
            s.delayMinutes,
            s.categoryId,
            s.subject,
            s.preheader,
            s.bodyMd,
            s.conditions,
          ),
        );
      }
      await env.DB.batch(stmts);
    },

    async listSequenceSteps(sequenceId: string): Promise<SequenceStepRow[]> {
      return all<SequenceStepRow>(
        `SELECT * FROM sequence_steps
         WHERE project_id = ? AND sequence_id = ?
         ORDER BY position ASC`,
        projectId,
        sequenceId,
      );
    },

    async getFirstStep(sequenceId: string): Promise<SequenceStepRow | null> {
      return one<SequenceStepRow>(
        `SELECT * FROM sequence_steps
         WHERE project_id = ? AND sequence_id = ?
         ORDER BY position ASC LIMIT 1`,
        projectId,
        sequenceId,
      );
    },

    async getNextStepAfter(sequenceId: string, currentPosition: number): Promise<SequenceStepRow | null> {
      return one<SequenceStepRow>(
        `SELECT * FROM sequence_steps
         WHERE project_id = ? AND sequence_id = ? AND position > ?
         ORDER BY position ASC LIMIT 1`,
        projectId,
        sequenceId,
        currentPosition,
      );
    },

    async listSequenceStepStats(sequenceId: string): Promise<SequenceStepStatsRow[]> {
      return all<SequenceStepStatsRow>(
        `SELECT
           s.project_id,
           s.sequence_id,
           s.position,
           COALESCE(st.sent_count, 0) AS sent_count,
           COALESCE(st.skipped_count, 0) AS skipped_count,
           COALESCE(st.unsubscribed_count, 0) AS unsubscribed_count,
           COALESCE((
             SELECT COUNT(*) FROM sequence_enrollments e
             WHERE e.project_id = s.project_id AND e.sequence_id = s.sequence_id
               AND (e.current_step + 1 >= s.position OR e.status = 'finished')
           ), 0) AS enrolled,
           COALESCE((
             SELECT COUNT(*) FROM sequence_enrollments e
             WHERE e.project_id = s.project_id AND e.sequence_id = s.sequence_id
               AND e.status IN ('active', 'paused') AND e.current_step + 1 = s.position
           ), 0) AS active,
           COALESCE((
             SELECT COUNT(*) FROM sequence_enrollments e
             WHERE e.project_id = s.project_id AND e.sequence_id = s.sequence_id
               AND (e.current_step >= s.position OR e.status = 'finished')
           ), 0) AS completed,
           COALESCE((
             SELECT COUNT(*) FROM sequence_enrollments e
             WHERE e.project_id = s.project_id AND e.sequence_id = s.sequence_id
               AND e.status = 'exited' AND e.current_step + 1 = s.position
           ), 0) AS exited
         FROM sequence_steps s
         LEFT JOIN sequence_step_stats st
           ON st.project_id = s.project_id
          AND st.sequence_id = s.sequence_id
          AND st.position = s.position
         WHERE s.project_id = ? AND s.sequence_id = ?
         ORDER BY s.position ASC`,
        projectId,
        sequenceId,
      );
    },

    async incrementStepStat(
      sequenceId: string,
      position: number,
      field: "sent_count" | "skipped_count" | "unsubscribed_count",
    ): Promise<void> {
      const sent = field === "sent_count" ? 1 : 0;
      const skipped = field === "skipped_count" ? 1 : 0;
      const unsub = field === "unsubscribed_count" ? 1 : 0;
      await run(
        `INSERT INTO sequence_step_stats (project_id, sequence_id, position, sent_count, skipped_count, unsubscribed_count)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(project_id, sequence_id, position) DO UPDATE SET
           sent_count = sent_count + excluded.sent_count,
           skipped_count = skipped_count + excluded.skipped_count,
           unsubscribed_count = unsubscribed_count + excluded.unsubscribed_count`,
        projectId,
        sequenceId,
        position,
        sent,
        skipped,
        unsub,
      );
    },

    async getEnrollment(sequenceId: string, subscriberId: string): Promise<SequenceEnrollmentRow | null> {
      return one<SequenceEnrollmentRow>(
        `SELECT * FROM sequence_enrollments
         WHERE project_id = ? AND sequence_id = ? AND subscriber_id = ?`,
        projectId,
        sequenceId,
        subscriberId,
      );
    },

    async listEnrollments(
      sequenceId: string,
      opts: { status?: SequenceEnrollmentStatus; query?: string; limit?: number; offset?: number } = {},
    ): Promise<{ rows: SequenceEnrollmentView[]; total: number }> {
      const where = ["e.project_id = ?", "e.sequence_id = ?"];
      const args: unknown[] = [projectId, sequenceId];
      if (opts.status) {
        where.push("e.status = ?");
        args.push(opts.status);
      }
      if (opts.query && opts.query.trim()) {
        const needle = `%${opts.query.trim().toLowerCase()}%`;
        where.push("(LOWER(s.email) LIKE ? OR LOWER(COALESCE(s.name, '')) LIKE ?)");
        args.push(needle, needle);
      }
      const clause = where.join(" AND ");
      const limit = Math.min(Math.max(opts.limit ?? 50, 1), 200);
      const offset = Math.max(opts.offset ?? 0, 0);

      const totalRow = await one<{ n: number }>(
        `SELECT COUNT(*) AS n
         FROM sequence_enrollments e
         JOIN subscribers s ON s.project_id = e.project_id AND s.id = e.subscriber_id
         WHERE ${clause}`,
        ...args,
      );
      const rows = await all<SequenceEnrollmentView>(
        `SELECT e.*, s.email, s.name, s.status AS subscriber_status, s.channel
         FROM sequence_enrollments e
         JOIN subscribers s ON s.project_id = e.project_id AND s.id = e.subscriber_id
         WHERE ${clause}
         ORDER BY e.started_at DESC, e.subscriber_id ASC
         LIMIT ? OFFSET ?`,
        ...args,
        limit,
        offset,
      );
      return { rows, total: totalRow?.n ?? 0 };
    },

    async upsertEnrollment(input: {
      sequenceId: string;
      subscriberId: string;
      runNumber: number;
      nextDueAt: string;
      startedAt: string;
    }): Promise<void> {
      await run(
        `INSERT INTO sequence_enrollments
           (project_id, sequence_id, subscriber_id, run_number, current_step, last_sent_step, next_due_at, status, started_at, ended_at, end_reason)
         VALUES (?, ?, ?, ?, 0, NULL, ?, 'active', ?, NULL, NULL)
         ON CONFLICT(project_id, sequence_id, subscriber_id) DO UPDATE SET
           run_number = excluded.run_number,
           current_step = 0,
           last_sent_step = NULL,
           next_due_at = excluded.next_due_at,
           status = 'active',
           started_at = excluded.started_at,
           ended_at = NULL,
           end_reason = NULL`,
        projectId,
        input.sequenceId,
        input.subscriberId,
        input.runNumber,
        input.nextDueAt,
        input.startedAt,
      );
    },

    async updateEnrollmentProgress(
      sequenceId: string,
      subscriberId: string,
      patch: {
        currentStep?: number;
        lastSentStep?: number | null;
        nextDueAt?: string | null;
        status?: SequenceEnrollmentStatus;
        endedAt?: string | null;
        endReason?: SequenceEndReason | null;
      },
    ): Promise<void> {
      const sets: string[] = [];
      const args: unknown[] = [];
      if (patch.currentStep !== undefined) {
        sets.push("current_step = ?");
        args.push(patch.currentStep);
      }
      if (patch.lastSentStep !== undefined) {
        sets.push("last_sent_step = ?");
        args.push(patch.lastSentStep);
      }
      if (patch.nextDueAt !== undefined) {
        sets.push("next_due_at = ?");
        args.push(patch.nextDueAt);
      }
      if (patch.status !== undefined) {
        sets.push("status = ?");
        args.push(patch.status);
      }
      if (patch.endedAt !== undefined) {
        sets.push("ended_at = ?");
        args.push(patch.endedAt);
      }
      if (patch.endReason !== undefined) {
        sets.push("end_reason = ?");
        args.push(patch.endReason);
      }
      if (!sets.length) return;
      args.push(projectId, sequenceId, subscriberId);
      await run(
        `UPDATE sequence_enrollments SET ${sets.join(", ")}
         WHERE project_id = ? AND sequence_id = ? AND subscriber_id = ?`,
        ...args,
      );
    },

    async exitEnrollment(
      sequenceId: string,
      subscriberId: string,
      reason: SequenceEndReason,
      at = now(),
    ): Promise<boolean> {
      const res = await run(
        `UPDATE sequence_enrollments
         SET status = 'exited', next_due_at = NULL, ended_at = ?, end_reason = ?
         WHERE project_id = ? AND sequence_id = ? AND subscriber_id = ? AND status IN ('active', 'paused')`,
        at,
        reason,
        projectId,
        sequenceId,
        subscriberId,
      );
      return (res.meta?.changes ?? 0) > 0;
    },

    async exitAllEnrollmentsForSubscriber(
      subscriberId: string,
      reason: SequenceEndReason,
      at = now(),
    ): Promise<number> {
      const active = await all<{ sequence_id: string; last_sent_step: number | null }>(
        `SELECT sequence_id, last_sent_step FROM sequence_enrollments
         WHERE project_id = ? AND subscriber_id = ? AND status IN ('active', 'paused')`,
        projectId,
        subscriberId,
      );
      if (!active.length) return 0;

      const stmts: D1PreparedStatement[] = [
        env.DB.prepare(
          `UPDATE sequence_enrollments
           SET status = 'exited', next_due_at = NULL, ended_at = ?, end_reason = ?
           WHERE project_id = ? AND subscriber_id = ? AND status IN ('active', 'paused')`,
        ).bind(at, reason, projectId, subscriberId),
      ];

      if (reason === "unsubscribed") {
        for (const row of active) {
          if (row.last_sent_step !== null) {
            stmts.push(
              env.DB.prepare(
                `INSERT INTO sequence_step_stats (project_id, sequence_id, position, sent_count, skipped_count, unsubscribed_count)
                 VALUES (?, ?, ?, 0, 0, 1)
                 ON CONFLICT(project_id, sequence_id, position) DO UPDATE SET
                   unsubscribed_count = unsubscribed_count + 1`,
              ).bind(projectId, row.sequence_id, row.last_sent_step),
            );
          }
        }
      }

      await env.DB.batch(stmts);
      return active.length;
    },

    async listActiveEnrollmentsWithExitChannels(
      subscriberId: string,
    ): Promise<{ sequence_id: string; exit_channels: string | null }[]> {
      return all<{ sequence_id: string; exit_channels: string | null }>(
        `SELECT e.sequence_id, s.exit_channels
         FROM sequence_enrollments e
         JOIN sequences s ON s.project_id = e.project_id AND s.id = e.sequence_id
         WHERE e.project_id = ? AND e.subscriber_id = ? AND e.status IN ('active', 'paused')
           AND s.exit_channels IS NOT NULL`,
        projectId,
        subscriberId,
      );
    },

    async pauseSequenceEnrollments(sequenceId: string): Promise<number> {
      const res = await run(
        `UPDATE sequence_enrollments
         SET status = 'paused'
         WHERE project_id = ? AND sequence_id = ? AND status = 'active'`,
        projectId,
        sequenceId,
      );
      return res.meta?.changes ?? 0;
    },

    async resumeSequenceEnrollments(sequenceId: string, pauseDeltaMs: number): Promise<number> {
      const paused = await all<{ subscriber_id: string; next_due_at: string | null }>(
        `SELECT subscriber_id, next_due_at FROM sequence_enrollments
         WHERE project_id = ? AND sequence_id = ? AND status = 'paused'`,
        projectId,
        sequenceId,
      );
      if (!paused.length) return 0;

      const delta = Math.max(0, pauseDeltaMs);
      const stmts: D1PreparedStatement[] = [];
      for (const row of paused) {
        let shifted: string | null = row.next_due_at;
        if (row.next_due_at) {
          const parsed = Date.parse(row.next_due_at);
          if (Number.isFinite(parsed)) {
            shifted = new Date(parsed + delta).toISOString();
          }
        }
        stmts.push(
          env.DB.prepare(
            `UPDATE sequence_enrollments
             SET status = 'active', next_due_at = ?
             WHERE project_id = ? AND sequence_id = ? AND subscriber_id = ? AND status = 'paused'`,
          ).bind(shifted, projectId, sequenceId, row.subscriber_id),
        );
      }
      // Execute in chunks of 50 to keep D1 batch sizes bounded
      for (let i = 0; i < stmts.length; i += 50) {
        await env.DB.batch(stmts.slice(i, i + 50));
      }
      return paused.length;
    },

    async stopAllSequenceEnrollments(
      sequenceId: string,
      reason: SequenceEndReason,
      at = now(),
    ): Promise<number> {
      const res = await run(
        `UPDATE sequence_enrollments
         SET status = 'exited', next_due_at = NULL, ended_at = ?, end_reason = ?
         WHERE project_id = ? AND sequence_id = ? AND status IN ('active', 'paused')`,
        at,
        reason,
        projectId,
        sequenceId,
      );
      return res.meta?.changes ?? 0;
    },

    async getSubscriberDailySequenceSends(subscriberId: string, day: string): Promise<number> {
      const row = await one<{ sent_count: number }>(
        `SELECT sent_count FROM sequence_pacing
         WHERE project_id = ? AND subscriber_id = ? AND day = ?`,
        projectId,
        subscriberId,
        day,
      );
      return row?.sent_count ?? 0;
    },

    async incrementSubscriberDailySequenceSends(subscriberId: string, day: string): Promise<void> {
      await run(
        `INSERT INTO sequence_pacing (project_id, subscriber_id, day, sent_count)
         VALUES (?, ?, ?, 1)
         ON CONFLICT(project_id, subscriber_id, day) DO UPDATE SET
           sent_count = sent_count + 1`,
        projectId,
        subscriberId,
        day,
      );
    },

    async findMatchingSubscribersForManualEnroll(
      filter: ManualEnrollmentFilter,
      limit = 500,
    ): Promise<string[]> {
      const where = ["s.project_id = ?", "s.status = 'subscribed'"];
      const args: unknown[] = [projectId];
      if (filter.channel) {
        where.push("s.channel = ?");
        args.push(filter.channel);
      }
      if (filter.consent_method) {
        where.push("s.consent_method = ?");
        args.push(filter.consent_method);
      }
      if (filter.platform) {
        where.push(
          "EXISTS (SELECT 1 FROM subscriber_platforms p WHERE p.project_id = s.project_id AND p.subscriber_id = s.id AND p.platform = ?)",
        );
        args.push(filter.platform);
      }
      const bounded = Math.min(Math.max(limit, 1), 1000);
      args.push(bounded);
      const rows = await all<{ id: string }>(
        `SELECT s.id FROM subscribers s
         WHERE ${where.join(" AND ")}
           AND NOT EXISTS (SELECT 1 FROM suppressions sup WHERE sup.email = s.email)
         ORDER BY s.created_at ASC
         LIMIT ?`,
        ...args,
      );
      return rows.map((r) => r.id);
    },
  };
}

export type SequenceScope = ReturnType<typeof sequenceScope>;

/**
 * Cross-project cron query (rule 5.10): fetch bounded due enrollments ordered by next_due_at.
 * Uses the `sequence_enrollments_due(status, next_due_at)` index and joins subscriber + suppression state
 * in one query (zero N+1).
 */
export async function listDueSequenceEnrollments(
  env: Env,
  nowIso: string,
  limit = 50,
): Promise<DueSequenceEnrollmentRow[]> {
  const bounded = Math.min(Math.max(limit, 1), 200);
  const { results } = await env.DB.prepare(
    `SELECT e.project_id,
            e.sequence_id,
            e.subscriber_id,
            e.run_number,
            e.current_step,
            e.last_sent_step,
            e.next_due_at,
            e.started_at,
            seq.status AS sequence_status,
            sub.email AS subscriber_email,
            sub.name AS subscriber_name,
            sub.status AS subscriber_status,
            sub.channel AS subscriber_channel,
            CASE WHEN sup.email IS NOT NULL THEN 1 ELSE 0 END AS is_suppressed
     FROM sequence_enrollments e
     JOIN sequences seq ON seq.project_id = e.project_id AND seq.id = e.sequence_id
     JOIN subscribers sub ON sub.project_id = e.project_id AND sub.id = e.subscriber_id
     LEFT JOIN suppressions sup ON sup.email = sub.email
     WHERE e.status = 'active'
       AND e.next_due_at IS NOT NULL
       AND e.next_due_at <= ?
       AND seq.status IN ('active', 'archived')
     ORDER BY e.next_due_at ASC
     LIMIT ?`,
  )
    .bind(nowIso, bounded)
    .all<DueSequenceEnrollmentRow>();
  return (results ?? []) as DueSequenceEnrollmentRow[];
}

/**
 * Cross-project exit when an email is suppressed globally or for a specific project (design 19.2).
 */
export async function exitSequenceEnrollmentsByEmail(
  env: Env,
  email: string,
  projectId: string | null,
  at = now(),
): Promise<number> {
  const normalized = email.trim().toLowerCase();
  if (!normalized) return 0;
  if (projectId) {
    const res = await env.DB.prepare(
      `UPDATE sequence_enrollments
       SET status = 'exited', next_due_at = NULL, ended_at = ?, end_reason = 'suppressed'
       WHERE project_id = ?
         AND status IN ('active', 'paused')
         AND subscriber_id IN (
           SELECT id FROM subscribers WHERE project_id = ? AND email = ?
         )`,
    )
      .bind(at, projectId, projectId, normalized)
      .run();
    return res.meta?.changes ?? 0;
  }
  const res = await env.DB.prepare(
    `UPDATE sequence_enrollments
     SET status = 'exited', next_due_at = NULL, ended_at = ?, end_reason = 'suppressed'
     WHERE status IN ('active', 'paused')
       AND EXISTS (
         SELECT 1 FROM subscribers s
         WHERE s.project_id = sequence_enrollments.project_id
           AND s.id = sequence_enrollments.subscriber_id
           AND s.email = ?
       )`,
  )
    .bind(at, normalized)
    .run();
  return res.meta?.changes ?? 0;
}
