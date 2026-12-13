import type { BrandConfig, ChannelConfig } from "./config";
import type { CategoryRow, PageTextRow } from "./data";
import { esc } from "./http";

export interface PageBrand {
  wordmark: string;
  accent: string;
  siteUrl: string;
  privacyUrl: string | null;
}

export interface PageContext {
  origin: string;
  basePath: string;
  brand: PageBrand;
  texts: PageTexts;
}

export interface PageTexts {
  prompt: Record<string, string>;
  subscribe: Record<string, string>;
  confirm: Record<string, string>;
  unsubscribe: Record<string, string>;
  manage: Record<string, string>;
}

export const DEFAULT_PROMPT_TEXTS: Record<string, string> = {
  prompt_heading: "Stay up to date",
  prompt_body: "Get release notes and occasional news.",
  subscribe_button: "Subscribe",
  check_email_heading: "Check your inbox",
  check_email_body: "Click the confirmation link we just sent you.",
  done_heading: "You're subscribed",
  done_body: "Thanks for signing up.",
};

export function resolvePageTexts(rows: PageTextRow[], brandWordmark: string): PageTexts {
  const prompt: Record<string, string> = { ...DEFAULT_PROMPT_TEXTS };
  const subscribe: Record<string, string> = {
    title: `Subscribe to ${brandWordmark}`,
    heading: `Subscribe to ${brandWordmark}`,
    body: "Get release notes and occasional news.",
    button: "Subscribe",
    closed_heading: "Signups are closed",
    closed_body: "New subscriptions are not open right now.",
  };
  const confirm: Record<string, string> = {
    title: "Confirm your subscription",
    heading: `Confirm your ${brandWordmark} subscription`,
    body: "One click and you are on the list. If you did not ask for this, ignore the email and nothing happens.",
    footnote: "This link works for 7 days.",
    button: "Confirm subscription",
    success_title: "You are subscribed",
    success_heading: "You are subscribed",
    success_body: `Your email is confirmed. ${brandWordmark} release notes will land here when there is something worth sending.`,
    already_title: "Already subscribed",
    already_heading: "Already confirmed",
    already_body: "This subscription is already active. Nothing else is needed.",
  };
  const unsubscribe: Record<string, string> = {
    title: "Unsubscribe",
    heading: `Unsubscribe from ${brandWordmark} email?`,
    body: "This stops release notes and newsletter email for this address. You can subscribe again later.",
    button: "Unsubscribe",
    done_title: "Unsubscribed",
    done_heading: "You are unsubscribed",
    done_body: `${brandWordmark} newsletter email for this address has stopped. You can subscribe again at any time.`,
  };
  const manage: Record<string, string> = {
    title: "Email preferences",
    heading: "Email preferences",
    body: `Choose what ${brandWordmark} sends you. Your signup build and version are kept for records and are not changed here.`,
    button: "Save preferences",
    saved_title: "Preferences saved",
    saved_heading: "Preferences saved",
  };

  for (const row of rows) {
    if (row.page === "prompt") prompt[row.key] = row.value;
    else if (row.page === "subscribe") subscribe[row.key] = row.value;
    else if (row.page === "confirm") confirm[row.key] = row.value;
    else if (row.page === "unsubscribe") unsubscribe[row.key] = row.value;
    else if (row.page === "manage") manage[row.key] = row.value;
  }

  return { prompt, subscribe, confirm, unsubscribe, manage };
}

export function brandFromConfig(brand: BrandConfig, fallbackOrigin: string): PageBrand {
  return {
    wordmark: brand.wordmark || "Bydel",
    accent: brand.accent || "#3a5aff",
    siteUrl: brand.site_url || fallbackOrigin,
    privacyUrl: brand.privacy_url ?? null,
  };
}

export interface LayoutOptions {
  title: string;
  description: string;
  body: string;
  origin: string;
  brand?: PageBrand;
}

