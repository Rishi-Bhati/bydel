/**
 * Email dashboard admin API (H17, design/21.10).
 * Mounted at /api/admin/email/* (instance view, optional ?project= filter) and
 * /api/admin/projects/:id/email/* (project view, project forced by the mount).
 * The legacy /api/newsletter/admin/email/* alias works via handleAdmin's dual prefix.
 */
import type { Env } from "../env";
import { now } from "../env";
import { CSV_SECURITY_HEADERS, csvCell, fail, json, ok, readJson, str } from "../http";
import {
  getConnectionHealth,
  getDashboardBreakdowns,
  getDashboardFigures,
  getDashboardLatency,
  getDashboardMessageDetail,
  getDashboardProblems,
  getDashboardSeries,
  getMessageByIdempotencyKey,
  getRecipientDomainStats,
  getSendingDomainStats,
  listDashboardEvents,
  listDashboardMessages,
  listMessageResends,
  resetCampaignRecipientForResend,
  type DashboardFilter,
} from "../data";
import { getAdapter, listAdapters } from "../adapters/registry";
import { loadRuntimeConnection, neverTaken, sendImmediateMessage } from "../delivery";
import { getConnection } from "../data";
import { redactEmailBodyTokens, shouldRedactEmailTokens, type AdminPrincipal } from "../admin-scopes";
import { renderSequenceMessageForResend } from "../sequences";

const PERIODS: Record<string, number> = {
  "24h": 86_400_000,
  "7d": 7 * 86_400_000,
  "30d": 30 * 86_400_000,
  "90d": 90 * 86_400_000,
};

function parseFilter(url: URL, forcedProjectId?: string): DashboardFilter {
  const nowMs = Date.now();
  const period = str(url.searchParams.get("period"), 16) || "7d";
  const span = Object.hasOwn(PERIODS, period) ? PERIODS[period]! : PERIODS["7d"]!;
  let toMs = nowMs;
  let fromMs = nowMs - span;
  const from = url.searchParams.get("from");
  const to = url.searchParams.get("to");
  if (from && !Number.isNaN(Date.parse(from))) fromMs = Date.parse(from);
  if (to && !Number.isNaN(Date.parse(to))) toMs = Date.parse(to);
  if (toMs <= fromMs) toMs = fromMs + 1;
  const filter: DashboardFilter = {
    fromIso: new Date(fromMs).toISOString(),
    toIso: new Date(toMs).toISOString(),
  };
  const projectId = forcedProjectId ?? str(url.searchParams.get("project"), 64);
  if (projectId) filter.projectId = projectId;
  const category = str(url.searchParams.get("category"), 64);
  if (category) filter.categoryId = category;
  const type = str(url.searchParams.get("type"), 32);
  if (type) filter.type = type;
  const connection = str(url.searchParams.get("connection"), 64);
  if (connection) filter.connectionId = connection;
  const campaign = str(url.searchParams.get("campaign"), 64);
  if (campaign) filter.campaignId = campaign;
  return filter;
}

function previousFilter(f: DashboardFilter): DashboardFilter {
  const span = Date.parse(f.toIso) - Date.parse(f.fromIso);
  return {
    ...f,
    fromIso: new Date(Date.parse(f.fromIso) - span).toISOString(),
    toIso: f.fromIso,
  };
}

async function overviewRoute(env: Env, url: URL, forcedProjectId?: string): Promise<Response> {
  const f = parseFilter(url, forcedProjectId);
  const spanMs = Date.parse(f.toIso) - Date.parse(f.fromIso);
  const granularity = spanMs <= 7 * 86_400_000 ? "hour" : "day";
  const [current, previous, series, latency, breakdowns] = await Promise.all([
    getDashboardFigures(env, f),
    getDashboardFigures(env, previousFilter(f)),
    getDashboardSeries(env, f, granularity),
    getDashboardLatency(env, f),
    getDashboardBreakdowns(env, f),
  ]);
  return json({ ok: true, filter: f, granularity, current, previous, series, latency, breakdowns });
}

