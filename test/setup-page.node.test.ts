/**
 * Runs the real setup page script against a stand-in document and server, the way an operator uses it:
 * what does each step show, and what does it send when the buttons are pressed?
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const SOURCE = readFileSync(path.resolve(import.meta.dirname, "../setup/setup.js"), "utf8");

type Listener = (event: { preventDefault(): void }) => unknown;

/** Just enough of an element for `el()` in setup.js. */
class FakeElement {
  children: (FakeElement | string)[] = [];
  attributes: Record<string, string> = {};
  listeners: Record<string, Listener[]> = {};
  className = "";
  #value: string | null = null;
  constructor(readonly tag: string) {}
  get id(): string {
    return this.attributes.id ?? "";
  }
  get value(): string {
    if (this.tag !== "select") return this.#value ?? "";
    const options = this.children.map((o) => (o as FakeElement).attributes.value ?? "");
    return this.#value !== null && options.includes(this.#value) ? this.#value : (options[0] ?? "");
  }
  set value(next: string) {
    this.#value = String(next);
  }
  setAttribute(name: string, value: string): void {
    this.attributes[name] = value;
  }
  appendChild(child: FakeElement | string): void {
    this.children.push(child);
  }
  replaceChildren(): void {
    this.children = [];
  }
  addEventListener(type: string, listener: Listener): void {
    (this.listeners[type] ??= []).push(listener);
  }
  focus(): void {}
  async fire(type: string): Promise<void> {
    for (const listener of this.listeners[type] ?? []) await listener({ preventDefault() {} });
  }
  all(): FakeElement[] {
    return this.children.flatMap((c) => (typeof c === "string" ? [] : [c, ...c.all()]));
  }
  text(): string {
    return this.children.map((c) => (typeof c === "string" ? c : c.text())).join(" ");
  }
}

const UNSENT_SCHEMA = [
  { key: "binding_name", label: "Service binding name", type: "text", placeholder: "UNSENT" },
  { key: "base_url", label: "Base URL", type: "url" },
  { key: "allow_http_dev", label: "Allow HTTP", type: "boolean", default: false },
  { key: "queue_high_water", label: "Queue high-water mark", type: "number", default: 500 },
  { key: "api_key", label: "API key", type: "password", secret: true, required: true },
  { key: "api_secret", label: "API secret", type: "password", secret: true },
];
const ADAPTERS = [
  { kind: "outbox", label: "Outbox (local)", settings_schema: [] },
  { kind: "unsent", label: "Unsent", settings_schema: UNSENT_SCHEMA },
  {
    kind: "mailgun",
    label: "Mailgun",
    settings_schema: [
      { key: "api_key", label: "API key", type: "password", secret: true, required: true },
      { key: "region", label: "Region", type: "select", options: [{ value: "us", label: "US" }, { value: "eu", label: "EU" }], default: "us" },
    ],
  },
];
const OUTBOX = { id: "outbox-default", adapter: "outbox", label: "Outbox (local)", settings: {}, secrets_set: {}, status: "ok" };
const FRESH = {
  instance: { name: "Bydel", public_url: "https://example.com" },
  connections: [{ ...OUTBOX, is_default: true }],
  projects: [{ id: "default", name: "Bydel", status: "active", saved: null }],
};
const WORKING = {
  instance: { name: "Harbour Mail", public_url: "https://mail.example.com" },
  connections: [
    { ...OUTBOX, is_default: false },
    {
      id: "unsent-main",
      adapter: "unsent",
      label: "Unsent main",
      settings: { binding_name: "UNSENT", queue_high_water: 250 },
      secrets_set: { api_key: "••••", api_secret: "••••" },
      status: "ok",
      is_default: true,
    },
  ],
  projects: [
    {
      id: "default",
      name: "Harbour Letters",
      status: "active",
      saved: { name: "Harbour Letters", from_name: "Harbour", from_address: "letters@example.com", reply_to: null },
    },
    {
      id: "acme",
      name: "Acme",
      status: "active",
      saved: { name: "Acme", from_name: "Acme News", from_address: "acme@example.com", reply_to: "hi@example.com" },
    },
  ],
};

async function openSetup(saved: object) {
  const root = new FakeElement("div");
  const sent: { path: string; body: Record<string, any> }[] = [];
  const document = {
    createElement: (tag: string) => new FakeElement(tag),
    createTextNode: (text: string) => text,
    getElementById: (id: string) => (id === "setup-app" ? root : (root.all().find((n) => n.id === id) ?? null)),
  };
  const fetch = async (url: string, init: { method: string; body?: string }) => {
    const route = url.replace("/api/admin", "");
    const body = init.body ? JSON.parse(init.body) : {};
    if (init.method === "POST") sent.push({ path: route, body });
    const reply: Record<string, unknown> =
      route === "/session"
        ? { ok: true, admin: true }
        : route === "/setup/status"
          ? { ok: true, setup_done: false, must_change_password: false, adapters: ADAPTERS, ...saved }
          : { ok: true, check: { ok: true }, connection: body, project: { name: body.name } };
    return { status: 200, json: async () => reply };
  };
  // eslint-disable-next-line @typescript-eslint/no-implied-eval -- the page script, run as the browser would
  const run = new Function("document", "location", "fetch", `return (async () => {${SOURCE}\nreturn refreshStatus();})()`);
  await run(document, { origin: "https://mail.example.com" }, fetch);

  const page = {
    sent,
    text: () => root.text().replace(/\s+/g, " "),
    has: (id: string) => root.all().some((n) => n.id === id),
    input(id: string): FakeElement {
      const found = root.all().find((n) => n.id === id);
      if (!found) throw new Error(`no #${id} on: ${page.text()}`);
      return found;
    },
    async type(id: string, value: string) {
      const input = page.input(id);
      input.value = value;
      await input.fire("input");
      await input.fire("change");
    },
    submit: () => root.all().find((n) => n.tag === "form")!.fire("submit"),
    async press(label: RegExp) {
      const button = root.all().find((n) => n.tag === "button" && label.test(n.text()));
      if (!button) throw new Error(`no button ${label} on: ${page.text()}`);
      await button.fire("click");
    },
    values: (...ids: string[]) => ids.map((id) => page.input(id).value),
  };
  return page;
}

