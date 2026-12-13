/**
 * Tests for Task H15: Project Send API (design/12-send-api.md, rule 11.4.9).
 * Covers per-project API key management, POST /{p}/v1/send rendering & immediate delivery,
 * idempotency, category refusal (topic, important, system, unlisted, disabled), and safety rules.
 */
import { beforeEach, describe, expect, it } from "vitest";
import { SELF, env } from "cloudflare:test";
import { DEFAULT_ADMIN_PASSWORD } from "../src/auth";
import { addSuppression, scope } from "../src/data";
import { createValidatedCategory, upsertValidatedTemplate } from "../src/email-config";
import { createProjectApiKey, hashApiKey } from "../src/send-api";
import { seedClashProjects, type ClashFixture } from "./helpers";

const ADMIN_COOKIE_RE = /bydel_admin=([^;]+)/;
const TEST_PASSWORD = "send-api-admin-password-2026";

async function adminLogin(): Promise<string> {
  await env.DB.prepare(
    "DELETE FROM settings WHERE key IN ('admin_password_hash', 'admin_password_set_at')",
  ).run();
  const loginRes = await SELF.fetch("https://example.com/api/newsletter/admin/login", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ password: DEFAULT_ADMIN_PASSWORD }),
  });
  const loginCookie = ADMIN_COOKIE_RE.exec(loginRes.headers.get("set-cookie") ?? "")![1]!;
  const changeRes = await SELF.fetch("https://example.com/api/newsletter/admin/password", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      cookie: `bydel_admin=${loginCookie}`,
      "x-bydel-admin": "1",
    },
    body: JSON.stringify({
      current_password: DEFAULT_ADMIN_PASSWORD,
      new_password: TEST_PASSWORD,
    }),
  });
  const newCookie = ADMIN_COOKIE_RE.exec(changeRes.headers.get("set-cookie") ?? "")![1]!;
  return `bydel_admin=${newCookie}`;
}

