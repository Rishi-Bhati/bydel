export type JsonObject = Record<string, unknown>;

/** What the server says went wrong, in words, when it does. */
function explain(body: JsonObject): string {
  const problems = Array.isArray(body.problems) ? (body.problems as JsonObject[]) : [];
  const lines = problems
    .filter((p) => typeof p?.message === "string")
    .map((p) => `\n  ${p.path ?? p.field ?? "problem"}: ${String(p.message)}`);
  if (lines.length) return lines.join("");
  return typeof body.message === "string" ? `\n  ${body.message}` : "";
}

export class BydelApiError extends Error {
  readonly status: number;
  readonly code: string;
  readonly body: JsonObject;

  constructor(status: number, code: string, body: JsonObject) {
    super(`Bydel API error (${status}): ${code}${explain(body)}`);
    this.name = "BydelApiError";
    this.status = status;
    this.code = code;
    this.body = body;
  }
}

export function isLoopbackHostname(hostname: string): boolean {
  const h = hostname.toLowerCase();
  return (
    h === "localhost" ||
    h === "127.0.0.1" ||
    h === "::1" ||
    h === "[::1]" ||
    h.endsWith(".localhost")
  );
}

export function assertSafeBaseUrl(rawUrl: string, insecure = false): string {
  let u: URL;
  try {
    u = new URL(rawUrl);
  } catch {
    throw new Error(`Invalid Bydel URL: ${rawUrl}`);
  }
  if (u.protocol === "https:") {
    return rawUrl.replace(/\/+$/, "");
  }
  if (u.protocol === "http:") {
    if (insecure || isLoopbackHostname(u.hostname)) {
      return rawUrl.replace(/\/+$/, "");
    }
    throw new Error(
      `Refusing to use plaintext http:// for non-loopback host "${u.hostname}". Use https:// or pass --insecure.`,
    );
  }
  throw new Error(`Unsupported URL scheme "${u.protocol}". Use https:// (or http:// on localhost).`);
}

export class BydelAdminClient {
  readonly baseUrl: string;
  readonly token: string;
  private readonly fetchImpl: typeof fetch;

  constructor(opts: { url: string; token: string; fetch?: typeof fetch; insecure?: boolean }) {
    this.baseUrl = assertSafeBaseUrl(opts.url, opts.insecure ?? false);
    this.token = opts.token;
    this.fetchImpl = opts.fetch ?? globalThis.fetch;
  }

  async request<T = JsonObject>(
    method: string,
    path: string,
    opts: { body?: unknown; query?: Record<string, string | number | undefined> } = {},
  ): Promise<T> {
    const u = new URL(`${this.baseUrl}${path}`);
    if (opts.query) {
      for (const [k, v] of Object.entries(opts.query)) {
        if (v !== undefined && v !== "") u.searchParams.set(k, String(v));
      }
    }
    const headers: Record<string, string> = {
      authorization: `Bearer ${this.token}`,
      accept: "application/json",
    };
    let body: string | undefined;
    if (opts.body !== undefined) {
      headers["content-type"] = "application/json";
      body = JSON.stringify(opts.body);
    }

    const res = await this.fetchImpl(u.toString(), { method, headers, body, redirect: "manual" });
    if ((res.status >= 300 && res.status < 400) || res.type === "opaqueredirect") {
      throw new BydelApiError(res.status || 302, "unexpected_redirect", {
        location: res.headers.get("location") ?? null,
      });
    }
    const text = await res.text();
    let parsed: JsonObject = {};
    if (text) {
      try {
        parsed = JSON.parse(text) as JsonObject;
      } catch {
        parsed = { raw: text };
      }
    }
    if (!res.ok) {
      const code = typeof parsed.error === "string" ? parsed.error : `http_${res.status}`;
      throw new BydelApiError(res.status, code, parsed);
    }
    return parsed as T;
  }

  whoami() {
    return this.request("GET", "/api/admin/whoami");
  }

  logout() {
    return this.request("POST", "/api/admin/logout");
  }

  // Projects
  listProjects() {
    return this.request("GET", "/api/admin/projects");
  }
  getProject(id: string) {
    return this.request("GET", `/api/admin/projects/${encodeURIComponent(id)}`);
  }
  createProject(body: { id: string; name: string; preset?: string; host?: string }) {
    return this.request("POST", "/api/admin/projects", { body });
  }
  updateProject(id: string, body: JsonObject) {
    return this.request("PATCH", `/api/admin/projects/${encodeURIComponent(id)}`, { body });
  }
  archiveProject(id: string) {
    return this.request("DELETE", `/api/admin/projects/${encodeURIComponent(id)}`);
  }

