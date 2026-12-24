/**
 * Signing an address up must not say whether it is on the list.
 *
 * The app used to be linked only to addresses its own sign-up had created, so `/v1/status` answered
 * "pending" for a new address and "not_asked" for one that was already subscribed, unsubscribed,
 * bounced or suppressed.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { env } from "cloudflare:test";
import { createClashContext, formPost, jsonPost, type ClashContext } from "./clash-helpers";
import type { Env } from "../src/env";
import { runCron } from "../src/cron";
import { linkToken } from "../src/tokens";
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
  type SignUpReply,
} from "./public-signups";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const later = (ms: number): void => {
  vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + ms });
};

afterEach(() => vi.useRealTimers());

/** Everything about a reply except the random part of its token. */
function visible(reply: SignUpReply): unknown {
  return {
    ...reply,
    text: reply.text.replace(reply.body.signup_token ?? "-", "<token>"),
    body: { ...reply.body, signup_token: reply.body.signup_token?.length },
  };
}

/** Sign one address per state up from its own install, and collect everything the caller can see. */
async function probe(ctx: ClashContext, see: (email: string, installId: string) => Promise<unknown>) {
  const seen: Record<string, unknown> = {};
  for (const state of ADDRESS_STATES) seen[state] = await see(await seedAddress(ctx, state), `probe-install-${state}`);
  return seen;
}

function expectAllAlike(seen: Record<string, unknown>): void {
  for (const state of ADDRESS_STATES) expect(seen[state], state).toEqual(seen.new);
}

