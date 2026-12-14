import { beforeEach, describe, expect, it } from "vitest";
import { env } from "cloudflare:test";
import type { Env } from "../src/env";
import { getConnection, getDefaultConnection } from "../src/data";
import { decryptSecrets, decryptString } from "../src/delivery/secrets";
import { setupTestDb } from "./helpers";
import { STACK_CONNECTION_ID, buildStackConnectionSql } from "../scripts/lib/stack-sql.mjs";

// install.sh --with-unsent writes this SQL with `wrangler d1 execute`. These tests run the same
// SQL against the real D1 schema and decrypt it the way the Worker does, so the installer's
// connection cannot drift from the data layer.

const SECRETS_KEY = "test-stack-secrets-key-0123456789abcdef";
const cryptoEnv = { SECRETS_KEY } as unknown as Env;

async function runSql(sql: string) {
  // The installer applies the file with `wrangler d1 execute --file`; do the equivalent here.
  for (const statement of sql.split(";").map((part) => part.trim()).filter(Boolean)) {
    await env.DB.prepare(statement).run();
  }
}

function stackInput(overrides: Record<string, string> = {}) {
  return {
    secretsKey: SECRETS_KEY,
    connectionId: STACK_CONNECTION_ID,
    label: "Unsent (unsent)",
    bindingName: "UNSENT",
    baseUrl: "https://unsent.example.com",
    apiKey: "unk_stacktestkey",
    apiSecret: "uns_stacktestsecret",
    webhookSecret: "whsec_stacktestsecret",
    instanceUrl: "https://bydel.example.com",
    ...overrides,
  };
}

describe("install.sh --with-unsent: generated connection SQL", () => {
  beforeEach(async () => {
    await setupTestDb();
  });

  it("creates an encrypted, default Unsent connection and sets the instance URL", async () => {
    const sql = await buildStackConnectionSql(stackInput());
    await runSql(sql);

    const row = await getConnection(env, STACK_CONNECTION_ID);
    expect(row).not.toBeNull();
    expect(row!.adapter).toBe("unsent");
    expect(row!.is_default).toBe(1);
    expect(row!.status).toBe("unchecked");

    const settings = JSON.parse(row!.settings) as Record<string, unknown>;
    expect(settings).toEqual({
      binding_name: "UNSENT",
      base_url: "https://unsent.example.com",
    });

    const secrets = await decryptSecrets(cryptoEnv, row!.secrets_enc);
    expect(secrets.api_key).toBe("unk_stacktestkey");
    expect(secrets.api_secret).toBe("uns_stacktestsecret");

    expect(await decryptString(cryptoEnv, row!.webhook_secret_enc!)).toBe("whsec_stacktestsecret");

    const instanceDefault = await getDefaultConnection(env);
    expect(instanceDefault?.id).toBe(STACK_CONNECTION_ID);

    const outbox = await env.DB.prepare("SELECT is_default FROM connections WHERE id = 'outbox-default'").first<{
      is_default: number;
    }>();
    expect(outbox?.is_default).toBe(0);

    const instance = await env.DB.prepare("SELECT public_url FROM instance LIMIT 1").first<{
      public_url: string;
    }>();
    expect(instance?.public_url).toBe("https://bydel.example.com");
  });

  it("is idempotent: re-running replaces the credentials instead of adding a connection", async () => {
    await runSql(await buildStackConnectionSql(stackInput()));
    await runSql(
      await buildStackConnectionSql(
        stackInput({
          baseUrl: "https://unsent-new.example.com",
          apiKey: "unk_newkey",
          apiSecret: "uns_newsecret",
          webhookSecret: "whsec_newsecret",
        }),
      ),
    );

    const rows = await env.DB.prepare("SELECT * FROM connections WHERE id = ?").bind(STACK_CONNECTION_ID).all();
    expect(rows.results).toHaveLength(1);

    const row = await getConnection(env, STACK_CONNECTION_ID);
    const secrets = await decryptSecrets(cryptoEnv, row!.secrets_enc);
    expect(secrets.api_key).toBe("unk_newkey");
    expect(await decryptString(cryptoEnv, row!.webhook_secret_enc!)).toBe("whsec_newsecret");
    expect(JSON.parse(row!.settings).base_url).toBe("https://unsent-new.example.com");
    expect(row!.is_default).toBe(1);
  });

  it("refuses values it cannot safely put in the connection row", async () => {
    await expect(buildStackConnectionSql(stackInput({ baseUrl: "http://unsent.example.com" }))).rejects.toThrow(
      /base URL/,
    );
    await expect(buildStackConnectionSql(stackInput({ webhookSecret: "" }))).rejects.toThrow(/webhook secret/);
    await expect(buildStackConnectionSql(stackInput({ bindingName: "DB" }))).rejects.toThrow(/binding name/);
    await expect(buildStackConnectionSql(stackInput({ connectionId: "Unsent Primary" }))).rejects.toThrow(
      /connection id/,
    );
  });
});
