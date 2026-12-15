// Tests the printed plan of `install.sh --dry-run --with-unsent` (design 14.6, paired Cloudflare stack).
//
// Run with `npm run test:install` (plain Node, no Cloudflare account, no wrangler calls). The test
// runs the installer in a throwaway directory so it can prove that a dry run writes nothing.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const repo = dirname(dirname(fileURLToPath(import.meta.url)));

function sandbox() {
  const root = mkdtempSync(join(process.env.TMPDIR || tmpdir(), "bydel-install-stack-"));
  copyFileSync(join(repo, "install.sh"), join(root, "install.sh"));
  copyFileSync(join(repo, "wrangler.example.jsonc"), join(root, "wrangler.example.jsonc"));
  writeFileSync(join(root, "package.json"), '{"name":"bydel-install-test"}\n');
  chmodSync(join(root, "install.sh"), 0o755);
  return root;
}

function run(root, args) {
  return spawnSync("bash", ["install.sh", ...args], {
    cwd: root,
    encoding: "utf8",
    timeout: 60_000,
    env: { ...process.env, ASSUME_YES: "", NODE_ENV: "test" },
  });
}

function output(result) {
  return `${result.stdout ?? ""}${result.stderr ?? ""}`;
}

test("dry-run stack mode prints the whole plan and writes nothing", () => {
  const root = sandbox();
  // A deliberately fake checkout: a dry run must plan it without requiring or touching it.
  const fakeUnsent = join(root, "fake-unsent-checkout");

  const result = run(root, [
    "--dry-run",
    "--yes",
    "--with-unsent",
    fakeUnsent,
    "--worker-name",
    "bydel",
    "--db-name",
    "bydel-db",
    "--domain",
    "mail.example.com",
    "--unsent-domain",
    "unsent.example.com",
  ]);

  assert.equal(result.status, 0, output(result));
  const plan = output(result);

  for (const needle of [
    "would deploy Unsent",
    "--worker-name unsent",
    "--db-name unsent",
    "UNSENT -> unsent",
    "bydel-bydel",
    "https://mail.example.com/api/webhooks/unsent-primary",
    "unsent-primary",
    "binding_name UNSENT",
    "SECRETS_KEY",
    "Unsent is MIT",
    "AGPL-3.0-only",
    "no Unsent code is copied",
  ]) {
    assert.ok(plan.includes(needle), `plan is missing ${JSON.stringify(needle)}:\n${plan}`);
  }

  // The service binding must be in the generated wrangler plan.
  assert.match(plan, /unsent=unsent/);
  // And a dry run must not create deployment files.
  for (const file of ["wrangler.jsonc", ".env", ".dev.vars", ".bydel-data"]) {
    assert.equal(existsSync(join(root, file)), false, `dry run created ${file}`);
  }
});

test("dry-run stack mode plans a git clone without network access", () => {
  const root = sandbox();
  const result = run(root, [
    "--dry-run",
    "--yes",
    "--with-unsent",
    "https://example.com/unsent.git",
    "--unsent-ref",
    "v1.2.1",
  ]);

  assert.equal(result.status, 0, output(result));
  const plan = output(result);
  assert.match(plan, /Would clone Unsent from https:\/\/example\.com\/unsent\.git \(ref: v1\.2\.1\)/);
  assert.match(plan, /\.bydel-data\/stack\/unsent-src/);
  assert.match(plan, /Unsent API key/);
  assert.match(plan, /create|managed/);
});

test("--with-unsent refuses --local-only and a conflicting --unsent-service", () => {
  const root = sandbox();

  const localOnly = run(root, ["--dry-run", "--with-unsent", join(root, "unsent"), "--local-only"]);
  assert.equal(localOnly.status, 1, output(localOnly));
  assert.match(output(localOnly), /--local-only[\s\S]*--with-unsent/);

  const conflict = run(root, [
    "--dry-run",
    "--with-unsent",
    join(root, "unsent"),
    "--unsent-service",
    "some-other-unsent",
  ]);
  assert.equal(conflict.status, 1, output(conflict));
  assert.match(output(conflict), /--unsent-worker-name/);
});

test("--unsent-url must be https", () => {
  const root = sandbox();
  const result = run(root, [
    "--dry-run",
    "--with-unsent",
    join(root, "unsent"),
    "--unsent-url",
    "http://unsent.example.com",
  ]);
  assert.equal(result.status, 1, output(result));
  assert.match(output(result), /Invalid Unsent URL/);
});

test("wrangler.example.jsonc and install.sh set run_worker_first for /admin, /setup and /docs", () => {
  const expected = ["/admin", "/admin/*", "/setup", "/setup/*", "/docs", "/docs/*"];

  // 1. Check wrangler.example.jsonc template (also used by scripts/make-config.mjs)
  const rawTemplate = readFileSync(join(repo, "wrangler.example.jsonc"), "utf8");
  const stripped = rawTemplate.replace(/^\s*\/\/.*$/gm, "");
  const templateCfg = JSON.parse(stripped);
  assert.deepEqual(templateCfg.assets?.run_worker_first, expected);

  // 2. Run install.sh --local-only --yes with stubbed npm/npx in a sandbox and inspect generated wrangler.jsonc
  const root = sandbox();
  const fakeBin = join(root, "fake-bin");
  mkdirSync(fakeBin, { recursive: true });
  for (const cmd of ["npm", "npx", "openssl"]) {
    const p = join(fakeBin, cmd);
    const body =
      cmd === "openssl"
        ? "#!/usr/bin/env bash\necho 0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef\n"
        : "#!/usr/bin/env bash\nexit 0\n";
    writeFileSync(p, body, { mode: 0o755 });
  }
  const result = spawnSync("bash", ["install.sh", "--local-only", "--yes", "--worker-name", "bydel-test"], {
    cwd: root,
    encoding: "utf8",
    timeout: 60_000,
    env: { ...process.env, PATH: `${fakeBin}:${process.env.PATH ?? ""}`, NODE_ENV: "test" },
  });
  assert.equal(result.status, 0, output(result));
  const generated = JSON.parse(readFileSync(join(root, "wrangler.jsonc"), "utf8"));
  assert.deepEqual(generated.assets?.run_worker_first, expected);
});
