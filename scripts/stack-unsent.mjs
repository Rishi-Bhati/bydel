#!/usr/bin/env node
// install.sh --with-unsent: exchange credentials between Unsent and Bydel.
//
// Unsent and Bydel stay separate programs with separate licenses (Unsent is MIT, Bydel is
// AGPL-3.0-only). This helper is Bydel's own code: it only calls the public Unsent admin API
// documented in unsent/CONTRACT.md (U4 signed webhooks and U6 managed API keys) and writes the
// encrypted connection to Bydel's D1 database through install.sh. It copies no Unsent code.
//
// Input (environment, never argv, so secrets do not show up in `ps`):
//   UNSENT_URL, UNSENT_ADMIN_USERNAME, UNSENT_ADMIN_PASSWORD,
//   BYDEL_URL, UNSENT_WORKER, SECRETS_KEY,
//   UNSENT_CONNECTION_ID (optional), UNSENT_CONNECTION_LABEL (optional)
//
// Output: a mode-600 SQL file (--sql-out), updated installer state in .env (--env-file), and a
// short summary on stdout. Credentials are never printed.

import { chmodSync, readFileSync, writeFileSync } from "node:fs";
import {
  STACK_BINDING_NAME,
  STACK_CONNECTION_ID,
  buildStackConnectionSql,
} from "./lib/stack-sql.mjs";

function readArg(name) {
  const index = process.argv.indexOf(name);
  if (index === -1) return "";
  return process.argv[index + 1] ?? "";
}

function requiredEnv(name) {
  const value = (process.env[name] ?? "").trim();
  if (!value) throw new Error(`${name} is required.`);
  return value;
}

function trimUrl(value) {
  return String(value).replace(/\/+$/, "");
}

function validateHttpsUrl(name, value) {
  let url;
  try {
    url = new URL(value);
  } catch {
    throw new Error(`${name} must be an https:// URL (got ${JSON.stringify(value)}).`);
  }
  if (url.protocol !== "https:") {
    throw new Error(`${name} must be an https:// URL (got ${JSON.stringify(value)}).`);
  }
  return trimUrl(url.toString());
}

