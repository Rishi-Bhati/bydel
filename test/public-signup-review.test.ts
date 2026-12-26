/**
 * Regression tests for the security review of app sign-ups and `signup_token` (F1 to F14, R1 to R5). The timing of
 * the Node server (F3) is in platform/node/reply-timing.test.ts, saved secrets (F15) in
 * connection-secret-host.test.ts.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { env } from "cloudflare:test";
import { clashCase, createClashContext, formPost, jsonPatch, jsonPost, type ClashContext } from "./clash-helpers";
import { backgroundWork, signUpHooked } from "./db-hooks";
import {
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
  type AddressState,
} from "./public-signups";
import { parseProjectConfig, type ProjectConfig } from "../src/config";
import { runCron } from "../src/cron";
import { getProject, updateProject } from "../src/data";
import { createProjectApiKey } from "../src/send-api";
import { linkToken, newSignupToken } from "../src/tokens";

const DAY = 86_400_000;
const later = (ms: number): void => {
  vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + ms });
};
afterEach(() => vi.useRealTimers());

const VICTIM = "victim@example.com";
const stateOf = async (ctx: ClashContext, email: string) => (await ctx.scopeA.subscriberByEmail(email))?.status;
const appState = async (ctx: ClashContext, installId: string) => (await status(ctx.fetchA, installId)).state;

/** An install signs the address up and its owner clicks. Returns the install's token. */
async function joined(ctx: ClashContext, email: string, installId: string, side: "A" | "B" = "A"): Promise<string> {
  const [fetch, db] = side === "A" ? [ctx.fetchA, ctx.scopeA] : [ctx.fetchB, ctx.scopeB];
  const { body } = await signUp(fetch, email, installId);
  expect((await confirm(fetch, await linkForApp(db, email))).status).toBe(200);
  return body.signup_token!;
}

/** The person leaves with the link that every newsletter carries. */
async function leaveByEmail(ctx: ClashContext, email: string): Promise<void> {
  const { id } = (await ctx.scopeA.subscriberByEmail(email))!;
  const t = await linkToken(env, id, "unsubscribe", ctx.fixture.projectA);
  expect((await ctx.fetchA("/unsubscribe", formPost({ t }))).status).toBe(200);
  expect(await stateOf(ctx, email)).toBe("unsubscribed");
}

async function configure(projectId: string, change: (config: ProjectConfig) => void): Promise<void> {
  const config = parseProjectConfig((await getProject(env, projectId))!.config);
  change(config);
  await updateProject(env, projectId, { config: JSON.stringify(config) });
}

describe("F1: an install id is not proof of whose subscription it is", () => {
  it("gives whoever knows a person's install id and address a token that does nothing", async () => {
    const ctx = await createClashContext();
    const mine = await joined(ctx, VICTIM, "victim-install-0001");
    const forgeries = [
      undefined,
      "nonsense",
      mine.replace(/.$/, (c) => (c === "A" ? "B" : "A")),
      // Genuine tokens, but of another install, another project, and a sign-up nobody confirmed.
      await joined(ctx, "other@example.com", "other-install-0001"),
      await joined(ctx, VICTIM, "victim-install-0001", "B"),
      (await signUp(ctx.fetchA, "third@example.com", "third-install-0001")).body.signup_token,
    ];
    const plain = await signUp(ctx.fetchA, "nobody@example.com", "nobody-install-0001");
    for (const signup_token of forgeries) {
      const reply = await signUp(ctx.fetchA, VICTIM, "victim-install-0001", { signup_token });
      // The reply does not say that the token was no good.
      expect([reply.status, reply.headers, reply.body.next]).toEqual([200, plain.headers, plain.body.next]);
      expect(reply.body.signup_token).toHaveLength(plain.body.signup_token!.length);
      await unsubscribe(ctx.fetchA, reply.body.signup_token);
      expect(await stateOf(ctx, VICTIM), String(signup_token)).toBe("subscribed");
    }
  });

  it("knows the person's own app by its token, but only for the same address", async () => {
    const ctx = await createClashContext();
    const mine = await joined(ctx, VICTIM, "victim-install-0001");
    const mails = (await mailsTo(ctx.scopeA, VICTIM)).length;
    const again = await signUp(ctx.fetchA, VICTIM, "victim-install-0001", { signup_token: mine });
    expect(await appState(ctx, "victim-install-0001")).toBe("subscribed");
    expect(await mailsTo(ctx.scopeA, VICTIM)).toHaveLength(mails);

    // The token is worth no more than the sign-up it names, and that one was replaced.
    await signUp(ctx.fetchA, VICTIM, "victim-install-0001", { signup_token: mine });
    expect(await appState(ctx, "victim-install-0001")).toBe("pending");

    const other = await seedAddress(ctx, "subscribed");
    const theirs = await signUp(ctx.fetchA, other, "victim-install-0001", { signup_token: again.body.signup_token });
    expect(await appState(ctx, "victim-install-0001")).toBe("pending");
    await unsubscribe(ctx.fetchA, theirs.body.signup_token);
    expect(await stateOf(ctx, other)).toBe("subscribed");
  });

  clashCase(
    "a token of one project proves nothing in another",
    (ctx) => joined(ctx, VICTIM, "victim-install-0001"),
    (ctx) => joined(ctx, VICTIM, "victim-install-0001", "B"),
    async (_a, tokenB, ctx) => {
      await signUp(ctx.fetchA, VICTIM, "victim-install-0001", { signup_token: tokenB });
      expect((await status(ctx.fetchA, "victim-install-0001")).state).toBe("pending");
      expect((await status(ctx.fetchB, "victim-install-0001")).state).toBe("subscribed");
      await signUp(ctx.fetchB, VICTIM, "victim-install-0001", { signup_token: tokenB });
      expect((await status(ctx.fetchB, "victim-install-0001")).state).toBe("subscribed");
    },
  );
});

