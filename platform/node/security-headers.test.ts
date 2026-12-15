import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  ADMIN_SECURITY_HEADERS,
  DOCS_SECURITY_HEADERS,
  EMAIL_PREVIEW_SECURITY_HEADERS,
} from "../../src/security-headers";
import { createAssetsFetcher } from "./assets";

interface HeaderRule {
  pattern: string;
  set: Record<string, string>;
  unset: string[];
}

function parseHeadersFile(text: string): HeaderRule[] {
  const rules: HeaderRule[] = [];
  let current: HeaderRule | null = null;
  for (const rawLine of text.split("\n")) {
    const line = rawLine.replace(/\r$/, "");
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    if (!/^\s/.test(line)) {
      current = { pattern: trimmed, set: {}, unset: [] };
      rules.push(current);
      continue;
    }
    if (!current) throw new Error(`header line before any rule: ${line}`);
    if (trimmed.startsWith("!")) {
      current.unset.push(trimmed.slice(1).trim().toLowerCase());
      continue;
    }
    const colon = trimmed.indexOf(":");
    if (colon <= 0) throw new Error(`malformed header line: ${line}`);
    current.set[trimmed.slice(0, colon).trim().toLowerCase()] = trimmed.slice(colon + 1).trim();
  }
  return rules;
}

function lowerKeys(headers: Record<string, string>): Record<string, string> {
  return Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v]));
}

describe("public/_headers matches the code header constants (design 14.3, 17.6)", () => {
  const rules = parseHeadersFile(readFileSync(path.resolve("public", "_headers"), "utf8"));

  it("declares exactly the admin, email-preview and docs rules", () => {
    expect(rules.map((r) => r.pattern)).toEqual(["/admin/*", "/admin/preview-frame*", "/docs", "/docs/*"]);
  });

  it("applies exactly the docs security headers to /docs and /docs/* (design 14.8)", () => {
    for (const docs of [rules[2]!, rules[3]!]) {
      expect(docs.unset).toEqual([]);
      expect(docs.set).toEqual(lowerKeys(DOCS_SECURITY_HEADERS));
    }
  });

  it("applies the admin security headers to /admin/*", () => {
    const admin = rules[0]!;
    expect(admin.unset).toEqual([]);
    expect(admin.set).toEqual(lowerKeys(ADMIN_SECURITY_HEADERS));
  });

  it("merges to exactly the email-preview headers for /admin/preview-frame* without duplicates", () => {
    const admin = rules[0]!;
    const preview = rules[1]!;
    // Headers that differ are unset before being replaced, so Cloudflare does not send two
    // values (a browser would enforce the intersection, blocking the preview frame).
    expect(preview.unset.sort()).toEqual(["content-security-policy", "referrer-policy", "x-frame-options"]);
    for (const name of Object.keys(preview.set)) {
      expect(admin.set[name], `${name} should be unset by the preview rule`).not.toBe(preview.set[name]);
    }
    // The preview rule may only override headers, never loosen one the admin rule keeps without replacing.
    const merged: Record<string, string> = { ...admin.set };
    for (const name of preview.unset) delete merged[name];
    Object.assign(merged, preview.set);
    expect(merged).toEqual(lowerKeys(EMAIL_PREVIEW_SECURITY_HEADERS));
  });
});

describe("Node static assets fetcher refuses control files, dotfiles and underscore entries", () => {
  it("does not serve _headers, dotfiles, or files/directories starting with an underscore", async () => {
    const tmpDir = mkdtempSync(path.join(os.tmpdir(), "bydel-node-assets-control-"));
    try {
      const publicDir = path.join(tmpDir, "public");
      mkdirSync(path.join(publicDir, "_private"), { recursive: true });
      writeFileSync(path.join(publicDir, "_headers"), "/admin/*\n  X-Frame-Options: DENY\n", "utf8");
      writeFileSync(path.join(publicDir, "_redirects"), "/old /new\n", "utf8");
      writeFileSync(path.join(publicDir, ".env"), "SECRET=1\n", "utf8");
      writeFileSync(path.join(publicDir, ".well-known"), "hidden\n", "utf8");
      writeFileSync(path.join(publicDir, "_private", "secret.txt"), "secret\n", "utf8");
      writeFileSync(path.join(publicDir, "ok.txt"), "ok\n", "utf8");

      const assets = createAssetsFetcher(publicDir);
      for (const blocked of ["/_headers", "/_redirects", "/.env", "/.well-known", "/_private/secret.txt"]) {
        const res = await assets.fetch(`http://127.0.0.1${blocked}`);
        expect(res.status, blocked).toBe(404);
      }
      const ok = await assets.fetch("http://127.0.0.1/ok.txt");
      expect(ok.status).toBe(200);
      expect(await ok.text()).toBe("ok\n");
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("the real public/ directory has no setup page files and refuses /_headers", async () => {
    const assets = createAssetsFetcher(path.resolve("public"));
    for (const blocked of ["/_headers", "/setup/", "/setup/index.html", "/setup/setup.js"]) {
      const res = await assets.fetch(`http://127.0.0.1${blocked}`);
      expect(res.status, blocked).toBe(404);
    }
    const admin = await assets.fetch("http://127.0.0.1/admin/admin.css");
    expect(admin.status).toBe(200);
  });
});

describe("scripts/make-config.mjs adds assets.run_worker_first to an existing wrangler.jsonc", () => {
  it("inserts the key, keeps comments, and warns loudly; a second run is a no-op", () => {
    const tmpDir = mkdtempSync(path.join(os.tmpdir(), "bydel-make-config-"));
    try {
      const configPath = path.join(tmpDir, "wrangler.jsonc");
      writeFileSync(
        configPath,
        [
          "{",
          "  // Deployment config, comments must survive.",
          '  "name": "bydel",',
          '  "assets": {',
          '    "directory": "./public",',
          '    "binding": "ASSETS", // static assets',
          "  },",
          '  "vars": { "ENVIRONMENT": "development" },',
          "}",
          "",
        ].join("\n"),
        "utf8",
      );

      const script = path.resolve("scripts", "make-config.mjs");
      const first = spawnSync(process.execPath, [script], { cwd: tmpDir, encoding: "utf8" });
      expect(first.status, first.stderr).toBe(0);
      const updated = readFileSync(configPath, "utf8");
      expect(updated).toContain("comments must survive");
      expect(updated).toContain('"binding": "ASSETS"');
      expect(updated).toContain('"run_worker_first": ["/admin","/admin/*","/setup","/setup/*","/docs","/docs/*"]');
      expect(first.stdout).toContain("Updated wrangler.jsonc");
      expect(first.stderr).toContain("IMPORTANT: wrangler.jsonc was missing assets.run_worker_first");

      const second = spawnSync(process.execPath, [script], { cwd: tmpDir, encoding: "utf8" });
      expect(second.status, second.stderr).toBe(0);
      expect(second.stdout).toContain("already has assets.run_worker_first");
      expect(second.stderr).toBe("");
      expect(readFileSync(configPath, "utf8")).toBe(updated);
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