async function messagesRoute(env: Env, url: URL, forcedProjectId?: string): Promise<Response> {
  const f = parseFilter(url, forcedProjectId);
  const state = str(url.searchParams.get("state"), 32) || undefined;
  const q = str(url.searchParams.get("q"), 200) || undefined;
  const cursor = url.searchParams.get("cursor") || undefined;
  const limit = Number.parseInt(str(url.searchParams.get("limit"), 8) || "50", 10);
  const page = await listDashboardMessages(env, { ...f, state, q, cursor, limit: Number.isFinite(limit) ? limit : 50 });
  return json({ ok: true, rows: page.rows, next_cursor: page.nextCursor });
}

const CSV_HEADER = "id,created_at,project_id,category_id,campaign_id,to_address,subject,connection_id,status,attempts,remote_id,error\n";

async function messagesCsvRoute(env: Env, url: URL, forcedProjectId?: string): Promise<Response> {
  const f = parseFilter(url, forcedProjectId);
  const state = str(url.searchParams.get("state"), 32) || undefined;
  const q = str(url.searchParams.get("q"), 200) || undefined;
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      try {
        controller.enqueue(encoder.encode(CSV_HEADER));
        let cursor: string | null = null;
        for (let page = 0; page < 200; page++) {
          const result = await listDashboardMessages(env, { ...f, state, q, cursor, limit: 200 });
          for (const r of result.rows) {
            controller.enqueue(
              encoder.encode(
                [r.id, r.created_at, r.project_id, r.category_id, r.campaign_id, r.to_address, r.subject, r.connection_id, r.status, r.attempts, r.remote_id, r.error]
                  .map(csvCell)
                  .join(",") + "\n",
              ),
            );
          }
          cursor = result.nextCursor;
          if (!cursor) break;
        }
        controller.close();
      } catch (err) {
        controller.error(err);
      }
    },
  });
  return new Response(stream, {
    status: 200,
    headers: {
      ...CSV_SECURITY_HEADERS,
      "content-type": "text/csv; charset=utf-8",
      "content-disposition": 'attachment; filename="bydel-messages.csv"',
    },
  });
}

async function messageDetailRoute(
  env: Env,
  id: string,
  forcedProjectId?: string,
  principal?: AdminPrincipal,
): Promise<Response> {
  const detail = await getDashboardMessageDetail(env, id, forcedProjectId);
  if (!detail) return fail("not_found", 404);
  const redact = principal ? shouldRedactEmailTokens(principal) : false;
  const body =
    detail.body && redact
      ? {
          html: redactEmailBodyTokens(detail.body.html),
          text: redactEmailBodyTokens(detail.body.text),
        }
      : detail.body;
  const resends = await listMessageResends(env, id);
  const lastResentAt = resends.length ? resends[resends.length - 1]!.created_at : null;
  return json({
    ok: true,
    message: detail.message,
    events: detail.events,
    body,
    resends,
    resend_count: resends.length,
    last_resent_at: lastResentAt,
    body_note: body ? null : "Bydel does not keep email bodies for this connection. Render again from the template to preview.",
  });
}