describe("F2 and F6: leaving ends what earlier sign-ups could do", () => {
  const COMING_BACK: Record<string, (ctx: ClashContext) => Promise<void>> = {
    "signing up on the website": async (ctx) => {
      later(DAY + 60_000);
      await signUp(ctx.fetchA, VICTIM, undefined, { source: "website" });
      await confirm(ctx.fetchA, await confirmToken(ctx.scopeA, VICTIM));
    },
    "the server API": async (ctx) => {
      later(DAY + 60_000);
      const key = await createProjectApiKey(env, ctx.fixture.projectA, { label: "Backend", permissions: ["subscribers"] });
      if (!key.ok) throw new Error("key");
      const init = jsonPost({ email: VICTIM }, { authorization: `Bearer ${key.key}`, ...freshIp() });
      expect((await ctx.fetchA("/v1/subscribers", init)).status).toBeLessThan(300);
      await confirm(ctx.fetchA, await confirmToken(ctx.scopeA, VICTIM));
    },
    "an admin setting them back to subscribed": async (ctx) => {
      const { id } = (await ctx.scopeA.subscriberByEmail(VICTIM))!;
      const path = `/api/admin/projects/${ctx.fixture.projectA}/subscribers/${id}`;
      expect((await ctx.adminFetch(path, jsonPatch({ status: "subscribed" }))).status).toBe(200);
    },
    "an admin setting them to pending first": async (ctx) => {
      const { id } = (await ctx.scopeA.subscriberByEmail(VICTIM))!;
      const path = `/api/admin/projects/${ctx.fixture.projectA}/subscribers/${id}`;
      expect((await ctx.adminFetch(path, jsonPatch({ status: "pending" }))).status).toBe(200);
      expect((await ctx.adminFetch(path, jsonPatch({ status: "subscribed" }))).status).toBe(200);
    },
  };

  for (const [how, comeBack] of Object.entries(COMING_BACK)) {
    it(`does not hand the next subscription to an app of the last one: ${how}`, async () => {
      const ctx = await createClashContext({ withAdmin: true });
      const token = await joined(ctx, VICTIM, "attacker-install-0001");
      await leaveByEmail(ctx, VICTIM);
      expect(await appState(ctx, "attacker-install-0001")).toBe("unsubscribed");

      await comeBack(ctx);
      expect(await stateOf(ctx, VICTIM)).toBe("subscribed");
      expect(await appState(ctx, "attacker-install-0001")).toBe("unsubscribed");
      const { id } = (await ctx.scopeA.subscriberByEmail(VICTIM))!;
      expect(await ctx.scopeA.findInstallSubscriber("attacker-install-0001")).not.toBe(id);

      // Neither the old token nor a new sign-up that shows it has any power.
      expect((await unsubscribe(ctx.fetchA, token)).text).toBe('{"ok":true}');
      const again = await signUp(ctx.fetchA, VICTIM, "attacker-install-0001", { signup_token: token });
      expect(await appState(ctx, "attacker-install-0001")).toBe("pending");
      await unsubscribe(ctx.fetchA, again.body.signup_token);
      expect(await stateOf(ctx, VICTIM)).toBe("subscribed");
    });
  }

  it("does not bring a link from before back to life (F6)", async () => {
    const ctx = await createClashContext();
    await signUp(ctx.fetchA, VICTIM, "first-install-0001");
    const old = await confirmToken(ctx.scopeA, VICTIM);
    later(DAY + 60_000);
    await joined(ctx, VICTIM, "second-install-0001");
    await leaveByEmail(ctx, VICTIM);
    expect((await confirm(ctx.fetchA, old)).status).toBe(400);

    later(DAY + 60_000);
    await signUp(ctx.fetchA, VICTIM, "stranger-install-0001");
    expect(await stateOf(ctx, VICTIM)).toBe("pending");
    expect((await ctx.fetchA(`/subscribe/confirm?t=${encodeURIComponent(old)}`)).status).toBe(400);
    expect((await confirm(ctx.fetchA, old)).status).toBe(400);
    expect(await stateOf(ctx, VICTIM)).toBe("pending");
    // The first app waits on like any other, so it cannot tell that anything happened.
    expect(await appState(ctx, "first-install-0001")).toBe("pending");
  });

  clashCase(
    "coming back in one project leaves the apps of the other alone",
    (ctx) => joined(ctx, VICTIM, "shared-install-0001"),
    (ctx) => joined(ctx, VICTIM, "shared-install-0001", "B"),
    async (_a, tokenB, ctx) => {
      await leaveByEmail(ctx, VICTIM);
      const { id } = (await ctx.scopeA.subscriberByEmail(VICTIM))!;
      await ctx.scopeA.updateSubscriberFields(id, { status: "subscribed", at: new Date().toISOString() });
      expect((await status(ctx.fetchA, "shared-install-0001")).state).toBe("unsubscribed");
      expect((await status(ctx.fetchB, "shared-install-0001")).state).toBe("subscribed");
      await unsubscribe(ctx.fetchB, tokenB);
      expect((await ctx.scopeB.subscriberByEmail(VICTIM))?.status).toBe("unsubscribed");
    },
  );
});