describe("an address's state is not disclosed by signing it up", () => {
  it("answers the sign-up and every later status check the same for every state", async () => {
    const ctx = await createClashContext();
    const seen = await probe(ctx, async (email, installId) => {
      const first = visible(await signUp(ctx.fetchA, email, installId));
      const after = await status(ctx.fetchA, installId);
      const again = visible(await signUp(ctx.fetchA, email, installId));
      return { first, after, again, afterAgain: await status(ctx.fetchA, installId) };
    });
    expectAllAlike(seen);
    expect(seen.new).toMatchObject({ after: { state: "pending", channel: "stable" }, afterAgain: { state: "pending" } });

    // Still alike shortly before and right after the wait is over, an hour after the link stops working.
    for (const [wait, state] of [
      [7 * DAY + HOUR - 60_000, "pending"],
      [60_000, "not_asked"],
    ] as const) {
      later(wait);
      for (const s of ADDRESS_STATES) {
        expect(await status(ctx.fetchA, `probe-install-${s}`), s).toMatchObject({ state });
      }
    }
  });

  it("does the same for an install that already has its own subscription", async () => {
    const ctx = await createClashContext();
    const seen = await probe(ctx, async (email, installId) => {
      const own = `own-${installId}@example.com`;
      await signUp(ctx.fetchA, own, installId);
      await confirm(ctx.fetchA, await confirmToken(ctx.scopeA, own));
      expect((await status(ctx.fetchA, installId)).state).toBe("subscribed");
      await signUp(ctx.fetchA, email, installId);
      return status(ctx.fetchA, installId);
    });
    expectAllAlike(seen);
  });

  it("does the same on the older /api/newsletter routes", async () => {
    const ctx = await createClashContext({ seedDefault: true });
    const read = async (email: string, installId: string): Promise<unknown> => {
      const init = (body: object): RequestInit => jsonPost(body, freshIp());
      const res = await ctx.fetchDefault("/api/newsletter/subscribe", init({ email, install_id: installId }));
      expect(res.status).toBe(200);
      return (await ctx.fetchDefault("/api/newsletter/status", init({ install_id: installId }))).json();
    };
    const known = await read(ctx.fixture.sharedEmail, "legacy-probe-known");
    expect(known).toEqual(await read("legacy-new@example.com", "legacy-probe-new"));
    expect(known).toMatchObject({ state: "pending" });
  });

  it("does the same with confirmation off, within the answer it gave", async () => {
    const ctx = await createClashContext();
    await turnOffConfirmation(ctx.fixture.projectA);
    const seen = await probe(ctx, async (email, installId) => {
      const reply = visible(await signUp(ctx.fetchA, email, installId, { channel: "stable" }));
      return { reply, after: await status(ctx.fetchA, installId) };
    });
    // The accepted trade-off of turning confirmation off (17.2): `next` says who still has to confirm.
    for (const state of ["subscribed", "bounced", "suppressed"]) expect(seen[state], state).toEqual(seen.new);
    for (const state of ["unsubscribed", "complained"]) expect(seen[state], state).toEqual(seen.pending);
    expect(seen.new).toMatchObject({ reply: { body: { next: "done" } }, after: { state: "subscribed", channel: "stable" } });
    expect(seen.pending).toMatchObject({ reply: { body: { next: "check_email" } }, after: { state: "pending" } });
  });

  it("does no address-dependent work before the reply, so its timing says nothing either", async () => {
    const ctx = await createClashContext();
    const { handlePublic } = await import("../src/routes/public");
    const { resolveProject } = await import("../src/resolve");
    const url = new URL(`https://example.com/p/${ctx.fixture.projectA}/v1/subscribe`);
    // The shortest delay before the background work, so the test does not take 1.9 seconds per address.
    vi.spyOn(Math, "random").mockReturnValue(0);

    const seen = await probe(ctx, async (email, installId) => {
      const queries: string[] = [];
      const DB = new Proxy(env.DB, {
        get(target, prop) {
          const value = Reflect.get(target, prop, target) as unknown;
          if (prop === "prepare") {
            return (sql: string) => {
              queries.push(sql.replace(/\s+/g, " "));
              return target.prepare(sql);
            };
          }
          return typeof value === "function" ? value.bind(target) : value;
        },
      });
      const live = { ...env, DB, ENVIRONMENT: "production" } as unknown as Env;
      const background: Promise<unknown>[] = [];
      let beforeReply: string[] | null = null;
      const execCtx = {
        waitUntil(work: Promise<unknown>) {
          beforeReply ??= [...queries];
          background.push(work);
        },
        passThroughOnException() {},
      } as unknown as ExecutionContext;
      const resolved = await resolveProject(live, url);
      if (!resolved.ok) throw new Error("project did not resolve");
      queries.length = 0;
      const init = jsonPost({ email, install_id: installId }, freshIp());
      const res = await handlePublic(new Request(url, init), live, url, resolved, execCtx);
      expect(res.status).toBe(200);
      beforeReply ??= [...queries];
      await Promise.all(background);
      return beforeReply;
    });
    // Old counters are cleared once in a while, at random.
    for (const state of ADDRESS_STATES) {
      seen[state] = (seen[state] as string[]).filter((s) => !/^DELETE FROM (rate_limits|signup_rate_windows)/.test(s));
    }
    expectAllAlike(seen);
    // The work did happen afterwards.
    expect((await ctx.scopeA.subscriberByEmail("is-new@example.com"))?.status).toBe("pending");
    expect(await confirmToken(ctx.scopeA, "is-new@example.com")).toBeTruthy();
  });

  it("does not tell an install that tried the address when its owner signs up or leaves", async () => {
    const ctx = await createClashContext();
    const email = "watched@example.com";
    await signUp(ctx.fetchA, email, "owner-install-0001");
    await signUp(ctx.fetchA, email, "watcher-install-0001");
    await confirm(ctx.fetchA, await confirmToken(ctx.scopeA, email));
    expect((await status(ctx.fetchA, "owner-install-0001")).state).toBe("subscribed");
    expect((await status(ctx.fetchA, "watcher-install-0001")).state).toBe("pending");
    // Nor does trying again now that the address is subscribed.
    await signUp(ctx.fetchA, email, "watcher-install-0001");
    expect((await status(ctx.fetchA, "watcher-install-0001")).state).toBe("pending");
  });

  it("does not let an outsider's status check count as the person's own activity", async () => {
    const ctx = await createClashContext();
    const email = await seedAddress(ctx, "subscribed");
    await signUp(ctx.fetchA, email, "outsider-install-0001");
    const before = await ctx.scopeA.subscriberByEmail(email);
    await ctx.fetchA("/v1/status", jsonPost({ install_id: "outsider-install-0001", platform: "windows" }, freshIp()));
    const after = await ctx.scopeA.subscriberByEmail(email);
    expect(after?.last_seen_at).toBe(before?.last_seen_at);
    const platforms = await env.DB.prepare(
      "SELECT COUNT(*) AS n FROM subscriber_platforms WHERE project_id = ? AND subscriber_id = ?",
    )
      .bind(ctx.fixture.projectA, after!.id)
      .first<{ n: number }>();
    expect(platforms?.n).toBe(0);
  });
});

