/**
 * A new delivery connection starts at 40 mails per minute. Cloudflare's free plan allows 50 calls to outside services
 * per run; at the old 60, a newsletter through a service that takes one mail per call lost the rest of the run.
 */
import { beforeEach, describe, expect, it } from "vitest";
import { env } from "cloudflare:test";
import { DEFAULT_MAX_PER_MINUTE, getConnection } from "../src/data";
import { createValidatedConnection, ensureEnvResendConnection } from "../src/delivery";
import { buildStackConnectionSql } from "../scripts/lib/stack-sql.mjs";
import { createClashContext, jsonPost } from "./clash-helpers";
import { setupTestDb } from "./helpers";

const SES = {
  adapter: "ses",
  settings: { region: "eu-west-1", access_key_id: "AKIAEXAMPLEEXAMPLE00" },
  secrets: { secret_access_key: "x".repeat(40) },
};
async function readAdminAsset(name: string): Promise<string> {
  const res = await env.ASSETS.fetch(new Request(`https://example.com/admin/${name}`));
  expect(res.status).toBe(200);
  return res.text();
}

const pace = async (id: string) => (await getConnection(env, id))?.max_per_minute;

describe("default pace of a new connection", () => {
  beforeEach(async () => {
    await setupTestDb();
    await env.DB.prepare("DELETE FROM connections WHERE id != 'outbox-default'").run();
  });

  it("is 40 in the admin API when none is given, and a given or saved number is kept", async () => {
    const ctx = await createClashContext({ withAdmin: true });
    const add = (body: object) => ctx.adminFetch("/api/admin/connections", jsonPost({ ...SES, ...body }));
    expect((await add({ id: "pace-none" })).status).toBe(201);
    expect((await add({ id: "pace-sixty", max_per_minute: 60 })).status).toBe(201);
    expect(await pace("pace-none")).toBe(40);
    expect(await pace("pace-sixty")).toBe(60);

    const renamed = await ctx.adminFetch("/api/admin/connections/pace-sixty", { ...jsonPost({ label: "Renamed" }), method: "PATCH" });
    expect(renamed.status).toBe(200);
    expect(await pace("pace-sixty")).toBe(60);
  });

  it("is 40 for a connection made by setup, by the environment and by the installer", async () => {
    // Setup hands over no number when its page sends none.
    expect((await createValidatedConnection(env, { ...SES, id: "pace-setup", label: "SES", maxPerMinute: undefined })).ok).toBe(true);
    expect(await pace("pace-setup")).toBe(40);

    await ensureEnvResendConnection({ ...env, MAIL_MODE: "resend", RESEND_API_KEY: "re_example" } as typeof env);
    expect(await pace("resend")).toBe(40);

    const sql = await buildStackConnectionSql({
      secretsKey: "test-stack-secrets-key-0123456789abcdef", connectionId: "pace-stack", label: "Unsent", bindingName: "UNSENT",
      baseUrl: "https://unsent.example.com", apiKey: "unk_example", apiSecret: "uns_example", webhookSecret: "whsec_example",
      instanceUrl: "https://bydel.example.com",
    });
    for (const statement of sql.split(";").map((s: string) => s.trim()).filter(Boolean)) await env.DB.prepare(statement).run();
    expect(await pace("pace-stack")).toBe(40);
  });

  it("is 40 for an imported new connection without a number, and leaves an existing one alone", async () => {
    const ctx = await createClashContext({ withAdmin: true });
    expect((await ctx.adminFetch("/api/admin/connections", jsonPost({ ...SES, id: "pace-old", max_per_minute: 60 }))).status).toBe(201);
    const entry = (id: string) => ({ id, adapter: "ses", label: id, settings: SES.settings });
    const res = await ctx.adminFetch(
      "/api/admin/config/import",
      jsonPost({ format: "bydel-config-v1", connections: [entry("pace-old"), entry("pace-new")], projects: [] }),
    );
    expect(res.status, await res.clone().text()).toBe(200);
    expect(await pace("pace-new")).toBe(40);
    expect(await pace("pace-old")).toBe(60);
  });

  it("is what the form in the admin fills in, with the reason under the field", async () => {
    const src = await readAdminAsset("screens-instance.js");
    expect(src).toContain(`value: conn?.max_per_minute ?? ${DEFAULT_MAX_PER_MINUTE} }`);
    expect(src).toContain(`#cx-rate").value) || ${DEFAULT_MAX_PER_MINUTE},`);
    expect(src).toContain("Above 40, other mail that is due may have to wait for the next run.");
  });
});
