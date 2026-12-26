import { spawn, type ChildProcess } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Bydel, memoryStorage } from "../src/index.js";

const HERE = dirname(fileURLToPath(import.meta.url));
const CLIENTS_DIR = resolve(HERE, "..", "..");
const FIXTURES_DIR = join(CLIENTS_DIR, "fixtures");
const FAKE_SERVER = join(CLIENTS_DIR, "fake-server", "server.mjs");

interface FixtureStep {
  call: string;
  args?: Record<string, unknown>;
  expect?: unknown;
}

interface FixtureRequest {
  method: string;
  path: string;
  headersSubset?: Record<string, string>;
  bodySubset?: Record<string, unknown>;
  bodyAbsentKeys?: string[];
}

interface FixtureCase {
  id: string;
  description: string;
  client: {
    projectUrl: string;
    platform: string;
    version?: string;
    buildChannel?: "stable" | "beta" | "unknown";
    events?: boolean;
    rng?: number;
    generatedInstallId?: string;
    origin?: string;
  };
  initialStorage: unknown;
  clock: string;
  server: Array<Record<string, unknown>>;
  steps: FixtureStep[];
  expectRequests: FixtureRequest[];
  expectOpenUrls?: string[];
  expectFinalStorage: Record<string, unknown>;
}

interface FixtureSuite {
  suite: string;
  description: string;
  cases: FixtureCase[];
}

function loadSuites(dir: string): FixtureSuite[] {
  return readdirSync(dir)
    .filter((f) => f.endsWith(".json") && f !== "schema.json")
    .sort()
    .map((f) => JSON.parse(readFileSync(join(dir, f), "utf8")) as FixtureSuite);
}

function rewriteMatchingOrigin<T>(value: T, rawOrigin: string, targetOrigin: string): T {
  if (typeof value === "string") {
    if (
      value === rawOrigin ||
      value.startsWith(`${rawOrigin}/`) ||
      value.startsWith(`${rawOrigin}?`) ||
      value.startsWith(`${rawOrigin}#`)
    ) {
      return `${targetOrigin}${value.slice(rawOrigin.length)}` as unknown as T;
    }
    return value;
  }
  if (Array.isArray(value)) {
    return value.map((item) => rewriteMatchingOrigin(item, rawOrigin, targetOrigin)) as unknown as T;
  }
  if (value !== null && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = rewriteMatchingOrigin(v, rawOrigin, targetOrigin);
    }
    return out as T;
  }
  return value;
}

function assertSubset(actual: unknown, expected: unknown, label: string): void {
  if (expected === null || typeof expected !== "object") {
    expect(actual, label).toBe(expected);
    return;
  }
  if (Array.isArray(expected)) {
    expect(Array.isArray(actual), `${label}: expected array`).toBe(true);
    const arr = actual as unknown[];
    expect(arr.length, `${label}: array length`).toBe(expected.length);
    for (let i = 0; i < expected.length; i++) {
      assertSubset(arr[i], expected[i], `${label}[${i}]`);
    }
    return;
  }
  expect(typeof actual === "object" && actual !== null && !Array.isArray(actual), `${label}: expected object`).toBe(
    true,
  );
  const obj = actual as Record<string, unknown>;
  for (const [k, v] of Object.entries(expected as Record<string, unknown>)) {
    assertSubset(obj[k], v, `${label}.${k}`);
  }
}

async function startFakeServerOnPort(port: number): Promise<{ proc: ChildProcess; baseUrl: string }> {
  return new Promise((resolvePromise, rejectPromise) => {
    const proc = spawn(process.execPath, [FAKE_SERVER, "--port", String(port)], {
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    let settled = false;

    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        proc.kill("SIGKILL");
        rejectPromise(new Error(`Fake server timeout on port ${port}: ${stderr}`));
      }
    }, 5000);

    proc.stdout.on("data", (chunk: Buffer) => {
      stdout += chunk.toString("utf8");
      const line = stdout.split("\n").find((l) => l.startsWith("READY "));
      if (line && !settled) {
        settled = true;
        clearTimeout(timer);
        resolvePromise({ proc, baseUrl: line.slice("READY ".length).trim() });
      }
    });

    proc.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
    });

    proc.on("exit", (code) => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        rejectPromise(new Error(`Fake server exited early (${code}) on port ${port}: ${stderr}`));
      }
    });
  });
}

