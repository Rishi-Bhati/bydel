import { describe, expect, it, afterEach } from "vitest";
import { env, SELF } from "cloudflare:test";
import {
  ATTACK_FALLBACK_OFF_WARNING_TEXT,
  CONFIRMATION_OFF_WARNING_TEXT,
  CONFIRMATION_SOURCES,
  formatConfirmationSummary,
  resolveEffectiveConfirmation,
} from "../src/confirmation";
import { DEFAULT_PROJECT_CONFIG, type ConfirmationChoice } from "../src/config";
import { addSuppression, getProject, scope, setInstanceDefault, updateProject } from "../src/data";
import { hashApiKey } from "../src/send-api";
import { setManualAttackMode } from "../src/attack-mode";
import { runCron } from "../src/cron";
import {
  resetTurnstileTransport,
  setTurnstileTransport,
  TURNSTILE_TEST_KEYS,
  updateProjectTurnstileSettings,
} from "../src/turnstile";
import { createClashContext, jsonPatch, jsonPost } from "./clash-helpers";

function workerFetch(path: string, init?: RequestInit): Promise<Response> {
  const url = path.startsWith("http") ? path : `https://bydel.example.com${path}`;
  return SELF.fetch(url, init);
}

function subscribeJson(
  path: string,
  body: Record<string, unknown>,
  ip = "198.51.100.10",
  extraHeaders: Record<string, string> = {},
): Promise<Response> {
  return workerFetch(path, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "cf-connecting-ip": ip,
      ...extraHeaders,
    },
    body: JSON.stringify(body),
  });
}

function subscribeForm(
  path: string,
  fields: Record<string, string>,
  ip = "198.51.100.11",
): Promise<Response> {
  const params = new URLSearchParams(fields);
  return workerFetch(path, {
    method: "POST",
    headers: {
      "content-type": "application/x-www-form-urlencoded",
      accept: "text/html",
      "cf-connecting-ip": ip,
    },
    body: params.toString(),
  });
}

function extractLink(text: string, regex: RegExp): string {
  const match = regex.exec(text);
  if (!match?.[1]) throw new Error(`Expected link matching ${regex} in:\n${text}`);
  return match[1];
}

afterEach(() => {
  resetTurnstileTransport();
});