async function messageResendRoute(request: Request, env: Env, id: string, forcedProjectId?: string): Promise<Response> {
  const detail = await getDashboardMessageDetail(env, id, forcedProjectId);
  if (!detail) return fail("not_found", 404);
  const msg = detail.message;
  if (msg.status !== "failed" && msg.status !== "unknown") {
    return fail("invalid_state", 409, { status: msg.status });
  }
  const body = (await readJson(request)) ?? {};
  const confirm = body.confirm === true;
  const resends = await listMessageResends(env, msg.id);
  const resendCount = resends.length;
  const lastResentAt = resendCount ? resends[resendCount - 1]!.created_at : null;
  const requestedNum =
    typeof body.resend_number === "number" && Number.isInteger(body.resend_number) && body.resend_number >= 1
      ? body.resend_number
      : null;

  // Two quick clicks for the same resend number hit the exact same fixed key -> send at most once.
  // If that prior resend clearly failed (never accepted), allow retrying it after fresh confirmation.
  const resendNumber = requestedNum ?? resendCount + 1;
  const resendKey = `bydel:resend:${msg.id}:${resendNumber}`;
  const priorSame = await getMessageByIdempotencyKey(env, resendKey);
  const priorDefiniteFailure = Boolean(
    priorSame && priorSame.status === "failed" && neverTaken(priorSame.error),
  );
  if (priorSame && !priorDefiniteFailure) {
    return ok({
      resent: true,
      duplicate: true,
      message_id: priorSame.id,
      status: priorSame.status,
      resend_count: resendCount,
      last_resent_at: lastResentAt,
    });
  }

  // Require explicit confirmation for any unknown message, any repeat resend, or retrying a clearly failed resend.
  if (!confirm && (msg.status === "unknown" || resendCount > 0 || priorDefiniteFailure)) {
    const warning =
      resendCount > 0 && !priorDefiniteFailure
        ? `This mail was already sent again at ${lastResentAt}. Sending it again can give this person another copy.`
        : "This person may already have this mail. Sending it again can give them two.";
    return fail("campaign_unknown_warning", 409, {
      warning,
      resend_count: resendCount,
      last_resent_at: lastResentAt,
    });
  }
  if (msg.campaign_id && msg.subscriber_id) {
    const reset = await resetCampaignRecipientForResend(env, msg.project_id, msg.campaign_id, msg.subscriber_id);
    if (!reset) return fail("invalid_state", 409, { status: msg.status });
    return ok({ resent: true, queued: true });
  }
  const renderedSeq = detail.body ? null : await renderSequenceMessageForResend(env, msg);
  const resendBody = detail.body ?? renderedSeq;
  if (!resendBody) {
    return fail("body_unavailable", 409, {
      warning: "Bydel does not keep the body of this email, so it cannot be resent. Render again from the template and send as a new message.",
    });
  }
  let result;
  try {
    result = await sendImmediateMessage(env, {
      projectId: msg.project_id,
      categoryId: msg.category_id,
      to: msg.to_address ?? "",
      subject: renderedSeq ? renderedSeq.subject : (msg.subject ?? ""),
      html: resendBody.html,
      text: resendBody.text,
      headers: renderedSeq ? renderedSeq.headers : undefined,
      subscriberId: msg.subscriber_id ?? null,
      idempotencyKey: resendKey,
    });
  } catch (err) {
    // True concurrent double-click race on UNIQUE(idempotency_key): return the winning row.
    const winner = await getMessageByIdempotencyKey(env, resendKey);
    if (winner) {
      return ok({
        resent: true,
        duplicate: true,
        message_id: winner.id,
        status: winner.status,
        resend_count: resendCount + 1,
        last_resent_at: winner.created_at,
      });
    }
    throw err;
  }
  if (!result.ok) {
    if (result.code === "in_flight") {
      const winner = await getMessageByIdempotencyKey(env, resendKey);
      return ok({
        resent: true,
        duplicate: true,
        message_id: winner?.id ?? result.messageId,
        status: winner?.status ?? result.status,
        resend_count: resendCount,
        last_resent_at: lastResentAt,
      });
    }
    return fail("resend_failed", 502, { error: result.error ?? "send failed" });
  }
  const updatedResends = await listMessageResends(env, msg.id);
  return ok({
    resent: true,
    duplicate: Boolean(result.idempotentHit),
    message_id: result.messageId ?? null,
    resend_count: updatedResends.length,
    last_resent_at: updatedResends.length ? updatedResends[updatedResends.length - 1]!.created_at : null,
  });
}

async function connectionsRoute(env: Env, url: URL, forcedProjectId?: string): Promise<Response> {
  const health = await getConnectionHealth(env, { projectId: (forcedProjectId ?? str(url.searchParams.get("project"), 64)) || undefined, nowIso: now() });
  const adapters = new Map(listAdapters().map((a) => [a.kind, a]));
  const rows = [];
  for (const h of health) {
    const adapter = adapters.get(h.adapter);
    let state = h.state;
    // Degraded when no webhook arrived in 24h while the adapter has webhooks (21.5).
    if (adapter?.capabilities.webhooks && h.state !== "failing" && h.state !== "untested") {
      const dayAgo = new Date(Date.now() - 86_400_000).toISOString();
      if (!h.last_webhook_at || h.last_webhook_at < dayAgo) state = "degraded";
    }
    let queueDepth: number | null = null;
    if (adapter?.capabilities.queueDepth && adapter.queueDepth) {
      try {
        const row = await getConnection(env, h.id);
        if (row) {
          const conn = await loadRuntimeConnection(env, row);
          queueDepth = await adapter.queueDepth(conn);
        }
      } catch {
        queueDepth = null;
      }
    }
    rows.push({
      ...h,
      state,
      queue_depth: queueDepth,
      capabilities: adapter?.capabilities ?? null,
      missing_data: [
        ...(adapter && !adapter.capabilities.webhooks ? ["no bounce data: lists will rot"] : []),
        ...(adapter && !adapter.capabilities.statusLookup ? ["no delivery status lookup"] : []),
      ],
    });
  }
  return json({ ok: true, rows });
}

