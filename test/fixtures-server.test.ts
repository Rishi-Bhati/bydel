import { beforeEach, describe, expect, it } from "vitest";
import { SELF, env } from "cloudflare:test";
import f01 from "../clients/fixtures/01-state-machine.json";
import f02 from "../clients/fixtures/02-policy-timing.json";
import f03 from "../clients/fixtures/03-subscribe-and-status.json";
import f04 from "../clients/fixtures/04-errors-and-challenge.json";
import f05 from "../clients/fixtures/05-offline-queue-and-retry.json";
import f06 from "../clients/fixtures/06-storage-migration.json";
import f07 from "../clients/fixtures/07-privacy-and-clock.json";
import f08 from "../clients/fixtures/optional/08-unsubscribe.json";
import f09 from "../clients/fixtures/optional/09-signup-token.json";
import { DEFAULT_PROJECT_CONFIG, type ProjectConfig } from "../src/config";
import { setManualAttackMode } from "../src/attack-mode";
import { addProjectHost, createProject, scope } from "../src/data";
import { DEFAULT_RATE_LIMIT_TIERS } from "../src/ratelimit";
import { setupTestDb } from "./helpers";

interface FixtureServerSpec {
  method: string;
  path: string;
  status?: number;
  headers?: Record<string, string>;
  body?: Record<string, unknown>;
  networkError?: boolean;
}

interface FixtureCase {
  id: string;
  description: string;
  client: {
    projectUrl: string;
    platform?: string;
    version?: string;
    buildChannel?: string;
    origin?: string;
    generatedInstallId?: string;
  };
  initialStorage?: { install_id?: string; state?: string; channel?: string | null } | null;
  server: FixtureServerSpec[];
  steps: { call: string; args?: Record<string, unknown> }[];
}

const ALL_SUITES = [f01, f02, f03, f04, f05, f06, f07, f08, f09] as unknown as {
  suite: string;
  cases: FixtureCase[];
}[];

const ALL_CASES: FixtureCase[] = ALL_SUITES.flatMap((s) => s.cases);

async function seedFixtureProject(
  id: string,
  host: string | null,
  overrides: Partial<ProjectConfig> = {},
  status: "active" | "paused" = "active",
): Promise<void> {
  await env.DB.batch([
    env.DB.prepare("DELETE FROM subscriber_topics WHERE project_id = ?").bind(id),
    env.DB.prepare("DELETE FROM subscriber_platforms WHERE project_id = ?").bind(id),
    env.DB.prepare("DELETE FROM subscriber_installs WHERE project_id = ?").bind(id),
    env.DB.prepare("DELETE FROM install_signups WHERE project_id = ?").bind(id),
    env.DB.prepare("DELETE FROM install_events WHERE project_id = ?").bind(id),
    env.DB.prepare("DELETE FROM mail_outbox WHERE project_id = ?").bind(id),
    env.DB.prepare("DELETE FROM blocked_origins WHERE project_id = ?").bind(id),
    env.DB.prepare("DELETE FROM public_request_log WHERE project_id = ?").bind(id),
    env.DB.prepare("DELETE FROM public_request_hourly WHERE project_id = ?").bind(id),
    env.DB.prepare("DELETE FROM project_attack_state WHERE project_id = ?").bind(id),
    env.DB.prepare("DELETE FROM signup_rate_windows WHERE project_id = ?").bind(id),
    env.DB.prepare("DELETE FROM subscribers WHERE project_id = ?").bind(id),
    env.DB.prepare("DELETE FROM categories WHERE project_id = ?").bind(id),
    env.DB.prepare("DELETE FROM layouts WHERE project_id = ?").bind(id),
    env.DB.prepare("DELETE FROM senders WHERE project_id = ?").bind(id),
    env.DB.prepare("DELETE FROM project_hosts WHERE project_id = ?").bind(id),
    env.DB.prepare("DELETE FROM projects WHERE id = ?").bind(id),
  ]);

  const cfg: ProjectConfig = {
    ...structuredClone(DEFAULT_PROJECT_CONFIG),
    ...overrides,
  };
  await createProject(env, { id, name: "Example", status, config: JSON.stringify(cfg) });
  if (host) await addProjectHost(env, host, id, true);

  const db = scope(env, id);
  await db.createSender({
    id: "default",
    label: "Default",
    fromName: "Example",
    fromAddress: "news@example.com",
  });
  await db.createLayout({
    id: "default",
    name: "Default",
    html: "{{content}}<a href=\"{{unsubscribe_url}}\">Unsub</a>{{footer_address}}",
    text: "{{content}}",
  });
  await db.createCategory({
    id: "updates",
    type: "topic",
    label: "Updates",
    description: "Product updates and release notes.",
    senderId: "default",
    layoutId: "default",
    defaultAudience: "all",
  });
}

