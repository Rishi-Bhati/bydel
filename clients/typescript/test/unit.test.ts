import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { createServer, type RequestListener } from "node:http";
import { createRequire } from "node:module";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { inspect } from "node:util";
import { gzipSync } from "node:zlib";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Bydel, type BydelStorage, localStorageAdapter, localStorageStorage, memoryStorage } from "../src/index.js";
import { fileStorage } from "../src/node.js";
import { BydelPrompt } from "../react/index.js";
import { renderWithMockReact, resetMockReact, type MockVNode } from "./mock-react.js";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, "..");
const DIST = join(ROOT, "dist");

function findNodes(node: unknown, pred: (n: MockVNode) => boolean, out: MockVNode[] = []): MockVNode[] {
  if (!node || typeof node !== "object") return out;
  if (Array.isArray(node)) {
    for (const child of node) findNodes(child, pred, out);
    return out;
  }
  const vn = node as MockVNode;
  if (pred(vn)) out.push(vn);
  if (Array.isArray(vn.children)) {
    for (const child of vn.children) findNodes(child, pred, out);
  }
  return out;
}

/** Answers like Bydel: a new token for every sign-up. Records what arrives, answered or not. */
function scriptedServer() {
  let count = 0;
  const server = {
    online: true,
    status: "pending",
    /** What sign-ups get instead of a yes. */
    refuse: null as { status: number; error: string } | null,
    before: async (_path: string): Promise<void> => {},
    sent: [] as { path: string; body: Record<string, unknown> }[],
    fetch: (async (input, init) => {
      const path = new URL(String(input)).pathname;
      if (path !== "/v1/config" && path !== "/v1/status") {
        server.sent.push({ path, body: JSON.parse(String(init?.body)) });
      }
      if (!server.online) throw new TypeError("offline");
      if (server.refuse && path === "/v1/subscribe") {
        return new Response(JSON.stringify({ ok: false, error: server.refuse.error }), { status: server.refuse.status });
      }
      const token = path === "/v1/subscribe" ? `token-${(count += 1)}` : undefined;
      await server.before(path);
      return new Response(
        JSON.stringify({ ok: true, next: "check_email", state: server.status, signup_token: token }),
        { status: 200 },
      );
    }) as typeof globalThis.fetch,
    client: (storage: BydelStorage) =>
      new Bydel({ projectUrl: "https://news.example.com", platform: "linux", storage, fetch: server.fetch }),
  };
  return server;
}

