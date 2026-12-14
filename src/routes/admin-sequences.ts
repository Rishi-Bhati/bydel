/**
 * Project-scoped Admin API handlers for sequences (`/api/admin/projects/:projectId/sequences/*`).
 * Isolation rule 5.2: all project data goes through `sequenceScope(env, project.id)` and `src/sequences/`.
 */
import { scopeSatisfies, type AdminPrincipal } from "../admin-scopes";
import type { Env } from "../env";
import { now } from "../env";
import {
  LIMITS,
  normalizeEmail,
  sequenceScope,
  type ManualEnrollmentFilter,
  type ProjectRow,
  type SequenceEnrollmentStatus,
} from "../data";
import { fail, int, json, JSON_BODY_LARGE_MAX_BYTES, readJson, str } from "../http";
import {
  activateSequence,
  copyPresetToProject,
  createValidatedSequence,
  deleteSequence,
  listSequencePresets,
  manualEnrollSubscribers,
  pauseSequence,
  previewSequenceStep,
  resumeSequence,
  testRunSequence,
  updateValidatedSequence,
} from "../sequences";

const ENROLLMENT_STATUSES = new Set<SequenceEnrollmentStatus>(["active", "paused", "finished", "exited"]);

export async function handleSequencesAdmin(
  request: Request,
  env: Env,
  url: URL,
  project: ProjectRow,
  subPath: string,
  principal: AdminPrincipal = { kind: "session", scope: "admin", projectId: null },
): Promise<Response | null> {
  if (subPath !== "/sequences" && !subPath.startsWith("/sequences/")) return null;

  const method = request.method.toUpperCase();
  const seqDb = sequenceScope(env, project.id);

  // GET/POST /sequences
  if (subPath === "/sequences") {
    if (method === "GET") {
      const rows = await seqDb.listSequences();
      return json({ ok: true, rows });
    }
    if (method === "POST") {
      const body = await readJson(request, JSON_BODY_LARGE_MAX_BYTES);
      if (!body) return fail("invalid_body");
      const res = await createValidatedSequence(env, project.id, {
        ...(body.id !== undefined ? { id: str(body.id, 64) } : {}),
        name: str(body.name, 120),
        trigger: str(body.trigger, 32),
        ...(body.trigger_filter !== undefined ? { trigger_filter: body.trigger_filter } : {}),
        ...(body.exit_channels !== undefined ? { exit_channels: body.exit_channels } : {}),
        ...(body.allow_reentry !== undefined ? { allow_reentry: Boolean(body.allow_reentry) } : {}),
        ...(body.status !== undefined ? { status: str(body.status, 20) as "draft" | "active" } : {}),
        ...(Array.isArray(body.steps) ? { steps: body.steps } : {}),
      });
      if (!res.ok) return fail("validation_failed", 400, { problems: res.problems });
      return json({ ok: true, sequence: res.sequence, steps: res.steps }, 201);
    }
    return fail("method_not_allowed", 405);
  }

  // GET /sequences/presets
  if (subPath === "/sequences/presets") {
    if (method === "GET") {
      return json({ ok: true, presets: listSequencePresets() });
    }
    return fail("method_not_allowed", 405);
  }

  // POST /sequences/preview
  if (subPath === "/sequences/preview") {
    if (method !== "POST") return fail("method_not_allowed", 405);
    const body = (await readJson(request, JSON_BODY_LARGE_MAX_BYTES)) ?? {};
    const res = await previewSequenceStep(env, project.id, {
      categoryId: str(body.category_id, 64),
      subject: typeof body.subject === "string" ? body.subject.slice(0, LIMITS.subject) : undefined,
      preheader: typeof body.preheader === "string" ? body.preheader.slice(0, LIMITS.preview) : undefined,
      bodyMd: typeof body.body_md === "string" ? body.body_md.slice(0, LIMITS.body) : undefined,
      subscriberName: typeof body.name === "string" ? str(body.name, LIMITS.name) : undefined,
    });
    if (!res.ok) return fail(res.code, res.status);
    return json({
      ok: true,
      subject: res.subject,
      preheader: res.preheader,
      html: res.html,
      text: res.text,
      resolved: res.resolved,
    });
  }

  // POST /sequences/presets/:presetId/copy
  const presetMatch = /^\/sequences\/presets\/([a-z0-9][a-z0-9_-]{0,63})\/copy$/.exec(subPath);
  if (presetMatch) {
    if (method !== "POST") return fail("method_not_allowed", 405);
    const presetId = presetMatch[1]!;
    const body = (await readJson(request)) ?? {};
    const statusRaw = body.status !== undefined ? str(body.status, 20) : undefined;
    if (statusRaw !== undefined && statusRaw !== "draft" && statusRaw !== "active") {
      return fail("invalid_status", 400);
    }
    const res = await copyPresetToProject(env, project.id, presetId, {
      ...(body.id !== undefined ? { id: str(body.id, 64) } : {}),
      ...(body.name !== undefined ? { name: str(body.name, 120) } : {}),
      ...(statusRaw ? { status: statusRaw } : {}),
    });
    if (!res.ok) {
      if (res.notFound) return fail("preset_not_found", 404);
      return fail("validation_failed", 400, { problems: res.problems });
    }
    return json({ ok: true, sequence: res.sequence, steps: res.steps }, 201);
  }

  // DELETE /sequences/:seqId/enrollments/:subscriberId
  const enrollDeleteMatch = /^\/sequences\/([a-z0-9][a-z0-9_-]{0,63})\/enrollments\/([^/]+)$/.exec(subPath);
  if (enrollDeleteMatch) {
    if (method !== "DELETE") return fail("method_not_allowed", 405);
    const seqId = enrollDeleteMatch[1]!;
    const subscriberId = decodeURIComponent(enrollDeleteMatch[2]!);
    const seq = await seqDb.getSequence(seqId);
    if (!seq) return fail("not_found", 404);
    const exited = await seqDb.exitEnrollment(seqId, subscriberId, "manual", now());
    if (!exited) return fail("enrollment_not_found", 404);
    return json({ ok: true, exited: true, sequence_id: seqId, subscriber_id: subscriberId });
  }

  // /sequences/:seqId[/action]
  const seqMatch = /^\/sequences\/([a-z0-9][a-z0-9_-]{0,63})(?:\/(activate|pause|resume|test-run|enrollments))?$/.exec(
    subPath,
  );
  if (!seqMatch) return fail("not_found", 404);

  const seqId = seqMatch[1]!;
  const action = seqMatch[2] ?? "";

  if (action === "") {
    if (method === "GET") {
      const sequence = await seqDb.getSequence(seqId);
      if (!sequence) return fail("not_found", 404);
      const [steps, stats] = await Promise.all([
        seqDb.listSequenceSteps(seqId),
        seqDb.listSequenceStepStats(seqId),
      ]);
      return json({ ok: true, sequence, steps, stats });
    }

    if (method === "PATCH") {
      const existing = await seqDb.getSequence(seqId);
      if (!existing) return fail("not_found", 404);
      if (existing.status !== "draft" && !scopeSatisfies(principal.scope, "admin")) {
        return fail("insufficient_scope", 403, {
          required_scope: "admin",
          token_scope: principal.scope,
          detail: "editing a non-draft sequence requires admin scope",
        });
      }
      const body = await readJson(request, JSON_BODY_LARGE_MAX_BYTES);
      if (!body) return fail("invalid_body");
      const res = await updateValidatedSequence(env, project.id, seqId, {
        ...(body.name !== undefined ? { name: str(body.name, 120) } : {}),
        ...(body.trigger !== undefined ? { trigger: str(body.trigger, 32) } : {}),
        ...(body.trigger_filter !== undefined ? { trigger_filter: body.trigger_filter } : {}),
        ...(body.exit_channels !== undefined ? { exit_channels: body.exit_channels } : {}),
        ...(body.allow_reentry !== undefined ? { allow_reentry: Boolean(body.allow_reentry) } : {}),
        ...(body.steps !== undefined ? { steps: body.steps as unknown[] } : {}),
      });
      if (!res.ok) {
        if (res.notFound) return fail("not_found", 404);
        return fail("validation_failed", 400, { problems: res.problems });
      }
      return json({ ok: true, sequence: res.sequence, steps: res.steps });
    }

    if (method === "DELETE") {
      const body = (await readJson(request)) ?? {};
      const modeRaw = str(url.searchParams.get("mode") ?? body.mode, 16).toLowerCase() || "stop";
      if (modeRaw !== "finish" && modeRaw !== "stop") {
        return fail("invalid_delete_mode", 400, { allowed: ["finish", "stop"] });
      }
      const res = await deleteSequence(env, project.id, seqId, modeRaw);
      if (!res.ok) return fail(res.code, res.status);
      return json({
        ok: true,
        sequence: res.sequence,
        mode: res.mode,
        stopped_enrollments: res.stoppedEnrollments,
      });
    }

    return fail("method_not_allowed", 405);
  }

  if (action === "activate" && method === "POST") {
    const res = await activateSequence(env, project.id, seqId);
    if (!res.ok) return fail(res.code, res.status);
    return json({ ok: true, sequence: res.sequence });
  }

  if (action === "pause" && method === "POST") {
    const res = await pauseSequence(env, project.id, seqId);
    if (!res.ok) return fail(res.code, res.status);
    return json({ ok: true, sequence: res.sequence, paused_enrollments: res.pausedEnrollments });
  }

  if (action === "resume" && method === "POST") {
    const res = await resumeSequence(env, project.id, seqId);
    if (!res.ok) return fail(res.code, res.status);
    return json({ ok: true, sequence: res.sequence, resumed_enrollments: res.resumedEnrollments });
  }

  if (action === "test-run" && method === "POST") {
    const body = await readJson(request);
    const to = normalizeEmail(body?.to);
    if (!to) return fail("invalid_email", 400);
    const res = await testRunSequence(env, project.id, seqId, to);
    if (!res.ok) return fail(res.code, res.status);
    return json({ ok: true, sent: res.sent, outbox_ids: res.outboxIds, items: res.items });
  }

  if (action === "enrollments") {
    if (method === "GET") {
      const seq = await seqDb.getSequence(seqId);
      if (!seq) return fail("not_found", 404);
      const statusRaw = str(url.searchParams.get("status"), 20);
      const status = ENROLLMENT_STATUSES.has(statusRaw as SequenceEnrollmentStatus)
        ? (statusRaw as SequenceEnrollmentStatus)
        : undefined;
      const query = str(url.searchParams.get("query"), 120) || undefined;
      const limit = Math.min(Math.max(int(url.searchParams.get("limit"), 50), 1), 200);
      const page = Math.max(int(url.searchParams.get("page"), 1), 1);
      const offset = (page - 1) * limit;
      const { rows, total } = await seqDb.listEnrollments(seqId, { status, query, limit, offset });
      return json({ ok: true, rows, total, page, limit });
    }

    if (method === "POST") {
      const body = await readJson(request, JSON_BODY_LARGE_MAX_BYTES);
      if (!body) return fail("invalid_body");

      let subscriberIds: string[] | undefined;
      if (typeof body.subscriber_id === "string" && body.subscriber_id.trim()) {
        subscriberIds = [body.subscriber_id.trim()];
      } else if (Array.isArray(body.subscriber_ids)) {
        subscriberIds = body.subscriber_ids.filter((x): x is string => typeof x === "string" && x.trim().length > 0);
      }

      let filter: ManualEnrollmentFilter | undefined;
      if (body.filter && typeof body.filter === "object" && !Array.isArray(body.filter)) {
        const f = body.filter as Record<string, unknown>;
        filter = {};
        if (typeof f.channel === "string" && f.channel.trim()) filter.channel = f.channel.trim().toLowerCase();
        if (typeof f.platform === "string" && f.platform.trim()) filter.platform = f.platform.trim().toLowerCase();
        if (typeof f.consent_method === "string" && f.consent_method.trim()) {
          filter.consent_method = f.consent_method.trim().toLowerCase();
        }
      }

      const res = await manualEnrollSubscribers(env, project.id, seqId, {
        subscriberIds,
        filter,
        ...(typeof body.limit === "number" ? { limit: body.limit } : {}),
      });
      if (!res.ok) return fail(res.code, res.status);
      return json({ ok: true, enrolled: res.enrolled, skipped: res.skipped });
    }
  }

  return fail("method_not_allowed", 405);
}