function adminReq(cookie: string, method: string, body?: unknown): RequestInit {
  return {
    method,
    headers: {
      cookie,
      "x-bydel-admin": "1",
      ...(body !== undefined ? { "content-type": "application/json" } : {}),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  };
}

describe("Task H15: Project Send API & Per-Project API Keys", () => {
  let fixture: ClashFixture;
  let cookie: string;

  beforeEach(async () => {
    fixture = await seedClashProjects();
    await env.DB.batch([
      env.DB.prepare("DELETE FROM rate_limits"),
      env.DB.prepare("DELETE FROM suppressions"),
      env.DB.prepare("DELETE FROM messages"),
      env.DB.prepare("DELETE FROM send_counts"),
      env.DB.prepare("DELETE FROM config_history"),
    ]);
    cookie = await adminLogin();

    // Seed transactional + important + system categories in projectA
    const dbA = scope(env, fixture.projectA);
    await createValidatedCategory(env, fixture.projectA, {
      id: "receipts",
      type: "transactional",
      label: "Receipts",
      description: "Payment receipts",
      priority: "immediate",
    });
    await createValidatedCategory(env, fixture.projectA, {
      id: "login_links",
      type: "transactional",
      label: "Sign-in links",
      description: "One-time sign-in links",
      priority: "immediate",
    });
    await createValidatedCategory(env, fixture.projectA, {
      id: "security_notices",
      type: "important",
      label: "Security notices",
      description: "Critical advisories",
      priority: "normal",
    });
    await dbA.createCategory({
      id: "confirm",
      type: "system",
      label: "Confirm",
      priority: "immediate",
      builtin: true,
    });

    const tplRes = await upsertValidatedTemplate(env, fixture.projectA, {
      categoryId: "receipts",
      subject: "Receipt #{{vars.order.id}} from {{brand.wordmark}}",
      preheader: "Total {{vars.amount}}",
      bodyMd: "Hello **{{vars.customer}}**,\n\nYour order `{{vars.order.id}}` for {{vars.amount}} is paid.",
    });
    expect(tplRes.ok).toBe(true);
  });

  it("manages per-project API keys: hashes at rest, returns plaintext once, lists/updates/revokes/deletes", async () => {
    const createRes = await SELF.fetch(
      `https://example.com/api/newsletter/admin/api-keys?project=${fixture.projectA}`,
      adminReq(cookie, "POST", { label: "Checkout Service", categories: ["receipts"] }),
    );
    expect(createRes.status).toBe(201);
    const created = (await createRes.json()) as {
      ok: boolean;
      api_key: {
        id: string;
        project_id: string;
        label: string;
        key_prefix: string;
        categories: string[];
        active: boolean;
        key_hash?: string;
      };
      key: string;
    };
    expect(created.ok).toBe(true);
    expect(created.key.startsWith("bydel_sk_")).toBe(true);
    expect(created.api_key.label).toBe("Checkout Service");
    expect(created.api_key.key_prefix).toBe(created.key.slice(0, 16));
    expect(created.api_key.categories).toEqual(["receipts"]);
    expect(created.api_key.active).toBe(true);
    expect(created.api_key.key_hash).toBeUndefined();

    // Stored in DB as SHA-256 hash, never plaintext
    const dbRow = await scope(env, fixture.projectA).getApiKey(created.api_key.id);
    expect(dbRow).not.toBeNull();
    expect(dbRow!.key_hash).toBe(await hashApiKey(created.key));
    expect(dbRow!.key_hash).not.toContain(created.key);

    // Config history does not leak plaintext key or hash
    const hist = await env.DB.prepare("SELECT after_json FROM config_history WHERE entity = 'api_key'")
      .all<{ after_json: string }>();
    expect(hist.results?.length).toBeGreaterThanOrEqual(1);
    expect(hist.results?.[0]?.after_json).not.toContain(created.key);
    expect(hist.results?.[0]?.after_json).not.toContain(dbRow!.key_hash);

    // List and GET never return plaintext key or hash
    const listRes = await SELF.fetch(
      `https://example.com/api/newsletter/admin/api-keys?project=${fixture.projectA}`,
      adminReq(cookie, "GET"),
    );
    expect(listRes.status).toBe(200);
    const listBody = (await listRes.json()) as { ok: boolean; rows: Record<string, unknown>[] };
    expect(listBody.rows).toHaveLength(1);
    expect(listBody.rows[0]?.key).toBeUndefined();
    expect(listBody.rows[0]?.key_hash).toBeUndefined();

    // PATCH updates label and categories
    const patchRes = await SELF.fetch(
      `https://example.com/api/newsletter/admin/api-keys/${created.api_key.id}?project=${fixture.projectA}`,
      adminReq(cookie, "PATCH", { label: "Billing v2", categories: ["receipts", "login_links"] }),
    );
    expect(patchRes.status).toBe(200);
    const patched = (await patchRes.json()) as { api_key: { label: string; categories: string[] } };
    expect(patched.api_key.label).toBe("Billing v2");
    expect(patched.api_key.categories).toEqual(["receipts", "login_links"]);

    // Revoke marks active=false and blocks further PATCH
    const revokeRes = await SELF.fetch(
      `https://example.com/api/newsletter/admin/api-keys/${created.api_key.id}/revoke?project=${fixture.projectA}`,
      adminReq(cookie, "POST", {}),
    );
    expect(revokeRes.status).toBe(200);
    const revoked = (await revokeRes.json()) as { api_key: { active: boolean; revoked_at: string | null } };
    expect(revoked.api_key.active).toBe(false);
    expect(revoked.api_key.revoked_at).toBeTruthy();

    const patchRevoked = await SELF.fetch(
      `https://example.com/api/newsletter/admin/api-keys/${created.api_key.id}?project=${fixture.projectA}`,
      adminReq(cookie, "PATCH", { label: "Should Fail" }),
    );
    expect(patchRevoked.status).toBe(409);

    // Delete removes key
    const delRes = await SELF.fetch(
      `https://example.com/api/newsletter/admin/api-keys/${created.api_key.id}?project=${fixture.projectA}`,
      adminReq(cookie, "DELETE"),
    );
    expect(delRes.status).toBe(200);
    expect(await scope(env, fixture.projectA).getApiKey(created.api_key.id)).toBeNull();
  });

  it("refuses creating or updating API keys with topic, important, system, empty, or unknown categories", async () => {
    for (const [categories, expectedErr] of [
      [[], "categories_required"],
      [[fixture.sharedCategoryId], "category_not_transactional"], // topic
      [["security_notices"], "category_not_transactional"], // important
      [["confirm"], "category_not_transactional"], // system
      [["does_not_exist"], "category_not_found"],
    ] as const) {
      const res = await SELF.fetch(
        `https://example.com/api/newsletter/admin/api-keys?project=${fixture.projectA}`,
        adminReq(cookie, "POST", { label: "Bad Key", categories }),
      );
      expect(res.status).toBe(400);
      const body = (await res.json()) as { ok: boolean; error: string };
      expect(body.ok).toBe(false);
      expect(body.error).toBe(expectedErr);
    }
  });

  it("sends transactional email via POST /{p}/v1/send with vars, layout, idempotency, and reaches unsubscribed/non-subscribers", async () => {
    const keyRes = await createProjectApiKey(env, fixture.projectA, {
      label: "Receipts Key",
      categories: ["receipts"],
    });
    expect(keyRes.ok).toBe(true);
    if (!keyRes.ok) return;

    // Unsubscribe sharedEmail in projectA to prove transactional mail still reaches unsubscribed (rule 11.4.3)
    await scope(env, fixture.projectA).unsubscribeSubscriber(
      fixture.sharedSubscriberId,
      "2026-12-14T00:00:00.000Z",
    );

    const res1 = await SELF.fetch(`https://example.com/p/${fixture.projectA}/v1/send`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${keyRes.key}`,
      },
      body: JSON.stringify({
        category: "receipts",
        to: fixture.sharedEmail,
        vars: {
          customer: "<script>Ada</script>",
          amount: "$42.00",
          order: { id: "INV-1001" },
        },
        idempotency_key: "inv-1001-attempt",
      }),
    });
    expect(res1.status).toBe(200);
    const body1 = (await res1.json()) as {
      ok: boolean;
      message_id: string;
      status: string;
      idempotent: boolean;
    };
    expect(body1.ok).toBe(true);
    expect(body1.message_id).toBeTruthy();
    expect(body1.status).toBe("outbox");
    expect(body1.idempotent).toBe(false);

    // Check rendered outbox message: vars interpolated, HTML escaped, no List-Unsubscribe header (rule 11.4.4)
    const outboxList = await scope(env, fixture.projectA).listOutbox(10);
    expect(outboxList).toHaveLength(1);
    const item = await scope(env, fixture.projectA).getOutboxItem(outboxList[0]!.id);
    expect(item?.subject).toBe("Receipt #INV-1001 from Alpha");
    expect(item?.html).toContain("&lt;script&gt;Ada&lt;/script&gt;");
    expect(item?.html).not.toContain("<script>");
    expect(item?.html).toContain("$42.00");
    expect(item?.text).toContain("INV-1001");
    expect(JSON.parse(item?.headers ?? "{}")).toEqual({});

    // last_used_at was recorded
    const updatedKey = await scope(env, fixture.projectA).getApiKey(keyRes.apiKey.id);
    expect(updatedKey?.last_used_at).toBeTruthy();

    // Idempotent retry with same idempotency_key does not send a second email
    const res2 = await SELF.fetch(`https://example.com/p/${fixture.projectA}/v1/send`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${keyRes.key}`,
      },
      body: JSON.stringify({
        category: "receipts",
        to: fixture.sharedEmail,
        vars: { customer: "Ada", amount: "$42.00", order: { id: "INV-1001" } },
        idempotency_key: "inv-1001-attempt",
      }),
    });
    expect(res2.status).toBe(200);
    const body2 = (await res2.json()) as { ok: boolean; message_id: string; idempotent: boolean };
    expect(body2.ok).toBe(true);
    expect(body2.idempotent).toBe(true);
    expect(body2.message_id).toBe(body1.message_id);
    expect(await scope(env, fixture.projectA).listOutbox(10)).toHaveLength(1);

    // Non-subscriber via host-mapped custom domain and X-API-Key header
    const res3 = await SELF.fetch("https://alpha.example.com/v1/send", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-api-key": keyRes.key,
      },
      body: JSON.stringify({
        category: "receipts",
        to: "non-subscriber@example.com",
        vars: { customer: "Grace", amount: "$19.00", order: { id: "INV-1002" } },
      }),
    });
    expect(res3.status).toBe(200);
    expect(await scope(env, fixture.projectA).listOutbox(10)).toHaveLength(2);
  });

  it("refuses topic, important, system, disabled, unlisted, and unknown categories on POST /{p}/v1/send", async () => {
    const keyRes = await createProjectApiKey(env, fixture.projectA, {
      label: "Receipts Only",
      categories: ["receipts"],
    });
    expect(keyRes.ok).toBe(true);
    if (!keyRes.ok) return;

    // Force-insert topic/important/system into the DB row to prove /v1/send STILL refuses them (defense-in-depth, rule 11.4.9)
    await env.DB.prepare("UPDATE project_api_keys SET categories = ? WHERE project_id = ? AND id = ?")
      .bind(
        JSON.stringify(["receipts", fixture.sharedCategoryId, "security_notices", "confirm"]),
        fixture.projectA,
        keyRes.apiKey.id,
      )
      .run();

    // 1. topic refused
    const topicRes = await SELF.fetch(`https://example.com/p/${fixture.projectA}/v1/send`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${keyRes.key}` },
      body: JSON.stringify({ category: fixture.sharedCategoryId, to: "user@example.com" }),
    });
    expect(topicRes.status).toBe(403);
    expect(((await topicRes.json()) as { error: string }).error).toBe("category_not_transactional");

    // 2. important refused
    const importantRes = await SELF.fetch(`https://example.com/p/${fixture.projectA}/v1/send`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${keyRes.key}` },
      body: JSON.stringify({ category: "security_notices", to: "user@example.com" }),
    });
    expect(importantRes.status).toBe(403);
    expect(((await importantRes.json()) as { error: string }).error).toBe("category_not_transactional");

    // 3. system refused
    const systemRes = await SELF.fetch(`https://example.com/p/${fixture.projectA}/v1/send`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${keyRes.key}` },
      body: JSON.stringify({ category: "confirm", to: "user@example.com" }),
    });
    expect(systemRes.status).toBe(403);
    expect(((await systemRes.json()) as { error: string }).error).toBe("category_not_transactional");

    // 4. unlisted transactional category refused
    const unlistedRes = await SELF.fetch(`https://example.com/p/${fixture.projectA}/v1/send`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${keyRes.key}` },
      body: JSON.stringify({ category: "login_links", to: "user@example.com" }),
    });
    expect(unlistedRes.status).toBe(403);
    expect(((await unlistedRes.json()) as { error: string }).error).toBe("category_not_allowed");

    // 5. unknown category -> 404
    const unknownRes = await SELF.fetch(`https://example.com/p/${fixture.projectA}/v1/send`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${keyRes.key}` },
      body: JSON.stringify({ category: "nonexistent", to: "user@example.com" }),
    });
    expect(unknownRes.status).toBe(404);
    expect(((await unknownRes.json()) as { error: string }).error).toBe("category_not_found");

    // 6. disabled transactional category -> 403 category_disabled
    await scope(env, fixture.projectA).updateCategory("receipts", { enabled: false });
    const disabledRes = await SELF.fetch(`https://example.com/p/${fixture.projectA}/v1/send`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${keyRes.key}` },
      body: JSON.stringify({ category: "receipts", to: "user@example.com" }),
    });
    expect(disabledRes.status).toBe(403);
    expect(((await disabledRes.json()) as { error: string }).error).toBe("category_disabled");

    expect(await scope(env, fixture.projectA).listOutbox(10)).toHaveLength(0);
  });

  it("enforces auth, revocation, single recipient, global suppression, sender check, and template presence", async () => {
    const keyRes = await createProjectApiKey(env, fixture.projectA, {
      label: "Safety Key",
      categories: ["receipts", "login_links"],
    });
    expect(keyRes.ok).toBe(true);
    if (!keyRes.ok) return;

    // Missing auth -> 401
    const noAuth = await SELF.fetch(`https://example.com/p/${fixture.projectA}/v1/send`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ category: "receipts", to: "user@example.com" }),
    });
    expect(noAuth.status).toBe(401);

    // Wrong method -> 405
    const getRes = await SELF.fetch(`https://example.com/p/${fixture.projectA}/v1/send`, {
      method: "GET",
      headers: { authorization: `Bearer ${keyRes.key}` },
    });
    expect(getRes.status).toBe(405);

    // Multiple recipients (array or comma list) -> 400 transactional_single_recipient_only
    for (const badTo of [["a@example.com", "b@example.com"], "a@example.com, b@example.com"]) {
      const multiRes = await SELF.fetch(`https://example.com/p/${fixture.projectA}/v1/send`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${keyRes.key}` },
        body: JSON.stringify({ category: "receipts", to: badTo }),
      });
      expect(multiRes.status).toBe(400);
      expect(((await multiRes.json()) as { error: string }).error).toBe("transactional_single_recipient_only");
    }

    // Invalid vars -> 400 invalid_vars
    const badVars = await SELF.fetch(`https://example.com/p/${fixture.projectA}/v1/send`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${keyRes.key}` },
      body: JSON.stringify({ category: "receipts", to: "user@example.com", vars: ["not-an-object"] }),
    });
    expect(badVars.status).toBe(400);
    expect(((await badVars.json()) as { error: string }).error).toBe("invalid_vars");

    // Missing template -> 400 template_not_configured
    const noTpl = await SELF.fetch(`https://example.com/p/${fixture.projectA}/v1/send`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${keyRes.key}` },
      body: JSON.stringify({ category: "login_links", to: "user@example.com" }),
    });
    expect(noTpl.status).toBe(400);
    expect(((await noTpl.json()) as { error: string }).error).toBe("template_not_configured");

    // Suppressed address -> 422 suppressed (rule 11.4.3)
    await addSuppression(env, "suppressed@example.com", "bounce", fixture.projectA);
    const suppRes = await SELF.fetch(`https://example.com/p/${fixture.projectA}/v1/send`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${keyRes.key}` },
      body: JSON.stringify({ category: "receipts", to: "suppressed@example.com" }),
    });
    expect(suppRes.status).toBe(422);
    expect(((await suppRes.json()) as { error: string }).error).toBe("suppressed");

    // Unchecked sender -> 422 sender_not_checked (rule 11.4.5)
    await scope(env, fixture.projectA).recordSenderCheck(
      fixture.sharedSenderId,
      "unchecked",
      null,
      "2026-12-14T00:00:00.000Z",
    );
    const uncheckedSenderRes = await SELF.fetch(`https://example.com/p/${fixture.projectA}/v1/send`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${keyRes.key}` },
      body: JSON.stringify({ category: "receipts", to: "user@example.com" }),
    });
    expect(uncheckedSenderRes.status).toBe(422);
    expect(((await uncheckedSenderRes.json()) as { error: string }).error).toBe("sender_not_checked");

    // Revoked key -> 401 api_key_revoked
    await scope(env, fixture.projectA).revokeApiKey(keyRes.apiKey.id);
    const revokedRes = await SELF.fetch(`https://example.com/p/${fixture.projectA}/v1/send`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${keyRes.key}` },
      body: JSON.stringify({ category: "receipts", to: "user@example.com" }),
    });
    expect(revokedRes.status).toBe(401);
    expect(((await revokedRes.json()) as { error: string }).error).toBe("api_key_revoked");

    expect(await scope(env, fixture.projectA).listOutbox(10)).toHaveLength(0);
  });
});