describe("a person who confirmed still sees their own state", () => {
  it("follows the subscription from sign-up to unsubscribing by email link", async () => {
    const ctx = await createClashContext();
    const email = "me@example.com";
    const installId = "my-install-0001";
    const { body } = await signUp(ctx.fetchA, email, installId, { channel: "stable" });
    expect(await status(ctx.fetchA, installId)).toMatchObject({ state: "pending", channel: "stable" });

    await confirm(ctx.fetchA, await confirmToken(ctx.scopeA, email));
    expect(await status(ctx.fetchA, installId)).toMatchObject({ state: "subscribed", channel: "stable" });

    // Signing up again from the same app changes nothing.
    await signUp(ctx.fetchA, email, installId, { signup_token: body.signup_token });
    expect((await status(ctx.fetchA, installId)).state).toBe("subscribed");

    const { id } = (await ctx.scopeA.subscriberByEmail(email))!;
    const link = await linkToken(env, id, "unsubscribe", ctx.fixture.projectA);
    expect((await ctx.fetchA("/unsubscribe", formPost({ t: link }))).status).toBe(200);
    expect((await status(ctx.fetchA, installId)).state).toBe("unsubscribed");
  });

  it("keeps working for installs that were linked before this change", async () => {
    const ctx = await createClashContext();
    // `seedClashProjects` links this install the way every earlier version did, with no sign-up row.
    expect(await status(ctx.fetchA, ctx.fixture.sharedInstallId)).toMatchObject({ state: "subscribed", channel: "stable" });
    // Signing up again is a new sign-up like any other: nobody ever clicked for this install.
    await signUp(ctx.fetchA, ctx.fixture.sharedEmail, ctx.fixture.sharedInstallId);
    expect((await status(ctx.fetchA, ctx.fixture.sharedInstallId)).state).toBe("pending");
    await confirm(ctx.fetchA, await linkForApp(ctx.scopeA, ctx.fixture.sharedEmail));
    expect((await status(ctx.fetchA, ctx.fixture.sharedInstallId)).state).toBe("subscribed");
  });

  it("follows a link the person asked for again, even after the sign-up itself ran out", async () => {
    const ctx = await createClashContext();
    const email = "resend@example.com";
    const installId = "resend-install-0001";
    await signUp(ctx.fetchA, email, installId);
    const first = await confirmToken(ctx.scopeA, email);

    later(6 * DAY);
    expect((await ctx.fetchA("/subscribe/confirm", formPost({ t: first, resend: "1" }))).status).toBe(200);
    const second = await confirmToken(ctx.scopeA, email);
    expect(second).not.toBe(first);

    // Day 8: the app must not hear `not_asked` while the link its person asked for still works.
    later(2 * DAY);
    await runCron(env);
    expect((await status(ctx.fetchA, installId)).state).toBe("pending");
    expect((await confirm(ctx.fetchA, second)).status).toBe(200);
    expect((await status(ctx.fetchA, installId)).state).toBe("subscribed");
  });
});