describe("F4: nobody else can make the project forget an opt-out", () => {
  const optedOut = ["unsubscribed", "complained"] as const;

  for (const state of optedOut) {
    it(`keeps it through a forged sign-up that nobody confirms, with single opt-in (${state})`, async () => {
      const ctx = await createClashContext();
      await turnOffConfirmation(ctx.fixture.projectA);
      const email = await seedAddress(ctx, state);
      expect((await signUp(ctx.fetchA, email)).body.next).toBe("check_email");
      expect(await stateOf(ctx, email)).toBe("pending");

      later(7 * DAY + 3_660_000);
      await runCron(env);
      const row = await ctx.scopeA.subscriberByEmail(email);
      expect(row).toMatchObject({ status: "unsubscribed", confirm_hash: null, confirm_expires_at: null });
      expect(row?.unsubscribed_at).toBeTruthy();
      expect((await signUp(ctx.fetchA, email)).body.next).toBe("check_email");
      expect(await stateOf(ctx, email)).toBe("pending");
    });

    it(`keeps it for the server API with verified addresses (${state})`, async () => {
      const ctx = await createClashContext();
      const { projectA } = ctx.fixture;
      await configure(projectA, (c) => void (c.confirmation.trust_verified_email = true));
      const key = await createProjectApiKey(env, projectA, { label: "Backend", permissions: ["subscribers"] });
      if (!key.ok) throw new Error("key");
      const email = await seedAddress(ctx, state);
      await signUp(ctx.fetchA, email, "forger-install-0001");
      const link = await confirmToken(ctx.scopeA, email);
      later(7 * DAY + 3_660_000);
      await runCron(env);

      const init = jsonPost({ email, email_verified: true }, { authorization: `Bearer ${key.key}`, ...freshIp() });
      const res = await ctx.fetchA("/v1/subscribers", init);
      expect(res.status).toBeLessThan(300);
      expect(await stateOf(ctx, email)).toBe("pending");
      // The forged sign-up's own link stays dead through all of this.
      expect((await confirm(ctx.fetchA, link)).status).toBe(400);
      expect(await appState(ctx, "forger-install-0001")).toBe("not_asked");
    });
  }

  it("ends with the person's own confirmation, and addresses that never left are still deleted", async () => {
    const ctx = await createClashContext();
    const email = await seedAddress(ctx, "unsubscribed");
    await signUp(ctx.fetchA, email);
    await confirm(ctx.fetchA, await confirmToken(ctx.scopeA, email));
    expect(await ctx.scopeA.subscriberByEmail(email)).toMatchObject({ status: "subscribed", unsubscribed_at: null });
    await signUp(ctx.fetchA, "never-left@example.com");
    later(7 * DAY + 3_660_000);
    await runCron(env);
    expect(await stateOf(ctx, email)).toBe("subscribed");
    expect(await ctx.scopeA.subscriberByEmail("never-left@example.com")).toBeNull();
  });

  clashCase(
    "the clean-up of one project decides by that project's own opt-out",
    async (ctx) => {
      const email = await seedAddress(ctx, "unsubscribed");
      await signUp(ctx.fetchA, email);
      return email;
    },
    async (ctx) => void (await signUp(ctx.fetchB, "is-unsubscribed@example.com")),
    async (email, _b, ctx) => {
      later(7 * DAY + 3_660_000);
      await ctx.scopeA.cleanupExpiredPending();
      expect((await ctx.scopeA.subscriberByEmail(email))?.status).toBe("unsubscribed");
      expect((await ctx.scopeB.subscriberByEmail(email))?.status).toBe("pending");
      await ctx.scopeB.cleanupExpiredPending();
      expect(await ctx.scopeB.subscriberByEmail(email)).toBeNull();
      expect((await ctx.scopeA.subscriberByEmail(email))?.status).toBe("unsubscribed");
    },
  );
});