describe("S6: Confirmation setting (design/11-email-config.md 11.5, design/17-security.md S6)", () => {
  it("says that confirmation on one public form holds for every caller without an API key", () => {
    const summary = formatConfirmationSummary(
      resolveEffectiveConfirmation("off", "inherit", { website: "on", hosted_page: "off", app: "off", api: "inherit" }),
    );
    expect(summary).toEqual({
      website: "Website signups: confirmation email, set for this source",
      hosted_page: "Hosted page signups: confirmation email, because website signups need it",
      app: "App signups: subscribed at once with a Subscribers API key, confirmation email without one, set for this source",
      api: "API signups: subscribed at once with a Subscribers API key, confirmation email without one, inherited from instance default",
    });
  });

  it("resolves every lookup combination (instance x project x source = 18 combinations) with exact provenance and plain-words summary", async () => {
    const instanceValues: ("on" | "off")[] = ["on", "off"];
    const projectValues: ConfirmationChoice[] = ["inherit", "on", "off"];
    const sourceValues: ConfirmationChoice[] = ["inherit", "on", "off"];

    let combosChecked = 0;
    for (const inst of instanceValues) {
      for (const proj of projectValues) {
        for (const src of sourceValues) {
          const perSource = {
            website: src,
            hosted_page: src,
            app: src,
            api: src,
          };
          const eff = resolveEffectiveConfirmation(inst, proj, perSource);
          const summary = formatConfirmationSummary(eff);

          const expectedValue = src !== "inherit" ? src : proj !== "inherit" ? proj : inst;
          const expectedSource = src !== "inherit" ? "source" : proj !== "inherit" ? "project" : "instance";

          for (const s of CONFIRMATION_SOURCES) {
            expect(eff[s]).toEqual({ value: expectedValue, source: expectedSource });
            expect(summary[s]).toContain(
              expectedValue === "on" ? "confirmation email" : "subscribed at once",
            );
            expect(summary[s]).toContain(
              expectedSource === "source"
                ? "set for this source"
                : expectedSource === "project"
                  ? "set on this project"
                  : "inherited from instance default",
            );
          }
          combosChecked += 1;
        }
      }
    }
    expect(combosChecked).toBe(18);

    // Design 11.5 canonical example:
    // instance on, project off, website on -> app subscribed at once (project), website confirmation email (source)
    const ctx = await createClashContext({ withAdmin: true });
    await setInstanceDefault(env, "confirmation", "on");
    const patchRes = await ctx.adminFetch(
      `/api/admin/projects/${ctx.fixture.projectA}`,
      jsonPatch({
        config: {
          confirmation: {
            default: "off",
            website: "on",
            hosted_page: "inherit",
            app: "inherit",
            api: "inherit",
            attack_fallback: true,
          },
          turnstile: { mode: "off", site_key: null, allowed_hostnames: [] },
        },
      }),
    );
    expect(patchRes.status).toBe(200);

    const detail = (await (
      await ctx.adminFetch(`/api/admin/projects/${ctx.fixture.projectA}`)
    ).json()) as {
      project: {
        effective_confirmation: Record<string, { value: string; source: string }>;
        effective_confirmation_summary: Record<string, string>;
      };
    };
    expect(detail.project.effective_confirmation.website).toEqual({ value: "on", source: "source" });
    expect(detail.project.effective_confirmation.app).toEqual({ value: "off", source: "project" });
    expect(detail.project.effective_confirmation.hosted_page).toEqual({ value: "off", source: "project" });
    expect(detail.project.effective_confirmation.api).toEqual({ value: "off", source: "project" });
    expect(detail.project.effective_confirmation_summary.website).toBe(
      "Website signups: confirmation email, set for this source",
    );
    expect(detail.project.effective_confirmation_summary.app).toBe(
      "App signups: subscribed at once with a Subscribers API key, confirmation email without one, set on this project",
    );

    // Public /v1/config reflects per-source resolution
    const cfgRes = await ctx.fetchA("/v1/config");
    const cfg = (await cfgRes.json()) as {
      confirmation: { app: boolean; website: boolean; hosted_page: boolean };
    };
    // The website has it on, so public signups that name the hosted page have to confirm, too.
    expect(cfg.confirmation).toEqual({ app: false, website: true, hosted_page: true });

    // Authenticated app signup (with project API key) subscribes at once ("done"),
    // unauthenticated source:"app" cannot downgrade website:"on", and website signup requires confirmation ("check_email")
    const rawAppKey = "bydel_sk_test_s6_app_single_opt_in";
    await ctx.scopeA.createApiKey({
      id: "k-s6-app",
      label: "S6 App Key",
      keyPrefix: rawAppKey.slice(0, 16),
      keyHash: await hashApiKey(rawAppKey),
      categories: [],
      permissions: ["subscribers"],
    });
    const appSub = await subscribeJson(
      `/p/${ctx.fixture.projectA}/v1/subscribe`,
      { email: "app-user@example.com", source: "app", platform: "android" },
      "198.51.100.20",
      { authorization: `Bearer ${rawAppKey}` },
    );
    expect(await appSub.json()).toEqual({ ok: true, next: "done" });

    const spoofSub = await subscribeJson(
      `/p/${ctx.fixture.projectA}/v1/subscribe`,
      { email: "spoof-user@example.com", source: "app", platform: "android" },
      "198.51.100.22",
    );
    expect(await spoofSub.json()).toEqual({ ok: true, next: "check_email" });

    const webSub = await subscribeJson(
      `/p/${ctx.fixture.projectA}/v1/subscribe`,
      { email: "web-user@example.com", source: "website", platform: "website" },
      "198.51.100.21",
    );
    expect(await webSub.json()).toEqual({ ok: true, next: "check_email" });

    expect((await ctx.scopeA.subscriberByEmail("app-user@example.com"))?.status).toBe("subscribed");
    expect((await ctx.scopeA.subscriberByEmail("web-user@example.com"))?.status).toBe("pending");
  });

  it("enforces every cell of the 11.5 subscribe table (Confirmation ON row: new, pending, subscribed, unsubscribed, complained, suppressed)", async () => {
    const ctx = await createClashContext({ withAdmin: true });
    await setInstanceDefault(env, "confirmation", "on");
    const db = ctx.scopeA;
    const baseUrl = `/p/${ctx.fixture.projectA}/v1/subscribe`;
    const nowIso = new Date().toISOString();

    // Seed states: pending, subscribed, unsubscribed, complained (not suppressed), suppressed
    await db.createSubscriber({
      id: "20000000-0000-4000-8000-000000000001",
      email: "on-pending@example.com",
      name: "Pending",
      status: "pending",
      channel: "stable",
      signupBuildChannel: "website",
      source: "website",
      signupVersion: null,
      confirmHash: "oldhash",
      confirmExpiresAt: new Date(Date.now() + 86_400_000).toISOString(),
      consentMethod: "double_opt_in",
      consentSource: "website",
      consentAt: null,
      at: nowIso,
    });
    await db.createSubscriber({
      id: "20000000-0000-4000-8000-000000000002",
      email: "on-subscribed@example.com",
      name: "Subscribed",
      status: "subscribed",
      channel: "stable",
      signupBuildChannel: "website",
      source: "website",
      signupVersion: null,
      confirmHash: null,
      confirmExpiresAt: null,
      confirmedAt: nowIso,
      consentMethod: "double_opt_in",
      consentSource: "website",
      consentAt: nowIso,
      at: nowIso,
    });
    await db.createSubscriber({
      id: "20000000-0000-4000-8000-000000000003",
      email: "on-unsub@example.com",
      name: "Unsub",
      status: "unsubscribed",
      channel: "stable",
      signupBuildChannel: "website",
      source: "website",
      signupVersion: null,
      confirmHash: null,
      confirmExpiresAt: null,
      consentMethod: "single_opt_in",
      consentSource: "app",
      consentAt: nowIso,
      at: nowIso,
    });
    await db.createSubscriber({
      id: "20000000-0000-4000-8000-000000000004",
      email: "on-complained@example.com",
      name: "Complained",
      status: "complained",
      channel: "stable",
      signupBuildChannel: "website",
      source: "website",
      signupVersion: null,
      confirmHash: null,
      confirmExpiresAt: null,
      consentMethod: "double_opt_in",
      consentSource: "website",
      consentAt: nowIso,
      at: nowIso,
    });
    await addSuppression(env, "on-suppressed@example.com", "manual", ctx.fixture.projectA);

    // 1. ON + New -> pending, confirmation email sent, next: check_email
    const rNew = await subscribeJson(baseUrl, { email: "on-new@example.com", source: "website" }, "198.51.100.30");
    expect(rNew.status).toBe(200);
    expect(await rNew.json()).toEqual({ ok: true, next: "check_email" });
    const newRow = await db.subscriberByEmail("on-new@example.com");
    expect(newRow?.status).toBe("pending");
    expect(newRow?.consent_method).toBe("double_opt_in");
    expect(newRow?.consent_source).toBe("website");
    expect(newRow?.consent_at).toBeNull();
    expect(newRow?.consent_text_version).toMatch(/^v1:[0-9a-f]{12}$/);

    // 2. ON + Pending -> confirmation email again (throttled on repeat)
    const rPend1 = await subscribeJson(baseUrl, { email: "on-pending@example.com", source: "website" }, "198.51.100.31");
    expect(await rPend1.json()).toEqual({ ok: true, next: "check_email" });
    const rPend2 = await subscribeJson(baseUrl, { email: "on-pending@example.com", source: "website" }, "198.51.100.32");
    expect(await rPend2.json()).toEqual({ ok: true, next: "check_email" });
    expect((await db.subscriberByEmail("on-pending@example.com"))?.status).toBe("pending");

    // 3. ON + Subscribed -> "already subscribed" email (throttled on repeat)
    const rSub1 = await subscribeJson(baseUrl, { email: "on-subscribed@example.com", source: "website" }, "198.51.100.33");
    expect(await rSub1.json()).toEqual({ ok: true, next: "check_email" });
    const rSub2 = await subscribeJson(baseUrl, { email: "on-subscribed@example.com", source: "website" }, "198.51.100.34");
    expect(await rSub2.json()).toEqual({ ok: true, next: "check_email" });

    // 4. ON + Unsubscribed -> pending, confirmation email sent
    const rUnsub = await subscribeJson(baseUrl, { email: "on-unsub@example.com", source: "website" }, "198.51.100.35");
    expect(await rUnsub.json()).toEqual({ ok: true, next: "check_email" });
    const unsubAfter = await db.subscriberByEmail("on-unsub@example.com");
    expect(unsubAfter?.status).toBe("pending");
    expect(unsubAfter?.consent_method).toBe("double_opt_in");
    expect(unsubAfter?.consent_at).toBeNull();

    // 5. ON + Complained (not suppressed) -> pending, confirmation email sent
    const rComp = await subscribeJson(baseUrl, { email: "on-complained@example.com", source: "website" }, "198.51.100.36");
    expect(await rComp.json()).toEqual({ ok: true, next: "check_email" });
    expect((await db.subscriberByEmail("on-complained@example.com"))?.status).toBe("pending");

    // 6. ON + Suppressed -> nothing sent, next: check_email
    const rSupp = await subscribeJson(baseUrl, { email: "on-suppressed@example.com", source: "website" }, "198.51.100.37");
    expect(await rSupp.json()).toEqual({ ok: true, next: "check_email" });

    // Verify outbox contents for every single cell!
    const outbox = await db.listOutbox(50);
    const byTo = (addr: string) => outbox.filter((m) => m.to_address === addr);
    expect(byTo("on-new@example.com")).toHaveLength(1);
    expect(byTo("on-new@example.com")[0]!.purpose).toBe("confirm");
    expect(byTo("on-pending@example.com")).toHaveLength(1); // throttled on 2nd call
    expect(byTo("on-pending@example.com")[0]!.purpose).toBe("confirm");
    expect(byTo("on-subscribed@example.com")).toHaveLength(1); // throttled on 2nd call
    expect(byTo("on-subscribed@example.com")[0]!.purpose).toBe("already_subscribed");
    expect(byTo("on-unsub@example.com")).toHaveLength(1);
    expect(byTo("on-unsub@example.com")[0]!.purpose).toBe("confirm");
    expect(byTo("on-complained@example.com")).toHaveLength(1);
    expect(byTo("on-complained@example.com")[0]!.purpose).toBe("confirm");
    expect(byTo("on-suppressed@example.com")).toHaveLength(0);
  });

  it("enforces every cell of the 11.5 subscribe table (Confirmation OFF row: new + welcome, pending, subscribed, unsubscribed, complained, suppressed)", async () => {
    const ctx = await createClashContext({ withAdmin: true });
    const db = ctx.scopeA;
    const baseUrl = `/p/${ctx.fixture.projectA}/v1/subscribe`;

    // Turn confirmation off for project A (explicitly keeping Turnstile off so JSON tests run directly,
    // while welcome email is enabled automatically!)
    const patchRes = await ctx.adminFetch(
      `/api/admin/projects/${ctx.fixture.projectA}`,
      jsonPatch({
        config: {
          confirmation: {
            default: "off",
            website: "inherit",
            hosted_page: "inherit",
            app: "inherit",
            api: "inherit",
            attack_fallback: true,
          },
          turnstile: { mode: "off", site_key: null, allowed_hostnames: [] },
        },
      }),
    );
    expect(patchRes.status).toBe(200);
    const patchBody = (await patchRes.json()) as {
      warning?: string;
      auto_protections?: { welcome_enabled?: boolean };
    };
    expect(patchBody.warning).toBe(CONFIRMATION_OFF_WARNING_TEXT);
    expect(patchBody.auto_protections?.welcome_enabled).toBe(true);

    const earlier = "2026-12-01T10:00:00.000Z";
    await db.createSubscriber({
      id: "30000000-0000-4000-8000-000000000001",
      email: "off-pending@example.com",
      name: "Pending",
      status: "pending",
      channel: "stable",
      signupBuildChannel: "website",
      source: "website",
      signupVersion: null,
      confirmHash: "oldhash",
      confirmExpiresAt: new Date(Date.now() + 86_400_000).toISOString(),
      consentMethod: "double_opt_in",
      consentSource: "website",
      consentAt: null,
      at: earlier,
    });
    await db.createSubscriber({
      id: "30000000-0000-4000-8000-000000000002",
      email: "off-subscribed@example.com",
      name: "AlreadySub",
      status: "subscribed",
      channel: "stable",
      signupBuildChannel: "website",
      source: "website",
      signupVersion: null,
      confirmHash: null,
      confirmExpiresAt: null,
      confirmedAt: earlier,
      consentMethod: "double_opt_in",
      consentSource: "website",
      consentAt: earlier,
      at: earlier,
    });
    await db.createSubscriber({
      id: "30000000-0000-4000-8000-000000000003",
      email: "off-unsub@example.com",
      name: "Unsub",
      status: "unsubscribed",
      channel: "stable",
      signupBuildChannel: "website",
      source: "website",
      signupVersion: null,
      confirmHash: null,
      confirmExpiresAt: null,
      consentMethod: "single_opt_in",
      consentSource: "app",
      consentAt: earlier,
      at: earlier,
    });
    await db.createSubscriber({
      id: "30000000-0000-4000-8000-000000000004",
      email: "off-complained@example.com",
      name: "Complained",
      status: "complained",
      channel: "stable",
      signupBuildChannel: "website",
      source: "website",
      signupVersion: null,
      confirmHash: null,
      confirmExpiresAt: null,
      consentMethod: "double_opt_in",
      consentSource: "website",
      consentAt: earlier,
      at: earlier,
    });
    await addSuppression(env, "off-suppressed@example.com", "manual", ctx.fixture.projectA);

    // 1. OFF + New -> subscribed at once, welcome email sent with top one-click unsubscribe line, next: done
    const rNew = await subscribeJson(baseUrl, { email: "off-new@example.com", source: "hosted_page" }, "198.51.100.40");
    expect(rNew.status).toBe(200);
    expect(await rNew.json()).toEqual({ ok: true, next: "done" });
    const newRow = await db.subscriberByEmail("off-new@example.com");
    expect(newRow?.status).toBe("subscribed");
    expect(newRow?.consent_method).toBe("single_opt_in");
    expect(newRow?.consent_source).toBe("hosted_page");
    expect(newRow?.consent_at).toBeTruthy();
    expect(newRow?.consent_text_version).toMatch(/^v1:[0-9a-f]{12}$/);

    // 2. OFF + Pending -> stays pending, confirmation email re-sent (throttled), next: check_email
    // (Preserves rule 11.4.7 and 11.5: turning confirmation off never auto-promotes pending rows)
    const rPend = await subscribeJson(baseUrl, { email: "off-pending@example.com", source: "api" }, "198.51.100.41");
    expect(await rPend.json()).toEqual({ ok: true, next: "check_email" });
    const pendRow = await db.subscriberByEmail("off-pending@example.com");
    expect(pendRow?.status).toBe("pending");
    expect(pendRow?.consent_method).toBe("double_opt_in");

    // 3. OFF + Subscribed -> nothing changes, no email, next: done
    const rSub = await subscribeJson(baseUrl, { email: "off-subscribed@example.com", source: "app" }, "198.51.100.42");
    expect(await rSub.json()).toEqual({ ok: true, next: "done" });
    const subRow = await db.subscriberByEmail("off-subscribed@example.com");
    expect(subRow?.status).toBe("subscribed");
    expect(subRow?.updated_at).toBe(earlier);
    expect(subRow?.last_seen_at).toBeNull();

    // 4. OFF + Unsubscribed -> pending, confirmation email (rule 11.4.7), next: check_email
    const rUnsub = await subscribeJson(baseUrl, { email: "off-unsub@example.com", source: "app" }, "198.51.100.43");
    expect(await rUnsub.json()).toEqual({ ok: true, next: "check_email" });
    expect((await db.subscriberByEmail("off-unsub@example.com"))?.status).toBe("pending");

    // 5. OFF + Complained -> pending, confirmation email (rule 11.4.7), next: check_email
    const rComp = await subscribeJson(baseUrl, { email: "off-complained@example.com", source: "app" }, "198.51.100.44");
    expect(await rComp.json()).toEqual({ ok: true, next: "check_email" });
    expect((await db.subscriberByEmail("off-complained@example.com"))?.status).toBe("pending");

    // 6. OFF + Suppressed -> nothing sent, next: done
    const rSupp = await subscribeJson(baseUrl, { email: "off-suppressed@example.com", source: "app" }, "198.51.100.45");
    expect(await rSupp.json()).toEqual({ ok: true, next: "done" });

    // Verify outbox
    const outbox = await db.listOutbox(50);
    const byTo = (addr: string) => outbox.filter((m) => m.to_address === addr);
    expect(byTo("off-new@example.com")).toHaveLength(1);
    expect(byTo("off-new@example.com")[0]!.purpose).toBe("welcome");
    const welcomeFull = await db.getOutboxItem(byTo("off-new@example.com")[0]!.id);
    expect(welcomeFull?.text).toContain(
      "Not you, or changed your mind? Unsubscribe with one click",
    );
    expect(byTo("off-subscribed@example.com")).toHaveLength(0);
    expect(byTo("off-unsub@example.com")).toHaveLength(1);
    expect(byTo("off-unsub@example.com")[0]!.purpose).toBe("confirm");
    expect(byTo("off-complained@example.com")).toHaveLength(1);
    expect(byTo("off-complained@example.com")[0]!.purpose).toBe("confirm");
    expect(byTo("off-suppressed@example.com")).toHaveLength(0);

    // If operator turns welcome category off, new single opt-in sends no welcome email
    await db.updateCategory("welcome", { enabled: false });
    const rNoWel = await subscribeJson(baseUrl, { email: "off-nowelcome@example.com", source: "app" }, "198.51.100.46");
    expect(await rNoWel.json()).toEqual({ ok: true, next: "done" });
    const outboxAfter = await db.listOutbox(50);
    expect(outboxAfter.filter((m) => m.to_address === "off-nowelcome@example.com")).toHaveLength(0);
  });

  it("applies automatic protections, returns warnings, logs config_history, and never alters existing rows when settings change", async () => {
    const ctx = await createClashContext({ withAdmin: true });
    const db = ctx.scopeA;

    // Seed a pending row before turning confirmation off
    await db.createSubscriber({
      id: "40000000-0000-4000-8000-000000000001",
      email: "still-pending@example.com",
      name: "Still Pending",
      status: "pending",
      channel: "stable",
      signupBuildChannel: "website",
      source: "website",
      signupVersion: null,
      confirmHash: "hash1",
      confirmExpiresAt: new Date(Date.now() + 86_400_000).toISOString(),
      consentMethod: "double_opt_in",
      consentSource: "website",
      consentAt: null,
      at: new Date().toISOString(),
    });

    // Ensure welcome category starts disabled (or absent)
    expect((await db.getCategory("welcome"))?.enabled ?? 0).toBe(0);

    // Turn confirmation off for website source only (without explicitly touching turnstile)
    const patchOffRes = await ctx.adminFetch(
      `/api/admin/projects/${ctx.fixture.projectA}`,
      jsonPatch({
        config: {
          confirmation: {
            default: "inherit",
            website: "off",
            hosted_page: "inherit",
            app: "inherit",
            api: "inherit",
            attack_fallback: true,
          },
        },
      }),
    );
    expect(patchOffRes.status).toBe(200);
    const patchOff = (await patchOffRes.json()) as {
      warning?: string;
      auto_protections?: { turnstile_mode_set?: string; welcome_enabled?: boolean };
      project: { config: { turnstile: { mode: string } } };
    };
    expect(patchOff.warning).toBe(CONFIRMATION_OFF_WARNING_TEXT);
    expect(patchOff.auto_protections).toEqual({ turnstile_mode_set: "always", welcome_enabled: true });
    expect(patchOff.project.config.turnstile.mode).toBe("always");
    expect((await db.getCategory("welcome"))?.enabled).toBe(1);

    // Existing pending row MUST NOT be auto-subscribed!
    expect((await db.subscriberByEmail("still-pending@example.com"))?.status).toBe("pending");

    // Turning attack_fallback off returns a warning and logs in config_history
    const patchFallbackRes = await ctx.adminFetch(
      `/api/admin/projects/${ctx.fixture.projectA}`,
      jsonPatch({
        config: {
          confirmation: {
            default: "inherit",
            website: "off",
            hosted_page: "inherit",
            app: "inherit",
            api: "inherit",
            attack_fallback: false,
          },
        },
      }),
    );
    expect(patchFallbackRes.status).toBe(200);
    const patchFallback = (await patchFallbackRes.json()) as {
      warning?: string;
      attack_fallback_warning?: string;
    };
    expect(patchFallback.attack_fallback_warning).toBe(ATTACK_FALLBACK_OFF_WARNING_TEXT);
    expect(patchFallback.warning).toBe(ATTACK_FALLBACK_OFF_WARNING_TEXT);

    // Seed a single_opt_in subscribed row, then turn confirmation back ON -> must NOT unsubscribe anyone!
    await db.createSubscriber({
      id: "40000000-0000-4000-8000-000000000002",
      email: "single-stays@example.com",
      name: "Single",
      status: "subscribed",
      channel: "stable",
      signupBuildChannel: "website",
      source: "website",
      signupVersion: null,
      confirmHash: null,
      confirmExpiresAt: null,
      confirmedAt: new Date().toISOString(),
      consentMethod: "single_opt_in",
      consentSource: "website",
      consentAt: new Date().toISOString(),
      at: new Date().toISOString(),
    });
    const patchOnRes = await ctx.adminFetch(
      `/api/admin/projects/${ctx.fixture.projectA}`,
      jsonPatch({
        config: {
          confirmation: {
            default: "on",
            website: "inherit",
            hosted_page: "inherit",
            app: "inherit",
            api: "inherit",
            attack_fallback: true,
          },
        },
      }),
    );
    expect(patchOnRes.status).toBe(200);
    expect((await db.subscriberByEmail("single-stays@example.com"))?.status).toBe("subscribed");

    // History logged all project changes
    const histRes = await ctx.adminFetch(`/api/admin/projects/${ctx.fixture.projectA}/history`);
    const hist = (await histRes.json()) as { rows: { entity: string; entity_id: string }[] };
    expect(hist.rows.filter((r) => r.entity === "project").length).toBeGreaterThanOrEqual(3);
  });

  it("enforces attack_fallback on vs off during attack mode", async () => {
    const ctx = await createClashContext({ withAdmin: true });
    const projBeforeTs = (await getProject(env, ctx.fixture.projectA))!;
    await updateProjectTurnstileSettings(env, projBeforeTs, {
      mode: "always",
      site_key: TURNSTILE_TEST_KEYS.sitePass,
      secret_key: TURNSTILE_TEST_KEYS.secretPass,
      allowed_hostnames: ["alpha.example.com"],
    });
    setTurnstileTransport(async (req) => ({
      success: req.response === "valid-token-1" || req.response === "valid-token-2",
      hostname: "alpha.example.com",
    }));

    // Confirmation OFF + attack_fallback TRUE
    const proj = (await getProject(env, ctx.fixture.projectA))!;
    const cfg = JSON.parse(proj.config);
    cfg.confirmation = {
      default: "off",
      website: "inherit",
      hosted_page: "inherit",
      app: "inherit",
      api: "inherit",
      attack_fallback: true,
    };
    await updateProject(env, ctx.fixture.projectA, { config: JSON.stringify(cfg) });
    await setManualAttackMode(env, ctx.fixture.projectA, true);

    // /v1/config reports confirmation: true while attack_fallback is active
    const cfgWhileAttack = (await (await ctx.fetchA("/v1/config")).json()) as {
      attack_mode: boolean;
      confirmation: { app: boolean; website: boolean; hosted_page: boolean };
    };
    expect(cfgWhileAttack.attack_mode).toBe(true);
    expect(cfgWhileAttack.confirmation).toEqual({ app: true, website: true, hosted_page: true });

    // Subscribe with valid Turnstile token -> forced to double opt-in ("check_email", status pending)
    const rFallbackOn = await subscribeJson(
      `/p/${ctx.fixture.projectA}/v1/subscribe`,
      { email: "atk-fallback-on@example.com", source: "website", turnstile_token: "valid-token-1" },
      "198.51.100.50",
    );
    expect(rFallbackOn.status).toBe(200);
    expect(await rFallbackOn.json()).toEqual({ ok: true, next: "check_email" });
    expect((await ctx.scopeA.subscriberByEmail("atk-fallback-on@example.com"))?.status).toBe("pending");

    // Turn attack_fallback OFF -> stays single opt-in ("done", status subscribed) even in attack mode
    cfg.confirmation.attack_fallback = false;
    await updateProject(env, ctx.fixture.projectA, { config: JSON.stringify(cfg) });

    const rFallbackOff = await subscribeJson(
      `/p/${ctx.fixture.projectA}/v1/subscribe`,
      { email: "atk-fallback-off@example.com", source: "website", turnstile_token: "valid-token-2" },
      "198.51.100.51",
    );
    expect(rFallbackOff.status).toBe(200);
    expect(await rFallbackOff.json()).toEqual({ ok: true, next: "done" });
    expect((await ctx.scopeA.subscriberByEmail("atk-fallback-off@example.com"))?.status).toBe("subscribed");
  });

  it("tracks consent_text_version across wording changes and exposes consent fields in admin list, overview stats, and CSV export", async () => {
    const ctx = await createClashContext({ withAdmin: true });
    await ctx.adminFetch(
      `/api/admin/projects/${ctx.fixture.projectA}`,
      jsonPatch({
        config: {
          confirmation: {
            default: "off",
            website: "inherit",
            hosted_page: "inherit",
            app: "inherit",
            api: "inherit",
            attack_fallback: true,
          },
          turnstile: { mode: "off", site_key: null, allowed_hostnames: [] },
        },
      }),
    );

    await subscribeJson(
      `/p/${ctx.fixture.projectA}/v1/subscribe`,
      { email: "v1-user@example.com", source: "website" },
      "198.51.100.60",
    );
    const sub1 = await ctx.scopeA.subscriberByEmail("v1-user@example.com");
    expect(sub1?.consent_text_version).toMatch(/^v1:[0-9a-f]{12}$/);

    // Operator updates signup wording -> new subscribers get a different consent_text_version
    await ctx.scopeA.setPageText("subscribe", "body", "Updated legal consent wording for 2026.");
    await subscribeJson(
      `/p/${ctx.fixture.projectA}/v1/subscribe`,
      { email: "v2-user@example.com", source: "hosted_page" },
      "198.51.100.61",
    );
    const sub2 = await ctx.scopeA.subscriberByEmail("v2-user@example.com");
    expect(sub2?.consent_text_version).toMatch(/^v1:[0-9a-f]{12}$/);
    expect(sub2?.consent_text_version).not.toBe(sub1?.consent_text_version);

    // Admin overview consentSplit + subscribers list + CSV export all include consent record
    const ov = (await (
      await ctx.adminFetch(`/api/admin/projects/${ctx.fixture.projectA}/overview`)
    ).json()) as { consentSplit: { method: string; n: number }[] };
    expect(ov.consentSplit.find((c) => c.method === "single_opt_in")?.n).toBe(2);

    const csvRes = await ctx.adminFetch(`/api/admin/projects/${ctx.fixture.projectA}/subscribers.csv`);
    expect(csvRes.status).toBe(200);
    const csv = await csvRes.text();
    expect(csv).toContain("consent_method,consent_source,consent_at,consent_text_version");
    expect(csv).toContain(sub1!.consent_text_version!);
    expect(csv).toContain(sub2!.consent_text_version!);
  });

  it("runs a full re-confirm campaign for single opt-in subscribers: send, one-click confirm upgrade, manual finalize, cancel, and cron auto-unsubscribe", async () => {
    const ctx = await createClashContext({ withAdmin: true });
    const db = ctx.scopeA;
    const at = new Date().toISOString();

    // Seed two single_opt_in subscribers + one double_opt_in subscriber (seeded shared@example.com is double_opt_in)
    await db.createSubscriber({
      id: "50000000-0000-4000-8000-000000000001",
      email: "keep-me@example.com",
      name: "Keeper",
      status: "subscribed",
      channel: "stable",
      signupBuildChannel: "website",
      source: "website",
      signupVersion: null,
      confirmHash: null,
      confirmExpiresAt: null,
      confirmedAt: at,
      consentMethod: "single_opt_in",
      consentSource: "website",
      consentAt: at,
      at,
    });
    await db.createSubscriber({
      id: "50000000-0000-4000-8000-000000000002",
      email: "silent-drop@example.com",
      name: "Silent",
      status: "subscribed",
      channel: "stable",
      signupBuildChannel: "website",
      source: "app",
      signupVersion: null,
      confirmHash: null,
      confirmExpiresAt: null,
      confirmedAt: at,
      consentMethod: "single_opt_in",
      consentSource: "app",
      consentAt: at,
      at,
    });

    // Check eligible count (only the 2 single_opt_in subscribers, NOT shared@example.com)
    const listBefore = (await (
      await ctx.adminFetch(`/api/admin/projects/${ctx.fixture.projectA}/reconfirm`)
    ).json()) as { eligible_single_opt_in_count: number; rows: unknown[] };
    expect(listBefore.eligible_single_opt_in_count).toBe(2);

    // Launch re-confirm campaign
    const createRes = await ctx.adminFetch(
      `/api/admin/projects/${ctx.fixture.projectA}/reconfirm`,
      jsonPost({ deadline_days: 7, auto_unsubscribe: false }),
    );
    expect(createRes.status).toBe(201);
    const created = (await createRes.json()) as {
      ok: boolean;
      campaign: { id: string; total: number; sent_count: number; status: string };
    };
    expect(created.campaign.total).toBe(2);
    expect(created.campaign.sent_count).toBe(2);
    expect(created.campaign.status).toBe("sent");

    // Outbox has "Yes, keep me subscribed" emails for the 2 single_opt_in addresses only
    const outbox = await db.listOutbox(20);
    const keepMailSummary = outbox.find((m) => m.to_address === "keep-me@example.com");
    const dropMailSummary = outbox.find((m) => m.to_address === "silent-drop@example.com");
    expect(keepMailSummary).toBeTruthy();
    expect(dropMailSummary).toBeTruthy();
    const keepMail = await db.getOutboxItem(keepMailSummary!.id);
    expect(keepMail?.html).toContain("Yes, keep me subscribed");
    expect(outbox.find((m) => m.to_address === ctx.fixture.sharedEmail)).toBeUndefined();

    // Subscriber 1 opens GET /subscribe/reconfirm?t=... then submits POST
    const reconfirmUrl = extractLink(keepMail!.text, /(https?:\/\/[^\s]+\/subscribe\/reconfirm\?t=[^\s]+)/);
    // Follow the link as emailed: alpha has its own host, so the link carries that host, not the default one.
    const reconfirmPath = reconfirmUrl;
    const getPage = await workerFetch(reconfirmPath);
    expect(getPage.status).toBe(200);
    expect(await getPage.text()).toContain("Yes, keep me subscribed");

    const token = new URL(reconfirmUrl).searchParams.get("t")!;
    const postConfirm = await workerFetch(`/p/${ctx.fixture.projectA}/subscribe/reconfirm`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ t: token }).toString(),
    });
    expect(postConfirm.status).toBe(200);
    expect(await postConfirm.text()).toContain("staying subscribed");

    // Subscriber 1 is now upgraded to double_opt_in!
    const keeper = await db.subscriberByEmail("keep-me@example.com");
    expect(keeper?.status).toBe("subscribed");
    expect(keeper?.consent_method).toBe("double_opt_in");

    // Finalizing before deadline without force returns 409 deadline_not_reached
    const earlyFin = await ctx.adminFetch(
      `/api/admin/projects/${ctx.fixture.projectA}/reconfirm/${created.campaign.id}/finalize`,
      jsonPost({}),
    );
    expect(earlyFin.status).toBe(409);
    expect(((await earlyFin.json()) as { error: string }).error).toBe("deadline_not_reached");

    // Finalizing with force: true unsubscribes silent-drop@example.com and keeps keep-me@example.com!
    const finRes = await ctx.adminFetch(
      `/api/admin/projects/${ctx.fixture.projectA}/reconfirm/${created.campaign.id}/finalize`,
      jsonPost({ force: true }),
    );
    expect(finRes.status).toBe(200);
    const fin = (await finRes.json()) as { unsubscribed: number; confirmed: number; campaign: { status: string } };
    expect(fin.confirmed).toBe(1);
    expect(fin.unsubscribed).toBe(1);
    expect(fin.campaign.status).toBe("completed");
    expect((await db.subscriberByEmail("keep-me@example.com"))?.status).toBe("subscribed");
    expect((await db.subscriberByEmail("silent-drop@example.com"))?.status).toBe("unsubscribed");

    // Test cron auto_unsubscribe after deadline
    await db.createSubscriber({
      id: "50000000-0000-4000-8000-000000000003",
      email: "auto-drop@example.com",
      name: "AutoDrop",
      status: "subscribed",
      channel: "stable",
      signupBuildChannel: "website",
      source: "website",
      signupVersion: null,
      confirmHash: null,
      confirmExpiresAt: null,
      confirmedAt: at,
      consentMethod: "single_opt_in",
      consentSource: "website",
      consentAt: at,
      at,
    });
    const autoRes = await ctx.adminFetch(
      `/api/admin/projects/${ctx.fixture.projectA}/reconfirm`,
      jsonPost({ deadline_days: 1, auto_unsubscribe: true }),
    );
    expect(autoRes.status).toBe(201);
    const futureMs = Date.now() + 2 * 86_400_000;
    const cronRes = await runCron(env, { nowMs: futureMs });
    expect(cronRes.reconfirmFinalized).toBe(1);
    expect(cronRes.reconfirmUnsubscribed).toBe(1);
    expect((await db.subscriberByEmail("auto-drop@example.com"))?.status).toBe("unsubscribed");
  });

  it("renders correct client-visible messages for check_email vs done in /v1/config and hosted no-JS form replies", async () => {
    const ctx = await createClashContext({ withAdmin: true });

    // /v1/config exposes exact default client-visible headings and bodies
    const cfg = (await (await ctx.fetchA("/v1/config")).json()) as {
      texts: {
        check_email_heading: string;
        check_email_body: string;
        done_heading: string;
        done_body: string;
      };
    };
    expect(cfg.texts.check_email_heading).toBe("Check your inbox");
    expect(cfg.texts.check_email_body).toBe("Click the confirmation link we just sent you.");
    expect(cfg.texts.done_heading).toBe("You're subscribed");
    expect(cfg.texts.done_body).toBe("Thanks for signing up.");

    // No-JS form POST with confirmation ON -> renders "Check your inbox"
    const formOn = await subscribeForm(
      `/p/${ctx.fixture.projectA}/v1/subscribe`,
      { email: "nojs-on@example.com", source: "hosted_page" },
      "198.51.100.70",
    );
    expect(formOn.status).toBe(200);
    const htmlOn = await formOn.text();
    expect(htmlOn).toContain("Check your inbox");
    expect(htmlOn).toContain("Click the confirmation link we just sent you.");

    // Turn confirmation OFF (with Turnstile off for form test) -> renders "You're subscribed"
    await ctx.adminFetch(
      `/api/admin/projects/${ctx.fixture.projectA}`,
      jsonPatch({
        config: {
          confirmation: {
            default: "off",
            website: "inherit",
            hosted_page: "inherit",
            app: "inherit",
            api: "inherit",
            attack_fallback: true,
          },
          turnstile: { mode: "off", site_key: null, allowed_hostnames: [] },
        },
      }),
    );

    const formOff = await subscribeForm(
      `/p/${ctx.fixture.projectA}/v1/subscribe`,
      { email: "nojs-off@example.com", source: "hosted_page" },
      "198.51.100.71",
    );
    expect(formOff.status).toBe(200);
    const htmlOff = await formOff.text();
    expect(htmlOff).toContain("You&#39;re subscribed");
    expect(htmlOff).toContain("Thanks for signing up.");
  });
});
