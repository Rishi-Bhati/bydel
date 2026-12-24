/**
 * An app can end the sign-up it made: `POST /v1/unsubscribe` with the `signup_token` from
 * `/v1/subscribe`. The token must work for the person who confirmed, and be worthless against anyone
 * else's subscription, including as a way to find out whether there is one.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { env } from "cloudflare:test";
import { clashCase, createClashContext, formPost, jsonPost, type ClashContext } from "./clash-helpers";
import { runCron } from "../src/cron";
import { getProject, updateProject } from "../src/data";
import { parseProjectConfig } from "../src/config";
import { DEFAULT_RATE_LIMIT_TIERS } from "../src/ratelimit";
import { linkToken, newReconfirmToken, newSignupToken } from "../src/tokens";
import {
  ADDRESS_STATES,
  confirm,
  confirmToken,
  freshIp,
  linkForApp,
  mailsTo,
  seedAddress,
  signUp,
  status,
  turnOffConfirmation,
  unsubscribe,
} from "./public-signups";

const DAY = 86_400_000;
const later = (ms: number): void => {
  vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + ms });
};
afterEach(() => vi.useRealTimers());

const UUID = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";

async function tokenFor(ctx: ClashContext, email: string, installId: string, previous?: string): Promise<string> {
  const { body } = await signUp(ctx.fetchA, email, installId, previous ? { signup_token: previous } : {});
  expect(body.signup_token).toBeTruthy();
  return body.signup_token!;
}

async function subscribed(ctx: ClashContext, email: string, installId: string): Promise<string> {
  const token = await tokenFor(ctx, email, installId);
  expect((await confirm(ctx.fetchA, await confirmToken(ctx.scopeA, email))).status).toBe(200);
  expect((await ctx.scopeA.subscriberByEmail(email))?.status).toBe("subscribed");
  return token;
}

const stateOf = async (ctx: ClashContext, email: string) => (await ctx.scopeA.subscriberByEmail(email))?.status;

describe("signup_token", () => {
  it("is added to every success that named an install, and to nothing else", async () => {
    const ctx = await createClashContext();
    const { projectA } = ctx.fixture;
    const { text, body } = await signUp(ctx.fetchA, "with@example.com", "token-install-0001");
    expect(Object.keys(body).sort()).toEqual(["next", "ok", "signup_token"]);
    expect(body.signup_token).toMatch(new RegExp(`^v1\\.${projectA}\\.${UUID}\\.signup\\.[A-Za-z0-9_-]+$`));
    expect(text).not.toContain((await ctx.scopeA.subscriberByEmail("with@example.com"))!.id);

    // Replies existing clients already get are byte for byte what they were.
    expect((await signUp(ctx.fetchA, "without@example.com")).text).toBe('{"ok":true,"next":"check_email"}');
    // A caught bot must not find out by a missing field.
    const bot = await signUp(ctx.fetchA, "bot@example.com", "token-install-0002", { hp: "x" });
    expect(bot.body.signup_token).toHaveLength(body.signup_token!.length);
    expect(await stateOf(ctx, "bot@example.com")).toBeUndefined();
  });

  it("is new for every sign-up, so it cannot be recognised", async () => {
    const ctx = await createClashContext();
    const a = await tokenFor(ctx, "same@example.com", "token-install-0001");
    const b = await tokenFor(ctx, "same@example.com", "token-install-0001");
    expect(a).not.toBe(b);
  });

  it("does not open the pages that emailed links open", async () => {
    const ctx = await createClashContext();
    const token = await subscribed(ctx, "links@example.com", "token-install-0001");
    for (const path of ["/manage", "/unsubscribe", "/subscribe/confirm"]) {
      expect((await ctx.fetchA(path, formPost({ t: token }))).status, path).toBe(400);
    }
    expect(await stateOf(ctx, "links@example.com")).toBe("subscribed");
  });
});

describe("POST /v1/unsubscribe", () => {
  it("unsubscribes a confirmed sign-up, once, and stays quiet when repeated", async () => {
    const ctx = await createClashContext();
    const email = "leave@example.com";
    const token = await subscribed(ctx, email, "leave-install-0001");

    const first = await unsubscribe(ctx.fetchA, token);
    expect(first).toMatchObject({ status: 200, text: '{"ok":true}' });
    const row = await ctx.scopeA.subscriberByEmail(email);
    expect(row?.status).toBe("unsubscribed");
    expect(row?.unsubscribed_at).toBeTruthy();
    expect((await status(ctx.fetchA, "leave-install-0001")).state).toBe("unsubscribed");

    expect(await unsubscribe(ctx.fetchA, token)).toEqual(first);
    expect((await ctx.scopeA.subscriberByEmail(email))?.unsubscribed_at).toBe(row?.unsubscribed_at);
  });

  it("cannot end a subscription the person starts again later", async () => {
    const ctx = await createClashContext();
    const email = "back@example.com";
    const old = await subscribed(ctx, email, "back-install-0001");
    await unsubscribe(ctx.fetchA, old);
    later(DAY + 60_000);
    await subscribed(ctx, email, "back-install-0002");
    expect((await unsubscribe(ctx.fetchA, old)).text).toBe('{"ok":true}');
    expect(await stateOf(ctx, email)).toBe("subscribed");
  });

  it("withdraws an unconfirmed sign-up: the emailed link stops working and the address is forgotten", async () => {
    const ctx = await createClashContext();
    const email = "withdraw@example.com";
    const token = await tokenFor(ctx, email, "withdraw-install-0001");
    const link = await confirmToken(ctx.scopeA, email);

    expect((await unsubscribe(ctx.fetchA, token)).text).toBe('{"ok":true}');
    expect((await status(ctx.fetchA, "withdraw-install-0001")).state).toBe("unsubscribed");
    expect((await confirm(ctx.fetchA, link)).status).toBe(400);
    expect(await stateOf(ctx, email)).toBe("pending");

    later(7 * DAY + 3_660_000);
    await runCron(env);
    expect(await ctx.scopeA.subscriberByEmail(email)).toBeNull();
    expect((await status(ctx.fetchA, "withdraw-install-0001")).state).toBe("not_asked");
    // The token outlives what it was for, and says nothing about that.
    expect((await unsubscribe(ctx.fetchA, token)).text).toBe('{"ok":true}');
  });

  it("withdraws after the same app signed up twice", async () => {
    const ctx = await createClashContext();
    const email = "twice@example.com";
    const first = await tokenFor(ctx, email, "twice-install-0001");
    const second = (await signUp(ctx.fetchA, email, "twice-install-0001", { signup_token: first })).body.signup_token!;
    const link = await confirmToken(ctx.scopeA, email);

    // A newer sign-up replaced the first, so its token no longer does anything.
    expect((await unsubscribe(ctx.fetchA, first)).text).toBe('{"ok":true}');
    expect((await status(ctx.fetchA, "twice-install-0001")).state).toBe("pending");
    await unsubscribe(ctx.fetchA, second);
    expect((await confirm(ctx.fetchA, link)).status).toBe(400);
  });

  it("can be undone and done again within the day in which no second email is sent", async () => {
    for (const last of ["click", "withdraw"] as const) {
      const ctx = await createClashContext();
      const email = "undo@example.com";
      let token = await tokenFor(ctx, email, "undo-install-0001");
      const link = await confirmToken(ctx.scopeA, email);
      for (let n = 0; n < 2; n += 1) {
        await unsubscribe(ctx.fetchA, token);
        token = await tokenFor(ctx, email, "undo-install-0001", token);
        expect((await status(ctx.fetchA, "undo-install-0001")).state).toBe("pending");
      }
      if (last === "withdraw") await unsubscribe(ctx.fetchA, token);
      expect(await mailsTo(ctx.scopeA, email)).toHaveLength(1);
      expect((await confirm(ctx.fetchA, link)).status).toBe(last === "click" ? 200 : 400);
      expect(await stateOf(ctx, email)).toBe(last === "click" ? "subscribed" : "pending");
      expect((await status(ctx.fetchA, "undo-install-0001")).state).toBe(last === "click" ? "subscribed" : "unsubscribed");
      if (last === "withdraw") continue;
      await unsubscribe(ctx.fetchA, token);
      expect(await stateOf(ctx, email)).toBe("unsubscribed");
    }
  });

  it("can be undone without the old token, which gives the app no say over the subscription", async () => {
    const ctx = await createClashContext();
    const email = "undo@example.com";
    const first = await tokenFor(ctx, email, "undo-install-0001");
    const link = await confirmToken(ctx.scopeA, email);
    await unsubscribe(ctx.fetchA, first);
    const again = await tokenFor(ctx, email, "undo-install-0001");
    expect((await status(ctx.fetchA, "undo-install-0001")).state).toBe("pending");
    expect(await mailsTo(ctx.scopeA, email)).toHaveLength(1);
    expect((await confirm(ctx.fetchA, link)).status).toBe(200);
    expect(await stateOf(ctx, email)).toBe("subscribed");
    // The email belongs to the sign-up that was withdrawn, so its link proves nothing about the new one.
    expect((await status(ctx.fetchA, "undo-install-0001")).state).toBe("pending");
    await unsubscribe(ctx.fetchA, again);
    expect(await stateOf(ctx, email)).toBe("subscribed");
  });

  it("still works after a subscribed app signs up again", async () => {
    const ctx = await createClashContext();
    const email = "refresh@example.com";
    const first = await subscribed(ctx, email, "refresh-install-0001");
    const token = await tokenFor(ctx, email, "refresh-install-0001", first);
    expect((await status(ctx.fetchA, "refresh-install-0001")).state).toBe("subscribed");
    await unsubscribe(ctx.fetchA, token);
    expect(await stateOf(ctx, email)).toBe("unsubscribed");
  });

  it("gives installs linked before this change a working token once the person clicks their email", async () => {
    const ctx = await createClashContext();
    const { sharedEmail, sharedInstallId } = ctx.fixture;
    const token = await tokenFor(ctx, sharedEmail, sharedInstallId);
    await confirm(ctx.fetchA, await linkForApp(ctx.scopeA, sharedEmail));
    await unsubscribe(ctx.fetchA, token);
    expect(await stateOf(ctx, sharedEmail)).toBe("unsubscribed");
  });

  it("works while sign-ups are held behind a bot check", async () => {
    const ctx = await createClashContext();
    const { projectA } = ctx.fixture;
    const token = await subscribed(ctx, "guarded@example.com", "guarded-install-0001");
    const config = parseProjectConfig((await getProject(env, projectA))!.config);
    await updateProject(env, projectA, {
      config: JSON.stringify({ ...config, turnstile: { ...config.turnstile, mode: "always" } }),
    });
    expect((await signUp(ctx.fetchA, "guarded-new@example.com")).body.error).toBe("challenge_required");
    expect((await unsubscribe(ctx.fetchA, token)).status).toBe(200);
    expect(await stateOf(ctx, "guarded@example.com")).toBe("unsubscribed");
  });
});

describe("a token for somebody else's address", () => {
  it("changes nothing and says nothing, whatever state the address is in", async () => {
    const ctx = await createClashContext();
    for (const state of ADDRESS_STATES.filter((s) => s !== "new")) {
      const email = await seedAddress(ctx, state);
      const installId = `stranger-install-${state}`;
      const token = await tokenFor(ctx, email, installId);
      const before = await ctx.scopeA.subscriberByEmail(email);
      const mails = (await mailsTo(ctx.scopeA, email)).length;

      const reply = await unsubscribe(ctx.fetchA, token);
      expect(reply, state).toMatchObject({ status: 200, text: '{"ok":true}' });
      expect((await status(ctx.fetchA, installId)).state, state).toBe("unsubscribed");
      const after = await ctx.scopeA.subscriberByEmail(email);
      expect(after?.status, state).toBe(before?.status);
      expect(after?.unsubscribed_at, state).toBe(before?.unsubscribed_at);
      expect(await mailsTo(ctx.scopeA, email), state).toHaveLength(mails);
    }
  });

  it("gains power over an existing subscription only once its owner confirms the app by email", async () => {
    const ctx = await createClashContext();
    const email = await seedAddress(ctx, "subscribed");
    const token = await tokenFor(ctx, email, "second-install-0001");
    await confirm(ctx.fetchA, await linkForApp(ctx.scopeA, email));
    await unsubscribe(ctx.fetchA, token);
    expect(await stateOf(ctx, email)).toBe("unsubscribed");
  });

  it("switches off its own emailed link when it is ended first", async () => {
    const ctx = await createClashContext();
    const email = await seedAddress(ctx, "subscribed");
    const token = await tokenFor(ctx, email, "second-install-0001");
    await unsubscribe(ctx.fetchA, token);
    expect((await confirm(ctx.fetchA, await linkForApp(ctx.scopeA, email))).status).toBe(400);
    expect(await stateOf(ctx, email)).toBe("subscribed");
    expect((await status(ctx.fetchA, "second-install-0001")).state).toBe("unsubscribed");
  });

  it("does not get its link back once somebody else relies on it", async () => {
    const ctx = await createClashContext();
    const email = "handover@example.com";
    await unsubscribe(ctx.fetchA, await tokenFor(ctx, email, "stranger-install-0001"));
    await tokenFor(ctx, email, "person-install-0001");
    const again = await tokenFor(ctx, email, "stranger-install-0001");
    await confirm(ctx.fetchA, await confirmToken(ctx.scopeA, email));
    expect(await stateOf(ctx, email)).toBe("subscribed");
    expect((await status(ctx.fetchA, "person-install-0001")).state).toBe("pending");
    expect((await status(ctx.fetchA, "stranger-install-0001")).state).toBe("pending");
    await unsubscribe(ctx.fetchA, again);
    expect(await stateOf(ctx, email)).toBe("subscribed");
  });

  it("cannot switch off the link a person is waiting to click", async () => {
    const ctx = await createClashContext();
    const email = "waiting@example.com";
    await tokenFor(ctx, email, "person-install-0001");
    const link = await confirmToken(ctx.scopeA, email);

    // A stranger signs the address up and withdraws, before and after a new email may be sent.
    await unsubscribe(ctx.fetchA, await tokenFor(ctx, email, "stranger-install-0001"));
    expect((await confirm(ctx.fetchA, link)).status).toBe(200);
    expect((await status(ctx.fetchA, "person-install-0001")).state).toBe("subscribed");
  });

  it("cannot switch off a newer link that replaced the person's own", async () => {
    const ctx = await createClashContext();
    const email = "replaced@example.com";
    await tokenFor(ctx, email, "person-install-0001");
    later(DAY + 60_000);
    const stranger = await tokenFor(ctx, email, "stranger-install-0001");
    await unsubscribe(ctx.fetchA, stranger);
    expect((await confirm(ctx.fetchA, await confirmToken(ctx.scopeA, email))).status).toBe(200);
    expect(await stateOf(ctx, email)).toBe("subscribed");
  });

  it("cannot keep a person from signing up by withdrawing first", async () => {
    const ctx = await createClashContext();
    const email = "blocked@example.com";
    // The stranger uses up the day's one email, then withdraws it.
    await unsubscribe(ctx.fetchA, await tokenFor(ctx, email, "stranger-install-0001"));
    const link = await confirmToken(ctx.scopeA, email);
    await tokenFor(ctx, email, "person-install-0001");
    await unsubscribe(ctx.fetchA, await tokenFor(ctx, email, "stranger-install-0002"));
    expect((await confirm(ctx.fetchA, link)).status).toBe(200);
    expect(await stateOf(ctx, email)).toBe("subscribed");
    expect((await status(ctx.fetchA, "person-install-0001")).state).toBe("pending");
    expect((await status(ctx.fetchA, "stranger-install-0001")).state).toBe("unsubscribed");
  });

  it("with confirmation off, leaves the subscription alone and mails its owner their own link", async () => {
    const ctx = await createClashContext();
    await turnOffConfirmation(ctx.fixture.projectA);
    const email = await seedAddress(ctx, "subscribed");
    const stranger = await tokenFor(ctx, email, "stranger-install-0001");
    const mine = await tokenFor(ctx, "mine@example.com", "person-install-0001");

    expect((await unsubscribe(ctx.fetchA, stranger)).text).toBe((await unsubscribe(ctx.fetchA, mine)).text);
    expect(await stateOf(ctx, email)).toBe("subscribed");
    expect((await mailsTo(ctx.scopeA, email)).map((m) => m.purpose)).toEqual(["already_subscribed"]);
    expect(await stateOf(ctx, "mine@example.com")).toBe("unsubscribed");
    for (const id of ["stranger-install-0001", "person-install-0001"]) {
      expect((await status(ctx.fetchA, id)).state).toBe("unsubscribed");
    }
  });

  it("learns nothing when the person is erased", async () => {
    const ctx = await createClashContext({ withAdmin: true });
    const email = "erased@example.com";
    const token = await tokenFor(ctx, email, "stranger-install-0001");
    const { id } = (await ctx.scopeA.subscriberByEmail(email))!;
    const gone = await ctx.adminFetch("/api/admin/people/delete", jsonPost({ email, confirm: email }));
    expect(gone.status).toBe(200);
    expect((await status(ctx.fetchA, "stranger-install-0001")).state).toBe("pending");
    const left = await env.DB.prepare("SELECT COUNT(*) AS n FROM install_signups WHERE subscriber_id = ?")
      .bind(id)
      .first<{ n: number }>();
    expect(left?.n).toBe(0);
    expect((await unsubscribe(ctx.fetchA, token)).text).toBe('{"ok":true}');
  });
});

describe("unusable requests to /v1/unsubscribe", () => {
  it("refuses anything not signed for this project, always in the same words", async () => {
    const ctx = await createClashContext();
    const { projectA, projectB, sharedSubscriberId } = ctx.fixture;
    const good = await subscribed(ctx, "good@example.com", "good-install-0001");
    const [version, project, id, purpose, signature] = good.split(".") as [string, string, string, string, string];
    const flipped = (signature.startsWith("A") ? "B" : "A") + signature.slice(1);
    const bad: unknown[] = [
      undefined,
      null,
      "",
      42,
      ["x"],
      "not-a-token",
      [version, project, id, purpose, flipped].join("."),
      [version, project, id, purpose, ""].join("."),
      [version, project, crypto.randomUUID(), purpose, signature].join("."),
      [version, projectB, id, purpose, signature].join("."),
      `${good}.extra`,
      "a".repeat(4000),
      await newSignupToken(env, projectB, id),
      await linkToken(env, sharedSubscriberId, "unsubscribe", projectA),
      await linkToken(env, sharedSubscriberId, "manage", projectA),
      await newReconfirmToken(env, projectA, "rc", sharedSubscriberId, "nonce-1234567890"),
    ];
    for (const token of bad) {
      const reply = await unsubscribe(ctx.fetchA, token);
      expect(reply, String(token).slice(0, 60)).toMatchObject({
        status: 400,
        text: '{"ok":false,"error":"invalid_token"}',
      });
    }
    expect(await stateOf(ctx, "good@example.com")).toBe("subscribed");
    expect(await stateOf(ctx, ctx.fixture.sharedEmail)).toBe("subscribed");
  });

  it("treats a signed token it no longer knows like one it does", async () => {
    const ctx = await createClashContext();
    const token = await subscribed(ctx, "known@example.com", "known-install-0001");
    const unknown = await newSignupToken(env, ctx.fixture.projectA, crypto.randomUUID());
    expect(await unsubscribe(ctx.fetchA, unknown)).toEqual(await unsubscribe(ctx.fetchA, token));
  });

  it("answers bad bodies, methods and preflights like the other v1 endpoints", async () => {
    const ctx = await createClashContext();
    const post = (body: string) =>
      ctx.fetchA("/v1/unsubscribe", {
        method: "POST",
        headers: { "content-type": "application/json", ...freshIp() },
        body,
      });
    const notJson = await post("{");
    expect([notJson.status, await notJson.json()]).toEqual([400, { ok: false, error: "invalid_body" }]);
    expect((await post(JSON.stringify({ signup_token: "a".repeat(200_000) }))).status).toBe(413);
    const get = await ctx.fetchA("/v1/unsubscribe");
    expect([get.status, get.headers.get("allow")]).toEqual([405, "POST"]);
    expect((await ctx.fetchA("/v1/unsubscribe", { method: "OPTIONS" })).status).toBe(
      (await ctx.fetchA("/v1/status", { method: "OPTIONS" })).status,
    );
  });

  it("is rate limited per address and project", async () => {
    const ctx = await createClashContext();
    const headers = { "cf-connecting-ip": "198.51.100.77" };
    const send = (fetch: ClashContext["fetchA"]) => fetch("/v1/unsubscribe", jsonPost({ signup_token: "x" }, headers));
    for (let i = 0; i < DEFAULT_RATE_LIMIT_TIERS.unsubscribe.perIpProject; i += 1) {
      expect((await send(ctx.fetchA)).status).toBe(400);
    }
    const limited = await send(ctx.fetchA);
    expect(limited.status).toBe(429);
    expect(Number(limited.headers.get("retry-after"))).toBeGreaterThan(0);
    expect(((await limited.json()) as { error: string }).error).toBe("rate_limited");
    expect((await send(ctx.fetchB)).status).toBe(400);
  }, 30_000);
});

describe("two projects with the same address and the same install id", () => {
  const email = "both@example.com";
  const installId = "both-install-0001";
  const join = async (ctx: ClashContext, side: "A" | "B"): Promise<string> => {
    const [fetch, db] = side === "A" ? [ctx.fetchA, ctx.scopeA] : [ctx.fetchB, ctx.scopeB];
    const { body } = await signUp(fetch, email, installId);
    await confirm(fetch, await confirmToken(db, email));
    return body.signup_token!;
  };

  clashCase(
    "POST /v1/unsubscribe ends only the sign-up of the project it is called on",
    (ctx) => join(ctx, "A"),
    (ctx) => join(ctx, "B"),
    async (tokenA, tokenB, ctx) => {
      // Each token is worthless on the other project.
      expect((await unsubscribe(ctx.fetchB, tokenA)).body.error).toBe("invalid_token");
      expect((await unsubscribe(ctx.fetchA, tokenB)).body.error).toBe("invalid_token");
      expect((await status(ctx.fetchA, installId)).state).toBe("subscribed");

      expect((await unsubscribe(ctx.fetchA, tokenA)).status).toBe(200);
      expect((await status(ctx.fetchA, installId)).state).toBe("unsubscribed");
      expect((await status(ctx.fetchB, installId)).state).toBe("subscribed");
      expect((await ctx.scopeB.subscriberByEmail(email))?.status).toBe("subscribed");
    },
  );

  clashCase(
    "POST /v1/subscribe and /v1/status keep one install's sign-ups apart per project",
    (ctx) => signUp(ctx.fetchA, email, installId),
    (ctx) => signUp(ctx.fetchB, ctx.fixture.sharedEmail, installId),
    async (_a, _b, ctx) => {
      await confirm(ctx.fetchA, await confirmToken(ctx.scopeA, email));
      expect((await status(ctx.fetchA, installId)).state).toBe("subscribed");
      expect((await status(ctx.fetchB, installId)).state).toBe("pending");
      expect((await ctx.scopeB.subscriberByEmail(email))).toBeNull();
    },
  );
});
