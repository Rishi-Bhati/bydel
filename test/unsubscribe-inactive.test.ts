/**
 * Unsubscribing keeps working while a project is paused or archived; nothing else does, and an invalid
 * token learns no more than before (design 8 and 16.8).
 */
import { afterEach, describe, expect, it } from "vitest";
import { env } from "cloudflare:test";
import { updateProject, type ProjectScope } from "../src/data";
import { linkToken, newConfirmToken, newSignupToken } from "../src/tokens";
import { createClashContext, formPost, jsonPost, type ClashContext } from "./clash-helpers";
import {
  confirm,
  confirmToken,
  freshIp,
  linkForApp,
  mailsTo,
  signUp,
  status,
  turnOffConfirmation,
  unsubscribe,
} from "./public-signups";

type Inactive = "paused" | "archived";
type Fetch = ClashContext["fetchA"];

const REFUSED = {
  paused: { code: 503, body: { ok: false, error: "project_paused" } },
  archived: { code: 404, body: { ok: false, error: "unknown_project" } },
} as const;

const ONE_CLICK = formPost({ "List-Unsubscribe": "One-Click" });
const setStatus = async (projectId: string, to: Inactive | "active"): Promise<void> => {
  expect((await updateProject(env, projectId, { status: to }))?.status).toBe(to);
};
const query = (token: string): string => `?t=${encodeURIComponent(token)}`;
const answer = async (res: Response) => ({
  code: res.status,
  headers: [...res.headers].sort(),
  text: await res.text(),
});
const personState = async (db: ProjectScope, id: string) => (await db.subscriberById(id))?.status;

async function expectRefused(res: Response, state: Inactive): Promise<void> {
  expect(res.status).toBe(REFUSED[state].code);
  expect(await res.json()).toEqual(REFUSED[state].body);
}

afterEach(() => setStatus("default", "active"));

