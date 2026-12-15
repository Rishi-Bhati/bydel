import { beforeEach, describe, expect, it } from "vitest";
import { firstRunCode } from "./helpers";
import { SELF, env } from "cloudflare:test";
import { ADMIN_CSP, ADMIN_HEADER } from "../src/http";
import { pkceS256Challenge } from "../src/routes/cli-auth";
import { seedClashProjects, type ClashFixture } from "./helpers";

const PASSWORD = "correct-horse-battery-staple-42";

function extractCookie(res: Response): string {
  return (res.headers.get("set-cookie") ?? "").split(";")[0] ?? "";
}

async function bootstrapAdminCookie(): Promise<string> {
  const login = await SELF.fetch("https://example.com/api/admin/login", {
    method: "POST",
    headers: { "content-type": "application/json", "cf-connecting-ip": "198.51.100.20" },
    body: JSON.stringify({ password: await firstRunCode() }),
  });
  expect(login.status).toBe(200);
  const firstCookie = extractCookie(login);
  const changed = await SELF.fetch("https://example.com/api/admin/password", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      cookie: firstCookie,
      [ADMIN_HEADER]: "1",
      "cf-connecting-ip": "198.51.100.20",
    },
    body: JSON.stringify({ current_password: await firstRunCode(), new_password: PASSWORD }),
  });
  expect(changed.status).toBe(200);
  return extractCookie(changed);
}

