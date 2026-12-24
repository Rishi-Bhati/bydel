import { beforeEach, describe, expect, it } from "vitest";
import { SELF, env } from "cloudflare:test";
import { DEFAULT_PROJECT_CONFIG } from "../src/config";
import { runCron } from "../src/cron";
import { addSuppression, createProject, scope } from "../src/data";
import { checkConfirmationThrottle } from "../src/ratelimit";
import { newConfirmToken, nonceHash, randomNonce } from "../src/tokens";
import { seedClashProjects, setupTestDb } from "./helpers";

const DAY_MS = 86_400_000;

function jsonSubscribe(
  projectPath: string,
  payload: Record<string, unknown>,
  ip: string,
  extraHeaders: Record<string, string> = {},
): Promise<Response> {
  return SELF.fetch(`https://bydel.example.com${projectPath}/v1/subscribe`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "cf-connecting-ip": ip,
      ...extraHeaders,
    },
    body: JSON.stringify(payload),
  });
}

async function seedProject(id: string, name: string): Promise<void> {
  const config = {
    ...structuredClone(DEFAULT_PROJECT_CONFIG),
    brand: {
      ...DEFAULT_PROJECT_CONFIG.brand,
      wordmark: name,
      site_url: `https://${id}.example.com`,
    },
    defaults: {
      sender_id: "news",
      layout_id: "default",
      connection_id: null,
    },
  };
  await createProject(env, { id, name, status: "active", config: JSON.stringify(config) });
  const db = scope(env, id);
  await db.createSender({
    id: "news",
    label: `${name} News`,
    fromName: name,
    fromAddress: "news@example.com",
  });
  await db.createLayout({
    id: "default",
    name: "Default",
    html: "{{content}}<p>{{footer_address}}</p><a href=\"{{unsubscribe_url}}\">Unsubscribe</a>",
    text: "{{content}}\n{{footer_address}}\n{{unsubscribe_url}}",
  });
  await db.createCategory({
    id: "updates",
    type: "topic",
    label: "Updates",
    senderId: "news",
    layoutId: "default",
    defaultAudience: "all",
  });
}