describe.each(["paused", "archived"] as const)("a project that is %s", (state) => {
  /** Every way a request reaches a project, each with a person who is subscribed there. */
  const ways: [name: string, pick: (ctx: ClashContext) => { fetch: Fetch; db: ProjectScope; prefix: string }][] = [
    ["/p/<slug>", (ctx) => ({ fetch: ctx.fetchA, db: ctx.scopeA, prefix: `/p/${ctx.fixture.projectA}` })],
    ["its own host", (ctx) => ({ fetch: ctx.fetchHostA, db: ctx.scopeA, prefix: "" })],
    ["the unprefixed default routes", (ctx) => ({ fetch: ctx.fetchDefault, db: ctx.scopeDefault, prefix: "" })],
  ];

  describe.each(ways)("reached through %s", (_name, pick) => {
    it.each(["/unsubscribe", "/subscribe/unsubscribe"])("unsubscribes on the page %s opens", async (path) => {
      const ctx = await createClashContext({ seedDefault: true });
      const { fetch, db, prefix } = pick(ctx);
      const id = ctx.fixture.sharedSubscriberId;
      const token = await linkToken(env, id, "unsubscribe", db.projectId);
      await setStatus(db.projectId, state);

      const page = await fetch(`${path}${query(token)}`);
      expect(page.status).toBe(200);
      expect(await page.text()).toContain(`<form method="post" action="${prefix}${path}">`);
      expect(await personState(db, id)).toBe("subscribed");

      const done = await fetch(path, formPost({ t: token }));
      expect(done.status).toBe(200);
      expect(await done.text()).toContain("You are unsubscribed");
      expect(await personState(db, id)).toBe("unsubscribed");
      expect((await fetch(path, formPost({ t: token }))).status).toBe(200);
    });

    it("accepts a mail app's one-click request", async () => {
      const ctx = await createClashContext({ seedDefault: true });
      const { fetch, db } = pick(ctx);
      const id = ctx.fixture.sharedSubscriberId;
      const token = await linkToken(env, id, "unsubscribe", db.projectId);
      await setStatus(db.projectId, state);
      expect((await fetch(`/unsubscribe${query(token)}`, ONE_CLICK)).status).toBe(200);
      expect(await personState(db, id)).toBe("unsubscribed");
    });
  });

  it.each(["fetchA", "fetchHostA"] as const)("ends a confirmed sign-up by its token (%s)", async (via) => {
    const ctx = await createClashContext();
    const { body } = await signUp(ctx.fetchA, "app@example.com", "inactive-install-1");
    await confirm(ctx.fetchA, await confirmToken(ctx.scopeA, "app@example.com"));
    await setStatus(ctx.fixture.projectA, state);

    for (let i = 0; i < 2; i++) {
      const reply = await unsubscribe(ctx[via], body.signup_token);
      expect([reply.status, reply.body]).toEqual([200, { ok: true }]);
    }
    expect((await ctx.scopeA.subscriberByEmail("app@example.com"))?.status).toBe("unsubscribed");
    await setStatus(ctx.fixture.projectA, "active");
    expect((await status(ctx.fetchA, "inactive-install-1")).state).toBe("unsubscribed");
  });

  it("withdraws an unconfirmed sign-up by its token", async () => {
    const ctx = await createClashContext();
    const { body } = await signUp(ctx.fetchA, "app@example.com", "inactive-install-2");
    const link = await linkForApp(ctx.scopeA, "app@example.com");
    await setStatus(ctx.fixture.projectA, state);
    expect((await unsubscribe(ctx.fetchA, body.signup_token)).body).toEqual({ ok: true });

    await setStatus(ctx.fixture.projectA, "active");
    expect((await confirm(ctx.fetchA, link)).status).toBe(400);
    expect((await ctx.scopeA.subscriberByEmail("app@example.com"))?.status).toBe("pending");
  });

  it("answers a web app on an allowed site when it sends the token as plain text", async () => {
    const ctx = await createClashContext();
    const site = "https://good.example.com";
    const { config } = (await updateProject(env, ctx.fixture.projectA, {}))!;
    await updateProject(env, ctx.fixture.projectA, {
      config: JSON.stringify({ ...JSON.parse(config), cors_origins: [site] }),
    });
    const { body } = await signUp(ctx.fetchA, "web@example.com", "inactive-install-3");
    await setStatus(ctx.fixture.projectA, state);
    const send = (origin: string) =>
      ctx.fetchA("/v1/unsubscribe", {
        method: "POST",
        headers: { "content-type": "text/plain;charset=UTF-8", origin, ...freshIp() },
        body: JSON.stringify({ signup_token: body.signup_token }),
      });
    expect((await send("https://other.example.com")).status).toBe(403);
    const res = await send(site);
    expect(res.status).toBe(200);
    expect(res.headers.get("access-control-allow-origin")).toBe(site);

    // The browser's question before a JSON request carries no token, so it stays refused.
    const preflight = { method: "OPTIONS", headers: { origin: site, "access-control-request-method": "POST" } };
    await expectRefused(await ctx.fetchA("/v1/unsubscribe", preflight), state);
  });

  it("sends no email when the token cannot end the subscription", async () => {
    const ctx = await createClashContext();
    const { projectA, sharedEmail, sharedSubscriberId } = ctx.fixture;
    await turnOffConfirmation(projectA);
    const { body } = await signUp(ctx.fetchA, sharedEmail, "inactive-install-4");
    expect(body.next).toBe("done");
    await setStatus(projectA, state);
    expect((await unsubscribe(ctx.fetchA, body.signup_token)).body).toEqual({ ok: true });
    expect(await personState(ctx.scopeA, sharedSubscriberId)).toBe("subscribed");
    expect(await mailsTo(ctx.scopeA, sharedEmail)).toEqual([]);
  });

  it("refuses everything else, also with a genuine token", async () => {
    const ctx = await createClashContext({ seedDefault: true });
    const { projectA, sharedSubscriberId: id, sharedInstallId } = ctx.fixture;
    await signUp(ctx.fetchA, "waiting@example.com", "inactive-install-5");
    const confirmLink = query(await confirmToken(ctx.scopeA, "waiting@example.com"));
    const manage = query(await linkToken(env, id, "manage", projectA));
    const leave = query(await linkToken(env, id, "unsubscribe", projectA));
    await setStatus(projectA, state);

    const signup = { email: "late@example.com", install_id: "inactive-install-6" };
    const requests: [path: string, init?: RequestInit][] = [
      ["/v1/subscribe", jsonPost(signup)],
      ["/v1/subscribe", formPost({ email: signup.email })],
      ["/api/newsletter/subscribe", jsonPost(signup)],
      ["/v1/status", jsonPost({ install_id: sharedInstallId })],
      ["/api/newsletter/status", jsonPost({ install_id: sharedInstallId })],
      ["/v1/events", jsonPost({ install_id: sharedInstallId, event: "prompt_shown" })],
      ["/v1/config"],
      ["/v1/send", jsonPost({})],
      ["/v1/subscribers", jsonPost({ email: signup.email })],
      ["/embed/v1.js"],
      ["/"],
      ["/subscribe"],
      [`/subscribe/confirm${confirmLink}`],
      [`/subscribe/confirm${confirmLink}`, { method: "POST" }],
      [`/subscribe/reconfirm${manage}`],
      [`/manage${manage}`],
      [`/subscribe/manage${manage}`],
      [`/manage${manage}`, formPost({ action: "unsubscribe" })],
      [`/manage${manage}`, formPost({ name: "New name", channel: "beta" })],
      [`/manage${leave}`],
      [`/subscribe/unsubscribe/extra${leave}`],
      [`/unsubscribe${leave}`, { method: "PUT" }],
      ["/v1/unsubscribe"],
      ["/v1/unsubscribe", { method: "OPTIONS", headers: { origin: "https://example.com" } }],
    ];
    for (const fetch of [ctx.fetchA, ctx.fetchHostA]) {
      for (const [path, init] of requests) await expectRefused(await fetch(path, init), state);
    }
    expect(await ctx.scopeA.subscriberByEmail(signup.email)).toBeNull();
    expect((await ctx.scopeA.subscriberByEmail("waiting@example.com"))?.status).toBe("pending");
    expect(await ctx.scopeA.subscriberById(id)).toMatchObject({ status: "subscribed", channel: "stable" });
  });

  it("answers a missing or invalid token exactly like any other request, and stores nothing", async () => {
    const ctx = await createClashContext();
    const { projectA, projectB, sharedSubscriberId: id } = ctx.fixture;
    const good = await linkToken(env, id, "unsubscribe", projectA);
    const goodSignup = await newSignupToken(env, projectA, crypto.randomUUID());
    const forged = (token: string) => `${token.slice(0, -4)}${token.endsWith("AAAA") ? "BBBB" : "AAAA"}`;
    const links = [
      "",
      "nonsense",
      forged(good),
      await linkToken(env, id, "unsubscribe", projectB),
      await linkToken(env, id, "manage", projectA),
      await newConfirmToken(env, projectA, id, "nonce"),
      goodSignup,
      // Genuine, but nobody is behind it any more.
      await linkToken(env, crypto.randomUUID(), "unsubscribe", projectA),
    ];
    const signups = [undefined, "", 7, "nonsense", forged(goodSignup), await newSignupToken(env, projectB, id), good];
    await setStatus(projectA, state);
    await env.DB.prepare("DELETE FROM rate_limits").run();

    // The same request for a project that does not exist: archived must look exactly like that.
    const probe = async (path: string, init?: RequestInit) => {
      const refusal = await answer(await ctx.fetchA("/v1/config"));
      expect(refusal.code).toBe(REFUSED[state].code);
      expect(await answer(await ctx.fetchA(path, init))).toEqual(refusal);
      if (state === "archived") {
        const unknown = await ctx.fetchDefault(`/p/no-such-project${path}`, init);
        expect(await answer(unknown)).toEqual(refusal);
      }
    };
    for (const token of links) {
      await probe(`/unsubscribe${query(token)}`);
      await probe(`/unsubscribe${query(token)}`, ONE_CLICK);
      await probe("/unsubscribe", formPost({ t: token }));
    }
    for (const token of signups) await probe("/v1/unsubscribe", jsonPost({ signup_token: token }));
    await probe("/v1/unsubscribe", { method: "POST", body: "{" });
    await probe("/v1/unsubscribe", jsonPost({ signup_token: goodSignup, pad: "x".repeat(20_000) }));
    await probe(`/unsubscribe${query(good)}`, formPost({ pad: "x".repeat(20_000) }));

    expect(await personState(ctx.scopeA, id)).toBe("subscribed");
    const limits = await env.DB.prepare("SELECT COUNT(*) AS n FROM rate_limits").first<{ n: number }>();
    expect(limits?.n).toBe(0);
  });

  it("keeps projects apart: a token of one changes nothing in the other", async () => {
    for (const inactiveId of ["projectA", "projectB"] as const) {
      const ctx = await createClashContext();
      const { projectA, sharedSubscriberId: id } = ctx.fixture;
      const email = "both@example.com";
      const install = "inactive-install-7";
      const { body } = await signUp(ctx.fetchA, email, install);
      await signUp(ctx.fetchB, email, install);
      await confirm(ctx.fetchA, await confirmToken(ctx.scopeA, email));
      await confirm(ctx.fetchB, await confirmToken(ctx.scopeB, email));
      const link = await linkToken(env, id, "unsubscribe", projectA);
      await setStatus(ctx.fixture[inactiveId], state);

      for (const fetch of [ctx.fetchB, ctx.fetchHostB]) {
        for (const res of [
          await fetch(`/unsubscribe${query(link)}`),
          await fetch("/unsubscribe", formPost({ t: link })),
          await fetch(`/unsubscribe${query(link)}`, ONE_CLICK),
          await fetch("/v1/unsubscribe", jsonPost({ signup_token: body.signup_token }, freshIp())),
        ]) {
          expect(res.status).toBe(inactiveId === "projectB" ? REFUSED[state].code : 400);
        }
      }
      expect(await personState(ctx.scopeA, id)).toBe("subscribed");
      expect((await ctx.scopeA.subscriberByEmail(email))?.status).toBe("subscribed");

      expect((await ctx.fetchA("/unsubscribe", formPost({ t: link }))).status).toBe(200);
      expect((await unsubscribe(ctx.fetchA, body.signup_token)).body).toEqual({ ok: true });
      expect(await personState(ctx.scopeA, id)).toBe("unsubscribed");
      expect((await ctx.scopeA.subscriberByEmail(email))?.status).toBe("unsubscribed");
      expect(await personState(ctx.scopeB, id)).toBe("subscribed");
      expect((await ctx.scopeB.subscriberByEmail(email))?.status).toBe("subscribed");
    }
  });
});

describe("a project that does not exist", () => {
  it("answers 404, also to tokens signed for its name, on every route", async () => {
    const ctx = await createClashContext();
    const id = ctx.fixture.sharedSubscriberId;
    const link = await linkToken(env, id, "unsubscribe", "no-such-project");
    const signup = await newSignupToken(env, "no-such-project", id);
    const at = (path: string, init?: RequestInit) => ctx.fetchDefault(`/p/no-such-project${path}`, init);
    for (const res of [
      await at(`/unsubscribe${query(link)}`),
      await at("/unsubscribe", formPost({ t: link })),
      await at(`/unsubscribe${query(link)}`, ONE_CLICK),
      await at("/v1/unsubscribe", jsonPost({ signup_token: signup })),
      // Unprefixed /v1 routes need a mapped host.
      await ctx.fetchDefault("/v1/unsubscribe", jsonPost({ signup_token: signup })),
    ]) {
      await expectRefused(res, "archived");
    }
  });
});
