import { describe, expect, it } from "vitest";
import { env } from "cloudflare:test";
import { checkHealth, getSentToday, isSuppressed, readAdminPassword, scope } from "../src/data";

/** Split a SQL migration file into executable statements, handling BEGIN ... END trigger blocks. */
function splitSql(sql: string): string[] {
  const statements: string[] = [];
  let buf = "";
  let inTrigger = false;

  for (const rawLine of sql.split("\n")) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith("--")) continue;
    buf += (buf ? "\n" : "") + rawLine;
    if (/^CREATE\s+TRIGGER\b/i.test(buf.trim())) inTrigger = true;

    if (inTrigger) {
      if (/\bEND;\s*$/i.test(trimmed)) {
        statements.push(buf.trim());
        buf = "";
        inTrigger = false;
      }
    } else if (trimmed.endsWith(";")) {
      statements.push(buf.trim());
      buf = "";
    }
  }
  if (buf.trim()) statements.push(buf.trim());
  return statements;
}

async function execSqlScript(sql: string): Promise<void> {
  for (const stmt of splitSql(sql)) {
    await env.DB.prepare(stmt).run();
  }
}

describe("0002_multi_project migration from single-project 0001_init", () => {
  it("preserves all legacy single-project data inside project 'default' without data loss", async () => {
    // 1. Apply 0001_init.sql cleanly.
    await execSqlScript(env.MIGRATION_0001_SQL);

    // 2. Populate legacy single-project tables.
    await env.DB.prepare(
      `INSERT INTO settings (key, value) VALUES ('admin_password_hash', 'pbkdf2$100000$salt$hash'),
       ('admin_password_set_at', '1700000000')`,
    ).run();
    await env.DB.prepare("UPDATE settings SET value = 'Legacy News' WHERE key = 'from_name'").run();

    await env.DB.prepare(
      `INSERT INTO subscribers (id, email, name, status, channel, signup_build_channel, source, signup_version,
        confirmed_at, created_at, updated_at)
       VALUES
         ('sub-1', 'alice@example.com', 'Alice', 'subscribed', 'stable', 'website', 'website', NULL, '2026-12-01T00:00:00Z', '2026-12-01T00:00:00Z', '2026-12-01T00:00:00Z'),
         ('sub-2', 'bob@example.com', 'Bob', 'bounced', 'beta', 'beta', 'linux', '1.2.0-beta.1', '2026-12-02T00:00:00Z', '2026-12-02T00:00:00Z', '2026-12-03T00:00:00Z')`,
    ).run();

    await env.DB.prepare(
      `INSERT INTO subscriber_platforms (subscriber_id, platform, last_version, last_build_channel, last_seen_at)
       VALUES ('sub-2', 'linux', '1.2.0-beta.1', 'beta', '2026-12-03T00:00:00Z')`,
    ).run();

    await env.DB.prepare(
      `INSERT INTO install_events (install_id, event, platform, version, build_channel, created_at)
       VALUES ('inst-legacy-01', 'prompt_shown', 'linux', '1.2.0', 'stable', '2026-12-02T00:00:00Z')`,
    ).run();

    await env.DB.prepare(
      `INSERT INTO subscriber_installs (install_id, subscriber_id, linked_at)
       VALUES ('inst-legacy-01', 'sub-2', '2026-12-02T00:00:00Z')`,
    ).run();

    await env.DB.prepare(
      `INSERT INTO campaigns (id, subject, preview, body_md, audience, status, total, sent_count, created_at, updated_at)
       VALUES ('camp-1', 'Legacy Issue', 'Preview', 'Body', 'all', 'sent', 1, 1, '2026-12-05T00:00:00Z', '2026-12-05T00:00:00Z')`,
    ).run();

    await env.DB.prepare(
      `INSERT INTO campaign_recipients (campaign_id, subscriber_id, email, status, provider_id, attempts, sent_at)
       VALUES ('camp-1', 'sub-1', 'alice@example.com', 'sent', 'prov-123', 1, '2026-12-05T00:05:00Z')`,
    ).run();

    await env.DB.prepare(
      `INSERT INTO mail_outbox (id, to_address, subject, html, text, purpose, created_at)
       VALUES ('out-1', 'alice@example.com', 'Confirm', '<p>Hi</p>', 'Hi', 'confirm', '2026-12-01T00:00:00Z')`,
    ).run();

    const today = new Date().toISOString().slice(0, 10);
    await env.DB.prepare("INSERT INTO send_days (day, sent) VALUES (?, 17)").bind(today).run();
    await env.DB.prepare(
      "INSERT INTO mail_events (provider_id, event, created_at) VALUES ('prov-123', 'email.delivered', '2026-12-05T00:06:00Z')",
    ).run();

    // 3. Apply 0002_multi_project.sql on top of the populated database.
    await execSqlScript(env.MIGRATION_0002_SQL);

    // 4. Verify instance row, admin auth, and all migrated data.
    const health = await checkHealth(env);
    expect(health.ok).toBe(true);
    expect(health.instance?.schema_version).toBe(2);
    expect(health.instance?.id).toBeTruthy();

    const adminPw = await readAdminPassword(env);
    expect(adminPw.hash).toBe("pbkdf2$100000$salt$hash");
    expect(adminPw.setAt).toBe(1700000000);

    // The scoped data layer reads campaign columns added by later migrations (0018 scheduled_at,
    // 0020 source_url/idempotency_key), so apply those before using scope() here. The 0002 assertion
    // above still checks the migration this test covers.
    for (const prefix of ["0018_", "0020_"]) {
      const m = env.TEST_MIGRATIONS.find((x) => x.name.startsWith(prefix));
      expect(m).toBeDefined();
      for (const stmt of m!.queries) {
        await env.DB.prepare(stmt).run();
      }
    }

    const def = scope(env, "default");
    const alice = await def.subscriberByEmail("alice@example.com");
    expect(alice?.project_id).toBe("default");
    expect(alice?.name).toBe("Alice");
    expect(alice?.consent_method).toBe("double_opt_in");
    expect(alice?.consent_source).toBe("website");

    const bob = await def.subscriberByEmail("bob@example.com");
    expect(bob?.status).toBe("bounced");
    expect(await isSuppressed(env, "bob@example.com")).toBe(true);
    expect(await isSuppressed(env, "alice@example.com")).toBe(false);

    expect(await def.findInstallSubscriber("inst-legacy-01")).toBe("sub-2");

    const camp = await def.getCampaign("camp-1");
    expect(camp?.subject).toBe("Legacy Issue");
    expect(camp?.category_id).toBe("updates");

    const outboxItem = await def.getOutboxItem("out-1");
    expect(outboxItem?.project_id).toBe("default");
    expect(outboxItem?.category_id).toBe("confirm");

    expect(await getSentToday(env, "*")).toBe(17);
    expect(await getSentToday(env, "default")).toBe(17);

    const delivery = await env.DB.prepare("SELECT type, detail FROM delivery_events").first<{
      type: string;
      detail: string;
    }>();
    expect(delivery?.type).toBe("delivered");
    expect(delivery?.detail).toContain("prov-123");

    // 5. Verify fresh 0002 seed uses real newlines, not literal backslash-n.
    const defaultLayout = await env.DB.prepare(
      "SELECT text FROM layouts WHERE project_id = 'default' AND id = 'default'",
    ).first<{ text: string }>();
    expect(defaultLayout?.text).toBe(
      "{{content}}\n\n{{footer_address}}\nManage: {{manage_url}}\nUnsubscribe: {{unsubscribe_url}}",
    );
    expect(defaultLayout?.text).not.toContain("\\n");
  });
});

