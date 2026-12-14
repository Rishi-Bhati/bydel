// Regression test for security audit 3 (Hydrogen) finding #9:
// the legacy POST /api/newsletter/subscribe must defer mail delivery through ctx.waitUntil
// exactly like POST /p/<project>/v1/subscribe, so response timing cannot reveal whether a
// confirmation email was dispatched.
import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import worker from "../src/index";
import { setupTestDb } from "./helpers";

interface SpyCtx {
  ctx: ExecutionContext;
  calls: () => number;
  settle: () => Promise<void>;
}

function spyContext(): SpyCtx {
  const tasks: Promise<unknown>[] = [];
  let calls = 0;
  const ctx = {
    waitUntil(promise: Promise<unknown>) {
      calls += 1;
      tasks.push(Promise.resolve(promise));
    },
    passThroughOnException() {},
    props: {},
  } as unknown as ExecutionContext;
  return {
    ctx,
    calls: () => calls,
    settle: async () => {
      await Promise.allSettled(tasks);
    },
  };
}

describe("Security audit 3 #9: legacy subscribe defers mail delivery", () => {
  beforeEach(async () => {
    await setupTestDb();
    await env.DB.batch([
      env.DB.prepare("DELETE FROM rate_limits"),
      env.DB.prepare("DELETE FROM subscribers WHERE email IN (?, ?)").bind(
        "legacy-3f@example.com",
        "v1-3f@example.com",
      ),
    ]);
  });

  it("#9: legacy /api/newsletter/subscribe uses ctx.waitUntil like the v1 subscribe path", async () => {
    const productionEnv = { ...env, ENVIRONMENT: "production" } as typeof env;

    const legacy = spyContext();
    const legacyRes = await worker.fetch(
      new Request("https://example.com/api/newsletter/subscribe", {
        method: "POST",
        headers: { "content-type": "application/json", "cf-connecting-ip": "198.51.100.61" },
        body: JSON.stringify({ email: "legacy-3f@example.com", name: "Legacy" }),
      }),
      productionEnv,
      legacy.ctx,
    );
    expect(legacyRes.status).toBe(200);
    expect(legacy.calls()).toBeGreaterThan(0);
    await legacy.settle();

    const v1 = spyContext();
    const v1Res = await worker.fetch(
      new Request("https://example.com/p/default/v1/subscribe", {
        method: "POST",
        headers: { "content-type": "application/json", "cf-connecting-ip": "198.51.100.62" },
        body: JSON.stringify({ email: "v1-3f@example.com", name: "V1" }),
      }),
      productionEnv,
      v1.ctx,
    );
    expect(v1Res.status).toBe(200);
    expect(v1.calls()).toBeGreaterThan(0);
    await v1.settle();
  });
});
