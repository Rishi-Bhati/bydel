/**
 * A visitor's clock must never decide, silently, that they are a bot.
 *
 * `started_at` is the visitor's own clock, so a clock that runs ahead makes a slow, human submission
 * look instant or even negative. Those used to get a fake "check your inbox" and no email.
 */
import { afterEach, describe, expect, it } from "vitest";
import { env, SELF } from "cloudflare:test";
import { createClashContext, formPost, jsonPost, jsonPut, type ClashContext } from "./clash-helpers";
import {
  DEFAULT_MIN_SUBMIT_MS,
  resetTurnstileTransport,
  setTurnstileTransport,
  TURNSTILE_TEST_KEYS,
} from "../src/turnstile";

const MINUTE = 60_000;
let ip = 0;
const from = (): Record<string, string> => ({ "cf-connecting-ip": `198.18.0.${(ip = (ip % 250) + 1)}` });

async function signUp(ctx: ClashContext, email: string, fields: Record<string, unknown>): Promise<Response> {
  return ctx.fetchA("/v1/subscribe", jsonPost({ email, source: "website", ...fields }, from()));
}

async function mailsTo(ctx: ClashContext, email: string): Promise<string[]> {
  return (await ctx.scopeA.listOutbox(200)).filter((m) => m.to_address === email).map((m) => String(m.purpose));
}

/** The sign-up really happened: a pending row and one confirmation email. */
async function expectRealSignup(ctx: ClashContext, email: string, res: Response): Promise<void> {
  expect(res.status).toBe(200);
  expect(await res.json()).toMatchObject({ ok: true, next: "check_email" });
  expect((await ctx.scopeA.subscriberByEmail(email))?.status).toBe("pending");
  expect(await mailsTo(ctx, email)).toEqual(["confirm"]);
}

afterEach(() => resetTurnstileTransport());