describe("bydel-client unit & build tests", () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    resetMockReact();
    for (const d of tempDirs.splice(0)) {
      rmSync(d, { recursive: true, force: true });
    }
    delete (globalThis as { localStorage?: unknown }).localStorage;
  });

  it("produces ESM, CJS, and .d.ts outputs with core under 6 KB gzipped and zero node: imports", () => {
    const requiredFiles = [
      "index.mjs",
      "index.cjs",
      "node.mjs",
      "node.cjs",
      "react/index.mjs",
      "react/index.cjs",
      "src/index.d.ts",
      "src/node.d.ts",
      "react/index.d.ts",
    ];
    for (const f of requiredFiles) {
      expect(existsSync(join(DIST, f)), `missing dist/${f}`).toBe(true);
    }

    const coreEsm = readFileSync(join(DIST, "index.mjs"));
    const coreCjs = readFileSync(join(DIST, "index.cjs"));
    expect(coreEsm.toString("utf8")).not.toMatch(/["']node:/);
    expect(coreCjs.toString("utf8")).not.toMatch(/["']node:/);

    const esmGzip = gzipSync(coreEsm).length;
    const cjsGzip = gzipSync(coreCjs).length;
    expect(esmGzip).toBeLessThan(6144);
    expect(cjsGzip).toBeLessThan(6144);
  });

  it("loads both ESM and CJS built bundles cleanly", async () => {
    const esmMod = await import(join(DIST, "index.mjs"));
    expect(typeof esmMod.Bydel).toBe("function");
    expect(typeof esmMod.memoryStorage).toBe("function");

    const require = createRequire(import.meta.url);
    const cjsMod = require(join(DIST, "index.cjs"));
    expect(typeof cjsMod.Bydel).toBe("function");
    expect(typeof cjsMod.localStorageStorage).toBe("function");

    const nodeCjs = require(join(DIST, "node.cjs"));
    expect(typeof nodeCjs.fileStorage).toBe("function");
  });

  it("persists and reloads state with fileStorage(path)", () => {
    const dir = mkdtempSync(join(tmpdir(), "bydel-test-"));
    tempDirs.push(dir);
    const filePath = join(dir, "nested", "bydel.json");
    const storage = fileStorage(filePath);

    const client1 = new Bydel({
      projectUrl: "https://news.example.com",
      platform: "linux",
      storage,
      now: () => Date.parse("2026-06-01T00:00:00.000Z"),
      uuid: () => "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
    });
    client1.prompt.shown();
    client1.prompt.later();

    const client2 = new Bydel({
      projectUrl: "https://news.example.com",
      platform: "linux",
      storage: fileStorage(filePath),
      now: () => Date.parse("2026-06-01T01:00:00.000Z"),
    });
    expect(client2.installId()).toBe("aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa");
    expect(client2.state()).toBe("later");
    expect(client2.prompt.shouldAsk({ goodMoment: true })).toBe(false);
  });

  it("keeps the file of fileStorage(path) private to its owner", () => {
    const dir = mkdtempSync(join(tmpdir(), "bydel-test-"));
    tempDirs.push(dir);
    const mode = (path: string) => statSync(path).mode & 0o777;
    const old = join(dir, "old.json");
    writeFileSync(old, "{}");
    chmodSync(old, 0o600);
    const hasPermissions = mode(old) === 0o600;
    chmodSync(old, 0o644);
    // NTFS and FAT ignore permissions, so there is nothing to compare there.
    if (!hasPermissions || mode(old) !== 0o644) return;

    for (const path of [old, join(dir, "new.json")]) {
      fileStorage(path).set('{"signup_token":"t"}');
      expect(mode(path)).toBe(0o600);
    }
  });

  it("saves the token of a queued sign-up before the next request", async () => {
    const storage = memoryStorage();
    let savedAtRefresh: { signup_token: string | null; queue: unknown[] } | undefined;
    let online = false;
    const client = new Bydel({
      projectUrl: "https://news.example.com",
      platform: "linux",
      events: false,
      storage,
      http: {
        async request(req) {
          if (!online) throw new Error("offline");
          if (req.url.endsWith("/v1/subscribe")) {
            const body = { ok: true, next: "check_email", signup_token: "tok-1" };
            return { status: 200, headers: {}, bodyText: JSON.stringify(body) };
          }
          savedAtRefresh ??= JSON.parse((await storage.get())!);
          throw new Error("offline");
        },
      },
    });
    expect((await client.prompt.subscribe({ email: "user@example.com" })).ok).toBe(true);
    online = true;
    await client.sync({ force: true });
    expect(savedAtRefresh).toMatchObject({ signup_token: "tok-1", queue: [] });
  });

  it("handles localStorageStorage safely including restricted environments", () => {
    expect(localStorageAdapter).toBe(localStorageStorage);
    const store = new Map<string, string>();
    (globalThis as { localStorage?: unknown }).localStorage = {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => store.set(k, v),
    };
    const adapter = localStorageStorage("test_key");
    adapter.set("hello");
    expect(adapter.get()).toBe("hello");

    (globalThis as { localStorage?: unknown }).localStorage = {
      getItem() {
        throw new Error("SecurityError");
      },
      setItem() {
        throw new Error("QuotaExceededError");
      },
    };
    expect(() => adapter.set("x")).not.toThrow();
    expect(adapter.get()).toBeNull();
  });

  it("supports async storage adapters via Bydel.create() and init()", async () => {
    let raw: string | null = null;
    const asyncStorage = {
      async get() {
        await Promise.resolve();
        return raw;
      },
      async set(v: string) {
        await Promise.resolve();
        raw = v;
      },
    };

    const client = await Bydel.create({
      projectUrl: "https://news.example.com",
      platform: "ios",
      storage: asyncStorage,
      now: () => Date.parse("2026-06-01T00:00:00.000Z"),
      uuid: () => "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
    });

    expect(client.installId()).toBe("bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb");
    expect(raw).not.toBeNull();
  });

  it("generates a valid UUID v4 install_id when uuid option is omitted", () => {
    const client = new Bydel({
      projectUrl: "https://news.example.com",
      platform: "linux",
      storage: memoryStorage(),
    });
    expect(client.installId()).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i);
  });

  it("caps queue at 50 items and never drops subscribe for an event", async () => {
    const items = Array.from({ length: 50 }, (_, i) => ({
      id: `q-${i}`,
      kind: "event",
      payload: { install_id: "cccccccc-cccc-4ccc-8ccc-cccccccccccc", event: `ev_${i}` },
      attempts: 0,
      next_retry_at: "2026-06-01T00:00:00.000Z",
      created_at: "2026-06-01T00:00:00.000Z",
    }));

    const storage = memoryStorage(
      JSON.stringify({
        schema_version: 1,
        install_id: "cccccccc-cccc-4ccc-8ccc-cccccccccccc",
        state: "not_asked",
        pre_subscribe_state: null,
        challenge_pending: false,
        channel: null,
        first_seen_at: "2026-06-01T00:00:00.000Z",
        ask_count: 0,
        last_asked_at: null,
        deferred_at: null,
        last_sync_at: "2026-06-01T00:00:00.000Z",
        config_etag: null,
        config: null,
        queue: items,
      }),
    );

    const client = new Bydel({
      projectUrl: "https://news.example.com",
      platform: "linux",
      storage,
      fetch: async () => {
        throw new Error("offline");
      },
      now: () => Date.parse("2026-06-01T01:00:00.000Z"),
      random: () => 0.5,
    });

    await client.prompt.subscribe({ email: "cap@example.com" });
    let persisted = JSON.parse((await storage.get()) as string) as { queue: Array<{ kind: string; id: string }> };
    expect(persisted.queue.length).toBe(50);
    expect(persisted.queue[0]?.id).toBe("q-1");
    expect(persisted.queue.at(-1)?.kind).toBe("subscribe");

    client.settingsOpened();
    persisted = JSON.parse((await storage.get()) as string) as { queue: Array<{ kind: string; id: string }> };
    expect(persisted.queue.length).toBe(50);
    expect(persisted.queue.some((q) => q.kind === "subscribe")).toBe(true);
  });

  it("supports custom http transport", async () => {
    const client = new Bydel({
      projectUrl: "https://news.example.com",
      platform: "website",
      storage: memoryStorage(),
      http: {
        async request(req) {
          if (req.url.endsWith("/v1/subscribe")) {
            return {
              status: 200,
              headers: { "content-type": "application/json" },
              bodyText: JSON.stringify({ ok: true, next: "done" }),
            };
          }
          return { status: 404, headers: {}, bodyText: "" };
        },
      },
    });
    const res = await client.prompt.subscribe({ email: "http@example.com" });
    expect(res).toEqual({ ok: true, next: "done", queued: false });
    expect(client.state()).toBe("subscribed");
  });

  it("lets a status reply that is under way not undo a later sign-up or unsubscribe", async () => {
    const json = (body: unknown) =>
      new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
    for (const [act, stale, expected] of [
      ["subscribe", "not_asked", "pending"],
      ["unsubscribe", "subscribed", "never"],
    ] as const) {
      let answerStatus: (res: Response) => void = () => {};
      let asked: () => void = () => {};
      const statusAsked = new Promise<void>((done) => (asked = done));
      const client = new Bydel({
        projectUrl: "https://news.example.com",
        platform: "web",
        storage: memoryStorage(),
        fetch: async (input) => {
          const url = String(input);
          if (url.endsWith("/v1/status")) {
            asked();
            return new Promise<Response>((done) => (answerStatus = done));
          }
          return json({ ok: true, next: "check_email", signup_token: "token" });
        },
      });
      await client.prompt.subscribe({ email: "user@example.com" });
      const syncing = client.sync({ force: true });
      await statusAsked;
      const acting =
        act === "subscribe" ? client.prompt.subscribe({ email: "other@example.com" }) : client.unsubscribe();
      answerStatus(json({ ok: true, state: stale, channel: null }));
      expect((await syncing).ok).toBe(true);
      expect((await acting).ok).toBe(true);
      expect(client.state(), act).toBe(expected);
      expect(client.canUnsubscribe(), act).toBe(act === "subscribe");
    }
  });

  it("runs calls that overlap one after another, each with the token of the one before", async () => {
    const server = scriptedServer();
    const client = server.client(memoryStorage());
    const [first, second] = await Promise.all([
      client.prompt.subscribe({ email: "user@example.com" }),
      client.prompt.subscribe({ email: "user@example.com" }),
    ]);
    expect([first.ok, second.ok]).toEqual([true, true]);
    const leaving = client.unsubscribe();
    const returning = client.prompt.subscribe({ email: "user@example.com" });
    expect([(await leaving).ok, (await returning).ok]).toEqual([true, true]);
    expect(server.sent.map((r) => [r.path, r.body.signup_token])).toEqual([
      ["/v1/subscribe", undefined],
      ["/v1/subscribe", "token-1"],
      ["/v1/unsubscribe", "token-2"],
      ["/v1/subscribe", undefined],
    ]);
    expect([client.state(), client.canUnsubscribe()]).toEqual(["pending", true]);
  });

  it("keeps a sign-up that joins the queue while another item is being sent", async () => {
    const server = scriptedServer();
    const storage = memoryStorage();
    const client = server.client(storage);
    client.settingsOpened();
    client.prompt.shown();
    const other = server.client(storage);
    let added = false;
    server.before = async (path) => {
      if (path !== "/v1/events" || added) return;
      added = true;
      server.online = false;
      expect(await other.prompt.subscribe({ email: "user@example.com" })).toMatchObject({ queued: true });
      server.online = true;
    };
    expect(await client.sync({ force: true })).toMatchObject({ flushed: 2, remaining: 1 });
    expect(await client.sync({ force: true })).toMatchObject({ flushed: 1, remaining: 0 });
    expect(server.sent.filter((r) => r.path === "/v1/subscribe")).toHaveLength(2);
  });

  it("follows what another tab stored, before and during a request", async () => {
    const server = scriptedServer();
    const storage = memoryStorage();
    const one = server.client(storage);
    const two = server.client(storage);
    await one.prompt.subscribe({ email: "user@example.com" });
    expect(two.canUnsubscribe()).toBe(true);
    await two.prompt.subscribe({ email: "user@example.com" });
    expect(server.sent[1]!.body.signup_token).toBe("token-1");

    // `two` signs up while `one` waits for the status: the reply is about the earlier sign-up.
    server.before = async (path) => {
      if (path !== "/v1/status") return;
      server.before = async () => {};
      await two.prompt.subscribe({ email: "user@example.com" });
    };
    server.status = "not_asked";
    await one.sync({ force: true });
    expect(JSON.parse(storage.get() as string)).toMatchObject({ state: "pending", signup_token: "token-3" });
    expect(await one.unsubscribe()).toEqual({ ok: true });
    expect(server.sent.at(-1)!.body.signup_token).toBe("token-3");
    expect([two.canUnsubscribe(), two.prompt.shouldAsk({ goodMoment: true })]).toEqual([false, false]);
  });

  it("ends the sign-up of another tab too when it comes during unsubscribe()", async () => {
    const server = scriptedServer();
    const storage = memoryStorage();
    const one = server.client(storage);
    const two = server.client(storage);
    await one.prompt.subscribe({ email: "user@example.com" });
    server.before = async (path) => {
      if (path !== "/v1/unsubscribe") return;
      server.before = async () => {};
      await two.prompt.subscribe({ email: "user@example.com" });
    };
    expect(await one.unsubscribe()).toEqual({ ok: true });
    const ended = server.sent.filter((r) => r.path === "/v1/unsubscribe").map((r) => r.body.signup_token);
    expect(ended.sort()).toEqual(["token-1", "token-2"]);
    expect(one.state()).toBe("never");
  });

  it("does not call it unsubscribed when an unanswered sign-up may have arrived", async () => {
    const server = scriptedServer();
    const client = server.client(memoryStorage());
    await client.prompt.subscribe({ email: "user@example.com" });
    server.online = false;
    await client.prompt.subscribe({ email: "other@example.com" });
    expect(await client.unsubscribe()).toEqual({ ok: false, error: "network_error" });
    expect([client.state(), client.canUnsubscribe()]).toEqual(["pending", true]);
    server.online = true;
    // The sign-up that did get an answer is ended for certain.
    expect(await client.unsubscribe()).toEqual({ ok: false, error: "signup_uncertain" });
    expect(server.sent.at(-1)).toMatchObject({ path: "/v1/unsubscribe", body: { signup_token: "token-1" } });
    expect([client.state(), client.canUnsubscribe()]).toEqual(["never", false]);
    expect(await client.sync({ force: true })).toMatchObject({ flushed: 0 });
  });

  it("remembers an unanswered sign-up until unsubscribe(), however its retries end", async () => {
    const uncertain = { ok: false, error: "signup_uncertain" };
    for (const ending of ["accepted", "refused", "challenge", "given up", "other address"] as const) {
      const server = scriptedServer();
      const storage = memoryStorage();
      const client = server.client(storage);
      await client.prompt.subscribe({ email: "user@example.com" });
      server.online = false;
      await client.prompt.subscribe({ email: "user@example.com" });
      if (ending === "given up") for (let i = 0; i < 10; i++) await client.sync({ force: true });
      server.online = true;
      if (ending === "refused") server.refuse = { status: 400, error: "invalid_email" };
      if (ending === "challenge") server.refuse = { status: 403, error: "challenge_required" };
      if (ending === "other address") await client.prompt.subscribe({ email: "b@example.com" });
      await client.sync({ force: true });
      server.refuse = null;
      expect(JSON.parse(storage.get() as string).queue, ending).toEqual([]);
      // Also after a restart.
      const restarted = server.client(storage);
      expect(await restarted.unsubscribe(), ending).toEqual(uncertain);
      await restarted.prompt.subscribe({ email: "user@example.com" });
      expect(await restarted.unsubscribe(), ending).toEqual({ ok: true });
    }
  });

  it("knows that a sign-up made without any network has not arrived", async () => {
    const server = scriptedServer();
    const client = server.client(memoryStorage());
    vi.stubGlobal("navigator", { onLine: false });
    try {
      server.online = false;
      expect(await client.prompt.subscribe({ email: "user@example.com" })).toMatchObject({ queued: true });
      vi.stubGlobal("navigator", { onLine: true });
      server.online = true;
      expect(await client.sync({ force: true })).toMatchObject({ flushed: 1 });
      expect(await client.unsubscribe()).toEqual({ ok: true });
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("lets one tab at a time send, so a queued sign-up goes out once", async () => {
    const waiting = new Map<string, Promise<unknown>>();
    const locks = {
      request(name: string, _options: unknown, run: () => Promise<unknown>) {
        const result = (waiting.get(name) ?? Promise.resolve()).then(run);
        waiting.set(name, result.catch(() => undefined));
        return result;
      },
    };
    for (const how of ["locks", "refused"] as const) {
      const server = scriptedServer();
      const storage = { ...memoryStorage(), lock: "bydel:test" };
      vi.stubGlobal("navigator", {
        locks: how === "locks" ? locks : { request: () => Promise.reject(new Error("SecurityError")) },
      });
      try {
        server.online = false;
        await server.client(storage).prompt.subscribe({ email: "user@example.com" });
        server.online = true;
        server.sent.length = 0;
        const tabs = how === "locks" ? [server.client(storage), server.client(storage)] : [server.client(storage)];
        await Promise.all(tabs.map((tab) => tab.sync({ force: true })));
        expect(server.sent.filter((r) => r.path === "/v1/subscribe"), how).toHaveLength(1);
        expect(JSON.parse(storage.get() as string), how).toMatchObject({ signup_token: "token-1", queue: [] });
      } finally {
        vi.unstubAllGlobals();
      }
    }
  });

  it("goes on after a minute when another tab never gives up its turn", async () => {
    vi.useFakeTimers();
    // As browsers do it: the wait ends only when the caller's signal says so.
    vi.stubGlobal("navigator", {
      locks: {
        request: (_name: string, options: { signal?: AbortSignal }) =>
          new Promise((_, reject) => options.signal?.addEventListener("abort", () => reject(options.signal!.reason))),
      },
    });
    try {
      const server = scriptedServer();
      const client = server.client({ ...memoryStorage(), lock: "bydel:test" });
      let result: unknown;
      void client.prompt.subscribe({ email: "user@example.com" }).then((r) => (result = r));
      await vi.advanceTimersByTimeAsync(59_000);
      expect(server.sent).toHaveLength(0);
      await vi.advanceTimersByTimeAsync(2_000);
      expect(result).toMatchObject({ ok: true });
      expect(server.sent.filter((r) => r.path === "/v1/subscribe")).toHaveLength(1);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.unstubAllGlobals();
      vi.useRealTimers();
    }
  });

  it("starts empty when storage cannot be read, and finds the state again later", async () => {
    vi.useFakeTimers();
    try {
      for (const how of ["throws", "rejects", "hangs"] as const) {
        const server = scriptedServer();
        const memory = memoryStorage();
        await server.client(memory).prompt.subscribe({ email: "user@example.com" });
        let broken = true;
        const client = server.client({
          get: () => {
            if (how === "throws") {
              if (broken) throw new Error("locked");
              return memory.get();
            }
            if (!broken) return Promise.resolve(memory.get() as string);
            return how === "rejects" ? Promise.reject(new Error("locked")) : new Promise(() => {});
          },
          set: (value) => memory.set(value),
        });
        await vi.advanceTimersByTimeAsync(30_000);
        await client.init();
        expect(client.state(), how).toBe("not_asked");
        broken = false;
        expect(await client.unsubscribe(), how).toEqual({ ok: true });
        expect(server.sent.at(-1)!.body.signup_token, how).toBe("token-1");
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it("goes on when a write never ends or fails without anyone waiting", async () => {
    vi.useFakeTimers();
    const unhandled = vi.fn();
    process.on("unhandledRejection", unhandled);
    try {
      const server = scriptedServer();
      const failing = server.client({ get: () => null, set: () => Promise.reject(new Error("disk full")) });
      expect((await failing.prompt.subscribe({ email: "user@example.com" })).ok).toBe(true);
      const hanging = server.client({ get: async () => null, set: () => new Promise(() => {}) });
      const signingUp = hanging.prompt.subscribe({ email: "user@example.com" });
      await vi.advanceTimersByTimeAsync(300_000);
      expect((await signingUp).ok).toBe(true);
    } finally {
      vi.useRealTimers();
    }
    await new Promise((done) => setTimeout(done, 5));
    process.off("unhandledRejection", unhandled);
    expect(unhandled).not.toHaveBeenCalled();
  });

  it("keeps working in memory when storage fails, with a word or without", async () => {
    for (const how of ["throws", "drops", "rejects"] as const) {
      const server = scriptedServer();
      let raw: string | null = null;
      let full = false;
      const set = (value: string) => {
        if (!full) raw = value;
        else if (how !== "drops") throw new Error("disk full");
      };
      const client = server.client(
        how === "rejects"
          ? { get: async () => raw, set: async (value) => set(value) }
          : { get: () => raw, set },
      );
      await client.init();
      client.prompt.shown();
      await client.sync();
      full = true;
      expect((await client.prompt.subscribe({ email: "user@example.com" })).ok, how).toBe(true);
      expect((await client.sync({ force: true })).ok, how).toBe(true);
      await client.prompt.subscribe({ email: "user@example.com" });
      expect(server.sent.at(-1)!.body.signup_token, how).toBe("token-1");
      full = false;
      expect(await client.unsubscribe(), how).toEqual({ ok: true });
      expect(JSON.parse(raw!), how).toMatchObject({ state: "never", signup_token: null });
    }
  });

  it("writes to asynchronous storage in order, and reads nothing older back", async () => {
    const server = scriptedServer();
    let raw: string | null = null;
    let delay = 20;
    const client = await Bydel.create({
      projectUrl: "https://news.example.com",
      platform: "ios",
      fetch: server.fetch,
      storage: {
        async get() {
          const value = raw;
          await new Promise((done) => setTimeout(done, 5));
          return value;
        },
        async set(value) {
          await new Promise((done) => setTimeout(done, (delay = Math.max(0, delay - 10))));
          raw = value;
        },
      },
    });
    client.prompt.shown();
    client.prompt.later();
    const syncing = client.sync();
    await new Promise((done) => setTimeout(done, 1));
    client.settingsOpened();
    await syncing;
    await client.sync({ force: true });
    expect(server.sent.map((r) => r.body.event).sort()).toEqual(["prompt_deferred", "prompt_shown", "settings_opened"]);
    expect(JSON.parse(raw!)).toMatchObject({ state: "later", ask_count: 1, queue: [] });
  });

  it("lets the app call the client from openUrl", async () => {
    const calls: unknown[] = [];
    const client: Bydel = new Bydel({
      projectUrl: "https://news.example.com",
      platform: "linux",
      storage: memoryStorage(),
      fetch: async (input) =>
        String(input).endsWith("/v1/subscribe")
          ? new Response(
              JSON.stringify({
                ok: false,
                error: "challenge_required",
                challenge_url: "https://news.example.com/subscribe",
              }),
              { status: 403 },
            )
          : new Response(JSON.stringify({ ok: true, state: "not_asked" }), { status: 200 }),
      openUrl: async (url) => {
        calls.push(url, (await client.sync({ force: true })).ok);
      },
    });
    expect(await client.prompt.subscribe({ email: "user@example.com" })).toMatchObject({ ok: false });
    expect(calls).toEqual(["https://news.example.com/subscribe", true]);
  });

  it("gives up on a request without an answer, so that later calls get their turn", async () => {
    vi.useFakeTimers();
    try {
      const server = scriptedServer();
      const client = server.client(memoryStorage());
      client.settingsOpened();
      client.prompt.shown();
      server.before = () => new Promise(() => {});
      const syncing = client.sync({ force: true });
      const signingUp = client.prompt.subscribe({ email: "user@example.com" });
      await vi.advanceTimersByTimeAsync(30_000);
      expect(await syncing).toMatchObject({ ok: false, synced: false, error: "timeout", remaining: 2 });
      expect(server.sent).toHaveLength(2);
      server.before = async () => {};
      await vi.advanceTimersByTimeAsync(30_000);
      expect(await signingUp).toMatchObject({ ok: true, queued: true });
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("never sends the address and the token on to where a redirect points", async () => {
    const seen: string[] = [];
    const listen = (handler: RequestListener) =>
      new Promise<{ url: string; close: () => void }>((done) => {
        const server = createServer(handler).listen(0, "127.0.0.1", () => {
          const { port } = server.address() as AddressInfo;
          done({ url: `http://127.0.0.1:${port}`, close: () => server.close() });
        });
      });
    const elsewhere = await listen((req, res) => {
      seen.push(req.url!);
      res.end(JSON.stringify({ ok: true, next: "done", signup_token: "not-bydel" }));
    });
    const bydel = await listen((req, res) => {
      res.writeHead(req.method === "POST" ? 307 : 304, { location: `${elsewhere.url}${req.url}` }).end();
    });
    try {
      const storage = memoryStorage();
      const server = scriptedServer();
      server.online = false;
      await server.client(storage).prompt.subscribe({ email: "user@example.com" });
      const client = new Bydel({ projectUrl: bydel.url, platform: "web", storage });
      expect(await client.prompt.subscribe({ email: "user@example.com" })).toEqual({ ok: false, error: "http_307" });
      // The queued one waits: the network, not Bydel, turned it away.
      expect(await client.sync({ force: true })).toMatchObject({ flushed: 0, remaining: 1 });
      expect(seen).toEqual([]);
    } finally {
      elsewhere.close();
      bydel.close();
    }
  });

  it("does not show the token or the address when the client is printed", async () => {
    const server = scriptedServer();
    const client = server.client(fileStorage(join(tmpdir(), "bydel-never-written", "state.json")));
    const quiet = server.client({ get: () => null, set: () => {} });
    for (const printed of [client, quiet]) {
      server.online = true;
      await printed.prompt.subscribe({ email: "user@example.com" });
      server.online = false;
      await printed.prompt.subscribe({ email: "user@example.com" });
      const text = inspect(printed, { depth: 9 }) + JSON.stringify(printed);
      expect(text).toContain("https://news.example.com");
      expect(text).not.toMatch(/token-|user@example/);
    }
    rmSync(join(tmpdir(), "bydel-never-written"), { recursive: true, force: true });
  });

  it("fileStorage keeps the last good state when there is no room for a new one", () => {
    const dir = mkdtempSync(join(tmpdir(), "bydel-test-"));
    tempDirs.push(dir);
    // File names end at 255 bytes: this one fits, a temporary file next to it does not.
    const path = join(dir, "s".repeat(250));
    writeFileSync(path, "last good state");
    expect(() => fileStorage(path).set("new state")).toThrow();
    expect(readFileSync(path, "utf8")).toBe("last good state");

    const other = join(dir, "state.json");
    fileStorage(other).set("one");
    fileStorage(other).set("two");
    expect(readFileSync(other, "utf8")).toBe("two");
    expect(readdirSync(dir).sort()).toEqual(["s".repeat(250), "state.json"]);
  });

  it("shows the server the sign-up it made before, also when the new one had to wait", async () => {
    const sent: Record<string, unknown>[] = [];
    let online = true;
    let count = 0;
    const storage = memoryStorage();
    const client = new Bydel({
      projectUrl: "https://news.example.com",
      platform: "web",
      storage,
      fetch: async (input, init) => {
        if (!online) throw new TypeError("offline");
        if (String(input).endsWith("/v1/subscribe")) sent.push(JSON.parse(String(init?.body)));
        return new Response(JSON.stringify({ ok: true, next: "check_email", signup_token: `token-${(count += 1)}` }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      },
    });
    await client.prompt.subscribe({ email: "web@example.com" });
    expect(sent[0]).not.toHaveProperty("signup_token");
    await client.prompt.subscribe({ email: "web@example.com" });
    expect(sent[1]).toMatchObject({ signup_token: "token-1" });

    online = false;
    expect(await client.prompt.subscribe({ email: "web@example.com" })).toMatchObject({ queued: true });
    online = true;
    await client.sync({ force: true });
    expect(sent[2]).toMatchObject({ email: "web@example.com", signup_token: "token-2" });
  });

  it("unsubscribes with a request that a browser sends without asking first", async () => {
    const types: Record<string, string | null> = {};
    const client = new Bydel({
      projectUrl: "https://news.example.com",
      platform: "web",
      storage: memoryStorage(),
      fetch: async (input, init) => {
        types[new URL(String(input)).pathname] = new Headers(init?.headers).get("content-type");
        return new Response(JSON.stringify({ ok: true, next: "done", signup_token: "token-1" }), { status: 200 });
      },
    });
    await client.prompt.subscribe({ email: "web@example.com" });
    expect(await client.unsubscribe()).toEqual({ ok: true });
    expect(types).toEqual({
      "/v1/subscribe": "application/json; charset=utf-8",
      "/v1/unsubscribe": "text/plain;charset=UTF-8",
    });
  });

  it("does not mistake a network's login page for a finished unsubscribe", async () => {
    const storage = memoryStorage();
    let reply = JSON.stringify({ ok: true, next: "done", signup_token: "token-1" });
    const client = new Bydel({
      projectUrl: "https://news.example.com",
      platform: "website",
      storage,
      fetch: async () => new Response(reply, { status: 200 }),
    });
    await client.prompt.subscribe({ email: "portal@example.com" });
    reply = "<!doctype html><title>Sign in to this network</title>";
    expect(await client.unsubscribe()).toEqual({ ok: false, error: "http_200" });
    expect(client.state()).toBe("subscribed");
    expect(client.canUnsubscribe()).toBe(true);
  });

  it("renders accessible <BydelPrompt> and supports headless & keyboard interactions", async () => {
    const storage = memoryStorage();
    const client = new Bydel({
      projectUrl: "https://news.example.com",
      platform: "website",
      storage,
      fetch: async () =>
        new Response(JSON.stringify({ ok: true, next: "check_email" }), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
      now: () => Date.parse("2026-06-01T00:00:00.000Z"),
    });

    // 1. Default accessible UI
    let tree = renderWithMockReact(BydelPrompt, { client, goodMoment: true });
    expect(tree).not.toBeNull();
    expect(client.state()).toBe("not_asked");

    const sections = findNodes(tree, (n) => n.type === "section");
    expect(sections[0]?.props.role).toBe("region");
    expect(sections[0]?.props["aria-labelledby"]).toBeTruthy();

    const inputs = findNodes(tree, (n) => n.type === "input" && n.props.type === "email");
    expect(inputs.length).toBe(1);
    expect(inputs[0]?.props.required).toBe(true);

    // Update email and submit
    (inputs[0]?.props.onChange as (e: { target: { value: string } }) => void)({
      target: { value: "react@example.com" },
    });
    tree = renderWithMockReact(BydelPrompt, { client, goodMoment: true });
    const forms = findNodes(tree, (n) => n.type === "form");
    await (forms[0]?.props.onSubmit as (e: { preventDefault(): void }) => Promise<void>)({
      preventDefault() {},
    });

    tree = renderWithMockReact(BydelPrompt, { client, goodMoment: true });
    const statusSections = findNodes(tree, (n) => n.type === "section");
    expect(statusSections[0]?.props.role).toBe("status");
    expect(client.state()).toBe("pending");

    // 2. Headless render-prop & Escape key -> later()
    resetMockReact();
    const client2 = new Bydel({
      projectUrl: "https://news.example.com",
      platform: "website",
      storage: memoryStorage(),
      now: () => Date.parse("2026-06-01T00:00:00.000Z"),
    });
    let capturedLater: (() => void) | undefined;
    renderWithMockReact(BydelPrompt, {
      client: client2,
      goodMoment: true,
      children: (ctx) => {
        capturedLater = ctx.later;
        return null;
      },
    });
    capturedLater?.();
    expect(client2.state()).toBe("later");

    // 3. Escape key on default UI triggers later()
    resetMockReact();
    const client3 = new Bydel({
      projectUrl: "https://news.example.com",
      platform: "website",
      storage: memoryStorage(),
      now: () => Date.parse("2026-06-01T00:00:00.000Z"),
    });
    const tree3 = renderWithMockReact(BydelPrompt, { client: client3, goodMoment: true });
    const sec3 = findNodes(tree3, (n) => n.type === "section")[0];
    (sec3?.props.onKeyDown as (e: { key: string; stopPropagation(): void }) => void)({
      key: "Escape",
      stopPropagation() {},
    });
    expect(client3.state()).toBe("later");

    // 4. Channels, topics, challenge_required link, and never() button
    resetMockReact();
    const client4 = new Bydel({
      projectUrl: "https://news.example.com",
      platform: "linux",
      storage: memoryStorage(
        JSON.stringify({
          schema_version: 1,
          install_id: "dddddddd-dddd-4ddd-8ddd-dddddddddddd",
          state: "not_asked",
          pre_subscribe_state: null,
          challenge_pending: false,
          channel: null,
          first_seen_at: "2026-06-01T00:00:00.000Z",
          ask_count: 0,
          last_asked_at: null,
          deferred_at: null,
          last_sync_at: null,
          config_etag: null,
          config: {
            api_version: 1,
            project: {
              id: "example",
              name: "Example",
              public_signup: true,
              brand: { wordmark: "Example", accent: "#3a5aff", logo_url: null, site_url: null, privacy_url: null },
            },
            channels: [
              { id: "stable", label: "Stable", includes: [], default: true, beta: false },
              { id: "beta", label: "Beta", includes: ["stable"], default: false, beta: true },
            ],
            topics: [
              { id: "updates", label: "Updates", description: "Release notes", default_audience: "all" },
            ],
            platforms: ["linux"],
            prompt_policy: { first_ask_after_days: 0, reask_after_days: 30, max_asks: 2 },
            confirmation: { app: true, website: true, hosted_page: true },
            turnstile: { mode: "always", site_key: null },
            texts: {},
            hosted_subscribe_url: "https://news.example.com/subscribe",
          },
          queue: [],
        }),
      ),
      fetch: async () =>
        new Response(
          JSON.stringify({
            ok: false,
            error: "challenge_required",
            challenge_url: "https://news.example.com/subscribe?from=app",
          }),
          { status: 403, headers: { "content-type": "application/json" } },
        ),
      now: () => Date.parse("2026-06-01T00:00:00.000Z"),
    });

    let tree4 = renderWithMockReact(BydelPrompt, { client: client4, goodMoment: true, showName: true });
    expect(findNodes(tree4, (n) => n.type === "input" && n.props.type === "radio").length).toBe(2);
    expect(findNodes(tree4, (n) => n.type === "input" && n.props.type === "checkbox").length).toBe(1);
    const email4 = findNodes(tree4, (n) => n.type === "input" && n.props.type === "email")[0];
    (email4?.props.onChange as (e: { target: { value: string } }) => void)({
      target: { value: "challenge@example.com" },
    });
    tree4 = renderWithMockReact(BydelPrompt, { client: client4, goodMoment: true, showName: true });
    const form4 = findNodes(tree4, (n) => n.type === "form")[0];
    await (form4?.props.onSubmit as (e: { preventDefault(): void }) => Promise<void>)({
      preventDefault() {},
    });
    tree4 = renderWithMockReact(BydelPrompt, { client: client4, goodMoment: true, showName: true });
    const alerts = findNodes(tree4, (n) => n.props.role === "alert");
    expect(alerts.length).toBe(1);
    const links = findNodes(tree4, (n) => n.type === "a");
    expect(links[0]?.props.href).toBe("https://news.example.com/subscribe?from=app");

    const neverBtn = findNodes(tree4, (n) => n.type === "button" && n.children.includes("Don't ask again"))[0];
    (neverBtn?.props.onClick as () => void)();
    expect(client4.state()).toBe("never");
  });

  it("only opens challenge_url matching the configured projectUrl origin (https or loopback http)", async () => {
    const cases: Array<{ projectUrl: string; url: string; allowed: boolean }> = [
      { projectUrl: "https://news.example.com", url: "https://news.example.com/subscribe?from=app", allowed: true },
      { projectUrl: "https://news.example.com/p/alpha", url: "https://news.example.com/p/alpha/subscribe?from=app", allowed: true },
      { projectUrl: "https://news.example.com", url: "https://evil.example/phish", allowed: false },
      { projectUrl: "https://news.example.com", url: "https://news.example.com:8443/subscribe", allowed: false },
      { projectUrl: "https://news.example.com", url: "https://user:pass@news.example.com/subscribe", allowed: false },
      { projectUrl: "https://news.example.com", url: "http://127.0.0.1:8787/subscribe?from=app", allowed: false },
      { projectUrl: "http://127.0.0.1:8787", url: "http://127.0.0.1:8787/subscribe?from=app", allowed: true },
      { projectUrl: "http://localhost:8787", url: "http://localhost:8787/subscribe?from=app", allowed: true },
      { projectUrl: "http://[::1]:8787", url: "http://[::1]:8787/subscribe?from=app", allowed: true },
      { projectUrl: "http://127.0.0.1:8787", url: "http://localhost:8787/subscribe?from=app", allowed: false },
      { projectUrl: "https://news.example.com", url: "http://news.example.com/subscribe?from=app", allowed: false },
      { projectUrl: "https://news.example.com", url: "javascript:alert(1)", allowed: false },
      { projectUrl: "https://news.example.com", url: "file:///etc/passwd", allowed: false },
      { projectUrl: "https://news.example.com", url: "myapp://evil/deep-link", allowed: false },
    ];

    for (const tc of cases) {
      const opened: string[] = [];
      const client = new Bydel({
        projectUrl: tc.projectUrl,
        platform: "web",
        storage: memoryStorage(),
        openUrl: (u) => {
          opened.push(u);
        },
        fetch: async () =>
          new Response(
            JSON.stringify({ ok: false, error: "challenge_required", challenge_url: tc.url }),
            { status: 403, headers: { "content-type": "application/json" } },
          ),
      });
      const res = await client.prompt.subscribe({ email: "user@example.com" });
      expect(res.ok).toBe(false);
      if (tc.allowed) {
        expect(opened, tc.url).toEqual([tc.url]);
        expect("challengeUrl" in res ? res.challengeUrl : undefined, tc.url).toBe(tc.url);
      } else {
        expect(opened, tc.url).toEqual([]);
        expect("challengeUrl" in res ? res.challengeUrl : undefined, tc.url).toBeUndefined();
      }
    }
  });
});
