/**
 * Walking through first-run setup on an instance that already works must not undo it.
 *
 * The setup page used to start every step from fixed examples, so pressing its buttons made Outbox the
 * default again and gave the project an example name and sender. The requests below are what an older
 * copy of the page still sends.
 */
import { beforeEach, describe, expect, it } from "vitest";
import { SELF, env } from "cloudflare:test";
import { DEFAULT_PROJECT_CONFIG, parseProjectConfig } from "../src/config";
import { createProject, getConnection, getDefaultConnection, getProject, scope, updateProject } from "../src/data";
import { createValidatedConnection, makeDefaultConnection } from "../src/delivery";
import { decryptSecrets } from "../src/delivery/secrets";
import { ADMIN_HEADER } from "../src/http";
import { firstRunCode, setupTestDb } from "./helpers";

const API_KEY = "unk_live_example_key";
const API_SECRET = "uns_live_example_secret";
let cookie = "";

const cookieOf = (res: Response): string => (res.headers.get("set-cookie") ?? "").split(";")[0] ?? "";

async function post(path: string, body: unknown): Promise<{ status: number; body: Record<string, any> }> {
  const res = await SELF.fetch(`https://example.com/api/admin${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", cookie, [ADMIN_HEADER]: "1" },
    body: JSON.stringify(body),
  });
  return { status: res.status, body: await res.json() };
}

async function setupStatus(): Promise<{ text: string; body: Record<string, any> }> {
  const res = await SELF.fetch("https://example.com/api/admin/setup/status", { headers: { cookie } });
  expect(res.status).toBe(200);
  const text = await res.text();
  return { text, body: JSON.parse(text) };
}

/** What the page sent before it showed saved values, for an operator who only presses the buttons. */
const OLD_PAGE_CONNECTION = { adapter: "outbox", label: "Primary delivery", settings: {}, secrets: {}, test: true };
const OLD_PAGE_PROJECT = {
  id: "default",
  name: "My Project",
  preset: "newsletter",
  from_name: "My Project",
  from_address: "news@example.com",
};

async function connectUnsent(id = "unsent-main"): Promise<void> {
  const created = await createValidatedConnection(env, {
    id,
    adapter: "unsent",
    label: "Unsent",
    settings: { binding_name: "UNSENT", base_url: "https://unsent.example.com", queue_high_water: 250 },
    secrets: { api_key: API_KEY, api_secret: API_SECRET },
    isDefault: true,
  });
  expect(created.ok).toBe(true);
  await makeDefaultConnection(env, id);
}

async function configureDefaultProject(): Promise<void> {
  const config = parseProjectConfig((await getProject(env, "default"))!.config);
  config.brand.wordmark = "Harbour";
  config.brand.site_url = "https://harbour.example.com";
  await updateProject(env, "default", { name: "Harbour Letters", config: JSON.stringify(config) });
  await scope(env, "default").updateSender("default", {
    label: "Letters",
    fromName: "Harbour Letters",
    fromAddress: "letters@harbour.example.com",
    replyTo: "desk@harbour.example.com",
    connectionId: "unsent-main",
  });
}

const savedSender = () => scope(env, "default").getSender("default");

beforeEach(async () => {
  await setupTestDb();
  await env.DB.batch([
    env.DB.prepare("DELETE FROM settings WHERE substr(key, 1, 6) = 'admin_'"),
    env.DB.prepare("DELETE FROM admin_sessions"),
    env.DB.prepare("DELETE FROM admin_login_attempts"),
    env.DB.prepare("DELETE FROM rate_limits"),
    env.DB.prepare("UPDATE instance SET setup_done_at = NULL, name = 'Bydel', public_url = 'https://example.com'"),
    env.DB.prepare("DELETE FROM senders WHERE project_id = 'default' AND id != 'default'"),
    env.DB.prepare(
      `UPDATE senders SET label = 'Default', from_name = 'Bydel', from_address = 'news@example.com',
         reply_to = 'hello@example.com', connection_id = NULL WHERE project_id = 'default'`,
    ),
    env.DB.prepare("DELETE FROM connections WHERE id != 'outbox-default'"),
    env.DB.prepare("UPDATE connections SET is_default = 1, label = 'Outbox (local)' WHERE id = 'outbox-default'"),
    env.DB.prepare("UPDATE instance_defaults SET value = 'outbox-default' WHERE key = 'default_connection_id'"),
    env.DB.prepare("UPDATE projects SET name = 'Bydel', config = ? WHERE id = 'default'").bind(
      JSON.stringify({
        ...DEFAULT_PROJECT_CONFIG,
        brand: { ...DEFAULT_PROJECT_CONFIG.brand, wordmark: "Bydel", site_url: "https://example.com" },
      }),
    ),
  ]);
  const login = await SELF.fetch("https://example.com/api/admin/login", {
    method: "POST",
    headers: { "content-type": "application/json", "cf-connecting-ip": "198.51.100.80" },
    body: JSON.stringify({ password: await firstRunCode() }),
  });
  cookie = cookieOf(login);
  const changed = await SELF.fetch("https://example.com/api/admin/password", {
    method: "POST",
    headers: { "content-type": "application/json", cookie, [ADMIN_HEADER]: "1" },
    body: JSON.stringify({ current_password: await firstRunCode(), new_password: "saved-setup-password-2026" }),
  });
  expect(changed.status).toBe(200);
  cookie = cookieOf(changed);
});

describe("setup keeps a delivery connection that works", () => {
  it("does not make Outbox the default again when an older page walks through setup", async () => {
    await connectUnsent();
    await configureDefaultProject();

    const saved = await post("/setup/connection", OLD_PAGE_CONNECTION);
    expect(saved.status).toBe(200);
    expect(saved.body.connection).toMatchObject({ id: "outbox-default", is_default: false });
    expect((await post("/setup/project", OLD_PAGE_PROJECT)).status).toBe(200);
    expect((await post("/setup/complete", {})).status).toBe(200);

    expect((await getDefaultConnection(env))?.id).toBe("unsent-main");
    expect((await getProject(env, "default"))?.name).toBe("Harbour Letters");
    expect(await savedSender()).toMatchObject({
      from_name: "Harbour Letters",
      from_address: "letters@harbour.example.com",
      reply_to: "desk@harbour.example.com",
    });
  });

  it("protects a real default whose last check failed, too", async () => {
    await connectUnsent();
    await env.DB.prepare("UPDATE connections SET status = 'error' WHERE id = 'unsent-main'").run();
    await post("/setup/connection", OLD_PAGE_CONNECTION);
    expect((await getDefaultConnection(env))?.id).toBe("unsent-main");
  });

  it("still switches when the operator asks for it", async () => {
    await connectUnsent();
    await post("/setup/connection", { ...OLD_PAGE_CONNECTION, set_default: true });
    expect((await getDefaultConnection(env))?.id).toBe("outbox-default");

    // Choosing a real service is a decision; only Outbox, the page's starting point, is not.
    const chosen = await post("/setup/connection", {
      adapter: "unsent",
      settings: { base_url: "https://unsent.example.com" },
      secrets: { api_key: API_KEY },
      test: false,
    });
    expect(chosen.body.connection).toMatchObject({ id: "unsent-primary", is_default: true });
    await post("/setup/connection", { ...OLD_PAGE_CONNECTION, set_default: false });
    expect((await getDefaultConnection(env))?.id).toBe("unsent-primary");
  });

  it("keeps saved settings and secrets that are left out or empty, and clears a setting on request", async () => {
    await connectUnsent();
    const res = await post("/setup/connection", {
      id: "unsent-main",
      adapter: "unsent",
      settings: { base_url: "" },
      secrets: { api_key: "", webhook_secret: "whsec_example" },
      set_default: true,
      test: false,
    });
    expect(res.status).toBe(200);
    const row = (await getConnection(env, "unsent-main"))!;
    expect(row.label).toBe("Unsent");
    expect(JSON.parse(row.settings)).toEqual({ binding_name: "UNSENT", queue_high_water: 250 });
    expect(await decryptSecrets(env, row.secrets_enc)).toEqual({
      api_key: API_KEY,
      api_secret: API_SECRET,
      webhook_secret: "whsec_example",
    });
  });
});

describe("setup keeps a project that is already set up", () => {
  it("changes only what is submitted", async () => {
    await connectUnsent();
    await configureDefaultProject();
    const res = await post("/setup/project", { id: "default", from_address: "post@harbour.example.com" });
    expect(res.status).toBe(200);
    expect(await savedSender()).toMatchObject({
      label: "Letters",
      from_name: "Harbour Letters",
      from_address: "post@harbour.example.com",
      reply_to: "desk@harbour.example.com",
      connection_id: "unsent-main",
    });
    const project = (await getProject(env, "default"))!;
    expect(project.name).toBe("Harbour Letters");
    expect(parseProjectConfig(project.config).brand).toMatchObject({
      wordmark: "Harbour",
      site_url: "https://harbour.example.com",
    });
  });

  it("applies what the operator does change", async () => {
    await connectUnsent();
    await configureDefaultProject();
    await post("/setup/project", {
      id: "default",
      name: "Quay Notes",
      from_name: "Quay",
      from_address: "quay@harbour.example.com",
      reply_to: "",
    });
    expect((await getProject(env, "default"))?.name).toBe("Quay Notes");
    expect(await savedSender()).toMatchObject({
      from_name: "Quay",
      from_address: "quay@harbour.example.com",
      reply_to: null,
    });
  });

  it("edits the sender the project really uses", async () => {
    await connectUnsent();
    await configureDefaultProject();
    await scope(env, "default").createSender({
      id: "news",
      label: "News",
      fromName: "Harbour News",
      fromAddress: "news@harbour.example.com",
    });
    const project = (await getProject(env, "default"))!;
    const config = parseProjectConfig(project.config);
    config.defaults.sender_id = "news";
    await updateProject(env, "default", { config: JSON.stringify(config) });

    expect((await setupStatus()).body.projects[0].saved.from_address).toBe("news@harbour.example.com");
    await post("/setup/project", { ...OLD_PAGE_PROJECT, from_name: "Harbour Daily" });
    expect((await scope(env, "default").getSender("news"))?.from_name).toBe("Harbour Daily");
    expect((await savedSender())?.from_address).toBe("letters@harbour.example.com");
    expect(parseProjectConfig((await getProject(env, "default"))!.config).defaults.sender_id).toBe("news");
  });
});

describe("GET /setup/status tells the page what is saved", () => {
  it("lists saved values but no secret", async () => {
    await connectUnsent();
    await configureDefaultProject();
    const { text, body } = await setupStatus();
    const connection = body.connections.find((c: { is_default: boolean }) => c.is_default);
    expect(connection).toMatchObject({
      id: "unsent-main",
      adapter: "unsent",
      settings: { binding_name: "UNSENT", base_url: "https://unsent.example.com" },
    });
    expect(Object.keys(connection.secrets_set).sort()).toEqual(["api_key", "api_secret"]);
    expect(text).not.toContain(API_KEY);
    expect(text).not.toContain(API_SECRET);
    expect(body.projects.find((p: { id: string }) => p.id === "default")).toEqual({
      id: "default",
      name: "Harbour Letters",
      status: "active",
      saved: {
        name: "Harbour Letters",
        from_name: "Harbour Letters",
        from_address: "letters@harbour.example.com",
        reply_to: "desk@harbour.example.com",
      },
    });
  });

  it("does not pass the values of a new instance off as the operator's", async () => {
    const { body } = await setupStatus();
    expect(body.projects.find((p: { id: string }) => p.id === "default").saved).toBeNull();
  });
});

describe("setup on a new instance", () => {
  it("works as before", async () => {
    const connection = await post("/setup/connection", OLD_PAGE_CONNECTION);
    expect(connection.body.connection).toMatchObject({ id: "outbox-default", label: "Primary delivery", is_default: true });
    expect(connection.body.check.ok).toBe(true);

    const project = await post("/setup/project", OLD_PAGE_PROJECT);
    expect(project.status).toBe(200);
    expect(project.body.project.name).toBe("My Project");
    expect(parseProjectConfig(project.body.project.config).brand).toMatchObject({ wordmark: "My Project" });
    expect(await savedSender()).toMatchObject({
      label: "My Project default",
      from_name: "My Project",
      from_address: "news@example.com",
      reply_to: null,
      connection_id: null,
    });
  });

  it("asks for the required values of a project that has none", async () => {
    await createProject(env, {
      id: "bare",
      name: "Bare",
      status: "active",
      config: JSON.stringify(DEFAULT_PROJECT_CONFIG),
    }).catch(() => {});
    await env.DB.prepare("DELETE FROM senders WHERE project_id = 'bare'").run();
    expect((await post("/setup/project", { id: "bare" })).body.error).toBe("invalid_from_address");
    expect((await post("/setup/project", { id: "brand-new", from_address: "a@example.com" })).body.error).toBe(
      "name_required",
    );
  });
});