describe("F5: installs linked before sign-ups were recorded", () => {
  it("may keep reading the state, but cannot get a token that ends the subscription", async () => {
    const ctx = await createClashContext();
    const { sharedEmail, sharedInstallId } = ctx.fixture;
    expect(await ctx.scopeA.installSignup(sharedInstallId)).toBeNull();
    expect(await appState(ctx, sharedInstallId)).toBe("subscribed");

    const { body } = await signUp(ctx.fetchA, sharedEmail, sharedInstallId);
    await unsubscribe(ctx.fetchA, body.signup_token);
    expect(await stateOf(ctx, sharedEmail)).toBe("subscribed");
  });
});

/**
 * Another request arrives before statement 1, 2, 3 and so on of a sign-up, until there is none left.
 * Counted from the first statement about sign-ups: what comes before it is only rate limits and settings.
 */
async function atEveryStatement(
  attempt: (inject: (act: () => Promise<unknown>) => (sql: string) => Promise<void>) => Promise<void>,
) {
  let positions = 0;
  for (let position = 1; ; position += 1) {
    let count = 0;
    let injected = false;
    await attempt((act) => async (sql) => {
      if (count > 0 || sql.includes("install_signups")) count += 1;
      if (count !== position) return;
      injected = true;
      await act();
    });
    if (!injected) break;
    positions = position;
  }
  // Guards against a hook that never runs.
  expect(positions).toBeGreaterThan(5);
}

describe("F7: withdrawing before the sign-up is done", () => {
  for (const state of ["new", "subscribed", "unsubscribed"] as const) {
    it(`leaves no link that works, at whatever moment it comes (${state})`, async () => {
      await atEveryStatement(async (inject) => {
        const ctx = await createClashContext();
        const email = await seedAddress(ctx, state);
        const installId = "hasty-install-0001";
        let withdrawn = false;
        const token = async () => {
          const row = await ctx.scopeA.installSignup(installId);
          return row && newSignupToken(env, ctx.fixture.projectA, row.signup_id);
        };
        await signUpHooked(
          ctx,
          { email, install_id: installId },
          inject(async () => {
            const early = await token();
            if (!early) return; // Not signed up yet, so there is no token to withdraw with.
            await unsubscribe(ctx.fetchA, early);
            withdrawn = true;
          }),
        );
        if (!withdrawn) return;
        expect(await appState(ctx, installId)).toBe("unsubscribed");
        for (const { id } of await mailsTo(ctx.scopeA, email)) {
          const link = /\/subscribe\/confirm\?t=([^\s]+)/.exec((await ctx.scopeA.getOutboxItem(id))!.text)?.[1];
          if (link) expect((await confirm(ctx.fetchA, decodeURIComponent(link))).status).toBe(400);
        }
        expect(await stateOf(ctx, email)).not.toBe(state === "subscribed" ? "unsubscribed" : "subscribed");
      });
    }, 60_000);
  }

  it("sends nothing, and uses up nothing, when it comes before the background work", async () => {
    const ctx = await createClashContext();
    const work = backgroundWork();
    let withdrawal: Promise<unknown> | null = null;
    const withdraw = async () => {
      const row = await ctx.scopeA.installSignup("hasty-install-0001");
      await unsubscribe(ctx.fetchA, await newSignupToken(env, ctx.fixture.projectA, row!.signup_id));
    };
    await signUpHooked(
      ctx,
      { email: VICTIM, install_id: "hasty-install-0001" },
      async () => void (work.begun() && (await (withdrawal ??= withdraw()))),
      { environment: "production", execCtx: work.execCtx },
    );
    await (withdrawal ??= withdraw());
    await work.done();
    expect(await mailsTo(ctx.scopeA, VICTIM)).toHaveLength(0);
    // The day's one email is still there for the person.
    await joined(ctx, VICTIM, "person-install-0001");
    expect(await stateOf(ctx, VICTIM)).toBe("subscribed");
  });
});