const CSS = `
:root {
  color-scheme: dark;
  --bg: #0c0d0e;
  --panel: #121315;
  --line: #1f2123;
  --text: #e9eaeb;
  --muted: #868b91;
  --accent: #3a5aff;
  --accent-hover: #2f4de0;
}
* { box-sizing: border-box; }
html, body { margin: 0; padding: 0; background: var(--bg); color: var(--text); }
body {
  min-height: 100vh;
  font-family: system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
  font-size: 16px;
  line-height: 1.6;
  -webkit-font-smoothing: antialiased;
}
a { color: var(--accent); text-decoration: none; }
a:hover { text-decoration: underline; }
.page { width: 100%; max-width: 560px; margin: 0 auto; padding: 56px 20px 72px; }
.brand {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: 16px;
  margin: 0 2px 18px;
  font-size: 15px;
  font-weight: 700;
  letter-spacing: -0.01em;
}
.brand span { color: var(--muted); font-size: 11px; font-weight: 500; letter-spacing: 0.08em; text-transform: uppercase; }
.panel {
  background: var(--panel);
  border: 1px solid var(--line);
  border-radius: 4px;
  padding: 30px;
}
h1 { margin: 0 0 14px; font-size: 25px; line-height: 1.25; letter-spacing: -0.02em; }
p { margin: 0 0 14px; color: var(--text); }
p:last-child { margin-bottom: 0; }
.muted { color: var(--muted); font-size: 14px; }
.field { margin: 22px 0 0; }
.label { display: block; margin-bottom: 8px; font-size: 14px; font-weight: 600; }
.input {
  width: 100%;
  padding: 11px 12px;
  border: 1px solid #2a2d30;
  border-radius: 4px;
  background: #0c0d0e;
  color: var(--text);
  font: inherit;
}
.input:focus { border-color: var(--accent); outline: 2px solid rgba(58, 90, 255, 0.35); outline-offset: 1px; }
fieldset { margin: 22px 0 0; padding: 0; border: 0; }
legend { margin-bottom: 8px; padding: 0; font-size: 14px; font-weight: 600; }
.choice { display: flex; gap: 10px; align-items: flex-start; padding: 8px 0; cursor: pointer; }
.choice input { margin: 4px 0 0; accent-color: var(--accent); }
.choice span { display: block; }
.choice small { display: block; color: var(--muted); font-size: 13px; line-height: 1.5; }
.actions { display: flex; flex-wrap: wrap; align-items: center; gap: 10px; margin-top: 24px; }
.button {
  display: inline-block;
  appearance: none;
  border: 0;
  border-radius: 4px;
  background: var(--accent);
  color: #ffffff;
  padding: 11px 18px;
  font: inherit;
  font-size: 15px;
  font-weight: 600;
  line-height: 1.2;
  text-decoration: none;
  cursor: pointer;
}
.button:hover { background: var(--accent-hover); text-decoration: none; }
.button.quiet {
  border: 1px solid var(--line);
  background: transparent;
  color: var(--muted);
  font-weight: 500;
}
.button.quiet:hover { border-color: #3a4044; color: var(--text); background: transparent; }
.text-action { display: inline-block; margin-top: 22px; font-size: 14px; }
.foot { margin-top: 22px; color: var(--muted); font-size: 12px; text-align: center; }
.foot a { color: var(--muted); }
code, kbd { font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; }
@media (max-width: 420px) {
  .page { padding: 32px 16px 48px; }
  .panel { padding: 22px 18px; }
  h1 { font-size: 23px; }
  .button { width: 100%; text-align: center; }
  .button.quiet { width: auto; }
}
`;

function hostLabel(urlStr: string): string {
  try {
    return new URL(urlStr).hostname;
  } catch {
    return "example.com";
  }
}

export function layout(opts: LayoutOptions): string {
  const wordmark = opts.brand?.wordmark ?? "Bydel";
  const accent = opts.brand?.accent ?? "#3a5aff";
  const siteUrl = opts.brand?.siteUrl ?? opts.origin;
  const privacyLink = opts.brand?.privacyUrl
    ? ` · <a href="${esc(opts.brand.privacyUrl)}">privacy</a>`
    : "";
  return `<!doctype html>
<html lang="en" style="--accent:${esc(accent)}">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <meta name="robots" content="noindex" />
  <meta name="color-scheme" content="dark" />
  <title>${esc(opts.title)}</title>
  <meta name="description" content="${esc(opts.description)}" />
  <style>${CSS}</style>
</head>
<body>
  <main class="page">
    <header class="brand"><a href="${esc(siteUrl)}">${esc(wordmark)}</a><span>newsletter</span></header>
    <section class="panel">${opts.body}</section>
    <footer class="foot"><a href="${esc(siteUrl)}">${esc(hostLabel(siteUrl))}</a> · email preferences${privacyLink}</footer>
  </main>
</body>
</html>`;
}