  // Connections
  listConnections() {
    return this.request("GET", "/api/admin/connections");
  }
  getConnection(id: string) {
    return this.request("GET", `/api/admin/connections/${encodeURIComponent(id)}`);
  }
  testConnection(id: string) {
    return this.request("POST", `/api/admin/connections/${encodeURIComponent(id)}/test`);
  }
  setDefaultConnection(id: string) {
    return this.request("POST", `/api/admin/connections/${encodeURIComponent(id)}/default`);
  }
  deleteConnection(id: string) {
    return this.request("DELETE", `/api/admin/connections/${encodeURIComponent(id)}`);
  }

  // Senders
  listSenders(projectId: string) {
    return this.request("GET", `/api/admin/projects/${encodeURIComponent(projectId)}/senders`);
  }
  createSender(
    projectId: string,
    body: { id: string; label: string; from_name: string; from_address: string; reply_to?: string },
  ) {
    return this.request("POST", `/api/admin/projects/${encodeURIComponent(projectId)}/senders`, { body });
  }
  checkSender(projectId: string, senderId: string) {
    return this.request(
      "POST",
      `/api/admin/projects/${encodeURIComponent(projectId)}/senders/${encodeURIComponent(senderId)}/check`,
    );
  }
  deleteSender(projectId: string, senderId: string) {
    return this.request(
      "DELETE",
      `/api/admin/projects/${encodeURIComponent(projectId)}/senders/${encodeURIComponent(senderId)}`,
    );
  }

  // Categories
  listCategories(projectId: string) {
    return this.request("GET", `/api/admin/projects/${encodeURIComponent(projectId)}/categories`);
  }
  createCategory(projectId: string, body: JsonObject) {
    return this.request("POST", `/api/admin/projects/${encodeURIComponent(projectId)}/categories`, { body });
  }
  deleteCategory(projectId: string, categoryId: string) {
    return this.request(
      "DELETE",
      `/api/admin/projects/${encodeURIComponent(projectId)}/categories/${encodeURIComponent(categoryId)}`,
    );
  }

  // Subscribers
  listSubscribers(
    projectId: string,
    opts: { status?: string; query?: string; limit?: number; page?: number } = {},
  ) {
    return this.request("GET", `/api/admin/projects/${encodeURIComponent(projectId)}/subscribers`, {
      query: {
        status: opts.status,
        query: opts.query,
        limit: opts.limit,
        page: opts.page,
      },
    });
  }
  addSubscriber(
    projectId: string,
    body: { email: string; name?: string; status?: string; channel?: string },
  ) {
    return this.request("POST", `/api/admin/projects/${encodeURIComponent(projectId)}/subscribers`, { body });
  }
  removeSubscriber(projectId: string, subscriberId: string) {
    return this.request(
      "DELETE",
      `/api/admin/projects/${encodeURIComponent(projectId)}/subscribers/${encodeURIComponent(subscriberId)}`,
    );
  }

  // Campaigns
  listCampaigns(projectId: string) {
    return this.request("GET", `/api/admin/projects/${encodeURIComponent(projectId)}/campaigns`);
  }
  getCampaign(projectId: string, campaignId: string) {
    return this.request(
      "GET",
      `/api/admin/projects/${encodeURIComponent(projectId)}/campaigns/${encodeURIComponent(campaignId)}`,
    );
  }
  draftCampaign(
    projectId: string,
    body: {
      subject: string;
      body_md: string;
      preview?: string;
      category_id?: string;
      layout_id?: string;
      audience?: string;
      platform?: string | null;
    },
  ) {
    return this.request("POST", `/api/admin/projects/${encodeURIComponent(projectId)}/campaigns`, { body });
  }
  draftCampaignFromPost(body: {
    project: string;
    category?: string;
    subject: string;
    markdown?: string;
    html?: string;
    preview?: string;
    layout_id?: string;
    audience?: string;
    platform?: string | null;
    source_url?: string;
    idempotency_key?: string;
  }) {
    return this.request("POST", "/api/admin/campaign-drafts", { body });
  }
  updateCampaign(projectId: string, campaignId: string, body: JsonObject) {
    return this.request(
      "PATCH",
      `/api/admin/projects/${encodeURIComponent(projectId)}/campaigns/${encodeURIComponent(campaignId)}`,
      { body },
    );
  }
  previewCampaign(projectId: string, campaignId: string) {
    return this.request(
      "POST",
      `/api/admin/projects/${encodeURIComponent(projectId)}/campaigns/${encodeURIComponent(campaignId)}/preview`,
      { body: {} },
    );
  }
  testCampaign(projectId: string, campaignId: string, to: string) {
    return this.request(
      "POST",
      `/api/admin/projects/${encodeURIComponent(projectId)}/campaigns/${encodeURIComponent(campaignId)}/test`,
      { body: { to } },
    );
  }
  queueCampaign(projectId: string, campaignId: string, opts: { allowEmpty?: boolean } = {}) {
    return this.request(
      "POST",
      `/api/admin/projects/${encodeURIComponent(projectId)}/campaigns/${encodeURIComponent(campaignId)}/queue`,
      opts.allowEmpty ? { body: { allow_empty: true } } : {},
    );
  }
  cancelCampaign(projectId: string, campaignId: string) {
    return this.request(
      "POST",
      `/api/admin/projects/${encodeURIComponent(projectId)}/campaigns/${encodeURIComponent(campaignId)}/cancel`,
    );
  }