describe("setup page on an instance that already works", () => {
  it("shows what is saved in every step and sends exactly that back", async () => {
    const page = await openSetup(WORKING);
    expect(page.values("inst-name", "inst-url")).toEqual(["Harbour Mail", "https://mail.example.com"]);
    await page.submit();

    expect(page.text()).toContain("Bydel already sends through Unsent main (unsent). Its last check passed.");
    expect(page.values("conn-adapter", "conn-label", "conn-unsent-binding_name", "conn-unsent-queue_high_water")).toEqual([
      "unsent",
      "Unsent main",
      "UNSENT",
      "250",
    ]);
    // A saved secret is only announced, and not asked for again.
    const key = page.input("conn-unsent-api_key");
    expect([key.value, key.attributes.placeholder, "required" in key.attributes]).toEqual([
      "",
      "Saved. Leave empty to keep it.",
      false,
    ]);
    await page.submit();

    expect(page.values("proj-slug", "proj-name", "proj-from-name", "proj-from-addr", "proj-reply-to")).toEqual([
      "default",
      "Harbour Letters",
      "Harbour",
      "letters@example.com",
      "",
    ]);
    await page.submit();

    expect(page.sent.map((r) => r.path)).toEqual(["/setup/instance", "/setup/connection", "/setup/project"]);
    const [, connection, project] = page.sent;
    expect(connection!.body).toEqual({
      adapter: "unsent",
      id: "unsent-main",
      label: "Unsent main",
      settings: { binding_name: "UNSENT", allow_http_dev: false, queue_high_water: 250 },
      secrets: {},
      set_default: true,
      test: true,
    });
    expect(project!.body).toMatchObject({ id: "default", name: "Harbour Letters", from_address: "letters@example.com" });
  });

  it("lets the operator keep the connection without saving it again", async () => {
    const page = await openSetup(WORKING);
    await page.submit();
    await page.press(/^Keep Unsent main & continue$/);
    expect(page.has("proj-name")).toBe(true);
    expect(page.sent.map((r) => r.path)).toEqual(["/setup/instance"]);
  });

  it("says what another choice replaces, and asks for that service's own fields", async () => {
    const page = await openSetup(WORKING);
    await page.submit();
    await page.type("conn-adapter", "mailgun");
    expect(page.text()).toContain("Saving this makes it the default in place of Unsent main.");
    expect(page.has("conn-unsent-api_key")).toBe(false);
    expect(page.input("conn-mailgun-api_key").attributes).toHaveProperty("required");
    await page.type("conn-mailgun-api_key", "key-example");
    await page.type("conn-mailgun-region", "eu");
    await page.submit();
    expect(page.sent.at(-1)!.body).toMatchObject({
      adapter: "mailgun",
      settings: { region: "eu" },
      secrets: { api_key: "key-example" },
      set_default: true,
    });
    expect(page.sent.at(-1)!.body.id).toBeUndefined();
  });

  it("clears a setting the operator empties", async () => {
    const page = await openSetup(WORKING);
    await page.submit();
    await page.type("conn-unsent-binding_name", "");
    await page.type("conn-unsent-base_url", "https://unsent.example.com");
    await page.submit();
    expect(page.sent.at(-1)!.body.settings).toMatchObject({ binding_name: "", base_url: "https://unsent.example.com" });
  });

  it("shows the saved values of the project whose slug is typed, but keeps what was typed", async () => {
    const page = await openSetup(WORKING);
    await page.submit();
    await page.press(/^Keep/);
    await page.type("proj-from-name", "Mine");
    await page.type("proj-slug", "acme");
    expect(page.values("proj-name", "proj-from-name", "proj-from-addr", "proj-reply-to")).toEqual([
      "Acme",
      "Mine",
      "acme@example.com",
      "hi@example.com",
    ]);
  });
});

describe("setup page on a new instance", () => {
  it("suggests the same values as always", async () => {
    const page = await openSetup(FRESH);
    expect(page.values("inst-name", "inst-url")).toEqual(["Bydel", "https://mail.example.com"]);
    await page.submit();
    expect(page.values("conn-adapter", "conn-label")).toEqual(["outbox", "Primary delivery"]);
    expect(page.text()).not.toContain("Keep");
    await page.submit();
    expect(page.values("proj-slug", "proj-name", "proj-from-name", "proj-from-addr", "proj-reply-to")).toEqual([
      "default",
      "My Project",
      "My Project",
      "news@example.com",
      "",
    ]);
  });

  it("can set up Unsent through a service binding with a signing secret", async () => {
    const page = await openSetup(FRESH);
    await page.submit();
    await page.type("conn-adapter", "unsent");
    await page.type("conn-unsent-binding_name", "UNSENT");
    await page.type("conn-unsent-api_key", "unk_example");
    await page.type("conn-unsent-api_secret", "uns_example");
    await page.submit();
    expect(page.sent.at(-1)!.body).toMatchObject({
      adapter: "unsent",
      settings: { binding_name: "UNSENT" },
      secrets: { api_key: "unk_example", api_secret: "uns_example" },
    });
  });
});
