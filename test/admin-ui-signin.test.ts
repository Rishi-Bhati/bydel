import { describe, expect, it } from "vitest";
import { env } from "cloudflare:test";
// Plain ES modules from the admin with no DOM at import time.
// @ts-expect-error -- plain JS module without type declarations
import { capacityBytes, encodeQr, qrPath } from "../public/admin/qr.js";
// @ts-expect-error -- plain JS module without type declarations
import { describeUserAgent } from "../public/admin/ua.js";

type Qr = { version: number; size: number; mask: number; modules: boolean[][] };

async function readAdminAsset(name: string): Promise<string> {
  const res = await env.ASSETS.fetch(new Request(`https://example.com/admin/${name}`));
  expect(res.status).toBe(200);
  return res.text();
}

// --- An independent QR reader for the tests ------------------------------------------
// Written from ISO/IEC 18004 separately from public/admin/qr.js: it reads the format bits, removes the
// mask, walks the data modules, de-interleaves the blocks, checks every Reed-Solomon syndrome is zero
// and decodes the byte-mode segment.

const M_BLOCKS: Record<number, { ec: number; sizes: number[] }> = {
  1: { ec: 10, sizes: [16] },
  2: { ec: 16, sizes: [28] },
  3: { ec: 26, sizes: [44] },
  4: { ec: 18, sizes: [32, 32] },
  5: { ec: 24, sizes: [43, 43] },
  6: { ec: 16, sizes: [27, 27, 27, 27] },
  7: { ec: 18, sizes: [31, 31, 31, 31] },
  8: { ec: 22, sizes: [38, 38, 39, 39] },
  9: { ec: 22, sizes: [36, 36, 36, 37, 37] },
  10: { ec: 26, sizes: [43, 43, 43, 43, 44] },
};
const ALIGNMENT: Record<number, number[]> = {
  1: [], 2: [6, 18], 3: [6, 22], 4: [6, 26], 5: [6, 30], 6: [6, 34], 7: [6, 22, 38], 8: [6, 24, 42], 9: [6, 26, 46], 10: [6, 28, 50],
};

function gfTables() {
  const exp: number[] = [];
  const log: number[] = new Array(256).fill(0);
  let x = 1;
  for (let i = 0; i < 255; i++) {
    exp[i] = x;
    log[x] = i;
    x = x * 2;
    if (x > 255) x ^= 0x11d;
  }
  return { exp, log };
}
const GF = gfTables();
const mul = (a: number, b: number) => (a && b ? GF.exp[(GF.log[a]! + GF.log[b]!) % 255]! : 0);