describe("sign-up timing and wrong clocks", () => {
  it.each([
    ["2 minutes ahead", 2 * MINUTE],
    ["a day ahead", 24 * 60 * MINUTE],
    ["30 years ahead", 30 * 365 * 24 * 60 * MINUTE],
    ["2 minutes behind", -2 * MINUTE],
    ["30 years behind", -30 * 365 * 24 * 60 * MINUTE],
  ])("signs up a person whose clock is %s", async (label, skew) => {
    const ctx = await createClashContext();
    const email = `skew-${label.replace(/\W+/g, "-")}@example.com`;
    // Took 20 seconds to fill in the form.
    const res = await signUp(ctx, email, { started_at: Date.now() + skew - 20_000 });
    await expectRealSignup(ctx, email, res);
  });

  it("never answers with a fake success when a wrong clock makes a slow sign-up look instant", async () => {
    const ctx = await createClashContext();
    const email = "skew-overlap@example.com";
    // Took 20 seconds, clock 19 seconds ahead: the server sees 1 second.
    const res = await signUp(ctx, email, { started_at: Date.now() - 1000 });
    const body = (await res.json()) as { ok: boolean; error?: string; challenge_url?: string };
    // Not signed up, so the person must be told, and given a way to finish.
    expect(await ctx.scopeA.subscriberByEmail(email)).toBeNull();
    expect(res.status).toBe(403);
    expect(body.error).toBe("challenge_required");

    // The hosted page uses the server's clock, so finishing there works with the bot check turned off.
    const page = await (await SELF.fetch(body.challenge_url!)).text();
    const startedAt = Number(/name="started_at" value="(\d+)"/.exec(page)![1]);
    expect(Math.abs(Date.now() - startedAt)).toBeLessThan(MINUTE);
    const done = await ctx.fetchA(
      "/v1/subscribe",
      formPost({ email, source: "website", hp: "", started_at: String(startedAt - DEFAULT_MIN_SUBMIT_MS) }),
    );
    expect(done.status).toBe(200);
    expect(await mailsTo(ctx, email)).toEqual(["confirm"]);
  });

  it("measures time on the visitor's own clock with elapsed_ms, whatever started_at says", async () => {
    const ctx = await createClashContext();
    for (const [email, startedAt] of [
      ["elapsed-overlap@example.com", Date.now() - 1000],
      ["elapsed-ahead@example.com", Date.now() + 5 * MINUTE],
    ] as const) {
      await expectRealSignup(ctx, email, await signUp(ctx, email, { started_at: startedAt, elapsed_ms: 20_000 }));
    }
  });

  it("still catches a script that submits instantly, without telling it", async () => {
    const ctx = await createClashContext();
    const human = await signUp(ctx, "elapsed-human@example.com", { elapsed_ms: 20_000 });
    const humanBody = await human.text();
    for (const elapsed of [0, 200, DEFAULT_MIN_SUBMIT_MS - 1]) {
      const email = `elapsed-bot-${elapsed}@example.com`;
      const res = await signUp(ctx, email, { started_at: Date.now() - 60_000, elapsed_ms: elapsed });
      expect(res.status).toBe(200);
      expect(await res.text()).toBe(humanBody);
      expect(await ctx.scopeA.subscriberByEmail(email)).toBeNull();
      expect(await mailsTo(ctx, email)).toEqual([]);
    }
    const results = (await ctx.scopeA.listPublicRequests(10)).map((r) => r.result);
    expect(results.filter((r) => r === "timing_rejected")).toHaveLength(3);
  });

  it("ignores an elapsed_ms that is not a duration", async () => {
    const ctx = await createClashContext();
    for (const [i, elapsed] of [-5, "soon", null, {}, Number.MAX_VALUE].entries()) {
      const email = `elapsed-odd-${i}@example.com`;
      await expectRealSignup(ctx, email, await signUp(ctx, email, { elapsed_ms: elapsed }));
    }
  });

  it("asks for the bot check in suspicious mode when the clock is implausible, and accepts it", async () => {
    const ctx = await createClashContext({ withAdmin: true });
    await ctx.adminFetch(
      `/api/newsletter/admin/security/turnstile?project=${ctx.fixture.projectA}`,
      jsonPut({
        mode: "suspicious",
        site_key: TURNSTILE_TEST_KEYS.siteKeyPass,
        secret_key: TURNSTILE_TEST_KEYS.secretPass,
      }),
    );
    setTurnstileTransport(async () => ({ success: true, hostname: "example.com" }));

    const ahead = { started_at: Date.now() + 2 * MINUTE };
    const blocked = await signUp(ctx, "susp-ahead@example.com", ahead);
    expect(blocked.status).toBe(403);
    expect(await blocked.json()).toMatchObject({ ok: false, error: "challenge_required" });

    // A verified bot check settles it, for an implausible clock and for an instant-looking one.
    for (const [i, timing] of [ahead, { started_at: Date.now() - 1000 }].entries()) {
      const email = `susp-verified-${i}@example.com`;
      const ok = await signUp(ctx, email, { ...timing, turnstile_token: `token-${i}` });
      await expectRealSignup(ctx, email, ok);
    }
    // A measured duration is a plausible signal, so no bot check is needed.
    const measured = await signUp(ctx, "susp-measured@example.com", { ...ahead, elapsed_ms: 9000 });
    await expectRealSignup(ctx, "susp-measured@example.com", measured);
  });

  it("tells a no-JS visitor too, instead of showing the success page", async () => {
    const ctx = await createClashContext();
    const email = "nojs-fast@example.com";
    const res = await ctx.fetchA(
      "/v1/subscribe",
      formPost({ email, source: "hosted_page", hp: "", started_at: String(Date.now() - 500) }),
    );
    expect(res.status).toBe(403);
    const html = await res.text();
    expect(html).toContain("Could not subscribe");
    // The way back keeps what was typed.
    expect(html).toContain("email=nojs-fast%40example.com");
    expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM subscribers WHERE email = ?").bind(email).first("n")).toBe(0);
  });
});

