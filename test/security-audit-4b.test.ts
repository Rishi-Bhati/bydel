// Regression tests for security verification round 4 (Worker runtime and shared code):
// R4-M2 (/admin/cli-auth sends recovery codes as recovery_code via the shared auth-code.js helper),
// R4-M3 (the Worker keeps blocking private hosts; BYDEL_ALLOW_PRIVATE_HOSTS is Node-only),
// R4-L1 (isPrivateAddress against the IANA IPv4 and IPv6 special-purpose registries),
// R4-L2 (an unverified turnstile_token does not raise the subscribe:pre tier).
import { SELF, env } from "cloudflare:test";
import { firstRunCode } from "./helpers";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { checkOutboundUrl, isPrivateAddress, setOutboundHostGuard } from "../src/adapters/net";
import { smtpAdapter } from "../src/adapters/smtp";
import { unsentAdapter } from "../src/adapters/unsent";
import { encryptString } from "../src/delivery/secrets";
import { generateTotpCode } from "../src/totp";
import { resetTurnstileTransport, setTurnstileTransport } from "../src/turnstile";
import { createClashContext, jsonPost } from "./clash-helpers";
import { setupTestDb } from "./helpers";
// @ts-expect-error -- plain browser ES module without type declarations
import { describeLoginError, secondFactorPayload } from "../public/admin/auth-code.js";

const PASS = "Round4-Strong-Admin-Password!";

function extractCookie(res: Response): string {
  return (res.headers.get("set-cookie") ?? "").split(";")[0] ?? "";
}

async function readAdminAsset(name: string): Promise<string> {
  const res = await env.ASSETS.fetch(new Request(`https://example.com/admin/${name}`));
  expect(res.status).toBe(200);
  return res.text();
}

async function resetAdmin(): Promise<void> {
  await setupTestDb();
  await env.DB.batch([
    env.DB.prepare("DELETE FROM settings WHERE key LIKE 'admin_%'"),
    env.DB.prepare("DELETE FROM admin_recovery_codes"),
    env.DB.prepare("DELETE FROM admin_sessions"),
    env.DB.prepare("DELETE FROM admin_login_attempts"),
    env.DB.prepare("DELETE FROM rate_limits"),
  ]);
}

/** Sign in with the default password, set a strong one and turn on two-factor. Returns the recovery codes. */
async function enableTotp(ip: string): Promise<string[]> {
  const login = await SELF.fetch("https://example.com/api/admin/login", {
    method: "POST",
    headers: { "content-type": "application/json", "cf-connecting-ip": ip },
    body: JSON.stringify({ password: await firstRunCode() }),
  });
  expect(login.status).toBe(200);
  const changed = await SELF.fetch("https://example.com/api/admin/password", {
    method: "POST",
    headers: { "content-type": "application/json", "x-bydel-admin": "1", "cf-connecting-ip": ip, cookie: extractCookie(login) },
    body: JSON.stringify({ current_password: await firstRunCode(), new_password: PASS }),
  });
  expect(changed.status).toBe(200);
  const cookie = extractCookie(changed);
  const headers = { "content-type": "application/json", "x-bydel-admin": "1", "cf-connecting-ip": ip, cookie };
  const setup = await SELF.fetch("https://example.com/api/admin/security/totp/setup", {
    method: "POST",
    headers,
    body: JSON.stringify({ current_password: PASS }),
  });
  expect(setup.status).toBe(200);
  const { secret } = (await setup.json()) as { secret: string };
  const enabled = await SELF.fetch("https://example.com/api/admin/security/totp/enable", {
    method: "POST",
    headers,
    body: JSON.stringify({ current_password: PASS, code: await generateTotpCode(secret) }),
  });
  expect(enabled.status).toBe(200);
  return ((await enabled.json()) as { recovery_codes: string[] }).recovery_codes;
}

// A minimal DOM for running public/admin/cli-auth.js as the page would.
interface FakeElement {
  id: string;
  value: string;
  hidden: boolean;
  textContent: string;
  attrs: Record<string, string>;
  listeners: Record<string, Array<(ev: unknown) => unknown>>;
  setAttribute(k: string, v: string): void;
  getAttribute(k: string): string | null;
  removeAttribute(k: string): void;
  addEventListener(type: string, fn: (ev: unknown) => unknown): void;
  appendChild(child: unknown): void;
  select(): void;
  focus(): void;
}

