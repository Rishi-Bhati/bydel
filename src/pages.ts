import type { BrandConfig, ChannelConfig, TurnstileMode } from "./config";
import type { CategoryRow, PageTextRow } from "./data";
import { esc } from "./http";
import { APP_SIGNUP_NOTE } from "./template";

export interface PageBrand {
  wordmark: string;
  accent: string;
  siteUrl: string;
  privacyUrl: string | null;
}

export interface PageContext {
  origin: string;
  basePath: string;
  /**
   * Prefix for the strict `/v1/*` API. Equals basePath, except on legacy unprefixed pages that
   * fell back to the default project: `/v1/*` never falls back, so their forms post to
   * `/p/<id>/v1/*` instead.
   */
  apiBase?: string;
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

export function resolvePageTexts(
  rows: PageTextRow[],
  brandWordmark: string,
  releaseMode = true,
): PageTexts {
  const prompt: Record<string, string> = {
    ...DEFAULT_PROMPT_TEXTS,
    ...(releaseMode ? {} : { prompt_body: "Get updates and occasional news." }),
  };
  const subscribe: Record<string, string> = {
    title: `Subscribe to ${brandWordmark}`,
    heading: `Subscribe to ${brandWordmark}`,
    body: releaseMode ? "Get release notes and occasional news." : "Get updates and occasional news.",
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
    success_body: releaseMode
      ? `Your email is confirmed. ${brandWordmark} release notes will land here when there is something worth sending.`
      : `Your email is confirmed. ${brandWordmark} updates will land here when there is something worth sending.`,
    already_title: "Already subscribed",
    already_heading: "Already confirmed",
    already_body: "This subscription is already active. Nothing else is needed.",
  };
  const unsubscribe: Record<string, string> = {
    title: "Unsubscribe",
    heading: `Unsubscribe from ${brandWordmark} email?`,
    body: releaseMode
      ? "This stops release notes and newsletter email for this address. You can subscribe again later."
      : "This stops newsletter email for this address. You can subscribe again later.",
    button: "Unsubscribe",
    done_title: "Unsubscribed",
    done_heading: "You are unsubscribed",
    done_body: `${brandWordmark} newsletter email for this address has stopped. You can subscribe again at any time.`,
  };
  const manage: Record<string, string> = {
    title: "Email preferences",
    heading: "Email preferences",
    body: releaseMode
      ? `Choose what ${brandWordmark} sends you. Your signup build and version are kept for records and are not changed here.`
      : `Choose what ${brandWordmark} sends you.`,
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
  extraHead?: string;
}

// Design "Precision" (docs/design/20-visual-design.md, 20.12): the admin's tokens, restrained for subscribers.
// Follows the visitor's colour scheme. Fonts are the shared self-hosted files in /fonts/.
// Exported so the instance home page stylesheet (/home.css, src/home-page.ts) shares the same tokens.
export const PUBLIC_PAGE_CSS = `
@font-face { font-family: "Funnel Display"; src: url("/fonts/funnel-display.woff2") format("woff2"); font-weight: 300 800; font-display: swap; }
@font-face { font-family: "Schibsted Grotesk"; src: url("/fonts/schibsted-grotesk.woff2") format("woff2"); font-weight: 400 900; font-display: swap; }
@font-face { font-family: "JetBrains Mono"; src: url("/fonts/jetbrains-mono.woff2") format("woff2"); font-weight: 400 800; font-display: swap; }
:root {
  color-scheme: light;
  --bg: #fafaf9;
  --surface: #ffffff;
  --line: #e7e6e2;
  --line-2: #d6d5d0;
  --control: #8a8d93;
  --ink: #141518;
  --ink-2: #45484e;
  --muted: #64686f;
  --on-ink: #ffffff;
  --signal: #c2187a;
  --signal-wash: rgb(194 24 122 / 0.1);
  --signal-glow: rgb(194 24 122 / 0.35);
  --ok: #1c7a4f;
  --fail: #b3232f;
  --font-display: "Funnel Display", "Schibsted Grotesk", ui-sans-serif, system-ui, sans-serif;
  --font-text: "Schibsted Grotesk", ui-sans-serif, system-ui, -apple-system, "Segoe UI", Roboto, sans-serif;
  --font-mono: "JetBrains Mono", ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
}
@media (prefers-color-scheme: dark) {
  :root {
    color-scheme: dark;
    --bg: #0b0c0e;
    --surface: #121317;
    --line: #1f2125;
    --line-2: #2c2f34;
    --control: #62676f;
    --ink: #ecedee;
    --ink-2: #b6bac0;
    --muted: #8d9299;
    --on-ink: #0b0c0e;
    --signal: #ff4fb0;
    --signal-wash: rgb(255 79 176 / 0.12);
    --signal-glow: rgb(255 79 176 / 0.55);
    --ok: #5ccf9c;
    --fail: #ff8f8f;
  }
}
* { box-sizing: border-box; }
html, body { margin: 0; padding: 0; background: var(--bg); color: var(--ink); }
body {
  min-height: 100vh;
  font-family: var(--font-text);
  font-size: 16px;
  line-height: 1.6;
  -webkit-font-smoothing: antialiased;
}
a { color: var(--ink); text-decoration: underline; text-decoration-color: var(--signal); text-underline-offset: 3px; }
a:hover { color: var(--signal); }
:focus { outline: none; }
:focus-visible { outline: 2px solid var(--signal); outline-offset: 2px; border-radius: 3px; }
.page { position: relative; width: 100%; max-width: 560px; min-height: 100vh; margin: 0 auto; padding: 64px 24px 72px 56px; }
/* The signal spine: a hairline down the left with a live node beside the heading */
.page::before { content: ""; position: absolute; top: 0; bottom: 0; left: 28px; border-left: 1px solid var(--line); }
.brand { display: flex; align-items: center; justify-content: space-between; gap: 16px; margin: 0 0 28px; }
.wordmark { display: inline-flex; align-items: center; gap: 7px; color: var(--ink); text-decoration: none; font-family: var(--font-display); font-size: 22px; font-weight: 500; letter-spacing: -0.02em; line-height: 1; }
.wordmark:hover { color: var(--ink); }
.wordmark svg { width: 28px; height: 13px; color: var(--signal); overflow: visible; }
.caption { font-family: var(--font-mono); font-size: 10.5px; font-weight: 500; letter-spacing: 0.1em; text-transform: uppercase; color: var(--muted); }
.panel { position: relative; background: var(--surface); border: 1px solid var(--line-2); border-radius: 8px; padding: 30px; }
.panel::before { content: ""; position: absolute; left: -32px; top: 44px; width: 7px; height: 7px; border-radius: 50%; background: var(--signal); box-shadow: 0 0 0 3px var(--signal-wash), 0 0 10px var(--signal-glow); }
.panel.is-quiet::before { background: var(--bg); box-shadow: inset 0 0 0 1.5px var(--line-2); }
h1 { margin: 0 0 14px; font-family: var(--font-display); font-size: 30px; font-weight: 400; line-height: 1.15; letter-spacing: -0.02em; }
p { margin: 0 0 14px; color: var(--ink-2); }
p:last-child { margin-bottom: 0; }
strong { color: var(--ink); font-weight: 600; }
.muted { color: var(--muted); font-size: 14px; }
.hp { position: absolute; left: -10000px; top: auto; width: 1px; height: 1px; overflow: hidden; }
.field { margin: 24px 0 0; }
.label { display: block; margin-bottom: 8px; font-size: 14px; font-weight: 500; color: var(--ink); }
.input { width: 100%; min-height: 44px; padding: 10px 12px; border: 1px solid var(--control); border-radius: 5px; background: var(--surface); color: var(--ink); font: inherit; font-size: 15px; }
.input:hover { border-color: var(--ink-2); }
.input:focus-visible { outline: none; border-color: var(--signal); box-shadow: 0 0 0 3px var(--signal-wash); }
fieldset { margin: 24px 0 0; padding: 0; border: 0; }
legend { margin-bottom: 10px; padding: 0; font-size: 14px; font-weight: 500; }
.choice { display: flex; gap: 12px; align-items: flex-start; padding: 12px 14px; margin: 0 0 8px; border: 1px solid var(--line-2); border-radius: 6px; cursor: pointer; }
.choice:hover { border-color: var(--control); }
.choice:has(input:checked) { border-color: var(--signal); box-shadow: inset 2px 0 0 var(--signal); }
.choice input { margin: 5px 0 0; accent-color: var(--signal); width: 16px; height: 16px; flex-shrink: 0; }
.choice span { display: block; color: var(--ink); font-size: 15px; }
.choice small { display: block; margin-top: 2px; color: var(--muted); font-size: 13.5px; line-height: 1.5; }
.actions { display: flex; flex-wrap: wrap; align-items: center; gap: 10px; margin-top: 26px; }
.button { display: inline-flex; align-items: center; justify-content: center; min-height: 44px; appearance: none; border: 1px solid var(--ink); border-radius: 5px; background: var(--ink); color: var(--on-ink); padding: 0 20px; font: inherit; font-size: 15px; font-weight: 500; line-height: 1.2; text-decoration: none; cursor: pointer; }
.button:hover { opacity: 0.88; color: var(--on-ink); }
.button.quiet { border-color: var(--control); background: transparent; color: var(--ink-2); }
.button.quiet:hover { border-color: var(--ink-2); color: var(--ink); opacity: 1; }
.text-action { display: inline-block; margin-top: 22px; font-size: 15px; }
.foot { display: flex; flex-wrap: wrap; justify-content: space-between; gap: 8px 16px; margin-top: 24px; color: var(--muted); font-family: var(--font-mono); font-size: 11.5px; }
.foot a { color: var(--muted); text-decoration-color: var(--line-2); }
.foot a:hover { color: var(--ink); }
code, kbd { font-family: var(--font-mono); }
@media (max-width: 480px) {
  .page { padding: 32px 16px 48px 40px; }
  .page::before { left: 20px; }
  .panel { padding: 24px 20px; }
  .panel::before { left: -23px; top: 37px; }
  h1 { font-size: 26px; }
  .actions .button { flex: 1 1 auto; }
}
@media (prefers-reduced-motion: reduce) { * { transition: none !important; animation: none !important; } }
`;

export const BLIP =
  '<svg viewBox="0 0 30 14" aria-hidden="true"><path d="M1 8h7l2.2-5.5 3.6 10 2.6-7 1.6 2.5h4.5" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/><circle cx="25.5" cy="8" r="1.9" fill="currentColor"/></svg>';

/** Bydel's public source repository, linked in the permanent footer of every hosted public page. */
export const BYDEL_SOURCE_URL = "https://github.com/Rishi-Bhati/bydel";

function hostOf(origin: string): string {
  try {
    return new URL(origin).host;
  } catch {
    return origin;
  }
}

export function layout(opts: LayoutOptions & { quiet?: boolean }): string {
  const wordmark = opts.brand?.wordmark ?? "bydel";
  const siteUrl = opts.brand?.siteUrl ?? opts.origin;
  const privacyLink = opts.brand?.privacyUrl
    ? ` · <a href="${esc(opts.brand.privacyUrl)}">privacy</a>`
    : "";
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <meta name="robots" content="noindex" />
  <meta name="color-scheme" content="light dark" />
  <title>${esc(opts.title)}</title>
  <meta name="description" content="${esc(opts.description)}" />
  <link rel="icon" type="image/svg+xml" href="/admin/favicon.svg" />
  <style>${PUBLIC_PAGE_CSS}</style>${opts.extraHead ? `\n  ${opts.extraHead}` : ""}
</head>
<body>
  <main class="page">
    <header class="brand"><a class="wordmark" href="${esc(siteUrl)}" aria-label="${esc(wordmark)}">${esc(wordmark)}${BLIP}</a><span class="caption">Email preferences</span></header>
    <section class="panel${opts.quiet ? " is-quiet" : ""}">${opts.body}</section>
    <footer class="foot"><a href="${esc(siteUrl)}">${esc(hostOf(siteUrl))}</a><span><a href="${BYDEL_SOURCE_URL}">Built with Bydel</a>${privacyLink}</span></footer>
  </main>
</body>
</html>`;
}

/** The Worker's fallback page for paths nothing else serves. */
export function notFoundPage(origin: string): string {
  return layout({
    title: "Not found",
    description: "Nothing lives at this address.",
    origin,
    quiet: true,
    body: `<p class="caption" style="margin-bottom:10px">404</p><h1>Nothing here</h1><p>There is no page at this address. Check the link, or go back to the start.</p><a class="text-action" href="${esc(origin)}">Go to ${esc(hostOf(origin))}</a>`,
  });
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
  turnstile?: {
    mode: TurnstileMode;
    siteKey: string | null;
  };
  startedAt?: number;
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
  const startedAtVal = String(opts.startedAt ?? Date.now());
  const showTurnstile =
    Boolean(opts.turnstile?.siteKey) &&
    opts.turnstile?.mode !== undefined &&
    opts.turnstile.mode !== "off";
  const turnstileHead = showTurnstile
    ? `<script src="https://challenges.cloudflare.com/turnstile/v0/api.js" async defer></script>`
    : undefined;
  const turnstileBlock = showTurnstile
    ? `<div class="field"><div class="cf-turnstile" data-sitekey="${esc(opts.turnstile!.siteKey!)}"></div></div>`
    : "";

  return layout({
    title: t.title ?? `Subscribe to ${opts.ctx.brand.wordmark}`,
    description: t.body ?? "Subscribe for release notes and updates.",
    origin: opts.ctx.origin,
    brand: opts.ctx.brand,
    ...(turnstileHead ? { extraHead: turnstileHead } : {}),
    body: `<h1>${esc(t.heading ?? `Subscribe to ${opts.ctx.brand.wordmark}`)}</h1>
<p>${esc(t.body ?? "Get release notes and occasional news.")}</p>
${errorBlock}
<form method="post" action="${esc(opts.ctx.apiBase ?? opts.ctx.basePath)}/v1/subscribe">
  <input type="hidden" name="source" value="${esc(sourceVal)}" />
  <input type="hidden" name="started_at" value="${esc(startedAtVal)}" />
  <input class="hp" type="text" name="hp" tabindex="-1" aria-hidden="true" autocomplete="off" />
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
  ${turnstileBlock}
  <div class="actions"><button class="button" type="submit">${esc(t.button ?? "Subscribe")}</button></div>
</form>`,
  });
}

export function confirmPage(opts: {
  ctx: PageContext;
  token: string;
  /** An app's sign-up waits for this link, so the click also gives that app access (16.8). */
  fromApp?: boolean;
  /** The click then only vouches for the app, so nothing here may read like a new subscription. */
  alreadySubscribed?: boolean;
}): string {
  const t = opts.ctx.texts.confirm;
  const words = opts.alreadySubscribed
    ? {
        title: "Confirm it was you",
        heading: "Did you sign up in an app?",
        body: "This address is already on the list. If you just signed up in an app, confirm it was you. If it was not you, close this page and nothing changes.",
        button: "Yes, it was me",
      }
    : {
        title: t.title ?? "Confirm your subscription",
        heading: t.heading ?? "Confirm your subscription",
        body:
          t.body ??
          "One click and you are on the list. If you did not ask for this, ignore the email and nothing happens.",
        button: t.button ?? "Confirm subscription",
      };
  return layout({
    title: words.title,
    description: words.heading,
    origin: opts.ctx.origin,
    brand: opts.ctx.brand,
    body: `<h1>${esc(words.heading)}</h1>
<p>${esc(words.body)}</p>
${opts.fromApp ? `<p>${esc(APP_SIGNUP_NOTE)}</p>\n` : ""}<p class="muted">${esc(t.footnote ?? "This link works for 7 days.")}</p>
<form method="post" action="${esc(opts.ctx.basePath)}/subscribe/confirm">
  <input type="hidden" name="t" value="${esc(opts.token)}" />
  <div class="actions"><button class="button" type="submit">${esc(words.button)}</button></div>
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

export function reconfirmPage(opts: { ctx: PageContext; token: string; actionPath: string }): string {
  return layout({
    title: `Keep your ${opts.ctx.brand.wordmark} subscription`,
    description: `Confirm you want to stay subscribed to ${opts.ctx.brand.wordmark}.`,
    origin: opts.ctx.origin,
    brand: opts.ctx.brand,
    body: `<h1>Keep your ${esc(opts.ctx.brand.wordmark)} subscription?</h1>
<p>Click below to confirm you want to keep receiving emails from ${esc(opts.ctx.brand.wordmark)}.</p>
<form method="post" action="${esc(opts.actionPath)}">
  <input type="hidden" name="t" value="${esc(opts.token)}" />
  <div class="actions"><button class="button" type="submit">Yes, keep me subscribed</button></div>
</form>`,
  });
}

export function reconfirmResultPage(opts: {
  ctx: PageContext;
  kind: "success" | "already";
  manageHref?: string;
}): string {
  const success = opts.kind === "success";
  const action = opts.manageHref
    ? `<a class="text-action" href="${esc(opts.manageHref)}">Manage preferences</a>`
    : "";
  const title = success ? "You're staying subscribed" : "Already confirmed";
  const heading = success ? "You're staying subscribed" : "Already confirmed";
  const body = success
    ? `Thanks for confirming. You will continue receiving ${opts.ctx.brand.wordmark} emails.`
    : `Your ${opts.ctx.brand.wordmark} subscription is already confirmed. Nothing else is needed.`;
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
  state: "expired" | "invalid" | "sent" | "throttled";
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

  if (opts.state === "throttled") {
    return simplePage({
      origin: opts.ctx.origin,
      brand: opts.ctx.brand,
      title: "Confirmation already sent",
      heading: "A link was already sent recently",
      body: "A confirmation link was already sent to this address recently. Check your inbox and spam folder, or try again later.",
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
    quiet: true,
    body: `<h1>${expired ? "This link has expired" : "That link is not valid"}</h1>
<p>${
      expired
        ? "Confirmation links work for 7 days. You can send yourself a fresh one."
        : "The link may be incomplete, expired, or has already been used. You can request a fresh confirmation link."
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
