import { applyD1Migrations, env } from "cloudflare:test";
import { DEFAULT_PROJECT_CONFIG } from "../src/config";
import { addProjectHost, createProject, scope } from "../src/data";

export async function setupTestDb(): Promise<void> {
  await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);
}

export interface ClashFixture {
  projectA: string;
  projectB: string;
  sharedEmail: string;
  sharedSubscriberId: string;
  sharedInstallId: string;
  sharedCampaignId: string;
  sharedSenderId: string;
  sharedSenderAddress: string;
  sharedCategoryId: string;
}

/**
 * Seeds two independent projects ('alpha' and 'beta-proj') with the exact same
 * subscriber email, subscriber id, install id, campaign id, category id and sender address.
 * Built for H1 scope isolation tests and reused by the H13 clash suite.
 */
export async function seedClashProjects(): Promise<ClashFixture> {
  await setupTestDb();

  const fixture: ClashFixture = {
    projectA: "alpha",
    projectB: "beta-proj",
    sharedEmail: "shared@example.com",
    sharedSubscriberId: "11111111-1111-4111-8111-111111111111",
    sharedInstallId: "inst-shared-12345678",
    sharedCampaignId: "22222222-2222-4222-8222-222222222222",
    sharedSenderId: "news",
    sharedSenderAddress: "news@example.com",
    sharedCategoryId: "updates",
  };

  for (const id of [fixture.projectA, fixture.projectB]) {
    await env.DB.batch([
      env.DB.prepare("DELETE FROM campaign_recipients WHERE project_id = ?").bind(id),
      env.DB.prepare("DELETE FROM campaigns WHERE project_id = ?").bind(id),
      env.DB.prepare("DELETE FROM reconfirm_recipients WHERE project_id = ?").bind(id),
      env.DB.prepare("DELETE FROM reconfirm_campaigns WHERE project_id = ?").bind(id),
      env.DB.prepare("DELETE FROM sequence_pacing WHERE project_id = ?").bind(id),
      env.DB.prepare("DELETE FROM sequence_step_stats WHERE project_id = ?").bind(id),
      env.DB.prepare("DELETE FROM sequence_enrollments WHERE project_id = ?").bind(id),
      env.DB.prepare("DELETE FROM sequence_steps WHERE project_id = ?").bind(id),
      env.DB.prepare("DELETE FROM sequences WHERE project_id = ?").bind(id),
      env.DB.prepare("DELETE FROM subscriber_topics WHERE project_id = ?").bind(id),
      env.DB.prepare("DELETE FROM subscriber_platforms WHERE project_id = ?").bind(id),
      env.DB.prepare("DELETE FROM subscriber_installs WHERE project_id = ?").bind(id),
      env.DB.prepare("DELETE FROM install_signups WHERE project_id = ?").bind(id),
      env.DB.prepare("DELETE FROM install_events WHERE project_id = ?").bind(id),
      env.DB.prepare("DELETE FROM mail_outbox WHERE project_id = ?").bind(id),
      env.DB.prepare("DELETE FROM message_latency WHERE project_id = ?").bind(id),
      env.DB.prepare("DELETE FROM delivery_events WHERE project_id = ?").bind(id),
      env.DB.prepare("DELETE FROM project_api_keys WHERE project_id = ?").bind(id),
      env.DB.prepare("DELETE FROM blocked_origins WHERE project_id = ?").bind(id),
      env.DB.prepare("DELETE FROM public_request_log WHERE project_id = ?").bind(id),
      env.DB.prepare("DELETE FROM public_request_hourly WHERE project_id = ?").bind(id),
      env.DB.prepare("DELETE FROM project_attack_state WHERE project_id = ?").bind(id),
      env.DB.prepare("DELETE FROM signup_rate_windows WHERE project_id = ?").bind(id),
      env.DB.prepare("DELETE FROM project_turnstile WHERE project_id = ?").bind(id),
      env.DB.prepare("DELETE FROM turnstile_used_tokens WHERE project_id = ?").bind(id),
      env.DB.prepare("DELETE FROM page_texts WHERE project_id = ?").bind(id),
      env.DB.prepare("DELETE FROM subscribers WHERE project_id = ?").bind(id),
      env.DB.prepare("DELETE FROM templates WHERE project_id = ?").bind(id),
      env.DB.prepare("DELETE FROM categories WHERE project_id = ?").bind(id),
      env.DB.prepare("DELETE FROM layouts WHERE project_id = ?").bind(id),
      env.DB.prepare("DELETE FROM senders WHERE project_id = ?").bind(id),
      env.DB.prepare("DELETE FROM project_hosts WHERE project_id = ?").bind(id),
      env.DB.prepare("DELETE FROM projects WHERE id = ?").bind(id),
    ]);
  }

  for (const [id, name, host] of [
    [fixture.projectA, "Alpha", "alpha.example.com"],
    [fixture.projectB, "Beta Project", "beta.example.com"],
  ] as const) {
    const config = {
      ...structuredClone(DEFAULT_PROJECT_CONFIG),
      brand: {
        ...DEFAULT_PROJECT_CONFIG.brand,
        wordmark: name,
        site_url: `https://${host}`,
      },
      defaults: {
        sender_id: fixture.sharedSenderId,
        layout_id: "default",
        connection_id: null,
      },
    };

    await createProject(env, { id, name, status: "active", config: JSON.stringify(config) });
    await addProjectHost(env, host, id, true);

    const db = scope(env, id);
    await db.createSender({
      id: fixture.sharedSenderId,
      label: `${name} News`,
      fromName: name,
      fromAddress: fixture.sharedSenderAddress,
      replyTo: "reply@example.com",
    });
    await db.createLayout({
      id: "default",
      name: "Default",
      html: "{{content}}<p>{{footer_address}}</p><a href=\"{{unsubscribe_url}}\">Unsubscribe</a>",
      text: "{{content}}\n{{footer_address}}\n{{unsubscribe_url}}",
    });
    await db.createCategory({
      id: fixture.sharedCategoryId,
      type: "topic",
      label: "Updates",
      senderId: fixture.sharedSenderId,
      layoutId: "default",
      defaultAudience: "all",
    });

    const at = "2026-12-10T10:00:00.000Z";
    await db.createSubscriber({
      id: fixture.sharedSubscriberId,
      email: fixture.sharedEmail,
      name: `${name} Reader`,
      status: "subscribed",
      channel: id === fixture.projectA ? "stable" : "beta",
      signupBuildChannel: "website",
      source: "website",
      signupVersion: null,
      confirmHash: null,
      confirmExpiresAt: null,
      confirmedAt: at,
      consentAt: at,
      at,
    });
    await db.touchPlatform(fixture.sharedSubscriberId, "linux", "1.0.0", "stable", at);
    await db.linkInstall(fixture.sharedInstallId, fixture.sharedSubscriberId, "linux", "1.0.0", "stable", at);
    await db.createCampaign({
      id: fixture.sharedCampaignId,
      categoryId: fixture.sharedCategoryId,
      subject: `${name} Issue 1`,
      preview: `Preview for ${name}`,
      bodyMd: `Hello from ${name}`,
      audience: "all",
      platform: null,
      at,
    });
  }

  return fixture;
}

/**
 * The current first-run setup code of the test instance (design 14.3, 17.6): what a new instance's first
 * sign-in needs instead of a well-known default password. Read the generation fresh each time, because a
 * test that resets the password keeps the generation of the earlier claim.
 */
export async function firstRunCode(): Promise<string> {
  const { adminPasswordState } = await import("../src/auth");
  const { deriveSetupCode } = await import("../src/setup-code");
  const state = await adminPasswordState(env);
  return deriveSetupCode(env.SESSION_SECRET, state.generation);
}