function fakeElement(id: string, hidden = false): FakeElement {
  return {
    id,
    value: "",
    hidden,
    textContent: "",
    attrs: {},
    listeners: {},
    setAttribute(k, v) {
      this.attrs[k] = v;
    },
    getAttribute(k) {
      return this.attrs[k] ?? null;
    },
    removeAttribute(k) {
      delete this.attrs[k];
    },
    addEventListener(type, fn) {
      (this.listeners[type] ??= []).push(fn);
    },
    appendChild() {},
    select() {},
    focus() {},
  };
}

describe("R4-M2: one shared second-factor helper for every admin sign-in form", () => {
  beforeEach(resetAdmin);

  it("routes six digits to the authenticator field and anything else to recovery_code", () => {
    expect(secondFactorPayload("")).toEqual({});
    expect(secondFactorPayload("   ")).toEqual({});
    expect(secondFactorPayload(undefined)).toEqual({});
    expect(secondFactorPayload("123456")).toEqual({ totp_code: "123456" });
    expect(secondFactorPayload(" 123 456 ")).toEqual({ totp_code: "123456" });
    expect(secondFactorPayload("123456", { totpField: "code" })).toEqual({ code: "123456" });
    expect(secondFactorPayload("abcd-efgh-jkmn")).toEqual({ recovery_code: "abcd-efgh-jkmn" });
    expect(secondFactorPayload(" ABCD EFGH ")).toEqual({ recovery_code: "ABCD EFGH" });
    expect(secondFactorPayload("1234567")).toEqual({ recovery_code: "1234567" });
    expect(secondFactorPayload("12345")).toEqual({ recovery_code: "12345" });

    expect(describeLoginError({ code: "totp_required", status: 401, firstPrompt: true })).toMatchObject({
      needsCode: true,
      codeInvalid: false,
      passwordInvalid: false,
    });
    expect(describeLoginError({ code: "invalid_credentials", status: 401 })).toMatchObject({
      message: "Wrong password or code. Codes change every 30 seconds.",
      needsCode: true,
      codeInvalid: true,
      passwordInvalid: true,
    });
    expect(describeLoginError({ code: "account_locked", status: 429 })).toMatchObject({
      message: "Too many attempts. Try again in 15 minutes.",
      needsCode: false,
      passwordInvalid: true,
    });
    expect(describeLoginError({ code: "invalid_password", status: 401 }).message).toBe("Wrong password.");
  });

  it("every form imports the helper and none keeps its own routing; the cli-auth code field accepts letters", async () => {
    for (const name of ["admin.js", "screens-signin.js", "cli-auth.js"]) {
      const src = await readAdminAsset(name);
      expect(src, name).toContain('from "./auth-code.js"');
      // No form builds its own { totp_code } / { recovery_code } payload any more.
      expect(src, name).not.toMatch(/(?<![\w])(?:totp_code|recovery_code)\s*:/);
    }
    const page = await SELF.fetch("https://example.com/admin/cli-auth");
    expect(page.status).toBe(200);
    const html = await page.text();
    expect(html).toContain('<script type="module" src="/admin/cli-auth.js">');
    const input = /<input id="cli-totp"[^>]*>/.exec(html)?.[0] ?? "";
    expect(input).not.toContain('inputmode="numeric"');
    expect(input).not.toContain('name="totp_code"');
    expect(html).toContain("recovery codes");
  });

  it("the /admin/cli-auth script signs in with a recovery code and never spends it as a TOTP attempt", async () => {
    const recoveryCodes = await enableTotp("203.0.113.40");

    const ids = [
      "cli-auth-status",
      "cli-auth-subtitle",
      "cli-signin-form",
      "cli-approve-form",
      "cli-user-code-row",
      "cli-user-code",
      "cli-scope",
      "cli-project",
      "cli-expires",
      "cli-deny-btn",
      "cli-password",
      "cli-totp",
      "cli-label",
      "cli-auth-status-text",
      "cli-auth-status-code",
      "cli-auth-status-link",
      "cli-signin-error",
      "cli-signin-btn",
      "cli-approve-btn",
    ];
    const elements = new Map<string, FakeElement>(ids.map((id) => [id, fakeElement(id)]));
    elements.set("cli-totp-row", fakeElement("cli-totp-row", true));
    elements.get("cli-approve-form")!.hidden = true;
    elements.get("cli-signin-form")!.hidden = true;

    const sent: Array<Record<string, unknown>> = [];
    let cookie = "";
    const g = globalThis as Record<string, unknown>;
    const saved = { document: g.document, window: g.window, fetch: globalThis.fetch };
    try {
      g.document = {
        getElementById: (id: string) => elements.get(id) ?? null,
        createElement: () => fakeElement("option"),
      };
      g.window = { location: { search: "", assign: () => {} }, addEventListener: () => {} };
      globalThis.fetch = (async (input: RequestInfo | URL, init: RequestInit = {}) => {
        const url = new URL(String(input), "https://example.com");
        const headers = new Headers(init.headers);
        headers.set("cf-connecting-ip", "203.0.113.41");
        if (cookie) headers.set("cookie", cookie);
        if (url.pathname === "/api/admin/login" && typeof init.body === "string") sent.push(JSON.parse(init.body));
        const res = await SELF.fetch(url.toString(), { ...init, headers });
        const setCookie = extractCookie(res);
        if (setCookie.startsWith("bydel_admin=")) cookie = setCookie;
        return res;
      }) as typeof fetch;

      await import("../public/admin/cli-auth.js");
      // init() reads the session and then shows the sign-in form.
      for (let i = 0; i < 50 && elements.get("cli-signin-form")!.hidden; i++) await new Promise((r) => setTimeout(r, 10));
      expect(elements.get("cli-signin-form")!.hidden).toBe(false);
      const submit = elements.get("cli-signin-form")!.listeners.submit?.[0];
      expect(submit).toBeTypeOf("function");
      // Sign-in failures are shown inside the sign-in form (UI review 3, item 1).
      const status = elements.get("cli-signin-error")!;

      // 1. Password only: the server asks for a code and the page shows the code field.
      elements.get("cli-password")!.value = PASS;
      await submit!({ preventDefault() {} });
      expect(sent.at(-1)).toEqual({ password: PASS });
      expect(elements.get("cli-totp-row")!.hidden).toBe(false);
      expect(status.textContent).toBe("Enter the code from your authenticator app.");

      // 2. A wrong recovery code goes out as recovery_code and is reported like the main sign-in.
      elements.get("cli-totp")!.value = "WRONG-RECOVERY";
      await submit!({ preventDefault() {} });
      expect(sent.at(-1)).toEqual({ password: PASS, recovery_code: "WRONG-RECOVERY" });
      expect(status.textContent).toBe("Wrong password or code. Codes change every 30 seconds.");
      expect(elements.get("cli-totp")!.getAttribute("aria-invalid")).toBe("true");

      // 3. A valid recovery code signs in and opens the approve form.
      elements.get("cli-totp")!.value = ` ${recoveryCodes[0]!} `;
      await submit!({ preventDefault() {} });
      expect(sent.at(-1)).toEqual({ password: PASS, recovery_code: recoveryCodes[0]! });
      expect(sent.every((body) => !("totp_code" in body))).toBe(true);
      expect(cookie).toMatch(/^bydel_admin=/);
      expect(elements.get("cli-signin-form")!.hidden).toBe(true);
      expect(elements.get("cli-approve-form")!.hidden).toBe(false);
    } finally {
      g.document = saved.document;
      g.window = saved.window;
      globalThis.fetch = saved.fetch;
    }

    // Only the deliberately wrong code counted toward lockout; the valid recovery code did not.
    const row = await env.DB.prepare("SELECT COALESCE(MAX(failures), 0) AS n FROM admin_login_attempts").first<{ n: number }>();
    expect(row?.n ?? 0).toBeLessThanOrEqual(1);
  });
});

