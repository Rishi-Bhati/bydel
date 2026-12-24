/**
 * F3: SQLite is synchronous here, so work that starts together with the reply holds it up, or the
 * caller's next request, for a time that depends on the address. These tests look at the order of the
 * work, not at a clock: nothing that depends on the address may run until a random wait is over, and the
 * caller has the reply before that.
 */
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type RunningNodeServer, startNodeServer } from "./http";

const STATES = ["new", "pending", "subscribed", "unsubscribed", "complained", "bounced", "suppressed"] as const;
const inDays = (n: number): string => new Date(Date.now() + n * 86_400_000).toISOString();

let dir: string;
let running: RunningNodeServer;
let queries: string[];
/** The waits the server asked for, not started: a test lets them go when it is ready. */
let held: { ms: number; go: () => void }[];

beforeEach(async () => {
  dir = mkdtempSync(path.join(os.tmpdir(), "bydel-timing-"));
  queries = [];
  held = [];
  running = await startNodeServer({
    port: 0,
    dbPath: path.join(dir, "bydel.sqlite"),
    migrationsDir: path.resolve("migrations"),
    publicDir: path.resolve("public"),
    cronIntervalMs: 0,
    trustProxy: true,
    processEnv: { ENVIRONMENT: "production", BYDEL_DATA_DIR: dir },
  });
  const insert = running.db.sqlite.prepare(
    `INSERT INTO subscribers (project_id, id, email, status, channel, signup_build_channel, source, confirm_hash, confirm_expires_at,
                              confirmed_at, consent_method, consent_source, consent_at, created_at, updated_at)
     VALUES ('default', ?, ?, ?, 'stable', 'website', 'website', ?, ?, ?, 'double_opt_in', 'website', ?, ?, ?)`,
  );
  for (const state of STATES) {
    if (state === "new" || state === "suppressed") continue;
    const waiting = state === "pending";
    const at = inDays(-3);
    insert.run(
      crypto.randomUUID(),
      `is-${state}@example.com`,
      state,
      waiting ? "0".repeat(64) : null,
      waiting ? inDays(4) : null,
      waiting ? null : at,
      waiting ? null : at,
      at,
      at,
    );
  }
  running.db.sqlite
    .prepare("INSERT INTO suppressions (email, reason, created_at) VALUES ('is-suppressed@example.com', 'manual', ?)")
    .run(inDays(-3));

  const prepare = running.db.prepare.bind(running.db);
  running.db.prepare = (sql) => {
    queries.push(sql.replace(/\s+/g, " ").trim());
    return prepare(sql);
  };
  const realSetTimeout = globalThis.setTimeout;
  vi.spyOn(globalThis, "setTimeout").mockImplementation(((fn: (...args: unknown[]) => void, ms = 0, ...args: unknown[]) => {
    // Only the waits of the public routes; Node's own HTTP client uses timers, too.
    if (!new Error().stack?.includes("src/routes/public.ts")) return realSetTimeout(() => fn(...args), ms);
    held.push({ ms, go: fn });
    return realSetTimeout(() => {}, 0);
  }) as typeof setTimeout);
  // Old counters are cleared once in a while, at random. Not here.
  vi.spyOn(Math, "random").mockReturnValue(0.5);
});

afterEach(async () => {
  for (const { go } of held.splice(0)) go();
  const closing = running.close().catch(() => {});
  await letGo(() => closing);
  vi.restoreAllMocks();
  rmSync(dir, { recursive: true, force: true });
});

/** Let every held wait end at once, and those that follow from it, until `until` is done. */
async function letGo(until: () => Promise<unknown>): Promise<void> {
  let done = false;
  const finished = until().finally(() => (done = true));
  while (!done) {
    for (const { go } of held.splice(0)) go();
    await new Promise((resolve) => setImmediate(resolve));
  }
  await finished;
}

async function post(endpoint: string, body: object, ip: string): Promise<string> {
  const res = await fetch(`${running.origin}/p/default/v1/${endpoint}`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-forwarded-for": ip },
    body: JSON.stringify(body),
  });
  expect(res.status).toBe(200);
  return res.text();
}

describe("the time a reply takes on the Node server", () => {
  it("holds no work that depends on the address: it all waits for a random moment after the reply", async () => {
    const seen: Record<string, string[]> = {};
    for (const [i, state] of STATES.entries()) {
      const ip = `198.51.100.${i + 1}`;
      const install_id = `timing-install-${state}`;
      queries.length = 0;
      await post("subscribe", { email: `is-${state}@example.com`, install_id, source: "app" }, ip);
      // The caller's next request must not be able to notice anything either.
      await post("status", { install_id }, ip);
      seen[state] = [...queries];
    }
    for (const state of STATES) expect(seen[state], state).toEqual(seen.new);
    // Nothing looked at the address or wrote about it so far.
    expect(seen.new!.filter((sql) => /FROM (subscribers|suppressions|messages)\b|INTO (subscribers|messages)\b/.test(sql))).toEqual([]);
    expect(running.db.sqlite.prepare("SELECT COUNT(*) AS n FROM messages").get()).toEqual({ n: 0 });
    expect(held).toHaveLength(STATES.length);
  });

  it("waits a different time each time", async () => {
    let next = 0;
    vi.mocked(Math.random).mockImplementation(() => [0.1, 0.35, 0.6, 0.85][(next += 1) % 4]!);
    for (let i = 0; i < 4; i += 1) await post("subscribe", { email: `r${i}@example.com`, source: "app" }, `198.51.100.${i + 1}`);
    expect(new Set(held.map(({ ms }) => ms)).size).toBeGreaterThan(1);
    for (const { ms } of held) expect(ms).toBeGreaterThanOrEqual(200);
  });

  it("does the waiting work before the server closes its database", async () => {
    await post("subscribe", { email: "late@example.com", install_id: "timing-install-late", source: "app" }, "198.51.100.9");
    expect(held).toHaveLength(1);
    let closed = false;
    const closing = running.close().then(() => (closed = true));
    // Every other step of closing is over by now; it is waiting for us.
    for (let i = 0; i < 50; i += 1) await new Promise((resolve) => setImmediate(resolve));
    expect(closed).toBe(false);
    await letGo(() => closing);

    const saved = new DatabaseSync(path.join(dir, "bydel.sqlite"), { readOnly: true });
    try {
      expect(saved.prepare("SELECT status FROM subscribers WHERE email = 'late@example.com'").get()).toEqual({ status: "pending" });
      expect(saved.prepare("SELECT COUNT(*) AS n FROM mail_outbox WHERE to_address = 'late@example.com'").get()).toEqual({ n: 1 });
    } finally {
      saved.close();
    }
  });
});