export interface SimplePageOptions {
  origin: string;
  brand?: PageBrand;
  title: string;
  heading: string;
  body: string;
  actionLabel?: string;
  actionHref?: string;
}

export function simplePage(opts: SimplePageOptions): string {
  const action =
    opts.actionLabel && opts.actionHref
      ? `<a class="text-action" href="${esc(opts.actionHref)}">${esc(opts.actionLabel)}</a>`
      : "";
  return layout({
    title: opts.title,
    description: opts.heading,
    origin: opts.origin,
    brand: opts.brand,
    body: `<h1>${esc(opts.heading)}</h1><p>${esc(opts.body)}</p>${action}`,
  });
}

export function subscribePage(opts: {
  ctx: PageContext;
  publicSignup: boolean;
  channels: ChannelConfig[];
  topics: CategoryRow[];
  prefill: {
    email: string;
    name: string;
    channel: string;
    installId: string;
    source: string;
  };
  errorMessage?: string;
}): string {
  const t = opts.ctx.texts.subscribe;
  if (!opts.publicSignup) {
    return simplePage({
      origin: opts.ctx.origin,
      brand: opts.ctx.brand,
      title: t.closed_heading ?? "Signups are closed",
      heading: t.closed_heading ?? "Signups are closed",
      body: t.closed_body ?? "New subscriptions are not open right now.",
    });
  }

  const defaultChannel =
    opts.prefill.channel ||
    opts.channels.find((c) => c.default)?.id ||
    opts.channels[0]?.id ||
    "";

  const channelBlock =
    opts.channels.length > 0
      ? `<fieldset>
    <legend>Channel</legend>
    ${opts.channels
      .map((c) => {
        const checked = c.id === defaultChannel ? " checked" : "";
        return `<label class="choice">
      <input type="radio" name="channel" value="${esc(c.id)}"${checked} />
      <span>${esc(c.label)}</span>
    </label>`;
      })
      .join("\n    ")}
  </fieldset>`
      : "";

  const topicBlock =
    opts.topics.length > 0
      ? `<fieldset>
    <legend>Topics</legend>
    <input type="hidden" name="topics_present" value="1" />
    ${opts.topics
      .map(
        (topic) => `<label class="choice">
      <input type="checkbox" name="topics" value="${esc(topic.id)}" checked />
      <span>${esc(topic.label)}${topic.description ? `<small>${esc(topic.description)}</small>` : ""}</span>
    </label>`,
      )
      .join("\n    ")}
  </fieldset>`
      : "";

  const errorBlock = opts.errorMessage ? `<p class="muted">${esc(opts.errorMessage)}</p>` : "";
  const hiddenInstall = opts.prefill.installId
    ? `<input type="hidden" name="install_id" value="${esc(opts.prefill.installId)}" />`
    : "";
  const sourceVal = opts.prefill.source || "hosted_page";

  return layout({
    title: t.title ?? `Subscribe to ${opts.ctx.brand.wordmark}`,
    description: t.body ?? "Subscribe for release notes and updates.",
    origin: opts.ctx.origin,
    brand: opts.ctx.brand,
    body: `<h1>${esc(t.heading ?? `Subscribe to ${opts.ctx.brand.wordmark}`)}</h1>
<p>${esc(t.body ?? "Get release notes and occasional news.")}</p>
${errorBlock}
<form method="post" action="${esc(opts.ctx.basePath)}/v1/subscribe">
  <input type="hidden" name="source" value="${esc(sourceVal)}" />
  ${hiddenInstall}
  <div class="field">
    <label class="label" for="email">Email</label>
    <input class="input" id="email" name="email" type="email" required maxlength="254" autocomplete="email" value="${esc(opts.prefill.email)}" />
  </div>
  <div class="field">
    <label class="label" for="name">Name <span class="muted">(optional)</span></label>
    <input class="input" id="name" name="name" type="text" maxlength="100" autocomplete="name" value="${esc(opts.prefill.name)}" />
  </div>
  ${channelBlock}
  ${topicBlock}
  <div class="actions"><button class="button" type="submit">${esc(t.button ?? "Subscribe")}</button></div>
</form>`,
  });
}

