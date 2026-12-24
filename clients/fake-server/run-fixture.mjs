#!/usr/bin/env node
// Reference fixture runner & smoke tester for the fake Bydel server.
//
// Shows how any client library's test harness (TypeScript, Rust, Kotlin, ...) drives
// `clients/fake-server/server.mjs` over HTTP using the `/__control/*` endpoints:
//   1. Start `node clients/fake-server/server.mjs --port 0` and read `READY http://127.0.0.1:<port>`.
//   2. For each fixture case:
//      a. POST /__control/script with `{ responses: fixtureCase.server }`.
//      b. Rewrite `fixtureCase.client.projectUrl` origin to the fake server's URL, keeping any `/p/<slug>` path.
//      c. Execute `fixtureCase.steps` against the library under test.
//      d. GET /__control/requests and assert against `fixtureCase.expectRequests`.
//      e. Assert final persisted storage against `fixtureCase.expectFinalStorage`.
//
// Running this script directly validates all fixture files against basic schema invariants
// and executes a live smoke test of the fake server across a representative set of fixtures.
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { createFakeServer } from "./server.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const FIXTURES_DIR = join(HERE, "..", "fixtures");

const REQUIRED_CASE_KEYS = [
  "id",
  "description",
  "client",
  "initialStorage",
  "clock",
  "server",
  "steps",
  "expectRequests",
  "expectFinalStorage",
];

/** The suites every client must pass, then the ones in `optional/` (SPEC §3.6). */
function loadAllFixtures() {
  const inDir = (dir) => readdirSync(join(FIXTURES_DIR, dir)).filter((f) => f.endsWith(".json")).sort();
  const files = [
    ...inDir(".").filter((f) => f !== "schema.json"),
    ...inDir("optional").map((f) => join("optional", f)),
  ];
  const seenIds = new Set();
  const cases = [];

  for (const file of files) {
    const suite = JSON.parse(readFileSync(join(FIXTURES_DIR, file), "utf8"));
    assert.equal(typeof suite.suite, "string", `${file}: missing suite`);
    assert.ok(Array.isArray(suite.cases) && suite.cases.length > 0, `${file}: empty cases`);
    for (const c of suite.cases) {
      for (const k of REQUIRED_CASE_KEYS) {
        assert.ok(k in c, `${file} (${c.id}): missing required key ${k}`);
      }
      assert.ok(!seenIds.has(c.id), `duplicate case id: ${c.id}`);
      seenIds.add(c.id);
      assert.ok(Number.isFinite(Date.parse(c.clock)), `${c.id}: invalid clock ISO`);
      assert.ok(Array.isArray(c.steps) && c.steps.length > 0, `${c.id}: empty steps`);
      cases.push({ file, suite: suite.suite, ...c });
    }
  }
  return { files, cases };
}

async function smokeCase(baseUrl, testCase) {
  // 1. Load the fixture's scripted responses into the fake server.
  const scriptRes = await fetch(`${baseUrl}/__control/script`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ responses: testCase.server }),
  });
  assert.equal(scriptRes.status, 200, `${testCase.id}: /__control/script failed`);

  // 2. Replay each expected request against the fake server and verify the scripted reply.
  for (let i = 0; i < testCase.expectRequests.length; i++) {
    const reqSpec = testCase.expectRequests[i];
    const scripted = testCase.server[i];
    const headers = { ...(reqSpec.headersSubset ?? {}) };
    if (reqSpec.method === "POST") headers["content-type"] = "application/json";

    if (scripted?.networkError) {
      let failed = false;
      try {
        await fetch(`${baseUrl}${reqSpec.path}`, {
          method: reqSpec.method,
          headers,
          body: reqSpec.method === "POST" ? JSON.stringify(reqSpec.bodySubset ?? {}) : undefined,
        });
      } catch {
        failed = true;
      }
      assert.ok(failed, `${testCase.id}: expected networkError on request #${i}`);
      continue;
    }

    const res = await fetch(`${baseUrl}${reqSpec.path}`, {
      method: reqSpec.method,
      headers,
      body: reqSpec.method === "POST" ? JSON.stringify(reqSpec.bodySubset ?? {}) : undefined,
    });
    assert.equal(res.status, scripted.status ?? 200, `${testCase.id}: status mismatch on request #${i}`);
    if (scripted.body !== undefined && res.status !== 204 && res.status !== 304) {
      const json = await res.json();
      assert.deepEqual(json, scripted.body, `${testCase.id}: body mismatch on request #${i}`);
    }
  }

  // 3. Read back recorded requests from /__control/requests.
  const recRes = await fetch(`${baseUrl}/__control/requests`);
  assert.equal(recRes.status, 200);
  const { requests } = await recRes.json();
  assert.equal(requests.length, testCase.expectRequests.length, `${testCase.id}: recorded request count mismatch`);
}

async function smokeDefaultMode(baseUrl) {
  await fetch(`${baseUrl}/__control/reset`, { method: "POST" });

  const cfgRes = await fetch(`${baseUrl}/v1/config`);
  assert.equal(cfgRes.status, 200);
  const cfg = await cfgRes.json();
  assert.equal(cfg.ok, true);
  assert.equal(cfg.api_version, 1);

  const subRes = await fetch(`${baseUrl}/p/example/v1/subscribe`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      email: "smoke@example.com",
      install_id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      channel: "beta",
    }),
  });
  assert.equal(subRes.status, 200);
  const { signup_token: signupToken, ...subscribed } = await subRes.json();
  assert.deepEqual(subscribed, { ok: true, next: "check_email" });

  const statusRes = await fetch(`${baseUrl}/p/example/v1/status`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ install_id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa" }),
  });
  assert.equal(statusRes.status, 200);
  const st = await statusRes.json();
  assert.equal(st.state, "pending");
  assert.equal(st.channel, "beta");

  const evRes = await fetch(`${baseUrl}/v1/events`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      install_id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      event: "prompt_shown",
    }),
  });
  assert.equal(evRes.status, 200);
  assert.deepEqual(await evRes.json(), { ok: true });

  const unsubscribe = (token) =>
    fetch(`${baseUrl}/p/example/v1/unsubscribe`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ signup_token: token }),
    });
  assert.equal((await unsubscribe("nonsense")).status, 400);
  assert.deepEqual(await (await unsubscribe(signupToken)).json(), { ok: true });
  assert.deepEqual(await (await unsubscribe(signupToken)).json(), { ok: true });
}

async function main() {
  const { files, cases } = loadAllFixtures();
  assert.ok(cases.length >= 40, `Expected at least 40 fixture cases, found ${cases.length}`);

  const server = createFakeServer();
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    await smokeDefaultMode(baseUrl);
    const smokeIds = [
      "sm-02-shown-increments-ask-count",
      "ss-01-subscribe-double-opt-in-check-email",
      "ss-03-path-form-project-url",
      "ss-08-config-etag-304-not-modified",
      "ec-01-challenge-required-opens-url-and-syncs-later",
      "ec-09-rate-limited-with-retry-after",
      "oq-01-offline-subscribe-queues-and-flushes-to-done",
      "un-01-unsubscribe-after-subscribing",
    ];
    for (const id of smokeIds) {
      const testCase = cases.find((c) => c.id === id);
      assert.ok(testCase, `Missing smoke fixture: ${id}`);
      await smokeCase(baseUrl, testCase);
    }
    console.log(
      `Fixture validation & fake-server smoke passed: ${cases.length} cases across ${files.length} files (${smokeIds.length} live scripted + default mode verified).`,
    );
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