describe("R4-M3 (Worker runtime): private hosts stay blocked whatever BYDEL_ALLOW_PRIVATE_HOSTS says", () => {
  it("rejects .local, .internal, localhost and private IP literals for Unsent and SMTP", () => {
    setOutboundHostGuard(null);
    const workerEnv = env as unknown as Record<string, string | undefined>;
    const prev = workerEnv.BYDEL_ALLOW_PRIVATE_HOSTS;
    workerEnv.BYDEL_ALLOW_PRIVATE_HOSTS = "unsent.local,smtp.internal,localhost,10.0.0.5,127.0.0.1,::1";
    try {
      for (const host of ["unsent.local", "smtp.internal", "localhost", "10.0.0.5", "127.0.0.1", "::1"]) {
        const unsent = unsentAdapter.validate(
          { base_url: `https://${host.includes(":") ? `[${host}]` : host}:8080` },
          { api_key: "unk_test_1234567890" },
        );
        expect(unsent.some((p) => p.field === "base_url"), `Unsent ${host}`).toBe(true);
        const smtp = smtpAdapter.validate({ host, port: 587, username: "u", tls_mode: "starttls" }, { password: "p" });
        expect(smtp.some((p) => p.field === "host" && p.code === "private_host"), `SMTP ${host}`).toBe(true);
      }
    } finally {
      if (prev === undefined) delete workerEnv.BYDEL_ALLOW_PRIVATE_HOSTS;
      else workerEnv.BYDEL_ALLOW_PRIVATE_HOSTS = prev;
    }
  });
});