export function confirmPage(opts: { ctx: PageContext; token: string }): string {
  const t = opts.ctx.texts.confirm;
  return layout({
    title: t.title ?? "Confirm your subscription",
    description: t.heading ?? "Confirm your subscription.",
    origin: opts.ctx.origin,
    brand: opts.ctx.brand,
    body: `<h1>${esc(t.heading ?? "Confirm your subscription")}</h1>
<p>${esc(t.body ?? "One click and you are on the list. If you did not ask for this, ignore the email and nothing happens.")}</p>
<p class="muted">${esc(t.footnote ?? "This link works for 7 days.")}</p>
<form method="post" action="${esc(opts.ctx.basePath)}/subscribe/confirm">
  <input type="hidden" name="t" value="${esc(opts.token)}" />
  <div class="actions"><button class="button" type="submit">${esc(t.button ?? "Confirm subscription")}</button></div>
</form>`,
  });
}

export function confirmResultPage(opts: {
  ctx: PageContext;
  kind: "success" | "already";
  manageHref?: string;
}): string {
  const t = opts.ctx.texts.confirm;
  const success = opts.kind === "success";
  const action = opts.manageHref
    ? `<a class="text-action" href="${esc(opts.manageHref)}">Manage preferences</a>`
    : "";
  const title = success ? (t.success_title ?? "You are subscribed") : (t.already_title ?? "Already subscribed");
  const heading = success ? (t.success_heading ?? "You are subscribed") : (t.already_heading ?? "Already confirmed");
  const body = success
    ? (t.success_body ?? "Your email is confirmed.")
    : (t.already_body ?? "This subscription is already active. Nothing else is needed.");
  return layout({
    title,
    description: body,
    origin: opts.ctx.origin,
    brand: opts.ctx.brand,
    body: `<h1>${esc(heading)}</h1>
<p>${esc(body)}</p>${action}`,
  });
}

export function resendPage(opts: {
  ctx: PageContext;
  token: string;
  state: "expired" | "invalid" | "sent";
}): string {
  if (opts.state === "sent") {
    return simplePage({
      origin: opts.ctx.origin,
      brand: opts.ctx.brand,
      title: "Confirmation sent",
      heading: "Sent. Check your inbox.",
      body: "A fresh confirmation link is on its way to the address this email was sent to.",
    });
  }

  const expired = opts.state === "expired";
  const form = `<form method="post" action="${esc(opts.ctx.basePath)}/subscribe/confirm">
  <input type="hidden" name="t" value="${esc(opts.token)}" />
  <input type="hidden" name="resend" value="1" />
  <div class="actions"><button class="button" type="submit">Send a new link</button></div>
</form>`;

  return layout({
    title: expired ? "Confirmation link expired" : "Confirmation link not valid",
    description: expired
      ? "This confirmation link has expired. Request a new one."
      : "This confirmation link is not valid. Request a new one.",
    origin: opts.ctx.origin,
    brand: opts.ctx.brand,
    body: `<h1>${expired ? "This link has expired" : "That link is not valid"}</h1>
<p>${
      expired
        ? "Confirmation links work for 7 days. You can send yourself a fresh one."
        : "The link may be incomplete or has already been used. You can request a fresh confirmation link."
    }</p>
<p class="muted">The new link goes to the address this message was sent to.</p>${form}`,
  });
}

export function unsubscribePage(opts: { ctx: PageContext; token: string; actionPath: string }): string {
  const t = opts.ctx.texts.unsubscribe;
  return layout({
    title: t.title ?? "Unsubscribe",
    description: t.heading ?? "Unsubscribe from newsletter email.",
    origin: opts.ctx.origin,
    brand: opts.ctx.brand,
    body: `<h1>${esc(t.heading ?? "Unsubscribe?")}</h1>
<p>${esc(t.body ?? "This stops release notes and newsletter email for this address. You can subscribe again later.")}</p>
<form method="post" action="${esc(opts.actionPath)}">
  <input type="hidden" name="t" value="${esc(opts.token)}" />
  <div class="actions"><button class="button" type="submit">${esc(t.button ?? "Unsubscribe")}</button></div>
</form>`,
  });
}

