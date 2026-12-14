/**
 * Per-person export and deletion across every project (design/13-admin.md).
 *
 * Isolation rule 5.2 exception, rule 5.10: this is the one clearly named instance-level helper
 * for an operator request that spans projects. The callers are admin-only endpoints; the
 * per-project reads and deletes still go through `scope(env, projectId)`, so no query here
 * returns or removes another project's rows unless that project is the one being read or erased.
 *
 * Deletion leaves no address behind: only a keyed hash (`hashPersonEmail`) stays in
 * `suppression_hashes`, and `isSuppressed()` matches it so the address is never mailed again.
 */
import type { Env } from "../env";
import { now } from "../env";
import {
  getHashedSuppression,
  hashPersonEmail,
  listProjects,
  recordConfigHistory,
  type HashedSuppressionRow,
} from "./global";
import { scope } from "./scope";
import type {
  PersonDeleteCounts,
  ProjectPersonExport,
  ProjectStatus,
  SuppressionReason,
  SuppressionRow,
} from "./types";

export interface PersonExportProject extends ProjectPersonExport {
  project_name: string;
  project_status: ProjectStatus;
}

export interface PersonExportDocument {
  email: string;
  exported_at: string;
  projects: PersonExportProject[];
  global: {
    /** Suppressions that no live project owns (`project_id IS NULL`, or a project since removed). */
    suppressions: SuppressionRow[];
    /** The hash-only record left by an earlier deletion, if any. */
    hashed_suppression: HashedSuppressionRow | null;
  };
  totals: PersonDeleteCounts;
}

export interface PersonProjectErasure {
  project_id: string;
  project_name: string;
  counts: PersonDeleteCounts;
}

export interface PersonEraseResult {
  email: string;
  /** True when the address was stored anywhere, or an earlier deletion left its hash. */
  found: boolean;
  projects: PersonProjectErasure[];
  totals: PersonDeleteCounts;
  suppression: HashedSuppressionRow | null;
  history: { entity: "person_erasure"; entity_id: string; changed_at: string };
  note: string;
}

const REASON_PRIORITY: SuppressionReason[] = ["complaint", "bounce", "failed", "manual"];

function strongestReason(reasons: SuppressionReason[]): SuppressionReason {
  for (const candidate of REASON_PRIORITY) {
    if (reasons.includes(candidate)) return candidate;
  }
  return "manual";
}

function addCounts(total: PersonDeleteCounts, counts: PersonDeleteCounts): void {
  for (const [table, n] of Object.entries(counts)) {
    total[table] = (total[table] ?? 0) + n;
  }
}

function exportRowCounts(data: ProjectPersonExport): PersonDeleteCounts {
  return {
    subscribers: data.subscriber ? 1 : 0,
    platforms: data.platforms.length,
    installs: data.installs.length,
    install_events: data.install_events.length,
    topics: data.topics.length,
    messages: data.messages.length,
    delivery_events: data.delivery_events.length,
    sequence_enrollments: data.sequence_enrollments.length,
    sequence_pacing: data.sequence_pacing.length,
    reconfirm_recipients: data.reconfirm_recipients.length,
    outbox: data.outbox.length,
    suppressions: data.suppressions.length,
  };
}

/**
 * The single instance-level helper for per-person export and deletion.
 * Everything project-scoped is delegated to `scope(env, projectId)`; only the global
 * `suppressions` / `suppression_hashes` / `config_history` tables are touched here.
 */
