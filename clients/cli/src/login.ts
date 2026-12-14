import { createHash, randomBytes } from "node:crypto";
import { createServer } from "node:http";
import { execFile } from "node:child_process";
import type { AddressInfo } from "node:net";
import { assertSafeBaseUrl } from "./client.js";
import { saveCredentials, type AdminScope, type StoredCredentials } from "./credentials.js";

function b64url(buf: Buffer): string {
  return buf.toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export function generatePkce(): { verifier: string; challenge: string; state: string } {
  const verifier = b64url(randomBytes(32));
  const challenge = b64url(createHash("sha256").update(verifier).digest());
  const state = b64url(randomBytes(24));
  return { verifier, challenge, state };
}

export function browserLaunchCommand(
  url: string,
  platform: NodeJS.Platform = process.platform,
): { command: string; args: string[] } {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new Error("Refusing to open invalid browser URL.");
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(`Refusing to open non-http(s) browser URL: ${parsed.protocol}`);
  }
  const safeUrl = parsed.toString();
  if (platform === "darwin") return { command: "open", args: [safeUrl] };
  if (platform === "win32") return { command: "rundll32.exe", args: ["url.dll,FileProtocolHandler", safeUrl] };
  return { command: "xdg-open", args: [safeUrl] };
}

export function defaultOpenBrowser(url: string): void {
  const { command, args } = browserLaunchCommand(url);
  try {
    const child = execFile(command, args, { windowsHide: true }, () => {
      // Fallback: URL is always printed to stderr.
    });
    child.unref();
  } catch {
    // Fallback: URL is always printed to stdout/stderr.
  }
}

export interface LoginOptions {
  url: string;
  insecure?: boolean;
  noBrowser?: boolean;
  label?: string;
  scope?: AdminScope;
  project?: string;
  credentialsPath?: string;
  fetch?: typeof fetch;
  openBrowser?: (authUrl: string) => void | Promise<void>;
  write?: (line: string) => void;
  sleep?: (ms: number) => Promise<void>;
  timeoutMs?: number;
}

export async function loginWithBrowser(opts: LoginOptions): Promise<StoredCredentials> {
  const baseUrl = assertSafeBaseUrl(opts.url, opts.insecure ?? false);
  const fetchImpl = opts.fetch ?? globalThis.fetch;
  const write = opts.write ?? ((s) => process.stderr.write(`${s}\n`));
  const openBrowser = opts.openBrowser ?? defaultOpenBrowser;
  const { verifier, challenge, state } = generatePkce();
  const timeoutMs = opts.timeoutMs ?? 5 * 60_000;

  let resolveCode!: (code: string) => void;
  let rejectCode!: (err: Error) => void;
  const codePromise = new Promise<string>((resolve, reject) => {
    resolveCode = resolve;
    rejectCode = reject;
  });

  const server = createServer((req, res) => {
    const reqUrl = new URL(req.url ?? "/", "http://127.0.0.1");
    if (reqUrl.pathname !== "/callback") {
      res.writeHead(404, { "content-type": "text/plain" });
      res.end("Not found");
      return;
    }
    const errParam = reqUrl.searchParams.get("error");
    const gotState = reqUrl.searchParams.get("state") ?? "";
    const code = reqUrl.searchParams.get("code") ?? "";

    if (gotState !== state) {
      // Ignore stray bad-state probes so they cannot abort an in-flight login.
      res.writeHead(400, { "content-type": "text/plain" });
      res.end("State mismatch. You can close this tab.");
      return;
    }
    if (errParam) {
      res.writeHead(200, { "content-type": "text/plain" });
      res.end("Authorization denied. You can close this tab.");
      rejectCode(new Error(`CLI login denied: ${errParam}`));
      return;
    }
    if (!code) {
      res.writeHead(400, { "content-type": "text/plain" });
      res.end("Missing code. You can close this tab.");
      rejectCode(new Error("CLI login failed: missing_code"));
      return;
    }
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end("<!doctype html><title>Bydel CLI</title><p>Authorization received. You can close this tab.</p>");
    resolveCode(code);
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });

  const { port } = server.address() as AddressInfo;
  const redirectUri = `http://127.0.0.1:${port}/callback`;

  const authUrl = new URL(`${baseUrl}/admin/cli-auth`);
  authUrl.searchParams.set("redirect_uri", redirectUri);
  authUrl.searchParams.set("state", state);
  authUrl.searchParams.set("code_challenge", challenge);
  authUrl.searchParams.set("code_challenge_method", "S256");
  if (opts.label) authUrl.searchParams.set("label", opts.label);
  if (opts.scope) authUrl.searchParams.set("scope", opts.scope);
  if (opts.project) authUrl.searchParams.set("project", opts.project);

  const timer = setTimeout(() => {
    rejectCode(new Error("CLI login timed out waiting for browser authorization."));
  }, timeoutMs);

  let code: string;
  try {
    write(`Open this URL to authorize Bydel CLI:\n  ${authUrl.toString()}`);
    await openBrowser(authUrl.toString());
    code = await codePromise;
  } finally {
    clearTimeout(timer);
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }

  const exchangeRes = await fetchImpl(`${baseUrl}/api/admin/cli-auth/exchange`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    redirect: "manual",
    body: JSON.stringify({
      code,
      code_verifier: verifier,
      state,
      redirect_uri: redirectUri,
    }),
  });
  if (exchangeRes.status >= 300 && exchangeRes.status < 400) {
    throw new Error(`Token exchange failed: unexpected_redirect (${exchangeRes.status})`);
  }
  const data = (await exchangeRes.json().catch(() => ({}))) as {
    ok?: boolean;
    error?: string;
    token?: string;
    record?: { label?: string; scope?: AdminScope; project_id?: string | null };
  };
  if (!exchangeRes.ok || !data.ok || !data.token) {
    throw new Error(`Token exchange failed: ${data.error ?? `http_${exchangeRes.status}`}`);
  }

  const creds: StoredCredentials = {
    url: baseUrl,
    token: data.token,
    label: data.record?.label ?? opts.label ?? "bydel CLI",
    scope: data.record?.scope ?? opts.scope ?? "draft",
    project_id: data.record?.project_id ?? null,
  };
  saveCredentials(creds, opts.credentialsPath);
  return creds;
}