function readQr(qr: Qr): { text: string; mask: number; ecLevel: number; syndromesOk: boolean } {
  const n = qr.size;
  const m = qr.modules;
  const version = (n - 17) / 4;
  const at = (r: number, c: number) => (m[r]![c] ? 1 : 0);

  // Format bits, first copy, and the copy next to the other two finders.
  const first = [
    at(0, 8), at(1, 8), at(2, 8), at(3, 8), at(4, 8), at(5, 8), at(7, 8), at(8, 8),
    at(8, 7), at(8, 5), at(8, 4), at(8, 3), at(8, 2), at(8, 1), at(8, 0),
  ];
  const second: number[] = [];
  for (let i = 0; i < 8; i++) second.push(at(8, n - 1 - i));
  for (let i = 8; i < 15; i++) second.push(at(n - 15 + i, 8));
  expect(second).toEqual(first);
  const format = first.reduce((acc, bit, i) => acc | (bit << i), 0) ^ 0x5412;
  const ecLevel = format >> 13;
  const mask = (format >> 10) & 7;
  expect(at(n - 8, 8)).toBe(1); // dark module

  const reserved = Array.from({ length: n }, () => new Array<boolean>(n).fill(false));
  const fill = (r0: number, c0: number, h: number, w: number) => {
    for (let r = r0; r < r0 + h; r++) for (let c = c0; c < c0 + w; c++) reserved[r]![c] = true;
  };
  fill(0, 0, 9, 9);
  fill(0, n - 8, 9, 8);
  fill(n - 8, 0, 8, 9);
  fill(6, 0, 1, n);
  fill(0, 6, n, 1);
  const pos = ALIGNMENT[version]!;
  const last = pos[pos.length - 1];
  for (const r of pos) {
    for (const c of pos) {
      const onFinder = (r === 6 && c === 6) || (r === 6 && c === last) || (r === last && c === 6);
      if (!onFinder) fill(r - 2, c - 2, 5, 5);
    }
  }
  if (version >= 7) { fill(0, n - 11, 6, 3); fill(n - 11, 0, 3, 6); }

  const maskAt = [
    (r: number, c: number) => (r + c) % 2 === 0,
    (r: number) => r % 2 === 0,
    (_r: number, c: number) => c % 3 === 0,
    (r: number, c: number) => (r + c) % 3 === 0,
    (r: number, c: number) => (Math.floor(r / 2) + Math.floor(c / 3)) % 2 === 0,
    (r: number, c: number) => ((r * c) % 2) + ((r * c) % 3) === 0,
    (r: number, c: number) => (((r * c) % 2) + ((r * c) % 3)) % 2 === 0,
    (r: number, c: number) => (((r + c) % 2) + ((r * c) % 3)) % 2 === 0,
  ][mask]!;

  const bits: number[] = [];
  let col = n - 1;
  let up = true;
  while (col > 0) {
    if (col === 6) col--;
    for (let k = 0; k < n; k++) {
      const r = up ? n - 1 - k : k;
      for (const c of [col, col - 1]) {
        if (reserved[r]![c]) continue;
        bits.push(at(r, c) ^ (maskAt(r, c) ? 1 : 0));
      }
    }
    up = !up;
    col -= 2;
  }
  const codewords: number[] = [];
  for (let i = 0; i + 8 <= bits.length; i += 8) codewords.push(bits.slice(i, i + 8).reduce((a, b) => a * 2 + b, 0));

  const { ec, sizes } = M_BLOCKS[version]!;
  const blocks = sizes.map(() => [] as number[]);
  let k = 0;
  for (let i = 0; i < Math.max(...sizes); i++) sizes.forEach((s, b) => { if (i < s) blocks[b]!.push(codewords[k++]!); });
  for (let i = 0; i < ec; i++) blocks.forEach((blk) => blk.push(codewords[k++]!));

  let syndromesOk = true;
  for (const blk of blocks) {
    for (let i = 0; i < ec; i++) {
      let s = 0;
      for (const cw of blk) s = mul(s, GF.exp[i]!) ^ cw;
      if (s !== 0) syndromesOk = false;
    }
  }

  const data = blocks.flatMap((blk, b) => blk.slice(0, sizes[b]));
  const dataBits = data.flatMap((byte) => [7, 6, 5, 4, 3, 2, 1, 0].map((s) => (byte >> s) & 1));
  let p = 0;
  const take = (len: number) => { let v = 0; for (let i = 0; i < len; i++) v = v * 2 + dataBits[p++]!; return v; };
  expect(take(4)).toBe(0b0100); // byte mode
  const count = take(version <= 9 ? 8 : 16);
  const bytes = new Uint8Array(count);
  for (let i = 0; i < count; i++) bytes[i] = take(8);
  return { text: new TextDecoder().decode(bytes), mask, ecLevel, syndromesOk };
}

const OTPAUTH = "otpauth://totp/Bydel:admin?secret=JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP&issuer=Bydel&algorithm=SHA1&digits=6&period=30";

// "hello", byte mode, level M, from libqrencode (`qrencode -8 -l M -m 0`), which picks mask 7 as well.
const HELLO_GOLDEN = [
  "111111100110001111111",
  "100000100110001000001",
  "101110100100101011101",
  "101110100011001011101",
  "101110100110101011101",
  "100000101001101000001",
  "111111101010101111111",
  "000000000001100000000",
  "100101101100010100000",
  "001011000010001000011",
  "000110111100110001101",
  "111011001001000001011",
  "011010110010101010000",
  "000000001101000110101",
  "111111100010010101110",
  "100000101011110110000",
  "101110100001001110001",
  "101110101101000101111",
  "101110100110100010101",
  "100000100110011000000",
  "111111101111100101010",
];

const bitString = (qr: Qr) => qr.modules.map((r) => r.map((v) => (v ? "1" : "0")).join("")).join("");

async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