describe("F8: a link the owner asked for again", () => {
  it("cannot be switched off by the app that caused the first one", async () => {
    const ctx = await createClashContext();
    const { body } = await signUp(ctx.fetchA, VICTIM, "attacker-install-0001");
    const first = await confirmToken(ctx.scopeA, VICTIM);
    later(DAY + 60_000);
    const resend = await ctx.fetchA("/subscribe/confirm", formPost({ t: first, resend: "1" }));
    expect(resend.status).toBe(200);
    const fresh = await confirmToken(ctx.scopeA, VICTIM);
    expect(fresh).not.toBe(first);
    await unsubscribe(ctx.fetchA, body.signup_token);
    expect((await confirm(ctx.fetchA, fresh)).status).toBe(200);
    expect(await stateOf(ctx, VICTIM)).toBe("subscribed");
  });
});

describe("F9: a failure while the sign-up is worked on", () => {
  /** Background work starts at once here: the wait before it is not what these tests are about. */
  const noWait = () => {
    const real = globalThis.setTimeout;
    vi.spyOn(globalThis, "setTimeout").mockImplementation(((fn: () => void, ms = 0, ...args: unknown[]) =>
      real(fn, ms >= 200 && ms <= 1700 ? 0 : ms, ...args)) as typeof setTimeout);
  };
  afterEach(() => vi.restoreAllMocks());

  // One request in 50 also clears old rows away. `cleaning` makes every request do it.
  for (const [state, cleaning] of [
    ["new", false],
    ["pending", false],
    ["subscribed", false],
    ["unsubscribed", false],
    ["new", true],
  ] as const satisfies readonly (readonly [AddressState, boolean])[]) {
    it(`never costs the person their email, nor sends two (${state}${cleaning ? ", cleaning up" : ""})`, async () => {
      noWait();
      vi.spyOn(Math, "random").mockReturnValue(cleaning ? 0.01 : 0.5);
      let ownFailures = 0;
      for (let position = 1; ; position += 1) {
        const ctx = await createClashContext();
        const email = await seedAddress(ctx, state);
        const work = backgroundWork();
        let count = 0;
        let failed = "";
        const failing = async (sql: string) => {
          if (!work.begun() || (count += 1) !== position) return;
          failed = sql;
          throw new Error("D1_ERROR: made up for this test");
        };
        const body = { email, install_id: "unlucky-install-0001" };
        await signUpHooked(ctx, body, failing, { environment: "production", execCtx: work.execCtx });
        await work.done();
        if (count < position) break;

        const mails = await mailsTo(ctx.scopeA, email);
        expect(mails.length, `failure at ${position}`).toBeLessThanOrEqual(1);
        // The second try repairs any step of the sign-up. Failures of the delivery itself it leaves alone.
        if (/install_signups|subscribers|rate_limits|project_hosts/.test(failed)) {
          ownFailures += 1;
          expect(mails.length, failed).toBe(1);
        }
        // Whatever failed, the person is not locked out for a day: a new sign-up mails them at once.
        if (!mails.length) await signUp(ctx.fetchA, email, "unlucky-install-0001");
        expect(await mailsTo(ctx.scopeA, email), `failure at ${position}`).toHaveLength(1);
        const link = await linkForApp(ctx.scopeA, email);
        expect((await confirm(ctx.fetchA, link)).status, `failure at ${position}`).toBe(200);
        expect(await appState(ctx, "unlucky-install-0001"), `failure at ${position}`).toBe("subscribed");
      }
      expect(ownFailures).toBeGreaterThan(5);
    }, 60_000);
  }

  it("does not count the sign-up's own link as somebody else's on the second try", async () => {
    noWait();
    for (let position = 1; position <= 40; position += 1) {
      const ctx = await createClashContext();
      const work = backgroundWork();
      let count = 0;
      const failing = async () => {
        if (work.begun() && (count += 1) === position) throw new Error("D1_ERROR: made up for this test");
      };
      const body = { email: VICTIM, install_id: "unlucky-install-0001" };
      const reply = await signUpHooked(ctx, body, failing, { environment: "production", execCtx: work.execCtx });
      await work.done();
      if (count < position) break;
      if (!(await mailsTo(ctx.scopeA, VICTIM)).length) continue;
      const link = await confirmToken(ctx.scopeA, VICTIM);
      await unsubscribe(ctx.fetchA, reply.signup_token);
      expect((await confirm(ctx.fetchA, link)).status, `failure at ${position}`).toBe(400);
    }
  }, 60_000);
});

