// Install and first-run scripts (design 14.3): setup code derivation (Node, openssl and the Worker agree),
// the `npm run dev` bootstrap (config, secrets, local D1, setup code), deploy mode without a wrangler.jsonc,
// the Deploy to Cloudflare files, and the installer's dry-run wording. Run with `npm run test:install`.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  copyFileSync,
  cpSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { deriveSetupCode, passwordStateFromRows, readDotenv } from "../scripts/lib/setup-code.mjs";
import { parseJsonc } from "../scripts/lib/wrangler-config.mjs";

const repo = dirname(dirname(fileURLToPath(import.meta.url)));
const TEST_SECRET = "test-session-secret-0123456789abcdef";

function sandbox(prefix) {
  return mkdtempSync(join(process.env.TMPDIR || tmpdir(), prefix));
}

function keepsModes(dir) {
  const probe = join(dir, "mode-probe");
  writeFileSync(probe, "x", { mode: 0o600 });
  chmodSync(probe, 0o600);
  const ok = (statSync(probe).mode & 0o777) === 0o600;
  rmSync(probe, { force: true });
  return ok;
}

test("setup code: fixed vectors shared with the Worker test (test/first-run-claim.test.ts)", () => {
  assert.equal(deriveSetupCode(TEST_SECRET, 0), "974c-8ecc-4f49-0285");
  assert.equal(deriveSetupCode(TEST_SECRET, 1797938988), "e112-e9c9-bdbf-d27b");
  assert.equal(deriveSetupCode("another-session-secret-0123456789", 0), "e8d4-4825-849f-9e97");
  assert.equal(deriveSetupCode(`  ${TEST_SECRET}\n`, 0), "974c-8ecc-4f49-0285", "the secret is trimmed");
  assert.throws(() => deriveSetupCode("short", 0));
  assert.throws(() => deriveSetupCode(undefined, 0));
});

test("setup code: the documented openssl one-liner gives the same code", (t) => {
  const probe = spawnSync("openssl", ["version"], { encoding: "utf8" });
  if (probe.status !== 0) {
    t.skip("openssl is not installed");
    return;
  }
  const res = spawnSync(
    "sh",
    ["-c", `printf 'bydel-setup-code:v1:0' | openssl dgst -sha256 -hmac "$SESSION_SECRET" | awk '{print $NF}'`],
    { encoding: "utf8", env: { ...process.env, SESSION_SECRET: TEST_SECRET } },
  );
  assert.equal(res.status, 0, res.stderr);
  const hex = res.stdout.trim().slice(0, 16);
  assert.equal(hex.match(/.{4}/g).join("-"), deriveSetupCode(TEST_SECRET, 0));
});

test("setup code: password state from settings rows matches src/data/admin-auth.ts", () => {
  assert.deepEqual(passwordStateFromRows([]), { claimed: false, generation: 0 });
  assert.deepEqual(
    passwordStateFromRows([
      { key: "admin_session_generation", value: "1797938988" },
      { key: "admin_password_set_at", value: "1797938988" },
    ]),
    { claimed: false, generation: 1797938988 },
    "after reset-password the hash is gone but the generation stays",
  );
  assert.deepEqual(
    passwordStateFromRows([
      { key: "admin_password_hash", value: "pbkdf2$100000$x$y" },
      { key: "admin_password_set_at", value: "1797938990" },
      { key: "admin_session_generation", value: "1797938988" },
    ]),
    { claimed: true, generation: 1797938990 },
  );
});

test("setup-code script: offline generation and a clear message without SESSION_SECRET", () => {
  const ok = spawnSync("node", [join(repo, "scripts/setup-code.mjs"), "--generation", "0", "--quiet"], {
    encoding: "utf8",
    cwd: sandbox("bydel-setup-code-"),
    env: { ...process.env, SESSION_SECRET: TEST_SECRET },
  });
  assert.equal(ok.status, 0, ok.stderr);
  assert.equal(ok.stdout.trim(), "974c-8ecc-4f49-0285");

  const env = { ...process.env };
  delete env.SESSION_SECRET;
  const missing = spawnSync("node", [join(repo, "scripts/setup-code.mjs"), "--generation", "0"], {
    encoding: "utf8",
    cwd: sandbox("bydel-setup-code-missing-"),
    env,
  });
  assert.equal(missing.status, 1);
  assert.match(missing.stderr, /No SESSION_SECRET/);
  assert.match(missing.stderr, /Workers Logs|Logs/);
});

