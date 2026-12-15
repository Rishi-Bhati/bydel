import { beforeEach, describe, expect, it } from "vitest";
import { firstRunCode } from "./helpers";
import { SELF, env } from "cloudflare:test";
import { ADMIN_HEADER } from "../src/http";
import { ADMIN_SETTING_KEYS, scope, writeAdminSettings } from "../src/data";
import { setupTestDb } from "./helpers";

const NEW_PW = "fresh-instance-password-2026";

function extractCookie(res: Response): string {
  return (res.headers.get("set-cookie") ?? "").split(";")[0] ?? "";
}

describe("H11: /setup first-run flow (routes, 1-hour token, Precision page, test email, post-setup lock)", () => {
  beforeEach(async () => {
    await setupTestDb();
    await env.DB.batch([
      env.DB.prepare("DELETE FROM settings WHERE substr(key, 1, 6) = 'admin_'"),
      env.DB.prepare("DELETE FROM admin_sessions"),
      env.DB.prepare("DELETE FROM admin_login_attempts"),
      env.DB.prepare("DELETE FROM mail_outbox"),
      env.DB.prepare("DELETE FROM rate_limits"),
      env.DB.prepare("UPDATE instance SET setup_done_at = NULL, name = 'Bydel', public_url = 'https://example.com'"),
      env.DB.prepare("DELETE FROM categories WHERE project_id = 'acme'"),
      env.DB.prepare("DELETE FROM layouts WHERE project_id = 'acme'"),
      env.DB.prepare("DELETE FROM senders WHERE project_id = 'acme'"),
      env.DB.prepare("DELETE FROM projects WHERE id = 'acme'"),
    ]);
  });

  it("walks a fresh instance from default password to a sent test email and locks /setup on completion", async () => {
    // 1. GET /setup serves Precision-styled HTML with strict Admin CSP
    const pageRes = await SELF.fetch("https://example.com/setup");
    expect(pageRes.status).toBe(200);
    const pageHtml = await pageRes.text();
    expect(pageHtml).toContain("/admin/admin.css");
    expect(pageHtml).toContain("/setup/setup.js");
    expect(pageRes.headers.get("content-security-policy")).toContain("frame-ancestors 'none'");
    expect(pageRes.headers.get("content-security-policy")).not.toContain("unsafe-inline");
    expect(pageRes.headers.get("x-frame-options")).toBe("DENY");

    // 2. Sign in with default password 'bydel'
    const loginRes = await SELF.fetch("https://example.com/api/admin/login", {
      method: "POST",
      headers: { "content-type": "application/json", "cf-connecting-ip": "198.51.100.70" },
      body: JSON.stringify({ password: await firstRunCode() }),
    });
    expect(loginRes.status).toBe(200);
    const defaultCookie = extractCookie(loginRes);

    // /setup/status works while default password is active, reporting must_change_password: true
    const stBefore = await SELF.fetch("https://example.com/api/admin/setup/status", {
      headers: { cookie: defaultCookie },
    });
    expect(stBefore.status).toBe(200);
    const stBeforeBody = (await stBefore.json()) as {
      ok: boolean;
      setup_done: boolean;
      must_change_password: boolean;
      adapters: { kind: string }[];
    };
    expect(stBeforeBody.ok).toBe(true);
    expect(stBeforeBody.setup_done).toBe(false);
    expect(stBeforeBody.must_change_password).toBe(true);
    expect(stBeforeBody.adapters.some((a) => a.kind === "outbox")).toBe(true);

    // Other setup write routes are blocked until default password is changed
    const blockedInst = await SELF.fetch("https://example.com/api/admin/setup/instance", {
      method: "POST",
      headers: { "content-type": "application/json", cookie: defaultCookie, [ADMIN_HEADER]: "1" },
      body: JSON.stringify({ name: "My Bydel", public_url: "https://mail.example.com" }),
    });
    expect(blockedInst.status).toBe(403);
    expect(await blockedInst.json()).toEqual({ ok: false, error: "password_change_required" });

    // 3. Change password
    const pwRes = await SELF.fetch("https://example.com/api/admin/password", {
      method: "POST",
      headers: { "content-type": "application/json", cookie: defaultCookie, [ADMIN_HEADER]: "1" },
      body: JSON.stringify({ current_password: await firstRunCode(), new_password: NEW_PW }),
    });
    expect(pwRes.status).toBe(200);
    const cookie = extractCookie(pwRes);

    // 4. Configure instance name & public URL
    const instRes = await SELF.fetch("https://example.com/api/admin/setup/instance", {
      method: "POST",
      headers: { "content-type": "application/json", cookie, [ADMIN_HEADER]: "1" },
      body: JSON.stringify({ name: "Acme Mail", public_url: "https://mail.example.com" }),
    });
    expect(instRes.status).toBe(200);
    const instBody = (await instRes.json()) as { instance: { name: string; public_url: string } };
    expect(instBody.instance.name).toBe("Acme Mail");
    expect(instBody.instance.public_url).toBe("https://mail.example.com");

    // 5. Configure first delivery connection (outbox) + run Test
    const connRes = await SELF.fetch("https://example.com/api/admin/setup/connection", {
      method: "POST",
      headers: { "content-type": "application/json", cookie, [ADMIN_HEADER]: "1" },
      body: JSON.stringify({
        adapter: "outbox",
        label: "Local Outbox",
        set_default: true,
        test: true,
      }),
    });
    expect(connRes.status).toBe(200);
    const connBody = (await connRes.json()) as {
      ok: boolean;
      connection: { id: string; adapter: string; is_default: boolean };
      check: { ok: boolean };
    };
    expect(connBody.ok).toBe(true);
    expect(connBody.connection.adapter).toBe("outbox");
    expect(connBody.connection.is_default).toBe(true);
    expect(connBody.check.ok).toBe(true);

    // 6. Create first project from preset ('newsletter') with sender
    const projRes = await SELF.fetch("https://example.com/api/admin/setup/project", {
      method: "POST",
      headers: { "content-type": "application/json", cookie, [ADMIN_HEADER]: "1" },
      body: JSON.stringify({
        id: "acme",
        name: "Acme Dispatch",
        preset: "newsletter",
        from_name: "Acme Dispatch",
        from_address: "dispatch@example.com",
        reply_to: "reply@example.com",
      }),
    });
    expect(projRes.status).toBe(201);
    const projBody = (await projRes.json()) as {
      ok: boolean;
      project: { id: string; name: string };
      sender: { from_address: string };
    };
    expect(projBody.project.id).toBe("acme");
    expect(projBody.sender.from_address).toBe("dispatch@example.com");

    // 7. Send test email through the new project
    const testMailRes = await SELF.fetch("https://example.com/api/admin/setup/test-email", {
      method: "POST",
      headers: { "content-type": "application/json", cookie, [ADMIN_HEADER]: "1" },
      body: JSON.stringify({ to: "owner@example.com", project_id: "acme" }),
    });
    expect(testMailRes.status).toBe(200);
    const testMailBody = (await testMailRes.json()) as {
      ok: boolean;
      project_id: string;
      outcome: { ok: boolean; status: string };
    };
    expect(testMailBody.ok).toBe(true);
    expect(testMailBody.project_id).toBe("acme");

    // Setup test email must be stored with category/purpose "test", not "confirm".
    const msgRow = await env.DB.prepare(
      "SELECT category_id, to_address FROM messages WHERE project_id = ? ORDER BY created_at DESC LIMIT 1",
    )
      .bind("acme")
      .first<{ category_id: string; to_address: string }>();
    expect(msgRow?.to_address).toBe("owner@example.com");
    expect(msgRow?.category_id).toBe("test");
    expect(testMailBody.outcome.ok).toBe(true);

    // Verify test email landed in acme's outbox (and NOT default's outbox)
    const acmeOutbox = await scope(env, "acme").listOutbox(10);
    expect(acmeOutbox.some((m) => m.to_address === "owner@example.com")).toBe(true);
    const defOutbox = await scope(env, "default").listOutbox(10);
    expect(defOutbox.some((m) => m.to_address === "owner@example.com")).toBe(false);

    // 8. Complete setup -> locks /setup and /api/admin/setup/*
    const completeRes = await SELF.fetch("https://example.com/api/admin/setup/complete", {
      method: "POST",
      headers: { "content-type": "application/json", cookie, [ADMIN_HEADER]: "1" },
      body: JSON.stringify({}),
    });
    expect(completeRes.status).toBe(200);
    const completeBody = (await completeRes.json()) as { ok: boolean; setup_done_at: string };
    expect(completeBody.setup_done_at).toBeTruthy();

    // GET /setup now returns 410 Gone
    const lockedPage = await SELF.fetch("https://example.com/setup");
    expect(lockedPage.status).toBe(410);
    expect(await lockedPage.text()).toContain("Setup is already complete");

    // POST /api/admin/setup/* returns 410 setup_already_done
    const lockedApi = await SELF.fetch("https://example.com/api/admin/setup/instance", {
      method: "POST",
      headers: { "content-type": "application/json", cookie, [ADMIN_HEADER]: "1" },
      body: JSON.stringify({ name: "Late", public_url: "https://late.example.com" }),
    });
    expect(lockedApi.status).toBe(410);
    expect(await lockedApi.json()).toMatchObject({ ok: false, error: "setup_already_done" });
  });

  it("enforces 1-hour expiry and invalid-token rejection on one-time /setup?token= links", async () => {
    const loginRes = await SELF.fetch("https://example.com/api/admin/login", {
      method: "POST",
      headers: { "content-type": "application/json", "cf-connecting-ip": "198.51.100.71" },
      body: JSON.stringify({ password: await firstRunCode() }),
    });
    const pwRes = await SELF.fetch("https://example.com/api/admin/password", {
      method: "POST",
      headers: { "content-type": "application/json", cookie: extractCookie(loginRes), [ADMIN_HEADER]: "1" },
      body: JSON.stringify({ current_password: await firstRunCode(), new_password: NEW_PW }),
    });
    const cookie = extractCookie(pwRes);

    // Mint a 1-hour setup token
    const tokRes = await SELF.fetch("https://example.com/api/admin/setup/token", {
      method: "POST",
      headers: { cookie, [ADMIN_HEADER]: "1" },
    });
    expect(tokRes.status).toBe(200);
    const tokBody = (await tokRes.json()) as { token: string; expires_at: number; url: string };
    expect(tokBody.token).toMatch(/^[a-f0-9]{48}$/);
    expect(tokBody.url).toContain(`/setup?token=${tokBody.token}`);

    // Valid token -> 200
    const okPage = await SELF.fetch(`https://example.com/setup?token=${tokBody.token}`);
    expect(okPage.status).toBe(200);

    // Wrong token -> 403
    const badPage = await SELF.fetch("https://example.com/setup?token=deadbeef");
    expect(badPage.status).toBe(403);

    // Expired token -> 410
    await writeAdminSettings(env, [[ADMIN_SETTING_KEYS.setupTokenExpiresAt, "1000"]]);
    const expPage = await SELF.fetch(`https://example.com/setup?token=${tokBody.token}`);
    expect(expPage.status).toBe(410);
    expect(await expPage.text()).toContain("expired");
  });
});
