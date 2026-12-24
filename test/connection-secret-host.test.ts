/**
 * F15: a saved secret was entered for one service. Whoever may edit a connection can never read its
 * secrets, so pointing the connection at another host must not send them there.
 */
import { beforeEach, describe, expect, it } from "vitest";
import { env } from "cloudflare:test";
import { createClashContext, jsonPatch, jsonPost, type ClashContext } from "./clash-helpers";
import { exportConfig, importConfig } from "../src/admin-config-io";
import { getConnection, listConfigHistory } from "../src/data";
import { createValidatedConnection, updateValidatedConnection } from "../src/delivery";
import { secretsToEnterAgain } from "../src/delivery/connections";
import { decryptSecrets } from "../src/delivery/secrets";

const OLD = "https://unsent.example.com";
const NEW = "https://elsewhere.example.com";
const SECRETS = { api_key: "unk_live_example_key", api_secret: "uns_live_example_secret", webhook_secret: "whsec_c2VjcmV0" };
let ctx: ClashContext;

beforeEach(async () => {
  ctx = await createClashContext({ withAdmin: true });
  await env.DB.batch([
    env.DB.prepare("DELETE FROM connections WHERE id IN ('unsent-main', 'smtp-main')"),
    env.DB.prepare("DELETE FROM config_history"),
  ]);
  const created = await createValidatedConnection(env, {
    id: "unsent-main",
    adapter: "unsent",
    label: "Unsent",
    settings: { base_url: OLD, queue_high_water: 250 },
    secrets: SECRETS,
  });
  expect(created.ok).toBe(true);
});

interface Answer {
  error?: string;
  message?: string;
  problems?: { field?: string; path?: string; code: string; message: string }[];
}
const send = async (path: string, init: RequestInit): Promise<{ status: number; body: Answer }> => {
  const res = await ctx.adminFetch(`/api/admin${path}`, init);
  return { status: res.status, body: await res.json() };
};
const saved = async (id = "unsent-main") => {
  const row = (await getConnection(env, id))!;
  return { settings: JSON.parse(row.settings) as Record<string, unknown>, secrets: await decryptSecrets(env, row.secrets_enc) };
};
const unchanged = async () => {
  expect((await saved()).settings.base_url).toBe(OLD);
  expect((await saved()).secrets).toEqual(SECRETS);
};
const MESSAGE = (secret: string) =>
  `Base URL now points to another host. Enter "${secret}" again, so the saved one is not sent there.`;