describe("S1 security model: throttle, no requester text, identical replies, pending clean-up", () => {
  beforeEach(async () => {
    await setupTestDb();
    await env.DB.prepare("DELETE FROM rate_limits").run();
  });

  // -------------------------------------------------------------------------
  // 1. 100 forged requests for one address cause one email
  // -------------------------------------------------------------------------
  it("causes only 1 confirmation email across 100 forged requests for a single address and preserves the confirm link", async () => {
    const clash = await seedClashProjects();
    const dbA = scope(env, clash.projectA);
    const victim = "victim-100@example.com";

    const bodies: string[] = [];
    for (let i = 0; i < 100; i++) {
      // Rotate IPs so the per-IP rate limit does not mask the confirmation throttle.
      const ip = `198.51.${Math.floor(i / 250)}.${(i % 250) + 1}`;
      const res = await jsonSubscribe(
        `/p/${clash.projectA}`,
        { email: victim, name: `Attacker Payload ${i}` },
        ip,
      );
      // S3 attack mode may trip mid-burst and answer 403 challenge_required instead;
      // the S1 guarantee under test is at most one email and identical 200 replies.
      expect([200, 403]).toContain(res.status);
      const bodyText = await res.text();
      if (res.status === 403) {
        expect(JSON.parse(bodyText).error).toBe("challenge_required");
      } else {
        bodies.push(bodyText);
      }
    }

    // Every 200 reply is identical.
    expect(new Set(bodies).size).toBe(1);
    expect(JSON.parse(bodies[0]!)).toEqual({ ok: true, next: "check_email" });

    // Exactly 1 confirmation email was queued to the outbox.
    const outbox = await dbA.listOutbox(200);
    expect(outbox).toHaveLength(1);
    expect(outbox[0]?.to_address).toBe(victim);
    expect(outbox[0]?.purpose).toBe("confirm");

    // The 99 subsequent forged requests did NOT invalidate the original confirmation token.
    const item = await dbA.getOutboxItem(outbox[0]!.id);
    const match = item!.text.match(/\/p\/alpha\/subscribe\/confirm\?t=([^\s]+)/);
    expect(match).toBeTruthy();
    const token = decodeURIComponent(match![1]!);
    const confirmRes = await SELF.fetch(`https://bydel.example.com/p/${clash.projectA}/subscribe/confirm`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ t: token }).toString(),
    });
    expect(confirmRes.status).toBe(200);
    expect((await dbA.subscriberByEmail(victim))?.status).toBe("subscribed");
    // 100 sequential forged requests: 30 s instead of the default 5 s on a busy machine.
  }, 30_000);

  it("causes at most 1 email across 100 forged requests for an already_subscribed address", async () => {
    const clash = await seedClashProjects();
    const dbA = scope(env, clash.projectA);

    for (let i = 0; i < 100; i++) {
      const ip = `203.0.113.${(i % 200) + 1}`;
      const res = await jsonSubscribe(`/p/${clash.projectA}`, { email: clash.sharedEmail }, ip);
      expect([200, 403]).toContain(res.status);
      const parsed = (await res.json()) as { ok?: boolean; next?: string; error?: string };
      if (res.status === 403) expect(parsed.error).toBe("challenge_required");
      else expect(parsed).toEqual({ ok: true, next: "check_email" });
    }
    const subOutbox = (await dbA.listOutbox(200)).filter((m) => m.to_address === clash.sharedEmail);
    expect(subOutbox).toHaveLength(1);
    expect(subOutbox[0]?.purpose).toBe("already_subscribed");
    // 100 sequential forged requests: 30 s instead of the default 5 s on a busy machine.
  }, 30_000);

  it("causes at most 1 email across 100 forged requests for an unsubscribed address", async () => {
    const clash = await seedClashProjects();
    const dbA = scope(env, clash.projectA);

    const unsubEmail = "unsub-100@example.com";
    await dbA.createSubscriber({
      id: "77777777-7777-4777-8777-777777777777",
      email: unsubEmail,
      name: "Former Reader",
      status: "unsubscribed",
      channel: "stable",
      signupBuildChannel: "website",
      source: "website",
      signupVersion: null,
      confirmHash: null,
      confirmExpiresAt: null,
      at: "2026-12-01T00:00:00.000Z",
    });
    for (let i = 0; i < 100; i++) {
      const ip = `203.0.114.${(i % 200) + 1}`;
      const res = await jsonSubscribe(`/p/${clash.projectA}`, { email: unsubEmail }, ip);
      expect([200, 403]).toContain(res.status);
      const parsed = (await res.json()) as { ok?: boolean; next?: string; error?: string };
      if (res.status === 403) expect(parsed.error).toBe("challenge_required");
      else expect(parsed).toEqual({ ok: true, next: "check_email" });
    }
    const unsubOutbox = (await dbA.listOutbox(200)).filter((m) => m.to_address === unsubEmail);
    expect(unsubOutbox).toHaveLength(1);
    expect(unsubOutbox[0]?.purpose).toBe("confirm");
    // 100 sequential forged requests: 30 s instead of the default 5 s on a busy machine.
  }, 30_000);

  // -------------------------------------------------------------------------
  // 2. Per-project (1/24h) and per-instance (3/24h) throttle, HMAC keys, 24h reset
  // -------------------------------------------------------------------------
  it("enforces 1/project/24h and 3/instance/24h keyed by HMAC without storing plaintext email", async () => {
    await seedProject("proj-1", "Project One");
    await seedProject("proj-2", "Project Two");
    await seedProject("proj-3", "Project Three");
    await seedProject("proj-4", "Project Four");
    await seedProject("proj-5", "Project Five");

    const target = "Multi-Project.Victim@example.com";
    const normalized = target.toLowerCase();

    // Hit proj-1 three times first: only 1 email sent, and rejected hits must NOT eat instance slots.
    for (let i = 0; i < 3; i++) {
      const r = await jsonSubscribe("/p/proj-1", { email: i === 0 ? target : normalized }, `192.0.2.${i + 1}`);
      expect(r.status).toBe(200);
      expect(await r.json()).toEqual({ ok: true, next: "check_email" });
    }
    expect(await scope(env, "proj-1").listOutbox(10)).toHaveLength(1);

    // proj-2 and proj-3 succeed (reaching 3 total across the instance in 24h).
    expect((await jsonSubscribe("/p/proj-2", { email: normalized }, "192.0.2.10")).status).toBe(200);
    expect((await jsonSubscribe("/p/proj-3", { email: normalized }, "192.0.2.11")).status).toBe(200);
    expect(await scope(env, "proj-2").listOutbox(10)).toHaveLength(1);
    expect(await scope(env, "proj-3").listOutbox(10)).toHaveLength(1);

    // proj-4 and proj-5 are blocked by the 3-per-instance-per-24h cap, yet reply identically.
    const r4 = await jsonSubscribe("/p/proj-4", { email: normalized }, "192.0.2.12");
    const r5 = await jsonSubscribe("/p/proj-5", { email: normalized }, "192.0.2.13");
    expect(r4.status).toBe(200);
    expect(r5.status).toBe(200);
    expect(await r4.json()).toEqual({ ok: true, next: "check_email" });
    expect(await r5.json()).toEqual({ ok: true, next: "check_email" });
    expect(await scope(env, "proj-4").listOutbox(10)).toHaveLength(0);
    expect(await scope(env, "proj-5").listOutbox(10)).toHaveLength(0);

    // Rate limit table stores ONLY HMAC bucket keys, never the plaintext email address.
    const { results } = await env.DB.prepare("SELECT bucket FROM rate_limits").all<{ bucket: string }>();
    const buckets = (results ?? []).map((r) => r.bucket);
    expect(buckets.some((b) => b.startsWith("ct:"))).toBe(true);
    expect(JSON.stringify(buckets).toLowerCase()).not.toContain("victim");
    expect(JSON.stringify(buckets).toLowerCase()).not.toContain("example.com");

    // Verify 24-hour rolling window reset and non-burning behavior directly.
    const t0 = 1_700_000_000_000;
    const addr = "rolling-window@example.com";
    expect((await checkConfirmationThrottle(env, "proj-1", addr, t0)).allowed).toBe(true);
    expect((await checkConfirmationThrottle(env, "proj-1", addr, t0 + 10_000)).allowed).toBe(false);
    expect((await checkConfirmationThrottle(env, "proj-2", addr, t0 + 10_000)).allowed).toBe(true);
    expect((await checkConfirmationThrottle(env, "proj-3", addr, t0 + 10_000)).allowed).toBe(true);
    // proj-4 blocked by instance cap at t0 + 20_000 (must not burn proj-4's slot).
    const blockedInst = await checkConfirmationThrottle(env, "proj-4", addr, t0 + 20_000);
    expect(blockedInst).toEqual({ allowed: false, reason: "instance" });
    // Still blocked 23h59m later.
    expect((await checkConfirmationThrottle(env, "proj-1", addr, t0 + DAY_MS - 1_000)).allowed).toBe(false);
    // Once 24h elapses, proj-1 resets AND proj-4 was never burned so it can send too.
    expect((await checkConfirmationThrottle(env, "proj-1", addr, t0 + DAY_MS + 1_000)).allowed).toBe(true);
    expect((await checkConfirmationThrottle(env, "proj-4", addr, t0 + DAY_MS + 25_000)).allowed).toBe(true);
  });

  it("throttles repeated POST /subscribe/confirm resend=1 requests", async () => {
    const clash = await seedClashProjects();
    const dbA = scope(env, clash.projectA);
    const id = "88888888-8888-4888-8888-888888888888";
    const nonce = randomNonce();
    await dbA.createSubscriber({
      id,
      email: "resend-victim@example.com",
      name: "Resend",
      status: "pending",
      channel: "stable",
      signupBuildChannel: "website",
      source: "website",
      signupVersion: null,
      confirmHash: await nonceHash(nonce),
      confirmExpiresAt: new Date(Date.now() + 7 * DAY_MS).toISOString(),
      at: new Date().toISOString(),
    });
    const token = await newConfirmToken(env, clash.projectA, id, nonce);

    // First resend issues a fresh token and delivers 1 email.
    const first = await SELF.fetch(`https://bydel.example.com/p/${clash.projectA}/subscribe/confirm`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ t: token, resend: "1" }).toString(),
    });
    expect(first.status).toBe(200);
    expect(await first.text()).toContain("Sent. Check your inbox.");

    const outbox = await dbA.listOutbox(10);
    expect(outbox).toHaveLength(1);
    const freshItem = (await dbA.getOutboxItem(outbox[0]!.id))!;
    const freshToken = decodeURIComponent(freshItem.text.match(/\/p\/alpha\/subscribe\/confirm\?t=([^\s]+)/)![1]!);

    // Subsequent resend clicks with the fresh valid token are throttled (0 additional emails)
    // and inform the user on the page instead of silently claiming a new link was sent.
    for (let i = 0; i < 5; i++) {
      const r = await SELF.fetch(`https://bydel.example.com/p/${clash.projectA}/subscribe/confirm`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ t: freshToken, resend: "1" }).toString(),
      });
      expect(r.status).toBe(429);
      expect(await r.text()).toContain("already sent recently");
    }
    expect(await dbA.listOutbox(10)).toHaveLength(1);
  });

  it("preserves confirm tokens with underscores in custom templates and lets pending subscribers confirm (BUG-7)", async () => {
    const clash = await seedClashProjects();
    const dbA = scope(env, clash.projectA);

    await dbA.upsertTemplate({
      categoryId: "confirm",
      subject: "Confirm your Alpha subscription",
      preheader: "Click to confirm",
      bodyMd: "Confirm here: [Confirm subscription]({{confirm_url}})\n\nDirect: {{confirm_url}}",
      at: new Date().toISOString(),
    });

    // Sign up via /p/alpha and follow the exact confirm URL from the plain-text outbox email.
    const signupRes = await SELF.fetch(`https://bydel.example.com/p/${clash.projectA}/v1/subscribe`, {
      method: "POST",
      headers: { "content-type": "application/json", "cf-connecting-ip": "198.51.100.77" },
      body: JSON.stringify({ email: "pref+alpha@example.com", name: "Pref", source: "website" }),
    });
    expect(signupRes.status).toBe(200);

    const outbox = await dbA.listOutbox(10);
    expect(outbox).toHaveLength(1);
    const mail = (await dbA.getOutboxItem(outbox[0]!.id))!;
    const textMatch = mail.text.match(/\/p\/alpha\/subscribe\/confirm\?t=([^\s)]+)/);
    const htmlMatch = mail.html.match(/\/p\/alpha\/subscribe\/confirm\?t=([^"&\s]+)/);
    expect(textMatch?.[1]).toBeTruthy();
    expect(htmlMatch?.[1]).toBeTruthy();
    // Plain-text and HTML tokens must match identically (no stripped underscores).
    expect(textMatch![1]).toBe(htmlMatch![1]);

    // GET confirm page with the exact emailed link must return 200.
    const getRes = await SELF.fetch(`https://bydel.example.com/p/${clash.projectA}/subscribe/confirm?t=${textMatch![1]}`);
    expect(getRes.status).toBe(200);
    expect(await getRes.text()).toContain("Confirm subscription");

    // POST confirm completes subscription.
    const postRes = await SELF.fetch(`https://bydel.example.com/p/${clash.projectA}/subscribe/confirm`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ t: decodeURIComponent(textMatch![1]!) }).toString(),
    });
    expect(postRes.status).toBe(200);
    expect(await postRes.text()).toContain("You are subscribed");

    const sub = await dbA.subscriberByEmail("pref+alpha@example.com");
    expect(sub?.status).toBe("subscribed");
  });

  // -------------------------------------------------------------------------
  // 3. No requester text in confirmation emails
  // -------------------------------------------------------------------------
  it("never includes requester-supplied text in confirmation or already-subscribed emails", async () => {
    const clash = await seedClashProjects();
    const dbA = scope(env, clash.projectA);

    const attackerName = "URGENT Visit https://spam-promo.example.com/free";
    const res = await SELF.fetch(`https://evil-host.example.com/p/${clash.projectA}/v1/subscribe`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "cf-connecting-ip": "198.51.100.55",
      },
      body: JSON.stringify({
        email: "clean-victim@example.com",
        name: attackerName,
        channel: "beta",
        platform: "linux",
        version: "9.9.9-attacker-tag",
        source: "website",
        redirect_to: "https://phish-redirect.example.com/go",
      }),
    });
    expect(res.status).toBe(200);

    const outbox = await dbA.listOutbox(10);
    expect(outbox).toHaveLength(1);
    const mail = (await dbA.getOutboxItem(outbox[0]!.id))!;
    const combined = `${mail.subject}\n${mail.html}\n${mail.text}`;
    expect(combined).not.toContain("spam-promo.example.com");
    expect(combined).not.toContain("URGENT");
    expect(combined).not.toContain("9.9.9-attacker-tag");
    expect(combined).not.toContain("phish-redirect.example.com");
    expect(combined).not.toContain("evil-host.example.com");
    expect(combined).not.toContain("clean-victim");
    expect(mail.text).toContain("https://example.com/p/alpha/subscribe/confirm?t=");

    // Existing subscribed user: attacker name must neither appear in email nor overwrite stored name.
    const origName = (await dbA.subscriberByEmail(clash.sharedEmail))?.name;
    const res2 = await jsonSubscribe(
      `/p/${clash.projectA}`,
      { email: clash.sharedEmail, name: "Hacked Name https://spam-promo.example.com" },
      "198.51.100.56",
    );
    expect(res2.status).toBe(200);
    expect((await dbA.subscriberByEmail(clash.sharedEmail))?.name).toBe(origName);
    const alreadyMail = (await dbA.listOutbox(10)).find((m) => m.to_address === clash.sharedEmail);
    const alreadyItem = (await dbA.getOutboxItem(alreadyMail!.id))!;
    expect(`${alreadyItem.subject}\n${alreadyItem.html}\n${alreadyItem.text}`).not.toContain("spam-promo");
    expect(`${alreadyItem.subject}\n${alreadyItem.html}\n${alreadyItem.text}`).not.toContain("Hacked Name");
  });

  // -------------------------------------------------------------------------
  // 4. Identical replies in every state (subscribe & confirm)
  // -------------------------------------------------------------------------
  it("returns byte-for-byte identical subscribe replies across every possible subscriber state", async () => {
    const clash = await seedClashProjects();
    const dbA = scope(env, clash.projectA);

    await dbA.createSubscriber({
      id: "10000000-0000-4000-8000-000000000001",
      email: "state-pending@example.com",
      name: "Pending",
      status: "pending",
      channel: "stable",
      signupBuildChannel: "website",
      source: "website",
      signupVersion: null,
      confirmHash: "h1",
      confirmExpiresAt: new Date(Date.now() + 7 * DAY_MS).toISOString(),
      at: new Date().toISOString(),
    });
    await dbA.createSubscriber({
      id: "10000000-0000-4000-8000-000000000002",
      email: "state-unsub@example.com",
      name: "Unsub",
      status: "unsubscribed",
      channel: "stable",
      signupBuildChannel: "website",
      source: "website",
      signupVersion: null,
      confirmHash: null,
      confirmExpiresAt: null,
      at: new Date().toISOString(),
    });
    await dbA.createSubscriber({
      id: "10000000-0000-4000-8000-000000000003",
      email: "state-bounced@example.com",
      name: "Bounced",
      status: "bounced",
      channel: "stable",
      signupBuildChannel: "website",
      source: "website",
      signupVersion: null,
      confirmHash: null,
      confirmExpiresAt: null,
      at: new Date().toISOString(),
    });
    await dbA.createSubscriber({
      id: "10000000-0000-4000-8000-000000000004",
      email: "state-complained@example.com",
      name: "Complained",
      status: "complained",
      channel: "stable",
      signupBuildChannel: "website",
      source: "website",
      signupVersion: null,
      confirmHash: null,
      confirmExpiresAt: null,
      at: new Date().toISOString(),
    });
    await addSuppression(env, "state-suppressed@example.com", "manual", clash.projectA);

    const probes: Record<string, unknown>[] = [
      { email: "state-new@example.com" },
      { email: "state-new@example.com" }, // pending + throttled
      { email: "state-pending@example.com" },
      { email: clash.sharedEmail }, // subscribed
      { email: clash.sharedEmail }, // subscribed + throttled
      { email: "state-unsub@example.com" },
      { email: "state-bounced@example.com" },
      { email: "state-complained@example.com" },
      { email: "state-suppressed@example.com" },
      { email: "state-honeypot@example.com", hp: "bot-filled" },
    ];

    const snapshots: { status: number; ct: string | null; cc: string | null; body: string }[] = [];
    for (let i = 0; i < probes.length; i++) {
      const r = await jsonSubscribe(`/p/${clash.projectA}`, probes[i]!, `198.51.101.${i + 1}`);
      snapshots.push({
        status: r.status,
        ct: r.headers.get("content-type"),
        cc: r.headers.get("cache-control"),
        body: await r.text(),
      });
    }

    for (const s of snapshots) {
      expect(s).toEqual(snapshots[0]);
    }
    expect(snapshots[0]?.status).toBe(200);
    expect(JSON.parse(snapshots[0]!.body)).toEqual({ ok: true, next: "check_email" });

    // Passing an attacker install_id on subscribe must NOT leak state via /v1/status: a subscribed
    // victim reads exactly like an address nobody has signed up (test/signup-privacy.test.ts).
    const replies: string[] = [];
    for (const email of [clash.sharedEmail, "state-untouched@example.com"]) {
      const probeInstall = `inst-probe-oracle-${replies.length}`;
      await jsonSubscribe(`/p/${clash.projectA}`, { email, install_id: probeInstall }, "198.51.101.99");
      const statusRes = await SELF.fetch(`https://bydel.example.com/p/${clash.projectA}/v1/status`, {
        method: "POST",
        headers: { "content-type": "application/json", "cf-connecting-ip": "198.51.101.99" },
        body: JSON.stringify({ install_id: probeInstall }),
      });
      expect(statusRes.status).toBe(200);
      replies.push(await statusRes.text());
    }
    expect(replies[0]).toBe(replies[1]);
    expect(JSON.parse(replies[0]!).state).toBe("pending");
  });

  it("shows the exact same confirm page for bad tokens and expired tokens", async () => {
    const clash = await seedClashProjects();
    const dbA = scope(env, clash.projectA);

    const expiredId = "20000000-0000-4000-8000-000000000001";
    const expiredNonce = randomNonce();
    await dbA.createSubscriber({
      id: expiredId,
      email: "expired-confirm@example.com",
      name: "Expired",
      status: "pending",
      channel: "stable",
      signupBuildChannel: "website",
      source: "website",
      signupVersion: null,
      confirmHash: await nonceHash(expiredNonce),
      confirmExpiresAt: new Date(Date.now() - 60_000).toISOString(),
      at: new Date(Date.now() - 8 * DAY_MS).toISOString(),
    });
    const expiredToken = await newConfirmToken(env, clash.projectA, expiredId, expiredNonce);
    const badToken = await newConfirmToken(env, clash.projectA, expiredId, randomNonce());

    const getExpired = await SELF.fetch(
      `https://bydel.example.com/p/${clash.projectA}/subscribe/confirm?t=${encodeURIComponent(expiredToken)}`,
    );
    const getBad = await SELF.fetch(
      `https://bydel.example.com/p/${clash.projectA}/subscribe/confirm?t=${encodeURIComponent(badToken)}`,
    );
    expect(getExpired.status).toBe(400);
    expect(getBad.status).toBe(400);

    // Normalize out the echoed hidden token input so the full HTML response is compared.
    const stripToken = (s: string) => s.replaceAll(expiredToken, "TOKEN").replaceAll(badToken, "TOKEN");
    expect(stripToken(await getExpired.text())).toBe(stripToken(await getBad.text()));

    const postExpired = await SELF.fetch(`https://bydel.example.com/p/${clash.projectA}/subscribe/confirm`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ t: expiredToken }).toString(),
    });
    const postBad = await SELF.fetch(`https://bydel.example.com/p/${clash.projectA}/subscribe/confirm`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ t: badToken }).toString(),
    });
    expect(postExpired.status).toBe(400);
    expect(postBad.status).toBe(400);
    expect(stripToken(await postExpired.text())).toBe(stripToken(await postBad.text()));
  });

  // -------------------------------------------------------------------------
  // 5. Pending-subscriber clean-up and stats exclusion
  // -------------------------------------------------------------------------
  it("excludes pending rows from subscriber stats and deletes unconfirmed pending rows after 7 days", async () => {
    const clash = await seedClashProjects();
    const dbA = scope(env, clash.projectA);

    const t0 = Date.parse("2026-12-01T00:00:00.000Z");
    const day0 = new Date(t0).toISOString();
    const day6 = new Date(t0 + 6 * DAY_MS).toISOString();
    const expiresDay7 = new Date(t0 + 7 * DAY_MS).toISOString();
    const expiresDay13 = new Date(t0 + 13 * DAY_MS).toISOString();

    // 1. Old pending with confirm_expires_at (expires at t0 + 7d).
    const oldPendingId = "30000000-0000-4000-8000-000000000001";
    await dbA.createSubscriber({
      id: oldPendingId,
      email: "old-pending@example.com",
      name: "Old Pending",
      status: "pending",
      channel: "stable",
      signupBuildChannel: "website",
      source: "website",
      signupVersion: null,
      confirmHash: "h-old",
      confirmExpiresAt: expiresDay7,
      at: day0,
    });
    await dbA.touchPlatform(oldPendingId, "linux", "1.0.0", "website", day0);
    await dbA.linkInstall("inst-old-pending", oldPendingId, "linux", "1.0.0", "website", day0);
    await dbA.setSubscriberOptedOutTopics(oldPendingId, ["updates"], day0);

    // 2. Old pending without confirm_expires_at (cleaned up via updated_at <= now - 7d).
    const nullExpiryId = "30000000-0000-4000-8000-000000000002";
    await dbA.createSubscriber({
      id: nullExpiryId,
      email: "null-expiry-pending@example.com",
      name: "Null Expiry",
      status: "pending",
      channel: "stable",
      signupBuildChannel: "website",
      source: "website",
      signupVersion: null,
      confirmHash: null,
      confirmExpiresAt: null,
      at: day0,
    });

    // 3. Fresh pending created on day 6 (expires on day 13, must survive day 7 clean-up).
    const freshPendingId = "30000000-0000-4000-8000-000000000003";
    await dbA.createSubscriber({
      id: freshPendingId,
      email: "fresh-pending@example.com",
      name: "Fresh Pending",
      status: "pending",
      channel: "stable",
      signupBuildChannel: "website",
      source: "website",
      signupVersion: null,
      confirmHash: "h-fresh",
      confirmExpiresAt: expiresDay13,
      at: day6,
    });

    // Pending rows must never count as subscribers in stats (only counts.pending tracks them).
    const stats = await dbA.overviewStats("2026-11-30");
    expect(stats.counts?.subscribed).toBe(1); // Only clash's subscribed user
    expect(stats.counts?.pending).toBe(3);
    expect(stats.counts?.website).toBe(1); // Only the subscribed website user, NOT the 3 pending website users
    expect(stats.series.reduce((sum, r) => sum + r.n, 0)).toBe(1);

    // Before 7 days (at day 6 + 1h): nothing deleted.
    const before = await runCron(env, { nowMs: t0 + 6 * DAY_MS + 3_600_000 });
    expect(before.deletedPending).toBe(0);
    expect(await dbA.subscriberById(oldPendingId)).not.toBeNull();

    // After 7 days (at day 7 + 5s): both expired pending rows and their child rows are deleted.
    const after = await runCron(env, { nowMs: t0 + 7 * DAY_MS + 5_000 });
    expect(after.deletedPending).toBe(2);
    expect(await dbA.subscriberById(oldPendingId)).toBeNull();
    expect(await dbA.subscriberById(nullExpiryId)).toBeNull();
    expect(await dbA.findInstallSubscriber("inst-old-pending")).toBeNull();
    expect(await dbA.listSubscriberOptedOutTopics(oldPendingId)).toEqual([]);

    // Active subscribed user and <7d pending user stay intact.
    expect((await dbA.subscriberById(clash.sharedSubscriberId))?.status).toBe("subscribed");
    expect((await dbA.subscriberById(freshPendingId))?.status).toBe("pending");
  });

  it("omits requester name even when a custom confirm template references {{subscriber.name}}", async () => {
    const clash = await seedClashProjects();
    const dbA = scope(env, clash.projectA);

    await dbA.upsertTemplate({
      categoryId: "confirm",
      subject: "Hi {{subscriber.name}} confirm your subscription",
      preheader: "Confirm for {{subscriber.name}}",
      bodyMd: "Hello {{subscriber.name}}, click here: [Confirm]({{confirm_url}})",
    });

    const res = await jsonSubscribe(
      `/p/${clash.projectA}`,
      {
        email: "custom-tpl-victim@example.com",
        name: "CLICK https://spam-link.example.com NOW",
      },
      "198.51.102.1",
    );
    expect(res.status).toBe(200);

    const outbox = await dbA.listOutbox(10);
    expect(outbox).toHaveLength(1);
    const mail = (await dbA.getOutboxItem(outbox[0]!.id))!;
    const combined = `${mail.subject}\n${mail.html}\n${mail.text}`;
    expect(combined).not.toContain("spam-link.example.com");
    expect(combined).not.toContain("CLICK");
    expect(mail.text).toContain("/p/alpha/subscribe/confirm?t=");
  });

  it("does not overwrite an unsubscribed user's stored name on forged subscribe requests", async () => {
    const clash = await seedClashProjects();
    const dbA = scope(env, clash.projectA);
    const id = "40000000-0000-4000-8000-000000000001";
    await dbA.createSubscriber({
      id,
      email: "former-reader@example.com",
      name: "Original Name",
      status: "unsubscribed",
      channel: "stable",
      signupBuildChannel: "website",
      source: "website",
      signupVersion: null,
      confirmHash: null,
      confirmExpiresAt: null,
      at: "2026-12-01T00:00:00.000Z",
    });

    const res = await jsonSubscribe(
      `/p/${clash.projectA}`,
      { email: "former-reader@example.com", name: "Attacker Overwrite https://evil.example.com" },
      "198.51.102.2",
    );
    expect(res.status).toBe(200);
    expect((await dbA.subscriberById(id))?.name).toBe("Original Name");
  });

  it("returns byte-for-byte identical HTML replies for no-JS form signups across every state", async () => {
    const clash = await seedClashProjects();
    const dbA = scope(env, clash.projectA);

    await dbA.createSubscriber({
      id: "50000000-0000-4000-8000-000000000001",
      email: "form-pending@example.com",
      name: "Pending",
      status: "pending",
      channel: "stable",
      signupBuildChannel: "website",
      source: "website",
      signupVersion: null,
      confirmHash: "h-form",
      confirmExpiresAt: new Date(Date.now() + 7 * DAY_MS).toISOString(),
      at: new Date().toISOString(),
    });
    await dbA.createSubscriber({
      id: "50000000-0000-4000-8000-000000000002",
      email: "form-unsub@example.com",
      name: "Unsub",
      status: "unsubscribed",
      channel: "stable",
      signupBuildChannel: "website",
      source: "website",
      signupVersion: null,
      confirmHash: null,
      confirmExpiresAt: null,
      at: new Date().toISOString(),
    });
    await addSuppression(env, "form-suppressed@example.com", "manual", clash.projectA);

    const payloads: Record<string, string>[] = [
      { email: "form-new@example.com" },
      { email: "form-new@example.com" },
      { email: "form-pending@example.com" },
      { email: clash.sharedEmail },
      { email: "form-unsub@example.com" },
      { email: "form-suppressed@example.com" },
      { email: "form-hp@example.com", hp: "bot" },
    ];

    const snaps: { status: number; body: string }[] = [];
    for (let i = 0; i < payloads.length; i++) {
      const r = await SELF.fetch(`https://bydel.example.com/p/${clash.projectA}/v1/subscribe`, {
        method: "POST",
        headers: {
          "content-type": "application/x-www-form-urlencoded",
          accept: "text/html",
          "cf-connecting-ip": `198.51.103.${i + 1}`,
        },
        body: new URLSearchParams(payloads[i]!).toString(),
      });
      snaps.push({ status: r.status, body: await r.text() });
    }

    expect(snaps[0]?.status).toBe(200);
    for (const s of snaps) {
      expect(s).toEqual(snaps[0]);
    }
  });
});