describe("clients/fixtures server contract conformance (all 79 fixtures)", () => {
  beforeEach(async () => {
    await setupTestDb();
  });

  it("accounts for all 55 shared and 24 optional fixtures", () => {
    expect(ALL_CASES).toHaveLength(55 + 9 + 15);
    const withServer = ALL_CASES.filter((c) => c.server.length > 0);
    expect(withServer.length).toBeGreaterThan(20);
  });

  it("matches real Worker responses for every server-backed fixture case", async () => {
    let ipCounter = 1;
    const nextIp = () => `10.10.0.${(ipCounter++ % 240) + 1}`;

    for (const fc of ALL_CASES) {
      // Skip client-only cases or synthetic network/500/service_unavailable outage simulations
      const testable = fc.server.filter(
        (s) => !s.networkError && (s.status ?? 200) !== 500 && s.body?.error !== "service_unavailable",
      );
      if (testable.length === 0) continue;

      const base = new URL(fc.client.projectUrl.replace(/\/+$/, ""));
      const pathMatch = /^\/p\/([a-z0-9-]{2,32})$/.exec(base.pathname);
      const slug = pathMatch ? pathMatch[1]! : "example";
      const customHost = pathMatch ? null : base.hostname;
      const installId =
        fc.initialStorage?.install_id ??
        fc.client.generatedInstallId ??
        "99999999-9999-4999-8999-999999999999";

      for (const spec of testable) {
        // A network's login page, not a reply of Bydel's.
        if (typeof spec.body === "string") continue;
        const expectedStatus = spec.status ?? 200;
        const expectedError = typeof spec.body?.error === "string" ? spec.body.error : null;
        const ip = nextIp();

        // Prepare exact server state to match this fixture's server response contract
        if (expectedError === "unknown_project") {
          // Ensure project does not exist
          await env.DB.prepare("DELETE FROM projects WHERE id = ?").bind(slug).run();
        } else if (expectedError === "project_paused") {
          await seedFixtureProject(slug, customHost, {}, "paused");
        } else {
          const configOverrides: Partial<ProjectConfig> = {};
          if (expectedError === "signup_closed") configOverrides.public_signup = false;
          if (expectedError === "disposable_email") {
            configOverrides.security = {
              block_disposable_domains: true,
              disposable_allow: [],
              disposable_block: ["disposable.example.com"],
            };
          }
          if (expectedError === "challenge_required") {
            configOverrides.channels = [];
            configOverrides.turnstile = { mode: "always", site_key: null };
          }
          if (spec.body?.next === "done") {
            configOverrides.confirmation = {
              default: "off",
              website: "off",
              hosted_page: "off",
              app: "off",
              api: "off",
              attack_fallback: true,
            };
          }
          if (spec.method === "GET" && spec.path.endsWith("/v1/config") && spec.body?.prompt_policy) {
            const pp = spec.body.prompt_policy as {
              first_ask_after_days?: number;
              reask_after_days?: number;
              max_asks?: number;
            };
            configOverrides.prompt_policy = {
              first_ask_after_days: pp.first_ask_after_days ?? 0,
              reask_after_days: pp.reask_after_days ?? 30,
              max_asks: pp.max_asks ?? 2,
            };
          }
          await seedFixtureProject(slug, customHost, configOverrides, "active");
          if (spec.method === "GET" && spec.path.endsWith("/v1/config") && spec.body?.attack_mode === true) {
            await setManualAttackMode(env, slug, true);
          }
        }

        const fullUrl = `${base.origin}${spec.path}`;

        // --- GET /v1/config (200 or 304) ---
        if (spec.method === "GET" && spec.path.endsWith("/v1/config")) {
          if (expectedStatus === 304) {
            const first = await SELF.fetch(fullUrl, { headers: { "cf-connecting-ip": ip } });
            expect(first.status, fc.id).toBe(200);
            const etag = first.headers.get("etag");
            expect(etag, fc.id).toBeTruthy();

            const second = await SELF.fetch(fullUrl, {
              headers: { "cf-connecting-ip": ip, "if-none-match": etag! },
            });
            expect(second.status, fc.id).toBe(304);
            expect(await second.text(), fc.id).toBe("");
          } else {
            const res = await SELF.fetch(fullUrl, { headers: { "cf-connecting-ip": ip } });
            expect(res.status, fc.id).toBe(expectedStatus);
            expect(res.headers.get("cache-control"), fc.id).toBe("public, max-age=300");
            expect(res.headers.get("x-content-type-options"), fc.id).toBe("nosniff");
            const body = (await res.json()) as Record<string, unknown>;
            expect(body.ok, fc.id).toBe(true);
            expect(body.api_version, fc.id).toBe(1);
            expect(body.prompt_policy, fc.id).toBeDefined();
            expect(body.hosted_subscribe_url, fc.id).toBe(`${base.origin}${pathMatch ? `/p/${slug}` : ""}/subscribe`);
            if (typeof spec.body?.attack_mode === "boolean") {
              expect(body.attack_mode, fc.id).toBe(spec.body.attack_mode);
            }
            if (spec.body?.attack_mode === true) {
              expect((body.turnstile as { mode?: string } | undefined)?.mode, fc.id).toBe("always");
            }
          }
          continue;
        }

        // --- POST /v1/subscribe ---
        if (spec.method === "POST" && spec.path.endsWith("/v1/subscribe")) {
          const headers: Record<string, string> = {
            "content-type": "application/json",
            "cf-connecting-ip": ip,
          };
          if (expectedError === "origin_not_allowed") {
            headers.origin = fc.client.origin ?? "https://untrusted.example.com";
          }

          let payload: Record<string, unknown> = {
            email: "user@example.com",
            install_id: installId,
            platform: fc.client.platform ?? "linux",
          };
          if (expectedError === "invalid_email") payload = { email: "not-an-email" };
          else if (expectedError === "disposable_email") payload = { email: "throwaway@disposable.example.com" };
          else if (expectedError === "invalid_channel") payload = { email: "user@example.com", channel: "nope" };
          else if (expectedError === "invalid_topics") payload = { email: "user@example.com", topics: ["nonexistent"] };
          else if (expectedError === "rate_limited") {
            // Exhaust the 10-request subscribe bucket for this IP/project
            for (let i = 0; i < 10; i++) {
              await SELF.fetch(fullUrl, {
                method: "POST",
                headers,
                body: JSON.stringify({ email: `fill-${i}@example.com` }),
              });
            }
          }

          const res = await SELF.fetch(fullUrl, {
            method: "POST",
            headers,
            body: JSON.stringify(payload),
          });
          expect(res.status, `${fc.id} (${expectedError ?? spec.body?.next})`).toBe(expectedStatus);
          const body = (await res.json()) as Record<string, unknown>;
          if (expectedError) {
            expect(body.ok, fc.id).toBe(false);
            expect(body.error, fc.id).toBe(expectedError);
            if (expectedError === "challenge_required") {
              expect(typeof body.challenge_url, fc.id).toBe("string");
              expect(body.challenge_url, fc.id).toContain("/subscribe?");
            }
            if (expectedError === "rate_limited") {
              expect(Number(res.headers.get("retry-after")), fc.id).toBeGreaterThan(0);
              expect(typeof body.retry_after, fc.id).toBe("number");
            }
          } else {
            expect(body.ok, fc.id).toBe(true);
            expect(body.next, fc.id).toBe(spec.body?.next);
            // Extra fields are only what the spec allows (§2.2).
            expect(Object.keys(body).sort(), fc.id).toEqual(["next", "ok", "signup_token"]);
          }
          continue;
        }

        // --- POST /v1/unsubscribe ---
        if (spec.method === "POST" && spec.path.endsWith("/v1/unsubscribe")) {
          const post = (path: string, payload: Record<string, unknown>): Promise<Response> =>
            SELF.fetch(`${base.origin}${path}`, {
              method: "POST",
              headers: { "content-type": "application/json", "cf-connecting-ip": ip },
              body: JSON.stringify(payload),
            });
          let token = "nonsense";
          if (!expectedError) {
            const signup = await post(spec.path.replace("/unsubscribe", "/subscribe"), {
              email: "user@example.com",
              install_id: installId,
            });
            token = ((await signup.json()) as { signup_token: string }).signup_token;
          } else if (expectedError === "rate_limited") {
            for (let i = 0; i < DEFAULT_RATE_LIMIT_TIERS.unsubscribe.perIpProject; i++) {
              await post(spec.path, { signup_token: token });
            }
          }
          const res = await post(spec.path, { signup_token: token });
          expect(res.status, fc.id).toBe(expectedStatus);
          const body = (await res.json()) as Record<string, unknown>;
          if (expectedError === "rate_limited") {
            expect(Number(res.headers.get("retry-after")), fc.id).toBeGreaterThan(0);
            expect(body.error, fc.id).toBe(expectedError);
          } else {
            expect(body, fc.id).toEqual(spec.body);
          }
          continue;
        }

        // --- POST /v1/events ---
        if (spec.method === "POST" && spec.path.endsWith("/v1/events")) {
          const eventPayload =
            expectedError === "invalid_event"
              ? { install_id: installId, event: "bogus_event" }
              : {
                  install_id: installId,
                  event: "prompt_shown",
                  platform: fc.client.platform ?? "linux",
                  version: fc.client.version ?? "1.0.0",
                };
          const res = await SELF.fetch(fullUrl, {
            method: "POST",
            headers: { "content-type": "application/json", "cf-connecting-ip": ip },
            body: JSON.stringify(eventPayload),
          });
          expect(res.status, fc.id).toBe(expectedStatus);
          const body = (await res.json()) as Record<string, unknown>;
          if (expectedError) {
            expect(body.ok, fc.id).toBe(false);
            expect(body.error, fc.id).toBe(expectedError);
          } else {
            expect(body.ok, fc.id).toBe(true);
          }
          continue;
        }

        // --- POST /v1/status ---
        if (spec.method === "POST" && spec.path.endsWith("/v1/status")) {
          const desiredState = typeof spec.body?.state === "string" ? spec.body.state : "not_asked";
          const desiredChannel = typeof spec.body?.channel === "string" ? spec.body.channel : "stable";
          if (desiredState !== "not_asked") {
            const db = scope(env, slug);
            const subId = crypto.randomUUID();
            const at = "2026-06-01T12:00:00.000Z";
            await db.createSubscriber({
              id: subId,
              email: `${subId}@example.com`,
              name: "Fixture User",
              status: desiredState as "pending" | "subscribed" | "unsubscribed",
              channel: desiredChannel,
              signupBuildChannel: "stable",
              source: "app",
              signupVersion: "1.0.0",
              confirmHash: null,
              confirmExpiresAt: null,
              confirmedAt: desiredState === "subscribed" ? at : null,
              at,
            });
            await db.linkInstall(installId, subId, "linux", "1.0.0", "stable", at);
          }

          const res = await SELF.fetch(fullUrl, {
            method: "POST",
            headers: { "content-type": "application/json", "cf-connecting-ip": ip },
            body: JSON.stringify({ install_id: installId, platform: fc.client.platform ?? "linux" }),
          });
          expect(res.status, fc.id).toBe(expectedStatus);
          const body = (await res.json()) as Record<string, unknown>;
          expect(body.ok, fc.id).toBe(true);
          expect(body.state, fc.id).toBe(desiredState);
          expect(body.channel, fc.id).toBe(desiredState === "not_asked" ? null : desiredChannel);
          expect(body.email, fc.id).toBeUndefined();
          expect(body.prompt_policy, fc.id).toBeDefined();
        }
      }
    }
    // One test drives every server-backed fixture case through the real Worker;
    // allow 30 s so a busy shared machine does not trip the default 5 s timeout.
  }, 30_000);
});