async function startFakeServer(): Promise<{ proc: ChildProcess; baseUrl: string }> {
  let lastErr: unknown;
  for (let port = 8870; port <= 8879; port++) {
    try {
      return await startFakeServerOnPort(port);
    } catch (err) {
      lastErr = err;
    }
  }
  throw lastErr ?? new Error("Could not bind fake server on ports 8870-8879");
}

let serverProc: ChildProcess | null = null;
let serverBaseUrl = "";

beforeAll(async () => {
  const started = await startFakeServer();
  serverProc = started.proc;
  serverBaseUrl = started.baseUrl;
});

afterAll(async () => {
  if (!serverProc) return;
  const proc = serverProc;
  serverProc = null;
  await new Promise<void>((resolveExit) => {
    if (proc.exitCode !== null) {
      resolveExit();
      return;
    }
    proc.once("exit", () => resolveExit());
    proc.kill("SIGTERM");
    setTimeout(() => {
      if (proc.exitCode === null) proc.kill("SIGKILL");
      resolveExit();
    }, 2000);
  });
});

const suites = loadSuites(FIXTURES_DIR);
/** Things a client may leave out (SPEC §3.6). This one has them. */
const optionalSuites = loadSuites(join(FIXTURES_DIR, "optional"));

describe("Bydel conformance fixtures (55 shared cases)", () => {
  it("loads all 55 conformance cases across 7 suites", () => {
    const total = suites.reduce((sum, s) => sum + s.cases.length, 0);
    expect(suites.length).toBe(7);
    expect(total).toBe(55);
    expect(optionalSuites.map((s) => [s.suite, s.cases.length])).toEqual([
      ["unsubscribe", 9],
      ["signup_token", 15],
    ]);
  });

  for (const suite of [...suites, ...optionalSuites]) {
    describe(suite.suite, () => {
      for (const tc of suite.cases) {
        it(tc.id, async () => {
          const parsedUrl = new URL(tc.client.projectUrl);
          const rawOrigin = parsedUrl.origin;
          const rewrittenProjectUrl = `${serverBaseUrl}${parsedUrl.pathname === "/" ? "" : parsedUrl.pathname}`;
          const scriptedResponses = rewriteMatchingOrigin(tc.server, rawOrigin, serverBaseUrl);
          const steps = rewriteMatchingOrigin(tc.steps, rawOrigin, serverBaseUrl);
          const expectOpenUrls =
            tc.expectOpenUrls !== undefined
              ? rewriteMatchingOrigin(tc.expectOpenUrls, rawOrigin, serverBaseUrl)
              : undefined;

          const scriptRes = await fetch(`${serverBaseUrl}/__control/script`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ responses: scriptedResponses }),
          });
          expect(scriptRes.status).toBe(200);

          const initialRaw =
            tc.initialStorage === null
              ? null
              : typeof tc.initialStorage === "string"
                ? tc.initialStorage
                : JSON.stringify(tc.initialStorage);

          const storage = memoryStorage(initialRaw);
          let clockMs = Date.parse(tc.clock);
          const openedUrls: string[] = [];

          const customFetch: typeof globalThis.fetch = async (input, init) => {
            if (tc.client.origin) {
              const headers = new Headers(init?.headers);
              headers.set("Origin", tc.client.origin);
              return globalThis.fetch(input, { ...init, headers });
            }
            return globalThis.fetch(input, init);
          };

          const client = new Bydel({
            projectUrl: rewrittenProjectUrl,
            platform: tc.client.platform,
            version: tc.client.version,
            buildChannel: tc.client.buildChannel,
            storage,
            events: tc.client.events,
            fetch: customFetch,
            now: () => clockMs,
            random: () => tc.client.rng ?? 0.5,
            uuid: tc.client.generatedInstallId ? () => tc.client.generatedInstallId! : undefined,
            openUrl: (url) => {
              openedUrls.push(url);
            },
          });

          for (let i = 0; i < steps.length; i++) {
            const step = steps[i]!;
            let actual: unknown;
            switch (step.call) {
              case "state":
                actual = client.state();
                break;
              case "installId":
                actual = client.installId();
                break;
              case "config":
                actual = client.config();
                break;
              case "shouldAsk":
                actual = client.prompt.shouldAsk(step.args as { goodMoment: boolean });
                break;
              case "shown":
                client.prompt.shown();
                break;
              case "later":
                client.prompt.later();
                break;
              case "never":
                client.prompt.never();
                break;
              case "settingsOpened":
                client.settingsOpened();
                break;
              case "subscribe":
                actual = await client.prompt.subscribe(step.args as { email: string });
                break;
              case "canUnsubscribe":
                actual = client.canUnsubscribe();
                break;
              case "unsubscribe":
                actual = await client.unsubscribe();
                break;
              case "sync":
                actual = await client.sync(step.args as { force?: boolean } | undefined);
                break;
              case "advanceClockMs":
                clockMs += Number(step.args?.ms ?? 0);
                break;
              case "setClock":
                clockMs = Date.parse(String(step.args?.clock));
                break;
              default:
                throw new Error(`Unknown fixture step call: ${step.call}`);
            }
            if ("expect" in step) {
              assertSubset(actual, step.expect, `${tc.id} step#${i} (${step.call})`);
              if (
                step.call === "subscribe" &&
                step.expect &&
                typeof step.expect === "object" &&
                (step.expect as Record<string, unknown>).error === "challenge_required" &&
                !("challengeUrl" in (step.expect as Record<string, unknown>))
              ) {
                expect((actual as Record<string, unknown>).challengeUrl, `${tc.id} step#${i} challengeUrl omitted`).toBeUndefined();
              }
            }
          }

          // Verify recorded HTTP requests
          const reqRes = await fetch(`${serverBaseUrl}/__control/requests`);
          expect(reqRes.status).toBe(200);
          const { requests } = (await reqRes.json()) as {
            requests: Array<{
              method: string;
              path: string;
              headers: Record<string, string>;
              body: Record<string, unknown> | null;
            }>;
          };

          expect(requests.length, `${tc.id}: request count`).toBe(tc.expectRequests.length);
          for (let i = 0; i < tc.expectRequests.length; i++) {
            const expectedReq = tc.expectRequests[i]!;
            const actualReq = requests[i]!;
            expect(actualReq.method, `${tc.id} req#${i} method`).toBe(expectedReq.method);
            expect(actualReq.path, `${tc.id} req#${i} path`).toBe(expectedReq.path);
            if (expectedReq.headersSubset) {
              for (const [k, v] of Object.entries(expectedReq.headersSubset)) {
                expect(actualReq.headers[k.toLowerCase()], `${tc.id} req#${i} header ${k}`).toBe(v);
              }
            }
            if (expectedReq.bodySubset) {
              assertSubset(actualReq.body, expectedReq.bodySubset, `${tc.id} req#${i} body`);
            }
            if (expectedReq.bodyAbsentKeys) {
              for (const key of expectedReq.bodyAbsentKeys) {
                expect(actualReq.body && key in actualReq.body, `${tc.id} req#${i} absent ${key}`).toBe(false);
              }
            }
          }

          // Verify openUrl calls
          if (expectOpenUrls !== undefined) {
            expect(openedUrls).toEqual(expectOpenUrls);
          }

          // Verify final persisted storage
          const rawFinal = await storage.get();
          expect(typeof rawFinal, `${tc.id}: persisted storage must be string`).toBe("string");
          const finalJson = JSON.parse(rawFinal as string) as Record<string, unknown>;
          const queue = (finalJson.queue as Array<Record<string, unknown>>) ?? [];

          for (const [key, expectedVal] of Object.entries(tc.expectFinalStorage)) {
            if (key === "has_config") {
              expect(Boolean(finalJson.config), `${tc.id} has_config`).toBe(expectedVal);
            } else if (key === "queue_length") {
              expect(queue.length, `${tc.id} queue_length`).toBe(expectedVal);
            } else if (key === "queue_kinds") {
              expect(
                queue.map((q) => q.kind),
                `${tc.id} queue_kinds`,
              ).toEqual(expectedVal);
            } else if (key === "queue_head") {
              expect(queue.length, `${tc.id} queue_head requires non-empty queue`).toBeGreaterThan(0);
              const head = queue[0]!;
              const expHead = expectedVal as Record<string, unknown>;
              if ("kind" in expHead) expect(head.kind).toBe(expHead.kind);
              if ("attempts" in expHead) expect(head.attempts).toBe(expHead.attempts);
              if ("next_retry_at" in expHead) expect(head.next_retry_at).toBe(expHead.next_retry_at);
              if ("payloadSubset" in expHead) {
                assertSubset(head.payload, expHead.payloadSubset, `${tc.id} queue_head.payload`);
              }
            } else {
              expect(finalJson[key], `${tc.id} finalStorage.${key}`).toEqual(expectedVal);
            }
          }
        });
      }
    });
  }
});