test("npm run dev bootstrap: creates config, 0600 secrets and the local DB, then prints the setup code", { timeout: 180_000 }, (t) => {
  if (!existsSync(join(repo, "node_modules", ".bin", "wrangler"))) {
    t.skip("wrangler is not installed (run npm install)");
    return;
  }
  const root = sandbox("bydel-dev-setup-");
  for (const f of ["wrangler.example.jsonc", "package.json"]) copyFileSync(join(repo, f), join(root, f));
  cpSync(join(repo, "scripts"), join(root, "scripts"), { recursive: true });
  cpSync(join(repo, "migrations"), join(root, "migrations"), { recursive: true });
  symlinkSync(join(repo, "node_modules"), join(root, "node_modules"));
  const env = { ...process.env, BYDEL_DATA_DIR: join(root, ".bydel-data") };
  delete env.SESSION_SECRET;

  const config = spawnSync("node", ["scripts/make-config.mjs"], { cwd: root, encoding: "utf8", env });
  assert.equal(config.status, 0, config.stderr);
  assert.ok(existsSync(join(root, "wrangler.jsonc")), "wrangler.jsonc was created");

  const first = spawnSync("node", ["scripts/dev-setup.mjs"], { cwd: root, encoding: "utf8", env, timeout: 150_000 });
  const out = `${first.stdout}${first.stderr}`;
  assert.equal(first.status, 0, out);
  const vars = readDotenv(join(root, ".dev.vars"));
  for (const k of ["SESSION_SECRET", "MANAGE_SECRET", "SECRETS_KEY"]) {
    assert.match(vars[k] ?? "", /^[0-9a-f]{64}$/, `${k} generated`);
    assert.ok(!out.includes(vars[k]), `${k} value is never printed`);
  }
  assert.equal(vars.MAIL_MODE, "outbox");
  if (keepsModes(root)) assert.equal(statSync(join(root, ".dev.vars")).mode & 0o777, 0o600);
  assert.match(out, /Local database (migrated|up to date)/);
  assert.ok(out.includes(`Setup code: ${deriveSetupCode(vars.SESSION_SECRET, 0)}`), out);

  // A second run keeps the secrets and only reports the state.
  const second = spawnSync("node", ["scripts/dev-setup.mjs"], { cwd: root, encoding: "utf8", env, timeout: 150_000 });
  assert.equal(second.status, 0, second.stderr);
  assert.deepEqual(readDotenv(join(root, ".dev.vars")), vars);
  assert.match(second.stdout, /up to date/);
  rmSync(root, { recursive: true, force: true });
});

test("dev bootstrap: an existing .dev.vars keeps its values; only missing secrets are added", { timeout: 120_000 }, (t) => {
  if (!existsSync(join(repo, "node_modules", ".bin", "wrangler"))) {
    t.skip("wrangler is not installed (run npm install)");
    return;
  }
  const root = sandbox("bydel-dev-setup-keep-");
  for (const f of ["wrangler.example.jsonc", "package.json"]) copyFileSync(join(repo, f), join(root, f));
  cpSync(join(repo, "scripts"), join(root, "scripts"), { recursive: true });
  cpSync(join(repo, "migrations"), join(root, "migrations"), { recursive: true });
  symlinkSync(join(repo, "node_modules"), join(root, "node_modules"));
  copyFileSync(join(root, "wrangler.example.jsonc"), join(root, "wrangler.jsonc"));
  writeFileSync(join(root, ".dev.vars"), `SESSION_SECRET=${TEST_SECRET}\nSITE_ORIGIN=http://127.0.0.1:9999\n`);
  const env = { ...process.env, BYDEL_DATA_DIR: join(root, ".bydel-data") };
  const res = spawnSync("node", ["scripts/dev-setup.mjs"], { cwd: root, encoding: "utf8", env, timeout: 110_000 });
  assert.equal(res.status, 0, res.stderr);
  const vars = readDotenv(join(root, ".dev.vars"));
  assert.equal(vars.SESSION_SECRET, TEST_SECRET);
  assert.equal(vars.SITE_ORIGIN, "http://127.0.0.1:9999");
  assert.match(vars.MANAGE_SECRET ?? "", /^[0-9a-f]{64}$/);
  assert.match(vars.SECRETS_KEY ?? "", /^[0-9a-f]{64}$/);
  assert.ok(res.stdout.includes("Setup code: 974c-8ecc-4f49-0285"), res.stdout);
  rmSync(root, { recursive: true, force: true });
});