async function request(baseUrl, path, { method = "GET", token, body, allowStatus = [] } = {}) {
  const headers = { accept: "application/json" };
  if (token) headers.authorization = `Bearer ${token}`;
  if (body !== undefined) headers["content-type"] = "application/json";

  let res;
  try {
    res = await fetch(new URL(path, `${baseUrl}/`), {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  } catch (err) {
    throw new Error(`Could not reach ${baseUrl}${path}: ${err instanceof Error ? err.message : String(err)}`);
  }

  const text = await res.text();
  let data = null;
  if (text) {
    try {
      data = JSON.parse(text);
    } catch {
      data = null;
    }
  }

  if (!res.ok && !allowStatus.includes(res.status)) {
    const code = data && typeof data.code === "string" ? ` ${data.code}` : "";
    const message =
      data && typeof data.error === "string" ? data.error : text.slice(0, 200) || res.statusText;
    throw new Error(`${method} ${path} failed (${res.status}${code}): ${message}`);
  }
  return data ?? {};
}

function upsertEnvFile(file, values) {
  let text = "";
  try {
    text = readFileSync(file, "utf8");
  } catch (err) {
    if (err && err.code !== "ENOENT") throw err;
  }
  const managed = new Set(Object.keys(values));
  const kept = text
    .split("\n")
    .filter((line) => {
      const match = /^([A-Za-z0-9_]+)=/.exec(line);
      return !match || !managed.has(match[1]);
    });
  while (kept.length && kept[kept.length - 1] === "") kept.pop();
  const lines = [...kept];
  if (lines.length) lines.push("");
  for (const [key, value] of Object.entries(values)) lines.push(`${key}=${value}`);
  writeFileSync(file, lines.join("\n") + "\n", { mode: 0o600 });
  chmodSync(file, 0o600);
}

async function main() {
  const sqlOut = readArg("--sql-out");
  const envFile = readArg("--env-file");
  if (!sqlOut) throw new Error("--sql-out <path> is required.");
  if (!envFile) throw new Error("--env-file <path> is required.");

  const unsentUrl = validateHttpsUrl("UNSENT_URL", requiredEnv("UNSENT_URL"));
  const bydelUrl = validateHttpsUrl("BYDEL_URL", requiredEnv("BYDEL_URL"));
  const unsentAdminUsername = requiredEnv("UNSENT_ADMIN_USERNAME");
  const unsentAdminPassword = requiredEnv("UNSENT_ADMIN_PASSWORD");
  const unsentWorker = requiredEnv("UNSENT_WORKER");
  const secretsKey = requiredEnv("SECRETS_KEY");
  const connectionId = (process.env.UNSENT_CONNECTION_ID ?? "").trim() || STACK_CONNECTION_ID;
  const connectionLabel = (process.env.UNSENT_CONNECTION_LABEL ?? "").trim() || `Unsent (${unsentWorker})`;
  const apiKeyLabel = `bydel-${process.env.BYDEL_WORKER?.trim() || "instance"}`;
  const webhookUrl = `${bydelUrl}/api/webhooks/${connectionId}`;
  const description = `Bydel (${process.env.BYDEL_WORKER?.trim() || "instance"}) at ${bydelUrl}`;

  // 1. The paired mode needs the Unsent features it wires: signed webhooks (U4) and several API keys (U6).
  const health = await request(unsentUrl, "/api/health");
  const features = health.features ?? {};
  if (features.u4 !== true || features.u6 !== true) {
    throw new Error(
      `Unsent at ${unsentUrl} does not report the U4 (signed webhooks) and U6 (managed API keys) features. ` +
        "Update Unsent to 1.2 or later, or point --with-unsent at a checkout that has them, then re-run.",
    );
  }

  // 2. Dashboard session (admin password from Unsent's own installer). The bearer token stays in memory.
  const login = await request(unsentUrl, "/api/auth/login", {
    method: "POST",
    body: { username: unsentAdminUsername, password: unsentAdminPassword },
  });
  const token = typeof login.token === "string" ? login.token : "";
  if (!token) throw new Error("Unsent's login did not return a session token.");

  // 3. One managed key per Bydel instance. Re-running revokes the old key with the same label.
  const existingKeys = await request(unsentUrl, "/api/api-keys", { token });
  for (const key of Array.isArray(existingKeys.api_keys) ? existingKeys.api_keys : []) {
    if (key && key.label === apiKeyLabel) {
      await request(unsentUrl, `/api/api-keys/${encodeURIComponent(key.id)}`, {
        method: "DELETE",
        token,
        allowStatus: [404],
      });
    }
  }
  const createdKey = await request(unsentUrl, "/api/api-keys", {
    method: "POST",
    token,
    body: { label: apiKeyLabel },
  });
  const apiKey = typeof createdKey.key === "string" ? createdKey.key : "";
  const apiSecret = typeof createdKey.secret === "string" ? createdKey.secret : "";
  const apiKeyId = createdKey.api_key && typeof createdKey.api_key.id === "string" ? createdKey.api_key.id : "";
  if (!apiKey || !apiSecret || !apiKeyId) {
    throw new Error("Unsent did not return a managed API key (key, secret and id are all required).");
  }

  // 4. A signed webhook for this Bydel connection. Re-running rotates the secret and re-points it at
  //    the new key, so no stale key id is left behind.
  const existingWebhooks = await request(unsentUrl, "/api/webhooks", { token });
  const webhooks = Array.isArray(existingWebhooks.webhooks) ? existingWebhooks.webhooks : [];
  const existingWebhook = webhooks.find((webhook) => webhook && webhook.url === webhookUrl) ?? null;
  let webhookId = "";
  let webhookSecret = "";
  if (existingWebhook && typeof existingWebhook.id === "string") {
    webhookId = existingWebhook.id;
    const rotated = await request(
      unsentUrl,
      `/api/webhooks/${encodeURIComponent(webhookId)}/rotate-secret`,
      { method: "POST", token },
    );
    webhookSecret = typeof rotated.secret === "string" ? rotated.secret : "";
    await request(unsentUrl, `/api/webhooks/${encodeURIComponent(webhookId)}`, {
      method: "PATCH",
      token,
      body: { api_key_id: apiKeyId, description, is_active: true },
    });
  } else {
    const createdWebhook = await request(unsentUrl, "/api/webhooks", {
      method: "POST",
      token,
      body: { url: webhookUrl, api_key_id: apiKeyId, description },
    });
    webhookId = createdWebhook.webhook && typeof createdWebhook.webhook.id === "string" ? createdWebhook.webhook.id : "";
    webhookSecret = typeof createdWebhook.secret === "string" ? createdWebhook.secret : "";
  }
  if (!webhookId || !webhookSecret) {
    throw new Error("Unsent did not return a webhook id and signing secret.");
  }

  // 5. Bydel's connection row, encrypted with the instance SECRETS_KEY (the same key the Worker uses).
  const sql = await buildStackConnectionSql({
    secretsKey,
    connectionId,
    label: connectionLabel,
    bindingName: STACK_BINDING_NAME,
    baseUrl: unsentUrl,
    apiKey,
    apiSecret,
    webhookSecret,
    instanceUrl: bydelUrl,
  });
  writeFileSync(sqlOut, sql, { mode: 0o600 });
  chmodSync(sqlOut, 0o600);

  upsertEnvFile(envFile, {
    UNSENT_URL: unsentUrl,
    UNSENT_WORKER: unsentWorker,
    UNSENT_CONNECTION_ID: connectionId,
    UNSENT_API_KEY_ID: apiKeyId,
    UNSENT_API_KEY: apiKey,
    UNSENT_API_SECRET: apiSecret,
    UNSENT_WEBHOOK_ID: webhookId,
    UNSENT_WEBHOOK_SECRET: webhookSecret,
  });

  console.log(`Unsent API key: ${apiKeyId} (label ${apiKeyLabel})`);
  console.log(`Unsent webhook: ${webhookId} -> ${webhookUrl}`);
  console.log(`Bydel connection: ${connectionId} (default)`);
}

main().catch((err) => {
  console.error(`[bydel] Unsent stack wiring failed: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});
