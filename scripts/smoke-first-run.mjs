// Smoke test of a fresh instance (any runtime: Worker, Node, Docker). Used by the Docker image workflow.
//
//   BASE_URL=http://127.0.0.1:8787 SETUP_CODE=xxxx-xxxx-xxxx-xxxx node scripts/smoke-first-run.mjs
//
// Checks /health, that /setup and /admin answer with the admin security headers, that the old default
// password `bydel` does not sign in, and (with SETUP_CODE) that the setup code does and is not echoed.
// Read-only apart from one admin session; it never sets a password.
const base = (process.env.BASE_URL ?? "http://127.0.0.1:8787").replace(/\/+$/, "");
const code = process.env.SETUP_CODE?.trim() ?? "";
let failures = 0;

function check(name, ok, detail = "") {
  console.log(`  ${ok ? "ok  " : "FAIL"} ${name}${!ok && detail ? ` — ${detail}` : ""}`);
  if (!ok) failures += 1;
}

function adminHeaders(name, res) {
  const csp = res.headers.get("content-security-policy") ?? "";
  check(`${name}: Content-Security-Policy frame-ancestors 'none'`, csp.includes("frame-ancestors 'none'"), csp);
  check(`${name}: no unsafe-inline`, !csp.includes("unsafe-inline"), csp);
  check(`${name}: X-Frame-Options DENY`, res.headers.get("x-frame-options") === "DENY");
  check(`${name}: X-Content-Type-Options nosniff`, res.headers.get("x-content-type-options") === "nosniff");
  check(`${name}: Cache-Control no-store`, (res.headers.get("cache-control") ?? "").includes("no-store"));
  check(`${name}: X-Robots-Tag noindex`, (res.headers.get("x-robots-tag") ?? "").includes("noindex"));
}

async function login(password) {
  return fetch(`${base}/api/admin/login`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ password }),
  });
}

console.log(`Smoke test of ${base}`);
const health = await fetch(`${base}/health`);
const healthBody = await health.json().catch(() => ({}));
check("/health answers ok", health.status === 200 && healthBody.ok === true, `${health.status}`);

const setup = await fetch(`${base}/setup`);
check("/setup is reachable on a fresh instance", setup.status === 200, `${setup.status}`);
adminHeaders("/setup", setup);
const setupHtml = await setup.text();
if (code) check("/setup does not contain the setup code", !setupHtml.includes(code));

const admin = await fetch(`${base}/admin`);
check("/admin answers", admin.status === 200, `${admin.status}`);
adminHeaders("/admin", admin);

const old = await login("bydel");
check("the old default password 'bydel' is refused", old.status === 401, `${old.status}`);

if (code) {
  const res = await login(code);
  const text = await res.text();
  let body = {};
  try {
    body = JSON.parse(text);
  } catch {}
  check("the setup code signs in", res.status === 200 && body.ok === true, `${res.status} ${text}`);
  check("sign-in still requires choosing a password", body.must_change_password === true);
  check("the sign-in answer does not echo the code", !text.includes(code));
}

if (failures) {
  console.error(`${failures} check(s) failed.`);
  process.exit(1);
}
console.log("All checks passed.");
