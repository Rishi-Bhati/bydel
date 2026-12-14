import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

export type AdminScope = "read" | "draft" | "admin";

export interface StoredCredentials {
  url: string;
  token: string;
  label?: string;
  scope?: AdminScope;
  project_id?: string | null;
}

export function defaultCredentialsPath(env: NodeJS.ProcessEnv = process.env): string {
  if (env.BYDEL_CREDENTIALS_PATH && env.BYDEL_CREDENTIALS_PATH.trim()) {
    return env.BYDEL_CREDENTIALS_PATH.trim();
  }
  const xdg = env.XDG_CONFIG_HOME && env.XDG_CONFIG_HOME.trim();
  const base = xdg || join(homedir(), ".config");
  return join(base, "bydel", "credentials.json");
}

export function saveCredentials(
  creds: StoredCredentials,
  filePath = defaultCredentialsPath(),
): void {
  const dir = dirname(filePath);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (process.platform !== "win32") {
    const dirStat = lstatSync(dir);
    if (dirStat.isSymbolicLink()) {
      throw new Error(`Refusing to write credentials into symlinked directory: ${dir}`);
    }
    chmodSync(dir, 0o700);
  }
  const payload = JSON.stringify(
    {
      url: creds.url.replace(/\/+$/, ""),
      token: creds.token,
      label: creds.label ?? "bydel CLI",
      scope: creds.scope ?? "draft",
      project_id: creds.project_id ?? null,
    },
    null,
    2,
  ) + "\n";
  const tmpPath = join(dir, `.credentials.tmp-${process.pid}-${randomBytes(6).toString("hex")}`);
  try {
    writeFileSync(tmpPath, payload, { encoding: "utf8", mode: 0o600, flag: "wx" });
    chmodSync(tmpPath, 0o600);
    renameSync(tmpPath, filePath);
  } catch (err) {
    rmSync(tmpPath, { force: true });
    throw err;
  }
}

export function loadCredentials(filePath = defaultCredentialsPath()): StoredCredentials | null {
  if (!existsSync(filePath)) return null;
  try {
    const raw = readFileSync(filePath, "utf8");
    const parsed = JSON.parse(raw) as Partial<StoredCredentials>;
    if (typeof parsed.url !== "string" || typeof parsed.token !== "string") return null;
    if (!parsed.url.trim() || !parsed.token.trim()) return null;
    return {
      url: parsed.url.trim().replace(/\/+$/, ""),
      token: parsed.token.trim(),
      label: typeof parsed.label === "string" ? parsed.label : undefined,
      scope: parsed.scope === "read" || parsed.scope === "draft" || parsed.scope === "admin" ? parsed.scope : undefined,
      project_id: typeof parsed.project_id === "string" ? parsed.project_id : null,
    };
  } catch {
    return null;
  }
}

export function clearCredentials(filePath = defaultCredentialsPath()): boolean {
  if (!existsSync(filePath)) return false;
  rmSync(filePath, { force: true });
  return true;
}

export interface ResolvedAuth {
  url: string;
  token: string;
  source: "flags" | "env" | "credentials";
  scope?: AdminScope;
  label?: string;
  project_id?: string | null;
}

/**
 * Resolve Bydel URL and Bearer token with precedence:
 * 1. Explicit CLI flags (--url / --token)
 * 2. Environment variables (BYDEL_URL / BYDEL_TOKEN)
 * 3. Saved ~/.config/bydel/credentials.json
 */
export function resolveAuth(opts: {
  url?: string;
  token?: string;
  env?: NodeJS.ProcessEnv;
  credentialsPath?: string;
} = {}): ResolvedAuth {
  const env = opts.env ?? process.env;
  const saved = loadCredentials(opts.credentialsPath ?? defaultCredentialsPath(env));

  const envUrl = env.BYDEL_URL?.trim();
  const envToken = env.BYDEL_TOKEN?.trim();

  const url = (opts.url?.trim() || envUrl || saved?.url || "").replace(/\/+$/, "");
  const token = opts.token?.trim() || envToken || saved?.token || "";

  if (!url) {
    throw new Error("No Bydel URL configured. Run `bydel login <url>` or set BYDEL_URL.");
  }
  if (!token) {
    throw new Error("No Bydel token configured. Run `bydel login <url>` or set BYDEL_TOKEN.");
  }

  const source: ResolvedAuth["source"] =
    opts.url || opts.token ? "flags" : envUrl || envToken ? "env" : "credentials";

  return {
    url,
    token,
    source,
    scope: source === "credentials" ? saved?.scope : undefined,
    label: source === "credentials" ? saved?.label : undefined,
    project_id: source === "credentials" ? saved?.project_id : undefined,
  };
}