export function peopleAcrossProjects(env: Env) {
  return {
    async export(email: string): Promise<PersonExportDocument> {
      const normalized = email.trim().toLowerCase();
      const projects = await listProjects(env);
      const blocks: PersonExportProject[] = [];
      for (const project of projects) {
        const data = await scope(env, project.id).exportPerson(normalized);
        if (!data.has_data) continue;
        const { project_id: _projectId, ...rest } = data;
        blocks.push({
          project_id: project.id,
          project_name: project.name,
          project_status: project.status,
          ...rest,
        });
      }

      // Suppressions that no live project owns (instance-level, or left by a project since removed)
      // belong in `global`, next to any hash-only record from an earlier deletion.
      const allSuppressions = await env.DB.prepare(
        `SELECT email, reason, project_id, created_at FROM suppressions
         WHERE email = ?
         ORDER BY created_at ASC`,
      )
        .bind(normalized)
        .all<SuppressionRow>();
      const projectIds = new Set(projects.map((project) => project.id));
      const globalSuppressions = (allSuppressions.results ?? []).filter(
        (row) => row.project_id === null || !projectIds.has(row.project_id),
      );

      const totals: PersonDeleteCounts = { projects: blocks.length };
      for (const block of blocks) {
        const counts = exportRowCounts(block);
        addCounts(totals, counts);
      }

      return {
        email: normalized,
        exported_at: now(),
        projects: blocks,
        global: {
          suppressions: globalSuppressions,
          hashed_suppression: await getHashedSuppression(env, normalized),
        },
        totals,
      };
    },

    async erase(email: string): Promise<PersonEraseResult> {
      const normalized = email.trim().toLowerCase();
      const at = now();
      const projects = await listProjects(env);

      // Read suppression reasons and any existing hash before the rows are gone.
      const suppressionRows = await env.DB.prepare("SELECT reason FROM suppressions WHERE email = ?")
        .bind(normalized)
        .all<{ reason: SuppressionReason }>();
      const existingHash = await getHashedSuppression(env, normalized);
      const reason = strongestReason(((suppressionRows.results ?? []) as { reason: SuppressionReason }[]).map(
        (r) => r.reason,
      ));

      const totals: PersonDeleteCounts = {};
      const erasedProjects: PersonProjectErasure[] = [];
      for (const project of projects) {
        const counts = await scope(env, project.id).erasePerson(normalized);
        addCounts(totals, counts);
        if (Object.values(counts).some((n) => n > 0)) {
          erasedProjects.push({ project_id: project.id, project_name: project.name, counts });
        }
      }

      // Leftover global suppressions (project_id NULL, or a project row that no longer exists).
      const leftoverSuppressions = await env.DB.prepare("DELETE FROM suppressions WHERE email = ?")
        .bind(normalized)
        .run();
      if ((leftoverSuppressions.meta.changes ?? 0) > 0) {
        totals.suppressions = (totals.suppressions ?? 0) + (leftoverSuppressions.meta.changes ?? 0);
      }

      // The suppression audit trail stores the address as its entity id: erase that too.
      const historyRows = await env.DB.prepare(
        "DELETE FROM config_history WHERE entity = 'suppression' AND lower(entity_id) = ?",
      )
        .bind(normalized)
        .run();
      const historyRemoved = historyRows.meta.changes ?? 0;
      if (historyRemoved > 0) totals.history_entries = historyRemoved;

      const found = Object.values(totals).some((n) => n > 0) || existingHash !== null;

      // Keep only a keyed hash so this address is never mailed again.
      if (found) {
        await env.DB.prepare(
          `INSERT INTO suppression_hashes (email_hash, reason, created_at) VALUES (?, ?, ?)
           ON CONFLICT(email_hash) DO NOTHING`,
        )
          .bind(await hashPersonEmail(env, normalized), reason, at)
          .run();
      }

      const suppression = await getHashedSuppression(env, normalized);
      const history = {
        entity: "person_erasure" as const,
        entity_id: await hashPersonEmail(env, normalized),
        changed_at: at,
      };
      await recordConfigHistory(env, {
        projectId: null,
        entity: history.entity,
        entityId: history.entity_id,
        before: {
          projects: erasedProjects.map((p) => ({ project_id: p.project_id, counts: p.counts })),
          totals,
          hashed_suppression: found,
        },
        after: null,
        changedAt: at,
      });

      return {
        email: normalized,
        found,
        projects: erasedProjects,
        totals,
        suppression,
        history,
        note: found
          ? "Deleted every row for this address in every project. Only a keyed hash is kept in the global suppression list, so the address is never mailed again; the address itself is no longer stored."
          : "No rows mention this address in any project. Nothing was stored; the deletion was recorded in history without the address.",
      };
    },
  };
}