export async function loginWithDeviceCode(opts: LoginOptions): Promise<StoredCredentials> {
  const baseUrl = assertSafeBaseUrl(opts.url, opts.insecure ?? false);
  const fetchImpl = opts.fetch ?? globalThis.fetch;
  const write = opts.write ?? ((s) => process.stderr.write(`${s}\n`));
  const sleep = opts.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));

  const startRes = await fetchImpl(`${baseUrl}/api/admin/cli-auth/device/start`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    redirect: "manual",
    body: JSON.stringify({
      label: opts.label ?? "bydel CLI",
      scope: opts.scope ?? "draft",
      project_id: opts.project ?? null,
    }),
  });
  if (startRes.status >= 300 && startRes.status < 400) {
    throw new Error(`Device login start failed: unexpected_redirect (${startRes.status})`);
  }
  const started = (await startRes.json().catch(() => ({}))) as {
    ok?: boolean;
    error?: string;
    device_code?: string;
    user_code?: string;
    verification_uri?: string;
    verification_uri_complete?: string;
    expires_in?: number;
    interval?: number;
  };
  if (!startRes.ok || !started.ok || !started.device_code || !started.user_code) {
    throw new Error(`Device login start failed: ${started.error ?? `http_${startRes.status}`}`);
  }

  write(`Open: ${started.verification_uri_complete ?? started.verification_uri}`);
  write(`Code: ${started.user_code}`);

  let intervalMs = Math.max(1, started.interval ?? 5) * 1000;
  const deadline = Date.now() + (started.expires_in ?? 600) * 1000;

  while (Date.now() < deadline) {
    await sleep(intervalMs);
    const pollRes = await fetchImpl(`${baseUrl}/api/admin/cli-auth/device/poll`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      redirect: "manual",
      body: JSON.stringify({ device_code: started.device_code }),
    });
    if (pollRes.status >= 300 && pollRes.status < 400) {
      throw new Error(`Device login poll failed: unexpected_redirect (${pollRes.status})`);
    }
    const polled = (await pollRes.json().catch(() => ({}))) as {
      ok?: boolean;
      error?: string;
      token?: string;
      retry_after?: number;
      record?: { label?: string; scope?: AdminScope; project_id?: string | null };
    };
    if (pollRes.status === 200 && polled.ok && polled.token) {
      const creds: StoredCredentials = {
        url: baseUrl,
        token: polled.token,
        label: polled.record?.label ?? opts.label ?? "bydel CLI",
        scope: polled.record?.scope ?? opts.scope ?? "draft",
        project_id: polled.record?.project_id ?? null,
      };
      saveCredentials(creds, opts.credentialsPath);
      return creds;
    }
    if (pollRes.status === 202 || polled.error === "authorization_pending") {
      continue;
    }
    if (pollRes.status === 429 || polled.error === "slow_down") {
      intervalMs = Math.max(intervalMs + 2000, (polled.retry_after ?? 5) * 1000);
      continue;
    }
    throw new Error(`Device login failed: ${polled.error ?? `http_${pollRes.status}`}`);
  }

  throw new Error("Device login expired before approval.");
}