describe("R4-L1: isPrivateAddress follows the IANA special-purpose registries", () => {
  // [address, blocked, registry entry]
  const cases: Array<[string, boolean, string]> = [
    // IPv4 special-purpose registry: not globally reachable -> blocked
    ["0.0.0.0", true, "0.0.0.0/8 this network"],
    ["0.10.20.30", true, "0.0.0.0/8"],
    ["10.0.0.1", true, "10.0.0.0/8 private use"],
    ["100.64.0.1", true, "100.64.0.0/10 shared address space"],
    ["100.127.255.254", true, "100.64.0.0/10 upper edge"],
    ["127.0.0.1", true, "127.0.0.0/8 loopback"],
    ["169.254.169.254", true, "169.254.0.0/16 link local (metadata)"],
    ["172.16.0.1", true, "172.16.0.0/12 private use"],
    ["172.31.255.254", true, "172.16.0.0/12 upper edge"],
    ["192.0.0.1", true, "192.0.0.0/24 IETF protocol assignments"],
    ["192.0.0.170", true, "192.0.0.170/32 NAT64 discovery"],
    ["192.0.2.1", true, "192.0.2.0/24 documentation"],
    ["192.88.99.1", true, "192.88.99.0/24 deprecated 6to4 relay anycast"],
    ["192.168.1.1", true, "192.168.0.0/16 private use"],
    ["198.18.0.1", true, "198.18.0.0/15 benchmarking"],
    ["198.19.255.254", true, "198.18.0.0/15 upper edge"],
    ["198.51.100.7", true, "198.51.100.0/24 documentation"],
    ["203.0.113.10", true, "203.0.113.0/24 documentation"],
    ["224.0.0.1", true, "224.0.0.0/4 multicast"],
    ["240.0.0.1", true, "240.0.0.0/4 reserved"],
    ["255.255.255.255", true, "255.255.255.255/32 limited broadcast"],
    ["0177.0.0.1", true, "octal loopback alias"],
    ["2130706433", true, "integer loopback alias"],
    // IPv4: globally reachable -> allowed
    ["1.1.1.1", false, "public"],
    ["8.8.8.8", false, "public"],
    ["100.63.255.255", false, "just below 100.64.0.0/10"],
    ["100.128.0.1", false, "just above 100.64.0.0/10"],
    ["172.15.255.255", false, "just below 172.16.0.0/12"],
    ["172.32.0.1", false, "just above 172.16.0.0/12"],
    ["192.0.1.1", false, "between 192.0.0.0/24 and 192.0.2.0/24"],
    ["192.0.78.24", false, "public 192.0.78.0/24"],
    ["192.31.196.1", false, "192.31.196.0/24 AS112 (globally reachable)"],
    ["192.52.193.1", false, "192.52.193.0/24 AMT (globally reachable)"],
    ["192.88.98.1", false, "next to 192.88.99.0/24"],
    ["192.175.48.1", false, "192.175.48.0/24 direct delegation AS112 (globally reachable)"],
    ["198.51.101.1", false, "next to 198.51.100.0/24"],
    ["203.0.114.1", false, "next to 203.0.113.0/24"],
    // IPv6 special-purpose registry and reserved space -> blocked
    ["::", true, "::/128 unspecified"],
    ["::1", true, "::1/128 loopback"],
    ["0:0:0:0:0:0:0:1", true, "::1/128 expanded"],
    ["::ffff:127.0.0.1", true, "::ffff:0:0/96 IPv4-mapped loopback"],
    ["::ffff:192.0.0.1", true, "IPv4-mapped IETF assignment"],
    ["::ffff:203.0.113.5", true, "IPv4-mapped documentation"],
    ["::7f00:1", true, "::/96 IPv4-compatible (deprecated)"],
    ["::0101:0101", true, "::/96 IPv4-compatible, even with a public tail"],
    ["::ffff:0:10.0.0.1", true, "::ffff:0:0:0/96 SIIT"],
    ["64:ff9b::127.0.0.1", true, "64:ff9b::/96 NAT64 to loopback"],
    ["64:ff9b::169.254.169.254", true, "64:ff9b::/96 NAT64 to metadata"],
    ["64:ff9b::192.88.99.1", true, "64:ff9b::/96 NAT64 to 6to4 relay"],
    ["64:ff9b:1::1", true, "64:ff9b:1::/48 NAT64 local use"],
    ["64:ff9b:1::7f00:1", true, "64:ff9b:1::/48 with loopback tail"],
    ["64:ff9b:1:ffff::0101:0101", true, "64:ff9b:1::/48 even with a public tail"],
    ["100::1", true, "100::/64 discard only"],
    ["100:0:0:1::1", true, "100:0:0:1::/64 dummy prefix"],
    ["2001::1", true, "2001::/32 Teredo"],
    ["2001:0000:4136:e378:8000:63bf:3fff:fdd2", true, "2001::/32 Teredo (RFC 4380 example)"],
    ["2001:1::1", true, "2001::/23 IETF protocol assignments"],
    ["2001:2::1", true, "2001:2::/48 benchmarking"],
    ["2001:10::1", true, "2001:10::/28 ORCHID (deprecated)"],
    ["2001:1ff::1", true, "2001::/23 upper edge"],
    ["2001:db8::1", true, "2001:db8::/32 documentation"],
    ["3fff::1", true, "3fff::/20 documentation"],
    ["3fff:fff::1", true, "3fff::/20 upper edge"],
    ["3ffe::1", true, "3ffe::/16 former 6bone"],
    ["2002::1", true, "2002::/16 6to4 of 0.0.0.0"],
    ["2002:7f00:0001::1", true, "6to4 of 127.0.0.1"],
    ["2002:a9fe:a9fe::1", true, "6to4 of 169.254.169.254"],
    ["2002:0a00:0001::1", true, "6to4 of 10.0.0.1"],
    ["2002:ac10:0001::1", true, "6to4 of 172.16.0.1"],
    ["2002:c0a8:0101::1", true, "6to4 of 192.168.1.1"],
    ["2002:6440:0001::1", true, "6to4 of 100.64.0.1"],
    ["2002:c000:0001::1", true, "6to4 of 192.0.0.1"],
    ["2002:c058:6301::1", true, "6to4 of 192.88.99.1"],
    ["2002:e000:0001::1", true, "6to4 of 224.0.0.1"],
    ["4000::1", true, "outside 2000::/3 (reserved)"],
    ["5f00::1", true, "5f00::/16 SRv6 SIDs"],
    ["fc00::1", true, "fc00::/7 unique local"],
    ["fd00:ec2::254", true, "fc00::/7 (cloud metadata)"],
    ["fe80::1", true, "fe80::/10 link local"],
    ["fe80::1%eth0", true, "link local with zone id"],
    ["fec0::1", true, "fec0::/10 site local (deprecated)"],
    ["ff02::1", true, "ff00::/8 multicast"],
    [":::1", true, "unparseable literal fails closed"],
    // IPv6: global unicast -> allowed
    ["2606:4700:4700::1111", false, "public"],
    ["2001:4860:4860::8888", false, "public"],
    ["2001:200::1", false, "first block after 2001::/23"],
    ["2001:db9::1", false, "next to 2001:db8::/32"],
    ["2002:0101:0101::1", false, "6to4 of public 1.1.1.1"],
    ["2002:0808:0808::1", false, "6to4 of public 8.8.8.8"],
    ["2620:4f:8000::1", false, "2620:4f:8000::/48 direct delegation AS112 (globally reachable)"],
    ["3fff:1000::1", false, "next to 3fff::/20"],
    ["64:ff9b::0101:0101", false, "NAT64 of public 1.1.1.1"],
    ["64:ff9b::8.8.8.8", false, "NAT64 of public 8.8.8.8"],
    ["::ffff:1.1.1.1", false, "IPv4-mapped public 1.1.1.1"],
  ];

  it.each(cases)("%s -> blocked=%s (%s)", (addr, blocked) => {
    expect(isPrivateAddress(addr)).toBe(blocked);
    expect(isPrivateAddress(`[${addr}]`)).toBe(blocked);
  });

  it.each(cases.filter(([addr]) => !addr.includes("%") && addr !== ":::1"))(
    "checkOutboundUrl agrees for %s",
    (addr, blocked) => {
      const host = addr.includes(":") ? `[${addr}]` : addr;
      const err = checkOutboundUrl(`https://${host}/v1/emails`);
      if (blocked) expect(err).toBeTruthy();
      else expect(err).toBeNull();
    },
  );

  it("blocks the IANA special-use names for local networks", () => {
    for (const host of ["localhost", "a.localhost", "printer.local", "svc.internal", "home.arpa", "nas.home.arpa", "NAS.HOME.ARPA."]) {
      expect(isPrivateAddress(host), host).toBe(true);
    }
    for (const host of ["mail.example.com", "localhost.example.com", "internal.example.com", "arpa.example.com"]) {
      expect(isPrivateAddress(host), host).toBe(false);
    }
  });
});