describe("0017_fix_default_layout_newlines migration", () => {
  const BROKEN_SEED =
    "{{content}}\\n\\n{{footer_address}}\\nManage: {{manage_url}}\\nUnsubscribe: {{unsubscribe_url}}";
  const FIXED_SEED =
    "{{content}}\n\n{{footer_address}}\nManage: {{manage_url}}\nUnsubscribe: {{unsubscribe_url}}";

  it("repairs untouched rows with literal backslash-n while leaving user-edited layouts alone", async () => {
    const hasLayouts = await env.DB.prepare(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'layouts'",
    ).first<{ name: string }>();
    if (!hasLayouts) {
      await execSqlScript(env.MIGRATION_0001_SQL);
      await execSqlScript(env.MIGRATION_0002_SQL);
    }

    // Simulate an existing install that ran the old 0002 seed (literal \n) plus a user-edited layout.
    await env.DB.prepare(
      "UPDATE layouts SET text = ?, updated_at = '2026-12-01T00:00:00.000Z' WHERE project_id = 'default' AND id = 'default'",
    )
      .bind(BROKEN_SEED)
      .run();

    const userCustomText = "{{content}}\\nCustom footer {{footer_address}} {{unsubscribe_url}}";
    await env.DB.prepare(
      `INSERT INTO layouts (project_id, id, name, html, text, updated_at)
       VALUES ('default', 'custom', 'Custom', '{{content}}<p>{{footer_address}}</p><a href="{{unsubscribe_url}}">Unsub</a>', ?, '2026-12-02T00:00:00.000Z')`,
    )
      .bind(userCustomText)
      .run();

    const m0017 = env.TEST_MIGRATIONS.find((m) => m.name.startsWith("0017_"));
    expect(m0017).toBeDefined();
    for (const stmt of m0017!.queries) {
      await env.DB.prepare(stmt).run();
    }

    const repaired = await env.DB.prepare(
      "SELECT text FROM layouts WHERE project_id = 'default' AND id = 'default'",
    ).first<{ text: string }>();
    expect(repaired?.text).toBe(FIXED_SEED);
    expect(repaired?.text).not.toContain("\\n");

    const custom = await env.DB.prepare(
      "SELECT text, updated_at FROM layouts WHERE project_id = 'default' AND id = 'custom'",
    ).first<{ text: string; updated_at: string }>();
    expect(custom?.text).toBe(userCustomText);
    expect(custom?.updated_at).toBe("2026-12-02T00:00:00.000Z");

    const health = await checkHealth(env);
    expect(health.instance?.schema_version).toBe(17);
  });
});
