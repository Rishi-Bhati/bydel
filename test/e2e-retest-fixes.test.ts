/**
 * Regression tests for the fresh-instance E2E retest fixes (server side):
 * - two-factor on and off both send the security alert when an alert address is set;
 * - queueing a campaign to 0 recipients is refused with `no_recipients` unless confirmed;
 * - the email dashboard's volume series counts the same messages as the Handed figure;
 * - the hosted no-JS subscribe form uses Post/Redirect/Get (303 to a result page).
 */
import { beforeEach, describe, expect, it } from "vitest";
import { firstRunCode } from "./helpers";
import { SELF, env } from "cloudflare:test";
import { ADMIN_HEADER } from "../src/http";
import { ADMIN_SETTING_KEYS, addSuppression, scope, writeAdminSettings } from "../src/data";
import { generateTotpCode } from "../src/totp";
import { createClashContext, jsonPost } from "./clash-helpers";
import { seedClashProjects, setupTestDb } from "./helpers";

const PASSWORD = "retest-fixes-admin-password-2026";

function extractCookie(res: Response): string {
  return (res.headers.get("set-cookie") ?? "").split(";")[0] ?? "";
}

async function bootstrapAdmin(ip: string): Promise<string> {
  await env.DB.prepare("DELETE FROM settings WHERE key IN ('admin_password_hash', 'admin_password_set_at')").run();
  const first = await SELF.fetch("https://example.com/api/admin/login", {
    method: "POST",
    headers: { "content-type": "application/json", "cf-connecting-ip": ip },
    body: JSON.stringify({ password: await firstRunCode() }),
  });
  expect(first.status).toBe(200);
  const changed = await SELF.fetch("https://example.com/api/admin/password", {
    method: "POST",
    headers: { "content-type": "application/json", cookie: extractCookie(first), [ADMIN_HEADER]: "1", "cf-connecting-ip": ip },
    body: JSON.stringify({ current_password: await firstRunCode(), new_password: PASSWORD }),
  });
  expect(changed.status).toBe(200);
  return extractCookie(changed);
}

function adminPost(cookie: string, path: string, body: unknown, method = "POST"): Promise<Response> {
  return SELF.fetch(`https://example.com/api/admin${path}`, {
    method,
    headers: { "content-type": "application/json", cookie, [ADMIN_HEADER]: "1" },
    body: JSON.stringify(body),
  });
}

async function enableTotp(cookie: string): Promise<string> {
  const setup = await adminPost(cookie, "/security/totp/setup", { current_password: PASSWORD });
  expect(setup.status).toBe(200);
  const { secret } = (await setup.json()) as { secret: string };
  const enable = await adminPost(cookie, "/security/totp/enable", { current_password: PASSWORD, code: await generateTotpCode(secret) });
  expect(enable.status).toBe(200);
  return secret;
}

async function disableTotp(cookie: string, secret: string): Promise<void> {
  // The enable call consumed this time step; let the same step count once more for the disable.
  await writeAdminSettings(env, [[ADMIN_SETTING_KEYS.totpLastStep, "0"]]);
  const off = await adminPost(cookie, "/security/totp/disable", { password: PASSWORD, code: await generateTotpCode(secret) });
  expect(off.status).toBe(200);
}

async function twoFactorAlerts(): Promise<string[]> {
  const rows = await scope(env, "default").listOutbox(50);
  return rows.filter((m) => m.subject.includes("Two-factor sign-in")).map((m) => `${m.to_address} ${m.subject}`);
}

