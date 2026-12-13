import type { Channel } from "./db";
import { esc } from "./http";

export interface LayoutOptions {
  title: string;
  description: string;
  body: string;
  origin: string;
}

// Design "Precision" (docs/design/20-visual-design.md, 20.12): the admin's tokens, restrained for subscribers.
// Follows the visitor's colour scheme. Fonts are the shared self-hosted files in /fonts/.
const CSS = `
@font-face { font-family: "Funnel Display"; src: url("/fonts/funnel-display.woff2") format("woff2"); font-weight: 300 800; font-display: swap; }
@font-face { font-family: "Schibsted Grotesk"; src: url("/fonts/schibsted-grotesk.woff2") format("woff2"); font-weight: 400 900; font-display: swap; }
@font-face { font-family: "JetBrains Mono"; src: url("/fonts/jetbrains-mono.woff2") format("woff2"); font-weight: 100 800; font-display: swap; }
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

const BLIP =
  '<svg viewBox="0 0 30 14" aria-hidden="true"><path d="M1 8h7l2.2-5.5 3.6 10 2.6-7 1.6 2.5h4.5" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/><circle cx="25.5" cy="8" r="1.9" fill="currentColor"/></svg>';

function hostOf(origin: string): string {
  try {
    return new URL(origin).host;
  } catch {
    return origin;
  }
}

export function layout(opts: LayoutOptions & { quiet?: boolean }): string {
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
  <style>${CSS}</style>
</head>
<body>
  <main class="page">
    <header class="brand"><a class="wordmark" href="${esc(opts.origin)}" aria-label="Bydel">bydel${BLIP}</a><span class="caption">Email preferences</span></header>
    <section class="panel${opts.quiet ? " is-quiet" : ""}">${opts.body}</section>
    <footer class="foot"><a href="${esc(opts.origin)}">${esc(hostOf(opts.origin))}</a><span>Sent with Bydel</span></footer>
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
    body: `<h1>${esc(opts.heading)}</h1><p>${esc(opts.body)}</p>${action}`,
  });
}

export function confirmPage(opts: { origin: string; token: string }): string {
  return layout({
    title: "Confirm your subscription",
    description: "Confirm your Bydel newsletter subscription.",
    origin: opts.origin,
    body: `<h1>Confirm your Bydel subscription</h1>
<p>One click and you are on the list. If you did not ask for this, ignore the email and nothing happens.</p>
<p class="muted">This link works for 7 days.</p>
<form method="post" action="/subscribe/confirm">
  <input type="hidden" name="t" value="${esc(opts.token)}" />
  <div class="actions"><button class="button" type="submit">Confirm subscription</button></div>
</form>`,
  });
}

export function confirmResultPage(opts: {
  origin: string;
  kind: "success" | "already";
  manageHref?: string;
}): string {
  const success = opts.kind === "success";
  const action = opts.manageHref
    ? `<a class="text-action" href="${esc(opts.manageHref)}">Manage preferences</a>`
    : "";
  return layout({
    title: success ? "You are subscribed" : "Already subscribed",
    description: success
      ? "Your Bydel newsletter subscription is confirmed."
      : "This Bydel subscription is already active.",
    origin: opts.origin,
    body: `<h1>${success ? "You are subscribed" : "Already confirmed"}</h1>
<p>${
      success
        ? "Your email is confirmed. Bydel release notes will land here when there is something worth sending."
        : "This subscription is already active. Nothing else is needed."
    }</p>${action}`,
  });
}

export function resendPage(opts: {
  origin: string;
  token: string;
  state: "expired" | "invalid" | "sent";
}): string {
  if (opts.state === "sent") {
    return simplePage({
      origin: opts.origin,
      title: "Confirmation sent",
      heading: "Sent. Check your inbox.",
      body: "A fresh confirmation link is on its way to the address this email was sent to.",
    });
  }

  const expired = opts.state === "expired";
  const form = `<form method="post" action="/subscribe/confirm">
  <input type="hidden" name="t" value="${esc(opts.token)}" />
  <input type="hidden" name="resend" value="1" />
  <div class="actions"><button class="button" type="submit">Send a new link</button></div>