describe("QR encoder (public/admin/qr.js)", () => {
  it("matches libqrencode module for module for a known vector", () => {
    const qr = encodeQr("hello") as Qr;
    expect(qr.version).toBe(1);
    expect(qr.size).toBe(21);
    expect(qr.mask).toBe(7);
    expect(qr.modules.map((r) => r.map((v) => (v ? "1" : "0")).join(""))).toEqual(HELLO_GOLDEN);
  });

  it("encodes a typical otpauth URI as version 7 (45 modules) identical to libqrencode", async () => {
    const qr = encodeQr(OTPAUTH) as Qr;
    expect(OTPAUTH.length).toBe(113);
    expect(qr.version).toBe(7);
    expect(qr.size).toBe(45);
    expect(qr.mask).toBe(6);
    // SHA-256 of the row-major 0/1 string of `qrencode -8 -l M -m 0` for the same text.
    expect(await sha256Hex(bitString(qr))).toBe("efd24d2655e94f979e275430ef3cf873341b57f89214f29c2ac7050423d33558");
  });

  it("produces codes an independent reader decodes, with valid Reed-Solomon blocks, for every mask", () => {
    const samples = ["hello", OTPAUTH, "Bydel ünïcødé ✓", "x".repeat(150), "q".repeat(213), "a"];
    for (const text of samples) {
      for (let mask = 0; mask < 8; mask++) {
        const qr = encodeQr(text, { mask }) as Qr;
        const read = readQr(qr);
        expect(read.text).toBe(text);
        expect(read.mask).toBe(mask);
        expect(read.ecLevel).toBe(0); // level M
        expect(read.syndromesOk).toBe(true);
      }
    }
  });

  it("picks the smallest version that fits and refuses input beyond version 10", () => {
    const caps = [14, 26, 42, 62, 84, 106, 122, 152, 180, 213];
    caps.forEach((cap, i) => expect(capacityBytes(i + 1)).toBe(cap));
    expect((encodeQr("a".repeat(14)) as Qr).version).toBe(1);
    expect((encodeQr("a".repeat(15)) as Qr).version).toBe(2);
    expect((encodeQr("a".repeat(213)) as Qr).version).toBe(10);
    expect(() => encodeQr("a".repeat(214))).toThrow(/qr_too_long/);
  });

  it("renders one SVG path inside the quiet zone", () => {
    const qr = encodeQr("hello") as Qr;
    const d = qrPath(qr, 4) as string;
    expect(d.startsWith("M4 4h7v1h-7z")).toBe(true); // top row of the top-left finder
    expect(d).not.toMatch(/[^-MhvzZ0-9 ]/);
  });
});

describe("Session client labels (public/admin/ua.js)", () => {
  const cases: [string, string][] = [
    ["Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36", "Chrome on Linux"],
    ["Mozilla/5.0 (Macintosh; Intel Mac OS X 14.6; rv:133.0) Gecko/20100101 Firefox/133.0", "Firefox on macOS"],
    ["Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1", "Safari on iPhone"],
    ["Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Safari/605.1.15", "Safari on macOS"],
    ["Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36 Edg/131.0.0.0", "Edge on Windows"],
    ["Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36", "Chrome on Android"],
    ["Mozilla/5.0 (iPad; CPU OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/131.0 Mobile/15E148 Safari/604.1", "Chrome on iPad"],
    ["curl/8.23.0", "curl 8.23"],
    ["curl/7", "curl 7"],
    ["Wget/1.21.4", "Wget 1.21"],
    ["python-requests/2.32.3", "Python script"],
    ["Python-urllib/3.12", "Python script"],
    ["node", "Node.js script"],
    ["bydel-cli/0.1.0 (linux)", "Bydel CLI"],
    ["unknown", "Unknown client"],
    ["", "Unknown client"],
    ["SomethingOdd/1.0", "Unknown client"],
  ];
  it.each(cases)("%s -> %s", (ua, label) => {
    expect(describeUserAgent(ua)).toBe(label);
  });
  it("handles missing values", () => {
    expect(describeUserAgent(null)).toBe("Unknown client");
    expect(describeUserAgent(undefined)).toBe("Unknown client");
  });
});