  // Sequences
  listSequences(projectId: string) {
    return this.request("GET", `/api/admin/projects/${encodeURIComponent(projectId)}/sequences`);
  }
  getSequence(projectId: string, seqId: string) {
    return this.request(
      "GET",
      `/api/admin/projects/${encodeURIComponent(projectId)}/sequences/${encodeURIComponent(seqId)}`,
    );
  }
  createSequence(projectId: string, body: JsonObject) {
    return this.request("POST", `/api/admin/projects/${encodeURIComponent(projectId)}/sequences`, { body });
  }
  activateSequence(projectId: string, seqId: string) {
    return this.request(
      "POST",
      `/api/admin/projects/${encodeURIComponent(projectId)}/sequences/${encodeURIComponent(seqId)}/activate`,
    );
  }
  pauseSequence(projectId: string, seqId: string) {
    return this.request(
      "POST",
      `/api/admin/projects/${encodeURIComponent(projectId)}/sequences/${encodeURIComponent(seqId)}/pause`,
    );
  }
  resumeSequence(projectId: string, seqId: string) {
    return this.request(
      "POST",
      `/api/admin/projects/${encodeURIComponent(projectId)}/sequences/${encodeURIComponent(seqId)}/resume`,
    );
  }
  testRunSequence(projectId: string, seqId: string, to: string) {
    return this.request(
      "POST",
      `/api/admin/projects/${encodeURIComponent(projectId)}/sequences/${encodeURIComponent(seqId)}/test-run`,
      { body: { to } },
    );
  }

  // Email dashboard
  emailOverview(opts: { project?: string; period?: string } = {}) {
    const path = opts.project
      ? `/api/admin/projects/${encodeURIComponent(opts.project)}/email/overview`
      : "/api/admin/email/overview";
    return this.request("GET", path, { query: { period: opts.period } });
  }
  emailProblems(opts: { project?: string } = {}) {
    const path = opts.project
      ? `/api/admin/projects/${encodeURIComponent(opts.project)}/email/problems`
      : "/api/admin/email/problems";
    return this.request("GET", path);
  }
  emailLogs(opts: { project?: string; state?: string; q?: string; limit?: number } = {}) {
    const path = opts.project
      ? `/api/admin/projects/${encodeURIComponent(opts.project)}/email/messages`
      : "/api/admin/email/messages";
    return this.request("GET", path, {
      query: { state: opts.state, q: opts.q, limit: opts.limit },
    });
  }

  // Config export & import
  exportConfig(projectId?: string) {
    return this.request("GET", "/api/admin/config/export", {
      query: projectId ? { project: projectId } : undefined,
    });
  }
  importConfig(payload: JsonObject, dryRun: boolean) {
    return this.request("POST", "/api/admin/config/import", {
      body: { ...payload, dry_run: dryRun },
    });
  }

  // Suppressions & tokens
  listSuppressions(opts: { query?: string; limit?: number } = {}) {
    return this.request("GET", "/api/admin/suppressions", {
      query: { query: opts.query, limit: opts.limit },
    });
  }
  clearSuppression(email: string) {
    return this.request("DELETE", `/api/admin/suppressions/${encodeURIComponent(email)}`);
  }
  listTokens() {
    return this.request("GET", "/api/admin/tokens");
  }
  createToken(body: { label: string; scope?: string; project_id?: string | null; expires_in?: number | null }) {
    return this.request("POST", "/api/admin/tokens", { body });
  }
  revokeToken(id: string) {
    return this.request("DELETE", `/api/admin/tokens/${encodeURIComponent(id)}`);
  }
}