test("deploy mode never creates wrangler.jsonc, so the committed wrangler.toml is used", () => {
  const root = sandbox("bydel-deploy-mode-");
  for (const f of ["wrangler.example.jsonc", "wrangler.toml"]) copyFileSync(join(repo, f), join(root, f));
  cpSync(join(repo, "scripts"), join(root, "scripts"), { recursive: true });
  const res = spawnSync("node", ["scripts/make-config.mjs", "--deploy"], { cwd: root, encoding: "utf8" });
  assert.equal(res.status, 0, res.stderr);
  assert.match(res.stdout, /committed wrangler\.toml/);
  assert.equal(existsSync(join(root, "wrangler.jsonc")), false);

  // Without either file, deploy mode stops with a pointer to the installer.
  rmSync(join(root, "wrangler.toml"));
  const none = spawnSync("node", ["scripts/make-config.mjs", "--deploy"], { cwd: root, encoding: "utf8" });
  assert.equal(none.status, 1);
  assert.match(none.stderr, /install\.sh/);
  rmSync(root, { recursive: true, force: true });
});

test("wrangler.toml (Deploy button) has no ids and matches wrangler.example.jsonc on the shared keys", () => {
  const toml = readFileSync(join(repo, "wrangler.toml"), "utf8");
  const example = parseJsonc(readFileSync(join(repo, "wrangler.example.jsonc"), "utf8"));
  assert.doesNotMatch(toml, /^\s*(account_id|database_id)\s*=/m, "no per-deployment ids");
  const str = (key) => new RegExp(`^${key}\\s*=\\s*"([^"]*)"`, "m").exec(toml)?.[1];
  assert.equal(str("name"), example.name);
  assert.equal(str("main"), example.main);
  assert.equal(str("compatibility_date"), example.compatibility_date);
  // Without it, an Unsent Worker on the same workers.dev subdomain answers 404 (Cloudflare error 1042).
  assert.deepEqual(example.compatibility_flags, ["global_fetch_strictly_public"]);
  const flags = /^compatibility_flags\s*=\s*(\[.*\])/m.exec(toml)?.[1];
  assert.deepEqual(JSON.parse(flags ?? "[]"), example.compatibility_flags);
  const installer = /^\s*compatibility_flags: (\[.*\]),$/m.exec(readFileSync(join(repo, "install.sh"), "utf8"))?.[1];
  assert.deepEqual(JSON.parse(installer ?? "[]"), example.compatibility_flags);
  const rwf = /^run_worker_first\s*=\s*(\[.*\])/m.exec(toml)?.[1];
  assert.deepEqual(JSON.parse(rwf), example.assets.run_worker_first);
  assert.equal(str("directory"), example.assets.directory);
  assert.equal(str("binding"), example.assets.binding);
  assert.match(toml, /\[\[d1_databases\]\]\s*\nbinding = "DB"\s*\ndatabase_name = "bydel"\s*\nmigrations_dir = "migrations"/);
  const crons = /^crons\s*=\s*(\[.*\])/m.exec(toml)?.[1];
  assert.deepEqual(JSON.parse(crons), example.triggers.crons);
  assert.match(toml, /^ENVIRONMENT = "production"$/m);
  assert.doesNotMatch(toml, /^SITE_ORIGIN/m, "the public URL is set in /setup, not guessed");
});

test("Deploy button secrets: .dev.vars.example and package.json describe the same three secrets", () => {
  const example = readDotenv(join(repo, ".dev.vars.example"));
  const pkg = JSON.parse(readFileSync(join(repo, "package.json"), "utf8"));
  for (const k of ["SESSION_SECRET", "MANAGE_SECRET", "SECRETS_KEY"]) {
    assert.ok(k in example, `${k} in .dev.vars.example`);
    assert.equal(example[k].replace(/#.*$/, "").trim(), "", `${k} has no value committed`);
    assert.ok(pkg.cloudflare?.bindings?.[k]?.description, `${k} description in package.json`);
  }
  assert.equal(pkg.scripts.deploy, "node scripts/deploy.mjs");
  assert.match(pkg.scripts.predeploy, /make-config\.mjs --deploy/);
});

test("installer dry run talks about the setup code, never a default password", () => {
  const root = sandbox("bydel-install-wording-");
  copyFileSync(join(repo, "install.sh"), join(root, "install.sh"));
  copyFileSync(join(repo, "wrangler.example.jsonc"), join(root, "wrangler.example.jsonc"));
  writeFileSync(join(root, "package.json"), '{"name":"bydel-install-test"}\n');
  for (const args of [["--dry-run", "--yes"], ["--dry-run", "--yes", "--local-only"]]) {
    const res = spawnSync("bash", ["install.sh", ...args], { cwd: root, encoding: "utf8", timeout: 60_000 });
    const out = `${res.stdout}${res.stderr}`;
    assert.equal(res.status, 0, out);
    assert.match(out, /setup code/i);
    assert.doesNotMatch(out, /default password/i);
  }
  rmSync(root, { recursive: true, force: true });
});