export function unsubscribedPage(opts: { ctx: PageContext }): string {
  const t = opts.ctx.texts.unsubscribe;
  return simplePage({
    origin: opts.ctx.origin,
    brand: opts.ctx.brand,
    title: t.done_title ?? "Unsubscribed",
    heading: t.done_heading ?? "You are unsubscribed",
    body: t.done_body ?? "Newsletter email for this address has stopped. You can subscribe again at any time.",
  });
}

export function managePage(opts: {
  ctx: PageContext;
  token: string;
  actionPath: string;
  name: string;
  channel: string;
  channels: ChannelConfig[];
  topics: CategoryRow[];
  importantCategories: CategoryRow[];
  optedOutTopics: Set<string>;
}): string {
  const t = opts.ctx.texts.manage;

  const channelBlock =
    opts.channels.length > 0
      ? `<fieldset>
    <legend>What would you like to receive?</legend>
    ${opts.channels
      .map((c) => {
        const checked = c.id === opts.channel ? " checked" : "";
        return `<label class="choice">
      <input type="radio" name="channel" value="${esc(c.id)}"${checked} />
      <span>${esc(c.label)}</span>
    </label>`;
      })
      .join("\n    ")}
  </fieldset>`
      : "";

  const topicBlock =
    opts.topics.length > 0
      ? `<fieldset>
    <legend>Topics</legend>
    <input type="hidden" name="topics_present" value="1" />
    ${opts.topics
      .map((topic) => {
        const checked = !opts.optedOutTopics.has(topic.id) ? " checked" : "";
        return `<label class="choice">
      <input type="checkbox" name="topics" value="${esc(topic.id)}"${checked} />
      <span>${esc(topic.label)}${topic.description ? `<small>${esc(topic.description)}</small>` : ""}</span>
    </label>`;
      })
      .join("\n    ")}
  </fieldset>`
      : "";

  const importantBlock =
    opts.importantCategories.length > 0
      ? `<fieldset>
    <legend>Always sent</legend>
    ${opts.importantCategories
      .map(
        (cat) =>
          `<p class="muted"><strong>${esc(cat.label)}</strong>${cat.description ? ` — ${esc(cat.description)}` : ""}</p>`,
      )
      .join("\n    ")}
  </fieldset>`
      : "";

  return layout({
    title: t.title ?? "Email preferences",
    description: t.body ?? "Change your email preferences.",
    origin: opts.ctx.origin,
    brand: opts.ctx.brand,
    body: `<h1>${esc(t.heading ?? "Email preferences")}</h1>
<p>${esc(t.body ?? "Choose what we send you. Your signup build and version are kept for records and are not changed here.")}</p>
<form method="post" action="${esc(opts.actionPath)}">
  <input type="hidden" name="t" value="${esc(opts.token)}" />
  <div class="field">
    <label class="label" for="name">Name <span class="muted">(optional)</span></label>
    <input class="input" id="name" name="name" type="text" maxlength="100" autocomplete="name" value="${esc(opts.name)}" />
  </div>
  ${channelBlock}
  ${topicBlock}
  ${importantBlock}
  <div class="actions">
    <button class="button" type="submit">${esc(t.button ?? "Save preferences")}</button>
    <button class="button quiet" type="submit" name="action" value="unsubscribe">Unsubscribe</button>
  </div>
</form>`,
  });
}

export function manageSavedPage(opts: {
  ctx: PageContext;
  token: string;
  managePath: string;
  name: string;
  channelLabel: string;
}): string {
  const t = opts.ctx.texts.manage;
  const again = `${opts.managePath}?t=${encodeURIComponent(opts.token)}`;
  const channelLine = opts.channelLabel
    ? `<p>You will receive <strong>${esc(opts.channelLabel)}</strong>.</p>`
    : `<p>Your preferences have been updated.</p>`;
  return layout({
    title: t.saved_title ?? "Preferences saved",
    description: "Your newsletter preferences are saved.",
    origin: opts.ctx.origin,
    brand: opts.ctx.brand,
    body: `<h1>${esc(t.saved_heading ?? "Preferences saved")}</h1>
${channelLine}
${opts.name ? `<p class="muted">Saved for ${esc(opts.name)}.</p>` : ""}
<a class="text-action" href="${esc(again)}">Change preferences again</a>`,
  });
}