describe("F10: a withdrawal at the same moment as somebody else's sign-up", () => {
  /** The newest confirmation link the person got has to work. */
  async function personCanConfirm(ctx: ClashContext): Promise<void> {
    expect((await confirm(ctx.fetchA, await confirmToken(ctx.scopeA, VICTIM))).status).toBe(200);
    expect(await stateOf(ctx, VICTIM)).toBe("subscribed");
  }

  for (const [when, wait] of [
    ["within the day of the first email", 0],
    ["when a second email may go out", DAY + 60_000],
  ] as const) {
    it(`cannot switch off the link the person now relies on, ${when}`, async () => {
      await atEveryStatement(async (inject) => {
        vi.useRealTimers();
        const ctx = await createClashContext();
        const { body } = await signUp(ctx.fetchA, VICTIM, "attacker-install-0001");
        if (wait) later(wait);
        await signUpHooked(
          ctx,
          { email: VICTIM, install_id: "person-install-0001" },
          inject(() => unsubscribe(ctx.fetchA, body.signup_token)),
        );
        await unsubscribe(ctx.fetchA, body.signup_token);
        await personCanConfirm(ctx);
      });
    }, 60_000);

    it(`cannot win the link back by signing up again just then, ${when}`, async () => {
      await atEveryStatement(async (inject) => {
        vi.useRealTimers();
        const ctx = await createClashContext();
        await signUp(ctx.fetchA, VICTIM, "attacker-install-0001");
        if (wait) later(wait);
        let personSignedUp = false;
        const again = await signUpHooked(
          ctx,
          { email: VICTIM, install_id: "attacker-install-0001" },
          inject(async () => {
            await signUp(ctx.fetchA, VICTIM, "person-install-0001");
            personSignedUp = true;
          }),
        );
        if (!personSignedUp) return;
        await unsubscribe(ctx.fetchA, again.signup_token);
        await personCanConfirm(ctx);
      });
    }, 60_000);
  }
});

describe("F11: what a click allows is said before it", () => {
  const NOTE =
    "The app this sign-up came from can then see and end your subscription, and is counted as one of your devices.";
  const page = async (ctx: ClashContext, token: string) =>
    (await ctx.fetchA(`/subscribe/confirm?t=${encodeURIComponent(token)}`)).text();
  const newest = async (ctx: ClashContext, email: string) =>
    (await ctx.scopeA.getOutboxItem((await mailsTo(ctx.scopeA, email))[0]!.id))!;

  it("in the confirmation email and on its page, when an app signed the address up", async () => {
    const ctx = await createClashContext();
    await signUp(ctx.fetchA, VICTIM, "some-install-0001");
    const mail = await newest(ctx, VICTIM);
    expect(mail.text).toContain(NOTE);
    expect(mail.html).toContain(NOTE);
    const html = await page(ctx, await confirmToken(ctx.scopeA, VICTIM));
    expect(html).toContain(NOTE);
    expect(html).toContain("One click and you are on the list");
  });

  it("but not to somebody who signed up on a website", async () => {
    const ctx = await createClashContext();
    await signUp(ctx.fetchA, VICTIM, undefined, { source: "website" });
    expect((await newest(ctx, VICTIM)).text).not.toContain(NOTE);
    expect(await page(ctx, await confirmToken(ctx.scopeA, VICTIM))).not.toContain(NOTE);
  });

  it("in the email to a subscriber, whose page does not tell them they are now on the list", async () => {
    const ctx = await createClashContext();
    const email = await seedAddress(ctx, "subscribed");
    await signUp(ctx.fetchA, email, "some-install-0001");
    expect((await newest(ctx, email)).text).toContain(NOTE);
    const html = await page(ctx, await linkForApp(ctx.scopeA, email));
    expect(html).toContain(NOTE);
    expect(html).toContain("Yes, it was me");
    expect(html).not.toContain("you are on the list");
  });
});

describe("F12: every instance that is not a test does the work after the reply", () => {
  it.each([["unset", null], ["development", "development"], ["Production", "Production"], ["empty", ""]])(
    "with ENVIRONMENT %s",
    async (_name, environment) => {
      const ctx = await createClashContext();
      const work = backgroundWork();
      await signUpHooked(ctx, { email: VICTIM, install_id: "some-install-0001" }, async () => {}, {
        environment,
        execCtx: work.execCtx,
      });
      // The reply is here; the address was not even looked at.
      expect(await ctx.scopeA.subscriberByEmail(VICTIM)).toBeNull();
      expect(work.begun()).toBe(true);
      await work.done();
      expect(await stateOf(ctx, VICTIM)).toBe("pending");
      expect(await mailsTo(ctx.scopeA, VICTIM)).toHaveLength(1);
    },
  );
});

describe("F13: naming another source does not skip confirmation", () => {
  const next = async (ctx: ClashContext, source: string, headers = {}) => {
    const init = jsonPost({ email: `${source}-${crypto.randomUUID()}@example.com`, source }, { ...freshIp(), ...headers });
    return ((await (await ctx.fetchA("/v1/subscribe", init)).json()) as { next: string }).next;
  };

  it.each(["website", "hosted_page"] as const)("when only %s has it on", async (on) => {
    const ctx = await createClashContext();
    const { projectA } = ctx.fixture;
    await turnOffConfirmation(projectA);
    expect(await next(ctx, "hosted_page")).toBe("done");
    await configure(projectA, (c) => void (c.confirmation[on] = "on"));
    for (const source of ["website", "hosted_page", "app", "api"]) {
      expect(await next(ctx, source), source).toBe("check_email");
    }
    const config = (await (await ctx.fetchA("/v1/config")).json()) as { confirmation: Record<string, boolean> };
    expect(config.confirmation).toMatchObject({ website: true, hosted_page: true });

    // The product's own server proves who it is, so its source counts.
    const key = await createProjectApiKey(env, projectA, { label: "Backend", permissions: ["subscribers"] });
    if (!key.ok) throw new Error("key");
    expect(await next(ctx, "app", { authorization: `Bearer ${key.key}` })).toBe("done");
  });
});