</form>`;

  return layout({
    title: expired ? "Confirmation link expired" : "Confirmation link not valid",
    description: expired
      ? "This confirmation link has expired. Request a new one."
      : "This confirmation link is not valid. Request a new one.",
    origin: opts.origin,
    quiet: true,
    body: `<h1>${expired ? "This link has expired" : "That link is not valid"}</h1>
<p>${
      expired
        ? "Confirmation links work for 7 days. You can send yourself a fresh one."
        : "The link may be incomplete or has already been used. You can request a fresh confirmation link."
    }</p>
<p class="muted">The new link goes to the address this message was sent to.</p>${form}`,
  });
}

export function unsubscribePage(opts: { origin: string; token: string }): string {
  return layout({
    title: "Unsubscribe",
    description: "Unsubscribe from Bydel newsletter email.",
    origin: opts.origin,
    body: `<h1>Unsubscribe from Bydel email?</h1>
<p>This stops release notes and newsletter email for this address. You can subscribe again later.</p>
<form method="post" action="/subscribe/unsubscribe">
  <input type="hidden" name="t" value="${esc(opts.token)}" />
  <div class="actions"><button class="button" type="submit">Unsubscribe</button></div>
</form>`,
  });
}

export function unsubscribedPage(opts: { origin: string }): string {
  return simplePage({
    origin: opts.origin,
    title: "Unsubscribed",
    heading: "You are unsubscribed",
    body: "Bydel newsletter email for this address has stopped. You can subscribe again at any time.",
  });
}

export function managePage(opts: {
  origin: string;
  token: string;
  name: string;
  channel: Channel;
}): string {
  const stableChecked = opts.channel === "stable" ? " checked" : "";
  const betaChecked = opts.channel === "beta" ? " checked" : "";
  return layout({
    title: "Email preferences",
    description: "Change your Bydel newsletter name or channel.",
    origin: opts.origin,
    body: `<h1>Email preferences</h1>
<p>Choose what Bydel sends you. Your signup build and version are kept for records and are not changed here.</p>
<form method="post" action="/subscribe/manage">
  <input type="hidden" name="t" value="${esc(opts.token)}" />
  <div class="field">
    <label class="label" for="name">Name <span class="muted">(optional)</span></label>
    <input class="input" id="name" name="name" type="text" maxlength="100" autocomplete="name" value="${esc(opts.name)}" />
  </div>
  <fieldset>
    <legend>What would you like to receive?</legend>
    <label class="choice">
      <input type="radio" name="channel" value="stable"${stableChecked} />
      <span>Stable releases and general news<small>Stable-only release notes and occasional product news.</small></span>
    </label>
    <label class="choice">
      <input type="radio" name="channel" value="beta"${betaChecked} />
      <span>Beta and stable release notes<small>Everything in stable, plus notes when a beta reaches a meaningful milestone.</small></span>
    </label>
  </fieldset>
  <div class="actions">
    <button class="button" type="submit">Save preferences</button>
    <button class="button quiet" type="submit" name="action" value="unsubscribe">Unsubscribe</button>
  </div>
</form>`,
  });
}

export function manageSavedPage(opts: { origin: string; token: string; name: string; channel: Channel }): string {
  const wants = opts.channel === "beta" ? "beta and stable release notes" : "stable releases and general news";
  const again = `/subscribe/manage?t=${encodeURIComponent(opts.token)}`;
  return layout({
    title: "Preferences saved",
    description: "Your Bydel newsletter preferences are saved.",
    origin: opts.origin,
    body: `<h1>Preferences saved</h1>
<p>You will receive <strong>${wants}</strong>.</p>
${opts.name ? `<p class="muted">Saved for ${esc(opts.name)}.</p>` : ""}
<a class="text-action" href="${esc(again)}">Change preferences again</a>`,
  });
}