describe("22.2 CLI auth flows (approve page, PKCE localhost callback, device-code flow)", () => {
  let cookie: string;
  let fx: ClashFixture;

  beforeEach(async () => {
    fx = await seedClashProjects();
    await env.DB.batch([
      env.DB.prepare("DELETE FROM settings WHERE substr(key, 1, 6) = 'admin_'"),
      env.DB.prepare("DELETE FROM admin_sessions"),
      env.DB.prepare("DELETE FROM admin_tokens"),
      env.DB.prepare("DELETE FROM admin_cli_auth_codes"),
      env.DB.prepare("DELETE FROM admin_cli_device_codes"),
      env.DB.prepare("DELETE FROM admin_login_attempts"),
      env.DB.prepare("DELETE FROM rate_limits"),
    ]);
    cookie = await bootstrapAdminCookie();
  });

  it("serves GET /admin/cli-auth with admin styles and strict CSP (no inline scripts or styles)", async () => {
    const res = await SELF.fetch("https://example.com/admin/cli-auth?user_code=ABCD-EFGH");
    expect(res.status).toBe(200);
    expect(res.headers.get("content-security-policy")).toBe(ADMIN_CSP);
    expect(res.headers.get("x-frame-options")).toBe("DENY");
    expect(res.headers.get("x-robots-tag")).toBe("noindex, nofollow");

    const html = await res.text();
    expect(html).toContain('href="/admin/admin.css"');
    expect(html).toContain('src="/admin/theme.js"');
    expect(html).toContain('src="/admin/cli-auth.js"');
    // Strict CSP check: no inline <style>, no style="..." attribute, no inline <script> body
    expect(html).not.toMatch(/<style[\s>]/i);
    expect(html).not.toMatch(/\sstyle\s*=/i);
    expect(html).not.toMatch(/<script(?![^>]*\bsrc=)[^>]*>/i);
  });

  it("completes PKCE localhost-callback flow and rejects replay, wrong verifier, wrong state, and expired codes", async () => {
    const verifier = "dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk-extra-entropy-12345";
    const challenge = await pkceS256Challenge(verifier);
    const state = "random-state-value-1234567890";
    const redirectUri = "http://127.0.0.1:43210/callback";

    // Rejects non-localhost redirect URIs
    for (const badUri of [
      "https://evil.example.com/callback",
      "http://127.0.0.1:80/callback",
      "http://127.0.0.1:43210/wrong-path",
      "http://127.0.0.1:43210/callback?extra=1",
    ]) {
      const bad = await SELF.fetch("https://example.com/api/admin/cli-auth/approve", {
        method: "POST",
        headers: { "content-type": "application/json", cookie, [ADMIN_HEADER]: "1" },
        body: JSON.stringify({
          redirect_uri: badUri,
          state,
          code_challenge: challenge,
          code_challenge_method: "S256",
          label: "Laptop",
          scope: "draft",
        }),
      });
      expect(bad.status, badUri).toBe(400);
      expect(((await bad.json()) as { error: string }).error).toBe("invalid_redirect_uri");
    }

    // Approve valid PKCE request
    const approveRes = await SELF.fetch("https://example.com/api/admin/cli-auth/approve", {
      method: "POST",
      headers: { "content-type": "application/json", cookie, [ADMIN_HEADER]: "1" },
      body: JSON.stringify({
        redirect_uri: redirectUri,
        state,
        code_challenge: challenge,
        code_challenge_method: "S256",
        label: "Workstation CLI",
        scope: "draft",
        project_id: fx.projectA,
        expires_in: 3600,
      }),
    });
    expect(approveRes.status).toBe(200);
    const approved = (await approveRes.json()) as { ok: boolean; code: string; redirect_to: string };
    expect(approved.redirect_to).toContain(`${redirectUri}?code=`);
    expect(approved.redirect_to).toContain(`state=${encodeURIComponent(state)}`);

    // Wrong state -> rejected (code not consumed)
    const wrongState = await SELF.fetch("https://example.com/api/admin/cli-auth/exchange", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        code: approved.code,
        code_verifier: verifier,
        state: "wrong-state-value-0000000000",
        redirect_uri: redirectUri,
      }),
    });
    expect(wrongState.status).toBe(400);
    expect(((await wrongState.json()) as { error: string }).error).toBe("state_mismatch");

    // Wrong PKCE verifier -> rejected
    const wrongVerifier = await SELF.fetch("https://example.com/api/admin/cli-auth/exchange", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        code: approved.code,
        code_verifier: "wrong-verifier-with-sufficient-length-0123456789abcdef",
        state,
        redirect_uri: redirectUri,
      }),
    });
    expect(wrongVerifier.status).toBe(400);
    expect(((await wrongVerifier.json()) as { error: string }).error).toBe("invalid_code_verifier");

    // Wrong redirect_uri -> rejected
    const wrongUri = await SELF.fetch("https://example.com/api/admin/cli-auth/exchange", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        code: approved.code,
        code_verifier: verifier,
        state,
        redirect_uri: "http://127.0.0.1:43211/callback",
      }),
    });
    expect(wrongUri.status).toBe(400);
    expect(((await wrongUri.json()) as { error: string }).error).toBe("redirect_uri_mismatch");

    // Valid exchange -> mints scoped token
    const exchangeRes = await SELF.fetch("https://example.com/api/admin/cli-auth/exchange", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        code: approved.code,
        code_verifier: verifier,
        state,
        redirect_uri: redirectUri,
      }),
    });
    expect(exchangeRes.status).toBe(200);
    const exchanged = (await exchangeRes.json()) as {
      ok: boolean;
      token: string;
      record: { scope: string; project_id: string | null; label: string };
    };
    expect(exchanged.token.startsWith("bydel_at_")).toBe(true);
    expect(exchanged.record.scope).toBe("draft");
    expect(exchanged.record.project_id).toBe(fx.projectA);

    // Replay same code -> rejected with code_already_used
    const replay = await SELF.fetch("https://example.com/api/admin/cli-auth/exchange", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        code: approved.code,
        code_verifier: verifier,
        state,
        redirect_uri: redirectUri,
      }),
    });
    expect(replay.status).toBe(400);
    expect(((await replay.json()) as { error: string }).error).toBe("code_already_used");

    // Minted token authenticates on /whoami, and cannot itself call /cli-auth/approve
    const whoRes = await SELF.fetch("https://example.com/api/admin/whoami", {
      headers: { authorization: `Bearer ${exchanged.token}` },
    });
    expect(whoRes.status).toBe(200);
    const selfApprove = await SELF.fetch("https://example.com/api/admin/cli-auth/approve", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${exchanged.token}` },
      body: JSON.stringify({
        redirect_uri: redirectUri,
        state,
        code_challenge: challenge,
        label: "Escalation",
        scope: "admin",
      }),
    });
    expect(selfApprove.status).toBe(403);
    expect(((await selfApprove.json()) as { error: string }).error).toBe("session_required");

    // Expired code -> rejected with code_expired
    const approve2 = await SELF.fetch("https://example.com/api/admin/cli-auth/approve", {
      method: "POST",
      headers: { "content-type": "application/json", cookie, [ADMIN_HEADER]: "1" },
      body: JSON.stringify({
        redirect_uri: redirectUri,
        state,
        code_challenge: challenge,
        label: "Expiring",
        scope: "read",
      }),
    });
    const code2 = ((await approve2.json()) as { code: string }).code;
    await env.DB.prepare("UPDATE admin_cli_auth_codes SET expires_at = ?")
      .bind(Math.floor(Date.now() / 1000) - 5)
      .run();

    const expiredRes = await SELF.fetch("https://example.com/api/admin/cli-auth/exchange", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        code: code2,
        code_verifier: verifier,
        state,
        redirect_uri: redirectUri,
      }),
    });
    expect(expiredRes.status).toBe(400);
    expect(((await expiredRes.json()) as { error: string }).error).toBe("code_expired");
  });

  it("completes device-code flow with polling rate limit, approval, replay protection, denial, and expiry", async () => {
    const startRes = await SELF.fetch("https://example.com/api/admin/cli-auth/device/start", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ label: "SSH host", scope: "draft" }),
    });
    expect(startRes.status).toBe(200);
    const started = (await startRes.json()) as {
      ok: boolean;
      device_code: string;
      user_code: string;
      verification_uri: string;
      verification_uri_complete: string;
      expires_in: number;
      interval: number;
    };
    expect(started.user_code).toMatch(/^[A-Z0-9]{4}-[A-Z0-9]{4}$/);
    expect(started.verification_uri).toContain("/admin/cli-auth");
    expect(started.verification_uri_complete).toContain(started.user_code);

    // First poll -> 202 authorization_pending
    const poll1 = await SELF.fetch("https://example.com/api/admin/cli-auth/device/poll", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ device_code: started.device_code }),
    });
    expect(poll1.status).toBe(202);
    expect(((await poll1.json()) as { error: string }).error).toBe("authorization_pending");

    // Immediate second poll within interval -> 429 slow_down
    const pollFast = await SELF.fetch("https://example.com/api/admin/cli-auth/device/poll", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ device_code: started.device_code }),
    });
    expect(pollFast.status).toBe(429);
    expect(((await pollFast.json()) as { error: string }).error).toBe("slow_down");
    expect(Number(pollFast.headers.get("retry-after"))).toBeGreaterThanOrEqual(started.interval);

    // Approve device code as authenticated admin
    const approveRes = await SELF.fetch("https://example.com/api/admin/cli-auth/device/approve", {
      method: "POST",
      headers: { "content-type": "application/json", cookie, [ADMIN_HEADER]: "1" },
      body: JSON.stringify({
        user_code: started.user_code.toLowerCase(),
        label: "Approved SSH",
        scope: "read",
        project_id: fx.projectA,
      }),
    });
    expect(approveRes.status).toBe(200);

    // Simulate poll interval elapsed
    await env.DB.prepare("UPDATE admin_cli_device_codes SET last_polled_at = ?")
      .bind(Math.floor(Date.now() / 1000) - 10)
      .run();

    // Poll receives minted token once
    const pollOk = await SELF.fetch("https://example.com/api/admin/cli-auth/device/poll", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ device_code: started.device_code }),
    });
    expect(pollOk.status).toBe(200);
    const issued = (await pollOk.json()) as {
      ok: boolean;
      token: string;
      record: { scope: string; project_id: string | null; label: string };
    };
    expect(issued.token.startsWith("bydel_at_")).toBe(true);
    expect(issued.record.scope).toBe("read");
    expect(issued.record.project_id).toBe(fx.projectA);

    // Replay poll after consumption -> 400 code_already_used
    const pollReplay = await SELF.fetch("https://example.com/api/admin/cli-auth/device/poll", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ device_code: started.device_code }),
    });
    expect(pollReplay.status).toBe(400);
    expect(((await pollReplay.json()) as { error: string }).error).toBe("code_already_used");

    // Denial flow
    const start2 = (await (
      await SELF.fetch("https://example.com/api/admin/cli-auth/device/start", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ label: "Denied CLI" }),
      })
    ).json()) as { device_code: string; user_code: string };

    const denyRes = await SELF.fetch("https://example.com/api/admin/cli-auth/device/deny", {
      method: "POST",
      headers: { "content-type": "application/json", cookie, [ADMIN_HEADER]: "1" },
      body: JSON.stringify({ user_code: start2.user_code }),
    });
    expect(denyRes.status).toBe(200);

    const pollDenied = await SELF.fetch("https://example.com/api/admin/cli-auth/device/poll", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ device_code: start2.device_code }),
    });
    expect(pollDenied.status).toBe(403);
    expect(((await pollDenied.json()) as { error: string }).error).toBe("access_denied");

    // Expired device code flow
    const start3 = (await (
      await SELF.fetch("https://example.com/api/admin/cli-auth/device/start", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ label: "Expired CLI" }),
      })
    ).json()) as { device_code: string; user_code: string };

    await env.DB.prepare("UPDATE admin_cli_device_codes SET expires_at = ? WHERE user_code = ?")
      .bind(Math.floor(Date.now() / 1000) - 5, start3.user_code)
      .run();

    const pollExpired = await SELF.fetch("https://example.com/api/admin/cli-auth/device/poll", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ device_code: start3.device_code }),
    });
    expect(pollExpired.status).toBe(400);
    expect(((await pollExpired.json()) as { error: string }).error).toBe("expired_token");
  });

  it("lists pending CLI device authorizations for browser sessions only and excludes approved/denied/expired codes", async () => {
    // Unauthenticated -> 401
    const unauth = await SELF.fetch("https://example.com/api/admin/cli-auth/pending");
    expect(unauth.status).toBe(401);

    // Bearer admin token -> 403 session_required
    const minted = (await (
      await SELF.fetch("https://example.com/api/admin/tokens", {
        method: "POST",
        headers: { "content-type": "application/json", cookie, [ADMIN_HEADER]: "1" },
        body: JSON.stringify({ label: "Admin Script", scope: "admin" }),
      })
    ).json()) as { token: string };
    const withBearer = await SELF.fetch("https://example.com/api/admin/cli-auth/pending", {
      headers: { authorization: `Bearer ${minted.token}` },
    });
    expect(withBearer.status).toBe(403);
    expect(((await withBearer.json()) as { error: string }).error).toBe("session_required");

    // Start three device codes: one remains pending, one gets denied, one expires
    const startPending = (await (
      await SELF.fetch("https://example.com/api/admin/cli-auth/device/start", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ label: "Laptop CLI", scope: "draft", project_id: fx.projectA }),
      })
    ).json()) as { user_code: string };

    const startDenied = (await (
      await SELF.fetch("https://example.com/api/admin/cli-auth/device/start", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ label: "Denied CLI" }),
      })
    ).json()) as { user_code: string };

    const startExpired = (await (
      await SELF.fetch("https://example.com/api/admin/cli-auth/device/start", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ label: "Old CLI" }),
      })
    ).json()) as { user_code: string };

    await SELF.fetch("https://example.com/api/admin/cli-auth/device/deny", {
      method: "POST",
      headers: { "content-type": "application/json", cookie, [ADMIN_HEADER]: "1" },
      body: JSON.stringify({ user_code: startDenied.user_code }),
    });
    await env.DB.prepare("UPDATE admin_cli_device_codes SET expires_at = ? WHERE user_code = ?")
      .bind(Math.floor(Date.now() / 1000) - 5, startExpired.user_code)
      .run();

    const listRes = await SELF.fetch("https://example.com/api/admin/cli-auth/pending", {
      headers: { cookie },
    });
    expect(listRes.status).toBe(200);
    const body = (await listRes.json()) as {
      ok: boolean;
      pending: { user_code: string; label: string; scope: string; project_id: string | null; device_code_hash?: string }[];
    };
    expect(body.ok).toBe(true);
    expect(body.pending).toHaveLength(1);
    expect(body.pending[0]!.user_code).toBe(startPending.user_code);
    expect(body.pending[0]!.label).toBe("Laptop CLI");
    expect(body.pending[0]!.scope).toBe("draft");
    expect(body.pending[0]!.project_id).toBe(fx.projectA);
    expect(body.pending[0]!.device_code_hash).toBeUndefined();
  });

  it("rejects non-loopback redirect_uri on GET /admin/cli-auth and accepts 127.0.0.1, [::1], and localhost", async () => {
    for (const badUri of [
      "https://evil.example.com/phish",
      "http://evil.example.com:43210/callback",
      "javascript:alert(1)",
      "http://127.0.0.1:80/callback",
      "http://127.0.0.1:43210/other",
    ]) {
      const res = await SELF.fetch(
        `https://example.com/admin/cli-auth?redirect_uri=${encodeURIComponent(badUri)}&state=1234567890123456&code_challenge=aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa`,
      );
      expect(res.status, badUri).toBe(400);
      const htmlText = await res.text();
      expect(htmlText).not.toContain("/admin/cli-auth.js");
      expect(htmlText).not.toContain("cli-deny-btn");
    }

    for (const goodUri of [
      "http://127.0.0.1:43210/callback",
      "http://[::1]:43210/callback",
      "http://localhost:43210/callback",
    ]) {
      const res = await SELF.fetch(
        `https://example.com/admin/cli-auth?redirect_uri=${encodeURIComponent(goodUri)}&state=1234567890123456&code_challenge=aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa`,
      );
      expect(res.status, goodUri).toBe(200);
    }
  });

  it("F4-1: device-code flow carries sanitized, escaped label, scope, and project to the approve page and minted token", async () => {
    const startRes = await SELF.fetch("https://example.com/api/admin/cli-auth/device/start", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        label: '  my-laptop <script>"x"\n\t  ',
        scope: "read",
        project_id: fx.projectA,
      }),
    });
    expect(startRes.status).toBe(200);
    const started = (await startRes.json()) as {
      device_code: string;
      user_code: string;
      verification_uri_complete: string;
    };
    const verifyUrl = new URL(started.verification_uri_complete);
    expect(verifyUrl.searchParams.get("user_code")).toBe(started.user_code);
    expect(verifyUrl.searchParams.get("label")).toBe('my-laptop <script>"x"');
    expect(verifyUrl.searchParams.get("scope")).toBe("read");
    expect(verifyUrl.searchParams.get("project")).toBe(fx.projectA);

    // Approve page pre-fills and HTML-escapes the label, and sets the default scope
    const pageRes = await SELF.fetch(started.verification_uri_complete);
    expect(pageRes.status).toBe(200);
    const pageHtml = await pageRes.text();
    expect(pageHtml).toContain('value="my-laptop &lt;script&gt;&quot;x&quot;"');
    expect(pageHtml).not.toContain("<script>");
    expect(pageHtml).toContain('data-default="read"');

    // Overly long or invalid query params on GET /admin/cli-auth are length-capped and validated
    const longLabel = "A".repeat(150);
    const capRes = await SELF.fetch(
      `https://example.com/admin/cli-auth?user_code=${encodeURIComponent(started.user_code)}&label=${encodeURIComponent(longLabel)}&scope=bogus`,
    );
    expect(capRes.status).toBe(200);
    const capHtml = await capRes.text();
    expect(capHtml).toContain(`value="${"A".repeat(80)}"`);
    expect(capHtml).not.toContain("A".repeat(81));
    expect(capHtml).toContain('data-default="draft"');

    // Approving without explicitly sending label preserves the started device label
    const approveRes = await SELF.fetch("https://example.com/api/admin/cli-auth/device/approve", {
      method: "POST",
      headers: { "content-type": "application/json", cookie, [ADMIN_HEADER]: "1" },
      body: JSON.stringify({
        user_code: started.user_code,
        scope: "read",
        project_id: fx.projectA,
      }),
    });
    expect(approveRes.status).toBe(200);

    const pollRes = await SELF.fetch("https://example.com/api/admin/cli-auth/device/poll", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ device_code: started.device_code }),
    });
    expect(pollRes.status).toBe(200);
    const polled = (await pollRes.json()) as {
      ok: boolean;
      token: string;
      record: { label: string; scope: string; project_id: string | null };
    };
    expect(polled.ok).toBe(true);
    expect(polled.record.label).toBe('my-laptop <script>"x"');
    expect(polled.record.scope).toBe("read");
    expect(polled.record.project_id).toBe(fx.projectA);
  });
});
