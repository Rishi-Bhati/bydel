// Seeds a local Bydel D1 database with realistic dummy data on the multi-project schema.
// Usage: npm run seed:local (respects BYDEL_DATA_DIR, defaults to .bydel-data).
import { execFileSync } from "node:child_process";
import { rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

const dataDir = process.env.BYDEL_DATA_DIR || ".bydel-data";
const persistDir = path.join(dataDir, "wrangler");
const sqlFile = path.join(process.env.TMPDIR || os.tmpdir(), `bydel-seed-${Date.now()}.sql`);

const DAY_MS = 86_400_000;
const nowMs = Date.now();
const isoDaysAgo = (daysAgo, hour = 12) =>
  new Date(nowMs - daysAgo * DAY_MS + hour * 3_600_000).toISOString();

const esc = (v) => (v === null || v === undefined ? "NULL" : `'${String(v).replace(/'/g, "''")}'`);

const firstNames = [
  "Alex", "Sam", "Jordan", "Taylor", "Morgan", "Casey", "Riley", "Avery", "Quinn", "Jamie",
  "Robin", "Drew", "Skyler", "Rowan", "Sage", "Emery", "Hayden", "Parker", "Reese", "Finley",
];
const lastNames = [
  "Patel", "Chen", "Kim", "Silva", "Novak", "Meyer", "Sato", "Alvarez", "Okafor", "Lindholm",
  "Kowalski", "Bauer", "Haddad", "Moreau", "Rossi", "Jensen", "Varga", "Tanaka", "Costa", "Nolan",
];
const platforms = ["linux", "windows", "android", "website"];

function makeProjectConfig(wordmark, siteUrl, accent) {
  return JSON.stringify({
    brand: {
      wordmark,
      accent,
      logo_url: null,
      site_url: siteUrl,
      privacy_url: `${siteUrl}/privacy`,
      footer_address: `${wordmark} Ltd, 100 Example St, Example City`,
    },
    defaults: { sender_id: "default", layout_id: "default", connection_id: null },
    channels: [
      { id: "stable", label: "Stable releases", includes: [], default: true },
      { id: "beta", label: "Beta and stable", includes: ["stable"], beta: true },
    ],
    platforms: ["linux", "windows", "android"],
    cors_origins: [siteUrl],
    public_signup: true,
    confirmation: {
      default: "inherit",
      website: "inherit",
      hosted_page: "inherit",
      app: "inherit",
      api: "inherit",
      attack_fallback: true,
    },
    daily_share: 90,
    unsubscribe_mailto: "unsubscribe@example.com",
    prompt_policy: { reask_after_days: 30, max_asks: 2 },
  });
}

const lines = [];

// Additional example projects alongside 'default'.
const extraProjects = [
  { id: "northwind", name: "Northwind Notes", host: "northwind.example.com", accent: "#2a7b6f" },
  { id: "lumen", name: "Lumen Press", host: "lumen.example.com", accent: "#b45309" },
];

for (const p of extraProjects) {
  const created = isoDaysAgo(45);
  lines.push(
    `INSERT OR IGNORE INTO projects (id, name, status, config, created_at, updated_at) VALUES (${esc(p.id)}, ${esc(p.name)}, 'active', ${esc(makeProjectConfig(p.name, `https://${p.host}`, p.accent))}, ${esc(created)}, ${esc(created)});`,
  );
  lines.push(
    `INSERT OR IGNORE INTO project_hosts (host, project_id, is_primary) VALUES (${esc(p.host)}, ${esc(p.id)}, 1);`,
  );
  lines.push(
    `INSERT OR IGNORE INTO senders (project_id, id, label, from_name, from_address, reply_to, check_status) VALUES (${esc(p.id)}, 'default', 'Default', ${esc(p.name)}, ${esc(`news@${p.host}`)}, ${esc(`hello@${p.host}`)}, 'ok');`,
  );
  lines.push(
    `INSERT OR IGNORE INTO layouts (project_id, id, name, html, text, updated_at) VALUES (${esc(p.id)}, 'default', 'Default', '{{content}}<p>{{footer_address}}</p><a href="{{unsubscribe_url}}">Unsubscribe</a>', '{{content}}\n\n{{footer_address}}\n{{unsubscribe_url}}', ${esc(created)});`,
  );
  lines.push(
    `INSERT OR IGNORE INTO categories (project_id, id, type, label, description, enabled, default_audience, priority, builtin) VALUES
      (${esc(p.id)}, 'confirm', 'system', 'Confirmation', 'Double opt-in confirmation', 1, NULL, 'immediate', 1),
      (${esc(p.id)}, 'already_subscribed', 'system', 'Already subscribed', 'Already subscribed notice', 1, NULL, 'immediate', 1),
      (${esc(p.id)}, 'test', 'system', 'Test', 'Admin test sends', 1, NULL, 'immediate', 1),
      (${esc(p.id)}, 'updates', 'topic', 'Updates', 'Regular product updates', 1, 'all', 'normal', 0),
      (${esc(p.id)}, 'important', 'important', 'Important', 'Critical notices', 1, 'all', 'normal', 0);`,
  );
}

// Seed 105 realistic dummy subscribers in 'default' and 15 in each extra project.
function seedSubscribers(projectId, count, prefix) {
  const subIds = [];
  for (let i = 1; i <= count; i++) {
    const id = `${prefix}-sub-${String(i).padStart(4, "0")}-4000-8000-000000000000`.slice(0, 36);
    const fn = firstNames[i % firstNames.length];
    const ln = lastNames[(i * 3) % lastNames.length];
    const name = `${fn} ${ln}`;
    const email = `${fn.toLowerCase()}.${ln.toLowerCase()}.${prefix}${i}@example.com`;
    const daysAgo = (i * 7) % 30;
    const createdAt = isoDaysAgo(daysAgo, (i * 5) % 24);
    const status =
      i % 25 === 0
        ? "bounced"
        : i % 37 === 0
          ? "complained"
          : i % 11 === 0
            ? "unsubscribed"
            : i % 9 === 0
              ? "pending"
              : "subscribed";
    const channel = i % 4 === 0 ? "beta" : "stable";
    const source = platforms[i % platforms.length];
    const signupBuild = source === "website" ? "website" : i % 5 === 0 ? "beta" : "stable";
    const version = source === "website" ? null : signupBuild === "beta" ? "1.4.0-beta.2" : "1.3.2";
    const confirmedAt = status === "pending" ? null : createdAt;
    const unsubscribedAt = status === "unsubscribed" ? isoDaysAgo(Math.max(0, daysAgo - 1)) : null;

    lines.push(
      `INSERT OR IGNORE INTO subscribers (project_id, id, email, name, status, channel, signup_build_channel, source, signup_version, confirmed_at, unsubscribed_at, consent_method, consent_source, consent_at, last_seen_at, created_at, updated_at) VALUES (${esc(projectId)}, ${esc(id)}, ${esc(email)}, ${esc(name)}, ${esc(status)}, ${esc(channel)}, ${esc(signupBuild)}, ${esc(source)}, ${esc(version)}, ${esc(confirmedAt)}, ${esc(unsubscribedAt)}, 'double_opt_in', ${esc(source === "website" ? "website" : "app")}, ${esc(confirmedAt)}, ${esc(createdAt)}, ${esc(createdAt)}, ${esc(createdAt)});`,
    );

    if (source !== "website") {
      const currentBuild = i % 6 === 0 ? "beta" : "stable";
      const currentVer = currentBuild === "beta" ? "1.4.0-beta.3" : "1.3.4";
      lines.push(
        `INSERT OR IGNORE INTO subscriber_platforms (project_id, subscriber_id, platform, last_version, last_build_channel, last_seen_at) VALUES (${esc(projectId)}, ${esc(id)}, ${esc(source)}, ${esc(currentVer)}, ${esc(currentBuild)}, ${esc(createdAt)});`,
      );
      const installId = `inst-${prefix}-${String(i).padStart(6, "0")}`;
      lines.push(
        `INSERT OR IGNORE INTO subscriber_installs (project_id, install_id, subscriber_id, linked_at) VALUES (${esc(projectId)}, ${esc(installId)}, ${esc(id)}, ${esc(createdAt)});`,
      );
      lines.push(
        `INSERT OR IGNORE INTO install_events (project_id, install_id, event, platform, version, build_channel, created_at) VALUES (${esc(projectId)}, ${esc(installId)}, 'prompt_shown', ${esc(source)}, ${esc(version)}, ${esc(signupBuild)}, ${esc(createdAt)}), (${esc(projectId)}, ${esc(installId)}, 'subscribed', ${esc(source)}, ${esc(version)}, ${esc(signupBuild)}, ${esc(createdAt)});`,
      );
    }

    if (status === "bounced" || status === "complained") {
      lines.push(
        `INSERT OR IGNORE INTO suppressions (email, reason, project_id, created_at) VALUES (${esc(email)}, ${esc(status === "complained" ? "complaint" : "bounce")}, ${esc(projectId)}, ${esc(createdAt)});`,
      );
    }

    if (status === "subscribed") subIds.push({ id, email });
  }

  // Add some installs that deferred/skipped the prompt so funnel stats are populated.
  for (let j = 1; j <= Math.min(20, Math.ceil(count / 4)); j++) {
    const installId = `inst-skip-${prefix}-${String(j).padStart(4, "0")}`;
    const plat = platforms[j % 3];
    const at = isoDaysAgo((j * 3) % 25);
    const ev = j % 3 === 0 ? "never" : "deferred";
    lines.push(
      `INSERT OR IGNORE INTO install_events (project_id, install_id, event, platform, version, build_channel, created_at) VALUES (${esc(projectId)}, ${esc(installId)}, 'prompt_shown', ${esc(plat)}, '1.3.2', 'stable', ${esc(at)}), (${esc(projectId)}, ${esc(installId)}, ${esc(ev)}, ${esc(plat)}, '1.3.2', 'stable', ${esc(at)});`,
    );
  }
  return subIds;
}

const defaultSubs = seedSubscribers("default", 105, "def");
seedSubscribers("northwind", 15, "nwd");
seedSubscribers("lumen", 15, "lmn");

// Seed campaigns for 'default'.
const defCampaigns = [
  {
    id: "c0000001-0000-4000-8000-000000000001",
    subject: "Autumn release notes (v1.3)",
    preview: "Faster sync, keyboard shortcuts, and bug fixes",
    body: "## What is new in 1.3\n\n- Faster local search\n- Improved dark theme contrast\n- Smaller downloads on Linux and Windows",
    audience: "all",
    status: "sent",
    daysAgo: 18,
  },
  {
    id: "c0000002-0000-4000-8000-000000000002",
    subject: "Beta 1.4.0-beta.2 is out for testing",
    preview: "Try the new offline export and tell us what breaks",
    body: "## Beta 1.4.0-beta.2\n\nThanks for testing the beta channel. Reply to this email with any rough edges.",
    audience: "beta",
    status: "sent",
    daysAgo: 7,
  },
  {
    id: "c0000003-0000-4000-8000-000000000003",
    subject: "Winter roadmap and community update",
    preview: "What we are building next quarter",
    body: "## Coming up\n\nDrafting our winter update for everyone on the list.",
    audience: "all",
    status: "draft",
    daysAgo: 1,
  },
];

for (const c of defCampaigns) {
  const created = isoDaysAgo(c.daysAgo);
  const sentAt = c.status === "sent" ? isoDaysAgo(c.daysAgo, 14) : null;
  const recipients = c.status === "sent" ? defaultSubs.slice(0, 12) : [];
  lines.push(
    `INSERT OR IGNORE INTO campaigns (project_id, id, category_id, subject, preview, body_md, audience, status, total, sent_count, failed_count, queued_at, sent_at, created_at, updated_at) VALUES ('default', ${esc(c.id)}, 'updates', ${esc(c.subject)}, ${esc(c.preview)}, ${esc(c.body)}, ${esc(c.audience)}, ${esc(c.status)}, ${recipients.length}, ${recipients.length}, 0, ${esc(sentAt)}, ${esc(sentAt)}, ${esc(created)}, ${esc(created)});`,
  );
  for (const r of recipients) {
    const msgId = `seed-msg-${c.id.slice(0, 8)}-${r.id.slice(0, 12)}`;
    lines.push(
      `INSERT OR IGNORE INTO messages (id, project_id, category_id, campaign_id, subscriber_id, sender_id, connection_id, idempotency_key, remote_id, status, attempts, created_at, updated_at) VALUES (${esc(msgId)}, 'default', 'updates', ${esc(c.id)}, ${esc(r.id)}, 'default', 'outbox-default', ${esc(`bydel:seed:default:updates:${msgId}`)}, ${esc(msgId)}, 'sent', 1, ${esc(sentAt)}, ${esc(sentAt)});`,
    );
    lines.push(
      `INSERT OR IGNORE INTO campaign_recipients (project_id, campaign_id, subscriber_id, message_id, status) VALUES ('default', ${esc(c.id)}, ${esc(r.id)}, ${esc(msgId)}, 'sent');`,
    );
  }
}

// Seed a few outbox messages and recent send counts.
for (let i = 0; i < 5; i++) {
  const outId = `00000000-0000-4000-8000-00000000000${i + 1}`;
  const sub = defaultSubs[i];
  if (!sub) break;
  lines.push(
    `INSERT OR IGNORE INTO mail_outbox (id, project_id, category_id, to_address, from_address, reply_to, subject, headers, html, text, created_at) VALUES (${esc(outId)}, 'default', 'confirm', ${esc(sub.email)}, 'Bydel <news@example.com>', 'hello@example.com', 'Confirm your Bydel subscription', '{}', '<p>Click to confirm your subscription.</p>', 'Click to confirm your subscription.', ${esc(isoDaysAgo(i))});`,
  );
}

for (let d = 0; d < 7; d++) {
  const day = isoDaysAgo(d).slice(0, 10);
  const count = 4 + ((d * 3) % 12);
  lines.push(
    `INSERT OR IGNORE INTO send_counts (day, scope, sent) VALUES (${esc(day)}, '*', ${count}), (${esc(day)}, 'default', ${count});`,
  );
}

writeFileSync(sqlFile, `${lines.join("\n")}\n`, "utf8");
try {
  console.log(`Seeding local D1 at ${persistDir} (${lines.length} statements)...`);
  execFileSync(
    "npx",
    ["wrangler", "d1", "execute", "DB", "--local", "--persist-to", persistDir, "--file", sqlFile],
    { stdio: "inherit" },
  );
  console.log("Seed complete: 3 projects (default, northwind, lumen), 105+ subscribers in default.");
} finally {
  rmSync(sqlFile, { force: true });
}