describe("R4-L2: an unverified turnstile_token does not raise the subscribe:pre tier", () => {
  afterEach(() => {
    resetTurnstileTransport();
  });

  const subscribe = (projectId: string, ip: string, body: Record<string, unknown>) =>
    SELF.fetch(`https://example.com/p/${projectId}/v1/subscribe`, jsonPost(body, { "cf-connecting-ip": ip }));

  it("caps invalid bodies at subscribe_per_ip whether or not they carry a dummy token", async () => {
    const ctx = await createClashContext();
    const projectA = ctx.fixture.projectA;

    for (let i = 0; i < 10; i++) {
      expect((await subscribe(projectA, "198.51.100.141", { email: "not-an-email" })).status).toBe(400);
    }
    expect((await subscribe(projectA, "198.51.100.141", { email: "not-an-email" })).status).toBe(429);
    expect(
      (await subscribe(projectA, "198.51.100.141", { email: "not-an-email", turnstile_token: "fake-unverified" })).status,
    ).toBe(429);

    const statuses: number[] = [];
    for (let i = 0; i < 15; i++) {
      const token = i % 2 === 0 ? { turnstile_token: `dummy-${i}` } : { "cf-turnstile-response": `dummy-${i}` };
      statuses.push((await subscribe(projectA, "198.51.100.142", { email: "not-an-email", ...token })).status);
    }
    expect(statuses).toEqual([...Array(10).fill(400), ...Array(5).fill(429)]);

    const row = await env.DB.prepare(
      "SELECT COALESCE(SUM(count), 0) AS total FROM public_request_hourly WHERE project_id = ? AND result = 'invalid_email'",
    )
      .bind(projectA)
      .first<{ total: number }>();
    expect(row?.total).toBe(20);
  });

  it("a token that fails verification is not refunded", async () => {
    const ctx = await createClashContext();
    const projectA = ctx.fixture.projectA;
    await ctx.scopeA.setTurnstileSecretEnc(await encryptString(env, "1x0000000000000000000000000000000AA"));
    setTurnstileTransport(async () => ({ success: false, "error-codes": ["invalid-input-response"] }));
    const statuses: number[] = [];
    for (let i = 0; i < 12; i++) {
      const res = await subscribe(projectA, "198.51.100.144", { email: `bad-token-${i}@example.com`, turnstile_token: "forged" });
      statuses.push(res.status);
    }
    expect(statuses.slice(10)).toEqual([429, 429]);
  });

  it("requests whose token verifies still get subscribe_with_token_per_ip", async () => {
    const ctx = await createClashContext();
    const projectA = ctx.fixture.projectA;
    const projRow = await env.DB.prepare("SELECT config FROM projects WHERE id = ?").bind(projectA).first<{ config: string }>();
    const cfg = JSON.parse(projRow!.config) as Record<string, unknown>;
    cfg.rate_limits = { window_seconds: 600, subscribe_per_ip: 2, subscribe_with_token_per_ip: 5, subscribe_per_project: 50 };
    await env.DB.prepare("UPDATE projects SET config = ? WHERE id = ?").bind(JSON.stringify(cfg), projectA).run();
    await ctx.scopeA.setTurnstileSecretEnc(await encryptString(env, "1x0000000000000000000000000000000AA"));
    setTurnstileTransport(async () => ({ success: true, hostname: "example.com" }));

    for (let i = 0; i < 5; i++) {
      const res = await subscribe(projectA, "198.51.100.143", { email: `verified-${i}@example.com`, turnstile_token: `ok-${i}` });
      expect(res.status, `verified request ${i + 1}`).toBe(200);
    }
    const sixth = await subscribe(projectA, "198.51.100.143", { email: "verified-5@example.com", turnstile_token: "ok-5" });
    expect(sixth.status).toBe(429);
  });
});