describe("Instance → Sign-in screen", () => {
  it("is an instance section, routed and listed after API tokens", async () => {
    const core = await readAdminAsset("core.js");
    expect(core).toMatch(/INSTANCE_SECTIONS = \[[^\]]*"tokens", "signin"/);
    const admin = await readAdminAsset("admin.js");
    expect(admin).toContain('import * as signin from "./screens-signin.js"');
    expect(admin).toContain('signin: { label: "Sign-in", ...signin.signinScreen }');
    expect(admin).toMatch(/NAV_INSTANCE = \[[^\]]*"tokens", "signin"/);
  });

  it("uses the S4 endpoints for two-factor, alerts, timeouts and sessions", async () => {
    const src = await readAdminAsset("screens-signin.js");
    for (const needle of [
      '"/security/admin"',
      '"/security/totp/setup"',
      '"/security/totp/enable"',
      '"/security/totp/disable"',
      '"/sessions"',
      '"/sessions/revoke-all"',
      "keep_current: keepCurrent",
      "session_idle_sec",
      "session_absolute_sec",
      "alert_on_signin",
      "describeUserAgent(s.user_agent)",
      "title: s.user_agent",
      "this session",
      "Show ${more} more",
      "Download .txt",
      "Copy all",
      "Log out everywhere else",
    ]) expect(src).toContain(needle);
    expect(src).toContain("const SESSIONS_SHOWN = 10;");
    // The QR encoder and UA parser ship with the admin; no external scripts.
    await readAdminAsset("qr.js");
    await readAdminAsset("ua.js");
    expect(src).not.toMatch(/https?:\/\//);
  });

  it("keeps the session when a password or code check fails with 401 (wrong answer, not expiry)", async () => {
    const core = await readAdminAsset("core.js");
    for (const errCode of ["invalid_password", "invalid_totp", "invalid_recovery_code", "totp_required", "invalid_credentials"]) {
      expect(core).toContain(`"${errCode}"`);
    }
    expect(core).toContain("CREDENTIAL_ERRORS");
    expect(core).toContain('if (res.status === 401 && path !== "/login" && !CREDENTIAL_ERRORS.has(data?.error))');
  });

  it("removes active sessions from the project Security screen and links to Sign-in", async () => {
    const src = await readAdminAsset("screens-security.js");
    expect(src).not.toContain('"/sessions"');
    expect(src).not.toContain("/sessions/revoke-all");
    expect(src).not.toContain("Active sessions");
    expect(src).toContain('ihref("signin")');
    expect(src).toContain("Admin sign-in and sessions are under ");
  });

  it("applies the UI review fixes: kept drafts, locked saves, setup expiry toast, labelled revoke", async () => {
    const src = await readAdminAsset("screens-signin.js");
    // Unsaved Alerts and Timeouts edits survive re-renders and clear on save or when the screen resets.
    expect(src).toContain("const draft = local.alertsDraft || {");
    expect(src).toContain("td?.idle ??");
    expect((src.match(/local\.alertsDraft = null;/g) || []).length).toBeGreaterThanOrEqual(2);
    expect((src.match(/local\.timeoutsDraft = null;/g) || []).length).toBeGreaterThanOrEqual(2);
    // Both save buttons lock while the request is in flight.
    expect((src.match(/saveBtn\.disabled = true; saveBtn\.setAttribute\("aria-busy", "true"\);/g) || []).length).toBe(2);
    expect((src.match(/finally \{ saveBtn\.disabled = false; saveBtn\.removeAttribute\("aria-busy"\); \}/g) || []).length).toBe(2);
    // An expired two-factor setup tells the user why the form went away.
    expect(src).toMatch(/totp_setup_required"\) \{\s*toast\(/);
    // The current session's Revoke has a name, and Show more sits apart from the sign-out buttons with focus kept.
    expect(src).toContain('ariaLabel: `Revoke this session (${describeUserAgent(s.user_agent)})`');
    expect(src).toContain('id: "sess-toggle"');
    expect(src).toContain('if (toggle) content.appendChild(el("div", {}, toggle));');
    expect(src).toContain("queueMicrotask(() => target.focus())");
    const ui = await readAdminAsset("ui.js");
    expect(ui).toContain('"aria-label": ariaLabel || null,');
    const css = await readAdminAsset("admin.css");
    expect(css).toMatch(/\.qr-code \{[^}]*border: 1px solid var\(--line-2\);/);
  });
});