async function domainsRoute(env: Env, url: URL, forcedProjectId?: string): Promise<Response> {
  const f = parseFilter(url, forcedProjectId);
  const [recipient, sending] = await Promise.all([
    getRecipientDomainStats(env, f),
    getSendingDomainStats(env, forcedProjectId ?? f.projectId),
  ]);
  return json({ ok: true, recipient_domains: recipient, sending_domains: sending });
}

async function problemsRoute(env: Env, url: URL, forcedProjectId?: string): Promise<Response> {
  const problems = await getDashboardProblems(env, { projectId: (forcedProjectId ?? str(url.searchParams.get("project"), 64)) || undefined, nowIso: now() });
  const count =
    problems.unknown_stuck.count +
    problems.series_failed.count +
    problems.connections.length +
    problems.high_bounce_rate.length +
    problems.high_complaint_rate.length +
    problems.stalled_campaigns.length;
  return json({ ok: true, problems, count });
}

async function eventsRoute(env: Env, url: URL, forcedProjectId?: string): Promise<Response> {
  const afterRaw = url.searchParams.get("after");
  const afterId = afterRaw !== null && /^\d+$/.test(afterRaw) ? Number.parseInt(afterRaw, 10) : undefined;
  const limit = Number.parseInt(str(url.searchParams.get("limit"), 8) || "20", 10);
  const events = await listDashboardEvents(env, {
    afterId,
    projectId: (forcedProjectId ?? str(url.searchParams.get("project"), 64)) || undefined,
    limit: Number.isFinite(limit) ? limit : 20,
  });
  return json({ ok: true, events, latest_id: events.length ? Math.max(...events.map((e) => e.id)) : afterId ?? 0 });
}

/** Handle /email/* subpaths. Returns null when the subpath is not an email-dashboard route. */
export async function handleEmailAdmin(
  request: Request,
  env: Env,
  url: URL,
  subPath: string,
  method: string,
  forcedProjectId?: string,
  principal?: AdminPrincipal,
): Promise<Response | null> {
  const detailMatch = /^\/email\/messages\/([^/]+)(\/resend)?$/.exec(subPath);
  if (detailMatch) {
    const id = decodeURIComponent(detailMatch[1]!);
    if (detailMatch[2] === "/resend") {
      return method === "POST" ? messageResendRoute(request, env, id, forcedProjectId) : fail("method_not_allowed", 405);
    }
    return method === "GET" ? messageDetailRoute(env, id, forcedProjectId, principal) : fail("method_not_allowed", 405);
  }
  switch (subPath) {
    case "/email/overview":
      return method === "GET" ? overviewRoute(env, url, forcedProjectId) : fail("method_not_allowed", 405);
    case "/email/messages":
      return method === "GET" ? messagesRoute(env, url, forcedProjectId) : fail("method_not_allowed", 405);
    case "/email/messages.csv":
      return method === "GET" ? messagesCsvRoute(env, url, forcedProjectId) : fail("method_not_allowed", 405);
    case "/email/connections":
      return method === "GET" ? connectionsRoute(env, url, forcedProjectId) : fail("method_not_allowed", 405);
    case "/email/domains":
      return method === "GET" ? domainsRoute(env, url, forcedProjectId) : fail("method_not_allowed", 405);
    case "/email/problems":
      return method === "GET" ? problemsRoute(env, url, forcedProjectId) : fail("method_not_allowed", 405);
    case "/email/events":
      return method === "GET" ? eventsRoute(env, url, forcedProjectId) : fail("method_not_allowed", 405);
    default:
      return null;
  }
}