describe("an app waiting for the click", () => {
  /** Status code, headers and body, exactly as received. */
  async function rawStatus(ctx: ClashContext, installId: string) {
    const res = await ctx.fetchA("/v1/status", jsonPost({ install_id: installId }, freshIp()));
    return { status: res.status, headers: [...res.headers].sort(), text: await res.text() };
  }

  it("cannot tell a known address from an unknown one before the click, and learns of the click in both cases", async () => {
    const ctx = await createClashContext();
    const known = await seedAddress(ctx, "subscribed");
    await signUp(ctx.fetchA, known, "known-install-0001", { channel: "stable" });
    await signUp(ctx.fetchA, "unknown@example.com", "unknown-install-0001", { channel: "stable" });

    const before = await rawStatus(ctx, "known-install-0001");
    expect(before).toEqual(await rawStatus(ctx, "unknown-install-0001"));
    expect(JSON.parse(before.text)).toMatchObject({ ok: true, state: "pending", channel: "stable" });

    for (const [email, installId] of [
      [known, "known-install-0001"],
      ["unknown@example.com", "unknown-install-0001"],
    ] as const) {
      const link = await linkForApp(ctx.scopeA, email);
      // Mail scanners open links too: only the button counts.
      expect((await ctx.fetchA(`/subscribe/confirm?t=${encodeURIComponent(link)}`)).status).toBe(200);
      expect((await status(ctx.fetchA, installId)).state).toBe("pending");
      expect((await confirm(ctx.fetchA, link)).status).toBe(200);
      expect((await status(ctx.fetchA, installId)).state).toBe("subscribed");
    }
    expect((await ctx.scopeA.subscriberByEmail(known))?.channel).toBe("beta");
  });

  it("gets a link that works for every address that is mailed at all", async () => {
    const ctx = await createClashContext();
    for (const state of ADDRESS_STATES) {
      const email = await seedAddress(ctx, state);
      const installId = `waiting-install-${state}`;
      await signUp(ctx.fetchA, email, installId);
      const mailed = (await mailsTo(ctx.scopeA, email)).map((m) => m.purpose);
      if (state === "bounced" || state === "suppressed") {
        expect(mailed, state).toEqual([]);
        continue;
      }
      expect(mailed, state).toEqual([state === "subscribed" ? "already_subscribed" : "confirm"]);
      await confirm(ctx.fetchA, await linkForApp(ctx.scopeA, email));
      expect((await status(ctx.fetchA, installId)).state, state).toBe("subscribed");
    }
  });

  it("reads pending as soon as it has its reply, while the rest still runs", async () => {
    const ctx = await createClashContext();
    const { handlePublic } = await import("../src/routes/public");
    const { resolveProject } = await import("../src/resolve");
    const url = new URL(`https://example.com/p/${ctx.fixture.projectA}/v1/subscribe`);
    const live = { ...env, ENVIRONMENT: "production" } as unknown as Env;
    const resolved = await resolveProject(live, url);
    if (!resolved.ok) throw new Error("project did not resolve");
    for (const state of ["new", "subscribed"] as const) {
      const background: Promise<unknown>[] = [];
      const execCtx = {
        waitUntil: (work: Promise<unknown>) => void background.push(work),
        passThroughOnException() {},
      } as unknown as ExecutionContext;
      const init = jsonPost({ email: await seedAddress(ctx, state), install_id: `race-install-${state}` }, freshIp());
      const reply = await handlePublic(new Request(url, init), live, url, resolved, execCtx);
      expect(reply.status).toBe(200);
      expect((await status(ctx.fetchA, `race-install-${state}`)).state, state).toBe("pending");
      await Promise.all(background);
      expect((await status(ctx.fetchA, `race-install-${state}`)).state, state).toBe("pending");
    }
  });

  it("keeps its own link after somebody else's sign-up sent a newer one", async () => {
    const ctx = await createClashContext();
    const email = "both@example.com";
    await signUp(ctx.fetchA, email, "phone-install-0001");
    const phone = await linkForApp(ctx.scopeA, email);
    later(DAY + 60_000);
    await signUp(ctx.fetchA, email, "laptop-install-0001");
    const laptop = await linkForApp(ctx.scopeA, email);
    expect(laptop).not.toBe(phone);

    // Each link speaks for the app that caused it, and only for that one.
    expect((await confirm(ctx.fetchA, laptop)).status).toBe(200);
    expect((await status(ctx.fetchA, "laptop-install-0001")).state).toBe("subscribed");
    expect((await status(ctx.fetchA, "phone-install-0001")).state).toBe("pending");
    expect((await confirm(ctx.fetchA, phone)).status).toBe(200);
    expect((await status(ctx.fetchA, "phone-install-0001")).state).toBe("subscribed");
  });

  it("confirms the address through the older link as well", async () => {
    const ctx = await createClashContext();
    const email = "older@example.com";
    await signUp(ctx.fetchA, email, "phone-install-0001");
    const phone = await linkForApp(ctx.scopeA, email);
    later(DAY + 60_000);
    await signUp(ctx.fetchA, email, "stranger-install-0001");
    expect((await confirm(ctx.fetchA, phone)).status).toBe(200);
    expect((await ctx.scopeA.subscriberByEmail(email))?.status).toBe("subscribed");
    expect((await status(ctx.fetchA, "phone-install-0001")).state).toBe("subscribed");
    expect((await status(ctx.fetchA, "stranger-install-0001")).state).toBe("pending");
  });

  it("keeps waiting for the email it caused when it signs up again the same day", async () => {
    const ctx = await createClashContext();
    const email = await seedAddress(ctx, "subscribed");
    const { signup_token } = (await signUp(ctx.fetchA, email, "again-install-0001")).body;
    await signUp(ctx.fetchA, email, "again-install-0001", { signup_token });
    expect(await mailsTo(ctx.scopeA, email)).toHaveLength(1);
    await confirm(ctx.fetchA, await linkForApp(ctx.scopeA, email));
    expect((await status(ctx.fetchA, "again-install-0001")).state).toBe("subscribed");
  });

  it("does not bring anyone back with a link from before they unsubscribed, nor after it ran out", async () => {
    const ctx = await createClashContext();
    const email = await seedAddress(ctx, "subscribed");
    await signUp(ctx.fetchA, email, "stale-install-0001");
    const link = await linkForApp(ctx.scopeA, email);
    const { id } = (await ctx.scopeA.subscriberByEmail(email))!;
    await ctx.fetchA("/unsubscribe", formPost({ t: await linkToken(env, id, "unsubscribe", ctx.fixture.projectA) }));
    expect((await confirm(ctx.fetchA, link)).status).toBe(400);
    expect((await ctx.scopeA.subscriberByEmail(email))?.status).toBe("unsubscribed");
    expect((await status(ctx.fetchA, "stale-install-0001")).state).toBe("pending");

    await ctx.scopeA.updateSubscriberFields(id, { status: "subscribed", at: new Date().toISOString() });
    later(7 * DAY + HOUR);
    expect((await confirm(ctx.fetchA, link)).status).toBe(400);
    expect((await status(ctx.fetchA, "stale-install-0001")).state).toBe("not_asked");
  });

  it("leaves the email of someone who signed up on the website as it was", async () => {
    const ctx = await createClashContext();
    const email = await seedAddress(ctx, "subscribed");
    await signUp(ctx.fetchA, email);
    await expect(linkForApp(ctx.scopeA, email)).rejects.toThrow("no confirmation link");
  });
});