describe("E2E retest fixes", () => {
  beforeEach(async () => {
    await setupTestDb();
    await env.DB.batch([
      env.DB.prepare("DELETE FROM settings WHERE substr(key, 1, 6) = 'admin_'"),
      env.DB.prepare("DELETE FROM admin_recovery_codes"),
      env.DB.prepare("DELETE FROM admin_sessions"),
      env.DB.prepare("DELETE FROM admin_login_attempts"),
      env.DB.prepare("DELETE FROM mail_outbox"),
      env.DB.prepare("DELETE FROM rate_limits"),
    ]);
  });

  it("sends the security alert both when two-factor is turned on and when it is turned off (item 3)", async () => {
    const cookie = await bootstrapAdmin("198.51.100.120");

    // No alert address: neither direction sends anything.
    const quietSecret = await enableTotp(cookie);
    await disableTotp(cookie, quietSecret);
    expect(await twoFactorAlerts()).toEqual([]);

    // With an alert address, enable and disable behave the same way: one alert each.
    const setAlert = await adminPost(cookie, "/security/admin", { alert_email: "ops@example.com", current_password: PASSWORD }, "PUT");
    expect(setAlert.status).toBe(200);
    const secret = await enableTotp(cookie);
    const afterEnable = await twoFactorAlerts();
    expect(afterEnable).toHaveLength(1);
    expect(afterEnable[0]).toMatch(/^ops@example\.com .*Two-factor sign-in enabled$/);
    await disableTotp(cookie, secret);
    const alerts = await twoFactorAlerts();
    expect(alerts).toHaveLength(2);
    expect(alerts.filter((a) => a.startsWith("ops@example.com") && a.includes("Two-factor sign-in enabled"))).toHaveLength(1);
    expect(alerts.filter((a) => a.startsWith("ops@example.com") && a.includes("Two-factor sign-in disabled"))).toHaveLength(1);
  });

  it("refuses to add a suppressed address by hand (security verify 6, R6-L1)", async () => {
    const ctx = await createClashContext({ withAdmin: true });
    const pid = ctx.fixture.projectA;
    await addSuppression(env, "gone@example.com", "manual", null);
    const refused = await ctx.adminFetch(`/api/admin/projects/${pid}/subscribers`, jsonPost({ email: "Gone@Example.com", name: "Gone" }));
    expect(refused.status).toBe(409);
    expect(((await refused.json()) as { error: string }).error).toBe("suppressed");
    expect(await scope(env, pid).subscriberByEmail("gone@example.com")).toBeNull();
    const fine = await ctx.adminFetch(`/api/admin/projects/${pid}/subscribers`, jsonPost({ email: "fresh@example.com" }));
    expect(fine.status).toBe(201);
  });

  it("refuses to queue a campaign to 0 recipients with no_recipients unless allow_empty is sent (item 4)", async () => {
    const ctx = await createClashContext({ withAdmin: true });
    const pid = ctx.fixture.projectA;
    // The fixture's only subscriber is on linux, so an android-only audience is empty.
    const created = await ctx.adminFetch(`/api/admin/projects/${pid}/campaigns`, jsonPost({ subject: "Nobody", body_md: "x", platform: "android" }));
    expect(created.status).toBe(201);
    const { id } = (await created.json()) as { id: string };

    const refused = await ctx.adminFetch(`/api/admin/projects/${pid}/campaigns/${id}/queue`, jsonPost({}));
    expect(refused.status).toBe(409);
    expect(await refused.json()).toMatchObject({ ok: false, error: "no_recipients" });
    const still = (await (await ctx.adminFetch(`/api/admin/projects/${pid}/campaigns/${id}`)).json()) as { campaign: { status: string } };
    expect(still.campaign.status).toBe("draft");

    // allow_empty must be exactly true; a truthy string does not count as confirmation.
    expect((await ctx.adminFetch(`/api/admin/projects/${pid}/campaigns/${id}/queue`, jsonPost({ allow_empty: "yes" }))).status).toBe(409);

    const confirmed = await ctx.adminFetch(`/api/admin/projects/${pid}/campaigns/${id}/queue`, jsonPost({ allow_empty: true }));
    expect(confirmed.status).toBe(200);
    expect(await confirmed.json()).toMatchObject({ ok: true, total: 0 });

    // A campaign with recipients still queues without any confirmation.
    const full = await ctx.adminFetch(`/api/admin/projects/${pid}/campaigns`, jsonPost({ subject: "Everyone", body_md: "x" }));
    const fullId = ((await full.json()) as { id: string }).id;
    const queued = await ctx.adminFetch(`/api/admin/projects/${pid}/campaigns/${fullId}/queue`, jsonPost({}));
    expect(queued.status).toBe(200);
    expect(((await queued.json()) as { total: number }).total).toBe(1);

    // Same rule on the legacy default-project route.
    const legacy = await ctx.adminFetch(`/api/admin/campaigns`, jsonPost({ subject: "Legacy nobody", body_md: "x", platform: "android" }));
    expect([200, 201]).toContain(legacy.status);
    const legacyId = ((await legacy.json()) as { id: string }).id;
    const legacyRefused = await ctx.adminFetch(`/api/admin/campaigns/${legacyId}/queue`, jsonPost({}));
    expect(legacyRefused.status).toBe(409);
    expect(await legacyRefused.json()).toMatchObject({ error: "no_recipients" });
    expect((await ctx.adminFetch(`/api/admin/campaigns/${legacyId}/queue`, jsonPost({ allow_empty: true }))).status).toBe(200);
  });

  it("counts the same messages in the volume series as in the Handed figure (item 7)", async () => {
    const ctx = await createClashContext({ withAdmin: true });
    const a = ctx.fixture.projectA;
    await env.DB.batch([
      env.DB.prepare("DELETE FROM delivery_events"),
      env.DB.prepare("DELETE FROM message_stats"),
      env.DB.prepare("DELETE FROM messages"),
    ]);
    const created = new Date(Date.now() - 3_600_000).toISOString();
    const bucket = `${created.slice(0, 13)}:00:00Z`;
    const statuses = ["outbox", "delivered", "bounced", "pending", "sending", "queued"];
    let n = 0;
    for (const status of statuses) {
      n += 1;
      const id = `cccccccc-0000-4000-8000-${String(n).padStart(12, "0")}`;
      await env.DB.batch([
        env.DB.prepare(
          `INSERT INTO messages (id, project_id, category_id, campaign_id, sender_id, connection_id, idempotency_key, status, attempts,
             to_address, subject, to_domain, created_at, updated_at)
           VALUES (?, ?, 'updates', ?, 'news', 'outbox-default', ?, ?, 1, ?, 'Hi', 'example.com', ?, ?)`,
        ).bind(id, a, ctx.fixture.sharedCampaignId, `idem-${id}`, status, `r${n}@example.com`, created, created),
        env.DB.prepare(
          `INSERT INTO message_stats (bucket_hour, project_id, category_id, connection_id, status, count) VALUES (?, ?, 'updates', 'outbox-default', ?, 1)
           ON CONFLICT(bucket_hour, project_id, category_id, connection_id, status) DO UPDATE SET count = count + 1`,
        ).bind(bucket, a, status),
      ]);
    }

    // Both series paths: the hourly rollup, and the per-message query used when a campaign is chosen.
    for (const query of ["period=7d", `period=7d&campaign=${ctx.fixture.sharedCampaignId}`]) {
      const res = await ctx.adminFetch(`/api/admin/projects/${a}/email/overview?${query}`);
      expect(res.status).toBe(200);
      const body = (await res.json()) as { current: { handed: number }; series: { status: string; count: number }[] };
      // outbox + delivered + bounced are handed; pending, sending and queued are still in flight.
      expect(body.current.handed).toBe(3);
      expect(body.series.reduce((sum, s) => sum + s.count, 0)).toBe(body.current.handed);
      expect(body.series.some((s) => ["pending", "sending", "queued"].includes(s.status))).toBe(false);
    }
  });

  describe("hosted no-JS subscribe form: Post/Redirect/Get (item 8)", () => {
    const formHeaders = (ip: string, extra: Record<string, string> = {}) => ({
      "content-type": "application/x-www-form-urlencoded",
      accept: "text/html",
      "cf-connecting-ip": ip,
      ...extra,
    });

    it("answers a successful POST with a 303 to the hosted result page, identical for new and existing addresses", async () => {
      const clash = await seedClashProjects();
      const post = (email: string, ip: string) =>
        SELF.fetch(`https://bydel.example.com/p/${clash.projectA}/v1/subscribe`, {
          method: "POST",
          headers: formHeaders(ip),
          body: new URLSearchParams({ email }).toString(),
          redirect: "manual",
        });

      const fresh = await post("prg-new@example.com", "10.0.9.1");
      const existing = await post(clash.sharedEmail, "10.0.9.2");
      const again = await post("prg-new@example.com", "10.0.9.3");
      for (const res of [fresh, existing, again]) {
        expect(res.status).toBe(303);
        expect(await res.text()).not.toContain("<form");
      }
      const location = fresh.headers.get("location");
      expect(location).toMatch(new RegExp(`^https://bydel\\.example\\.com/p/${clash.projectA}/subscribe\\?bydel=(check_email|done)$`));
      // Enumeration resistance: a known address gets exactly the same answer as a new one.
      expect(existing.headers.get("location")).toBe(location);
      expect(again.headers.get("location")).toBe(location);

      // The result page is a plain GET: reloading it shows the outcome and submits nothing.
      const page = await SELF.fetch(location!);
      expect(page.status).toBe(200);
      const html = await page.text();
      expect(html).toMatch(/Check your inbox|You are subscribed|subscribed/i);
      expect(html).not.toContain('action="/p/');
    });

    it("keeps errors on the error page (no redirect) and the redirect_to allowlist untouched", async () => {
      const clash = await seedClashProjects();
      const bad = await SELF.fetch(`https://bydel.example.com/p/${clash.projectA}/v1/subscribe`, {
        method: "POST",
        headers: formHeaders("10.0.9.10"),
        body: new URLSearchParams({ email: "not-an-email" }).toString(),
        redirect: "manual",
      });
      expect(bad.status).toBe(400);
      expect(bad.headers.get("location")).toBeNull();
      expect(await bad.text()).toContain("Could not subscribe");

      const evil = await SELF.fetch(`https://bydel.example.com/p/${clash.projectA}/v1/subscribe`, {
        method: "POST",
        headers: formHeaders("10.0.9.11"),
        body: new URLSearchParams({ email: "prg-evil@example.com", redirect_to: "https://evil.example.com/phish" }).toString(),
        redirect: "manual",
      });
      expect(evil.status).toBe(303);
      const loc = evil.headers.get("location") ?? "";
      expect(loc).not.toContain("evil.example.com");
      expect(loc.startsWith(`https://bydel.example.com/p/${clash.projectA}/subscribe?bydel=`)).toBe(true);
    });

    it("posts the unprefixed /subscribe page's form to the default project's /p/default/v1/subscribe", async () => {
      await setupTestDb();
      const page = await SELF.fetch("https://bydel.example.com/subscribe");
      expect(page.status).toBe(200);
      const html = await page.text();
      expect(html).toContain('action="/p/default/v1/subscribe"');

      // The strict /v1/* route keeps refusing to guess a project.
      const strict = await SELF.fetch("https://bydel.example.com/v1/subscribe", {
        method: "POST",
        headers: formHeaders("10.0.9.20"),
        body: new URLSearchParams({ email: "strict@example.com" }).toString(),
        redirect: "manual",
      });
      expect(strict.status).toBe(404);

      const res = await SELF.fetch("https://bydel.example.com/p/default/v1/subscribe", {
        method: "POST",
        headers: formHeaders("10.0.9.21"),
        body: new URLSearchParams({ email: "default-prg@example.com" }).toString(),
        redirect: "manual",
      });
      expect(res.status).toBe(303);
      expect(res.headers.get("location")).toMatch(/^https:\/\/bydel\.example\.com\/p\/default\/subscribe\?bydel=(check_email|done)$/);
    });
  });
});