describe("F14: signing an address up is no sign of life of its owner", () => {
  it("leaves last_seen_at alone unless it is the person's own app", async () => {
    const ctx = await createClashContext();
    const mine = await joined(ctx, VICTIM, "person-install-0001");
    const seen = async () => (await ctx.scopeA.subscriberByEmail(VICTIM))?.last_seen_at;
    const before = await seen();
    later(DAY + 60_000);
    await signUp(ctx.fetchA, VICTIM, "stranger-install-0001");
    await signUp(ctx.fetchA, VICTIM);
    expect(await seen()).toBe(before);

    await signUp(ctx.fetchA, VICTIM, "person-install-0001", { signup_token: mine });
    const own = await seen();
    expect(own).not.toBe(before);
    later(60_000);
    await signUp(ctx.fetchA, VICTIM, "person-install-0001", { signup_token: "nonsense" });
    expect(await seen()).toBe(own);
  });
});

describe("the reply never says which of these cases it was", () => {
  it("is the same for a token that proves something and one that does not", async () => {
    const ctx = await createClashContext();
    const mine = await joined(ctx, VICTIM, "person-install-0001");
    const own = await signUp(ctx.fetchA, VICTIM, "person-install-0001", { signup_token: mine });
    const not = await signUp(ctx.fetchA, VICTIM, "person-install-0001", { signup_token: mine });
    expect([own.status, own.headers, own.body.next]).toEqual([not.status, not.headers, not.body.next]);
    expect(own.text).toHaveLength(not.text.length);
  });
});

describe("R1: an install id is no claim on a sign-up that still waits", () => {
  for (const state of ["new", "subscribed"] as const) {
    it(`leaves the person's own link and app alone (${state})`, async () => {
      for (const attack of ["block", "take over"] as const) {
        const ctx = await createClashContext();
        const email = await seedAddress(ctx, state);
        await signUp(ctx.fetchA, email, "victim-install-0001");
        const link = await linkForApp(ctx.scopeA, email);

        const forged = (await signUp(ctx.fetchA, email, "victim-install-0001")).body.signup_token;
        expect(await mailsTo(ctx.scopeA, email)).toHaveLength(1);
        if (attack === "block") await unsubscribe(ctx.fetchA, forged);
        const clicked = await confirm(ctx.fetchA, link);
        if (state === "new") expect(clicked.status, attack).toBe(200);
        await unsubscribe(ctx.fetchA, forged);
        expect(await stateOf(ctx, email), attack).toBe("subscribed");
      }
    });
  }
});

describe("R2: a withdrawn link that is needed again", () => {
  it("works for the person, but gives the app of whoever needed it nothing", async () => {
    const ctx = await createClashContext();
    const mine = (await signUp(ctx.fetchA, VICTIM, "victim-install-0001")).body.signup_token;
    const link = await confirmToken(ctx.scopeA, VICTIM);
    await unsubscribe(ctx.fetchA, mine);

    const theirs = (await signUp(ctx.fetchA, VICTIM, "attacker-install-0001")).body.signup_token;
    expect(await mailsTo(ctx.scopeA, VICTIM)).toHaveLength(1);
    expect((await confirm(ctx.fetchA, link)).status).toBe(200);
    expect(await appState(ctx, "attacker-install-0001")).toBe("pending");
    await unsubscribe(ctx.fetchA, theirs);
    expect(await stateOf(ctx, VICTIM)).toBe("subscribed");
  });
});