describe("changing the host of a delivery connection", () => {
  it("asks for the secrets again on the admin's connection screen", async () => {
    const patch = (body: object) => send("/connections/unsent-main", jsonPatch(body));
    // The screen sends the mask back for what was not touched.
    const masked = { api_key: "••••••••", api_secret: "••••••••", webhook_secret: "••••••••" };
    for (const secrets of [undefined, {}, masked, { api_key: "unk_new" }]) {
      const refused = await patch({ settings: { base_url: NEW }, ...(secrets ? { secrets } : {}) });
      expect(refused.status).toBe(400);
      expect(refused.body.problems).toContainEqual({ field: "api_secret", code: "secret_required_again", message: MESSAGE("API secret") });
      // A webhook secret is never sent anywhere.
      expect(refused.body.problems!.map((p) => p.field)).not.toContain("webhook_secret");
      await unchanged();
    }
    expect((await patch({ settings: { base_url: NEW }, secrets: { api_key: "unk_new", api_secret: "uns_new" } })).status).toBe(200);
    expect(await saved()).toMatchObject({
      settings: { base_url: NEW },
      secrets: { api_key: "unk_new", api_secret: "uns_new", webhook_secret: SECRETS.webhook_secret },
    });
  });

  it("asks for them again in the setup wizard, where an empty field means keep", async () => {
    const body = { id: "unsent-main", adapter: "unsent", settings: { base_url: NEW }, test: false, set_default: false };
    const refused = await send("/setup/connection", jsonPost({ ...body, secrets: { api_key: "", api_secret: "" } }));
    expect(refused.status).toBe(400);
    expect(refused.body.problems!.map((p) => p.code)).toEqual(["secret_required_again", "secret_required_again"]);
    await unchanged();
    const kept = await send("/setup/connection", jsonPost({ ...body, settings: { base_url: OLD }, secrets: {} }));
    expect(kept.status).toBe(200);
    await unchanged();
  });

  it("refuses it in an import, which cannot carry secrets, and says so in the dry run already", async () => {
    const config = structuredClone(await exportConfig(env)) as unknown as {
      connections: { id: string; settings: Record<string, unknown> }[];
    };
    config.connections.find((c) => c.id === "unsent-main")!.settings.base_url = NEW;
    for (const dryRun of [true, false]) {
      const result = await importConfig(env, config, { dryRun });
      expect(result.ok).toBe(false);
      expect(JSON.stringify(result)).toContain("secret_required_again");
      await unchanged();
    }
    config.connections.find((c) => c.id === "unsent-main")!.settings = { base_url: OLD, queue_high_water: 99 };
    expect((await importConfig(env, config, { dryRun: false })).ok).toBe(true);
    expect((await saved()).settings.queue_high_water).toBe(99);
  });

  it("refuses it when an older version of the connection is brought back", async () => {
    const moved = { settings: { base_url: NEW }, secrets: { api_key: "unk_new", api_secret: "uns_new" } };
    expect((await send("/connections/unsent-main", jsonPatch(moved))).status).toBe(200);
    const [entry] = await listConfigHistory(env, { entity: "connection", limit: 5 });
    const reverted = await send(`/history/${entry!.id}/revert`, { method: "POST" });
    expect([reverted.status, reverted.body.error]).toEqual([409, "secret_required_again"]);
    expect(reverted.body.message).toContain(MESSAGE("API key"));
    expect((await saved()).settings.base_url).toBe(NEW);
    expect((await saved()).secrets.api_key).toBe("unk_new");
  });

  it("covers a mail server's host name as well", async () => {
    const created = await createValidatedConnection(env, {
      id: "smtp-main",
      adapter: "smtp",
      label: "SMTP",
      settings: { host: "smtp.example.com", port: 587, tls_mode: "starttls", username: "me" },
      secrets: { password: "example-password" },
    });
    expect(created.ok, JSON.stringify(created)).toBe(true);
    const settings = { host: "smtp.elsewhere.example.com", port: 587, tls_mode: "starttls", username: "me" };
    const refused = await updateValidatedConnection(env, "smtp-main", { settings });
    expect(refused).toMatchObject({ ok: false, problems: [{ field: "password", code: "secret_required_again" }] });
    expect((await updateValidatedConnection(env, "smtp-main", { settings: { ...settings, host: "SMTP.example.com" } })).ok).toBe(true);
    expect((await updateValidatedConnection(env, "smtp-main", { settings, secrets: { password: "another" } })).ok).toBe(true);
  });

  it("does not get in the way of anything else", async () => {
    const update = (patch: Parameters<typeof updateValidatedConnection>[2]) => updateValidatedConnection(env, "unsent-main", patch);
    // Same host, another path or spelling; other settings; the label.
    expect((await update({ settings: { base_url: `${OLD.toUpperCase().replace("HTTPS", "https")}/api`, queue_high_water: 5 } })).ok).toBe(true);
    expect((await update({ label: "Renamed" })).ok).toBe(true);
    expect((await saved()).secrets).toEqual(SECRETS);
  });

  it("has nothing to ask for when no secret is saved", async () => {
    await env.DB.prepare("UPDATE connections SET secrets_enc = NULL WHERE id = 'unsent-main'").run();
    const row = (await getConnection(env, "unsent-main"))!;
    expect(await secretsToEnterAgain(env, row, { base_url: NEW })).toEqual([]);
  });
});