describe("R3 and R4: withdrawing between the mail limit and the email", () => {
  /** Runs `act` just before the sign-up of `installId` is tied to its link, with that sign-up's token. */
  async function signUpInterrupted(
    ctx: ClashContext,
    email: string,
    installId: string,
    act: (token: string) => Promise<unknown>,
  ): Promise<boolean> {
    let done = false;
    await signUpHooked(ctx, { email, install_id: installId }, async (sql) => {
      if (done || !/UPDATE install_signups SET subscriber_id = \?, confirm_hash = \?/.test(sql)) return;
      done = true;
      const row = await ctx.scopeA.installSignup(installId);
      await act(await newSignupToken(env, ctx.fixture.projectA, row!.signup_id));
    });
    return done;
  }

  it("still mails somebody whose own link works, however often the mail is held up", async () => {
    const ctx = await createClashContext();
    const email = await seedAddress(ctx, "pending");
    const hit = await signUpInterrupted(ctx, email, "attacker-install-0001", (t) => unsubscribe(ctx.fetchA, t));
    expect(hit).toBe(true);
    expect(await mailsTo(ctx.scopeA, email)).toHaveLength(1);
    expect((await confirm(ctx.fetchA, await confirmToken(ctx.scopeA, email))).status).toBe(200);
    expect(await stateOf(ctx, email)).toBe("subscribed");
    expect(await appState(ctx, "attacker-install-0001")).not.toBe("subscribed");
  });

  for (const state of ["new", "subscribed", "unsubscribed"] as const) {
    it(`cannot use up the person's email for the day (${state})`, async () => {
      const ctx = await createClashContext();
      const email = await seedAddress(ctx, state);
      for (let n = 1; n <= 5; n += 1) {
        const hit = await signUpInterrupted(ctx, email, `attacker-install-000${n}`, (t) => unsubscribe(ctx.fetchA, t));
        expect(hit).toBe(true);
      }
      expect(await mailsTo(ctx.scopeA, email)).toHaveLength(0);

      await signUp(ctx.fetchA, email, "person-install-0001");
      expect(await mailsTo(ctx.scopeA, email)).toHaveLength(1);
      expect((await confirm(ctx.fetchA, await linkForApp(ctx.scopeA, email))).status).toBe(200);
      expect(await appState(ctx, "person-install-0001")).toBe("subscribed");
    });
  }

  for (const state of ["pending", "unsubscribed"] as const) {
    it(`does not swallow the email that somebody else relies on by then (${state})`, async () => {
      const ctx = await createClashContext();
      const email = await seedAddress(ctx, state);
      const hit = await signUpInterrupted(ctx, email, "attacker-install-0001", async (token) => {
        await signUp(ctx.fetchA, email, "person-install-0001");
        await unsubscribe(ctx.fetchA, token);
      });
      expect(hit).toBe(true);
      expect(await mailsTo(ctx.scopeA, email)).toHaveLength(1);
      expect((await confirm(ctx.fetchA, await confirmToken(ctx.scopeA, email))).status).toBe(200);
      expect(await stateOf(ctx, email)).toBe("subscribed");
    });
  }
});

describe("R5: topics declined at sign-up", () => {
  const declined = async (ctx: ClashContext, email: string): Promise<string[]> =>
    ctx.scopeA.listSubscriberOptedOutTopics((await ctx.scopeA.subscriberByEmail(email))!.id);
  const withTopic = async (): Promise<ClashContext> => {
    const ctx = await createClashContext();
    await ctx.scopeA.createCategory({ id: "offers", type: "topic", label: "Offers" });
    return ctx;
  };

  for (const state of ["new", "pending", "unsubscribed", "complained"] as const) {
    it(`are kept, and nobody else can switch them back on (${state})`, async () => {
      const ctx = await withTopic();
      const email = await seedAddress(ctx, state);
      const all = (await ctx.scopeA.listCategories()).filter((c) => c.type === "topic" && c.enabled).map((c) => c.id);
      if (state === "pending") await signUp(ctx.fetchA, email, "stranger-install-0001", { topics: all });
      await signUp(ctx.fetchA, email, "person-install-0001", { topics: all.filter((id) => id !== "offers") });
      await signUp(ctx.fetchA, email, "stranger-install-0002", { topics: all });
      expect(await declined(ctx, email)).toEqual(["offers"]);
    });
  }

  it("cannot be added to somebody who is subscribed", async () => {
    const ctx = await withTopic();
    const email = await seedAddress(ctx, "subscribed");
    await signUp(ctx.fetchA, email, "stranger-install-0001", { topics: [] });
    expect(await declined(ctx, email)).toEqual([]);
  });

  it("are not lost when saving the sign-up fails half way", async () => {
    vi.spyOn(Math, "random").mockReturnValue(0);
    try {
      let saved = 0;
      for (let position = 1; position <= 8; position += 1) {
        const ctx = await withTopic();
        const work = backgroundWork();
        let count = 0;
        const failing = async () => {
          if (work.begun() && (count += 1) === position) throw new Error("D1_ERROR: made up for this test");
        };
        const body = { email: VICTIM, install_id: "unlucky-install-0001", topics: [] };
        await signUpHooked(ctx, body, failing, { environment: "production", execCtx: work.execCtx });
        await work.done();
        if (!(await ctx.scopeA.subscriberByEmail(VICTIM))) continue;
        saved += 1;
        expect(await declined(ctx, VICTIM), `failure at ${position}`).toContain("offers");
      }
      expect(saved).toBeGreaterThan(5);
    } finally {
      vi.restoreAllMocks();
    }
  }, 60_000);
});
