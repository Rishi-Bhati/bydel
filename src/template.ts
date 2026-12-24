import { renderMarkdown, renderText, oneLine } from "./markdown";

export interface EmailInput {
  subject: string;
  preview?: string;
  markdown: string;
  /** Name for the greeting, or null. */
  name?: string | null;
  manageUrl?: string;
  unsubscribeUrl?: string;
  footerAddress: string;
  /** Test sends get a visible banner so they are never mistaken for the real thing. */
  test?: boolean;
}

function esc(value: string): string {
  return value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

// Email shell, design "Precision" restrained for mail clients (docs/design/20-visual-design.md, 20.12):
// tables and inline styles only, no web fonts, a light layout, magenta only for links and the wordmark dot.
const FONT = "'Helvetica Neue',Helvetica,Arial,sans-serif";
const MONO = "ui-monospace,SFMono-Regular,Menlo,Consolas,monospace";
const C = {
  page: "#f3f3f1",
  card: "#ffffff",
  line: "#e7e6e2",
  ink: "#141518",
  text: "#2b2d31",
  muted: "#64686f",
  signal: "#c2187a",
};

function shell(opts: {
  preview: string;
  body: string;
  banner?: string;
  footerAddress: string;
  reason?: string;
  links?: { manageUrl: string; unsubscribeUrl: string } | null;
}): string {
  const reason = esc(
    opts.reason ?? "You are getting this because you subscribed at example.com.",
  );
  const link = (href: string, label: string) =>
    `<a href="${esc(href)}" style="color:${C.signal};text-decoration:underline">${label}</a>`;
  const links = opts.links
    ? `<br />${link(opts.links.manageUrl, "Change what you get")} &nbsp;&middot;&nbsp; ${link(opts.links.unsubscribeUrl, "Unsubscribe")}`
    : "";

  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8" /><meta name="viewport" content="width=device-width,initial-scale=1" />
<meta name="color-scheme" content="light" /><meta name="supported-color-schemes" content="light" /><title></title></head>
<body style="margin:0;padding:0;background:${C.page};">
<div style="display:none;max-height:0;overflow:hidden;opacity:0;">${esc(opts.preview)}</div>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" bgcolor="${C.page}" style="background:${C.page};">
<tr><td align="center" style="padding:32px 12px;">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" bgcolor="${C.card}" style="max-width:600px;background:${C.card};border:1px solid ${C.line};border-radius:8px;">
<tr><td style="padding:26px 32px 18px;border-bottom:1px solid ${C.line};font-family:${FONT};font-size:20px;line-height:1;font-weight:600;letter-spacing:-0.02em;color:${C.ink};">bydel<span style="color:${C.signal};">&#8226;</span></td></tr>
${opts.banner ? `<tr><td style="padding:20px 32px 0;">${opts.banner}</td></tr>` : ""}
<tr><td style="padding:24px 32px 8px;font-family:${FONT};color:${C.text};">${opts.body}</td></tr>
<tr><td style="padding:20px 32px 28px;">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0"><tr><td style="border-top:1px solid ${C.line};padding-top:16px;font-family:${FONT};font-size:12.5px;line-height:1.7;color:${C.muted};">
${reason}${links}
<br /><span style="color:${C.muted};">${esc(opts.footerAddress)}</span>
</td></tr></table>
</td></tr>
</table>
</td></tr></table></body></html>`;
}

/** A button that survives Outlook: a filled table cell around the link. */
function button(label: string, href: string): string {
  return `<table role="presentation" cellpadding="0" cellspacing="0" border="0" style="margin:24px 0 20px;"><tr>
<td bgcolor="${C.ink}" style="background:${C.ink};border-radius:5px;">
<a href="${esc(href)}" style="display:inline-block;padding:13px 22px;font-family:${FONT};font-size:15px;font-weight:600;line-height:1.2;color:#ffffff;text-decoration:none;border-radius:5px;">${esc(label)}</a>
</td></tr></table>`;
}

export function renderEmail(input: EmailInput): { subject: string; html: string; text: string } {
  const subject = oneLine(input.subject, 200);
  const preview = oneLine(input.preview ?? "", 250);
  const greeting =
    input.name && input.name.trim()
      ? `<p style="margin:0 0 16px;font-size:16px;line-height:1.6;color:${C.text}">Hi ${esc(input.name)},</p>`
      : "";

  const banner = input.test
    ? `<p style="margin:0;font-family:${MONO};font-size:11px;letter-spacing:0.1em;color:#7a4f06;background:#fbf3e2;border:1px solid #ecd3a4;padding:8px 12px;border-radius:5px;">TEST SEND &middot; not sent to subscribers</p>`
    : "";

  const manage = input.manageUrl ?? "https://example.com/subscribe/manage";
  const unsub = input.unsubscribeUrl ?? "https://example.com/subscribe/unsubscribe";

  const html = shell({
    preview,
    banner,
    body: `${greeting}${renderMarkdown(input.markdown)}`,
    footerAddress: input.footerAddress,
    links: { manageUrl: manage, unsubscribeUrl: unsub },
  });

  const text = [
    input.name ? `Hi ${input.name},` : "",
    renderText(input.markdown),
    "",
    "—",
    "You are getting this because you subscribed at example.com.",
    `Change what you get: ${manage}`,
    `Unsubscribe: ${unsub}`,
    input.footerAddress,
  ]
    .filter(Boolean)
    .join("\n");

  return { subject, html, text };
}

/**
 * What a click also allows when an app made the sign-up (16.8). Shown to the holder of the emailed link
 * only, in the same words in the emails and on the page.
 */
export const APP_SIGNUP_NOTE =
  "The app this sign-up came from can then see and end your subscription, and is counted as one of your devices.";

/**
 * The built-in confirmation email, used when a project has no custom "confirm" template. The admin
 * template preview renders the same thing, so "built-in wording" there is exactly what is sent.
 */
export function renderBuiltinConfirmEmail(opts: {
  wordmark: string;
  confirmUrl: string;
  footerAddress: string;
  fromApp?: boolean;
}): { subject: string; html: string; text: string } {
  const subject = `Confirm your ${opts.wordmark} subscription`;
  const rendered = renderSystemEmail({
    heading: subject,
    body: `One click and you are on the list. ${opts.fromApp ? `${APP_SIGNUP_NOTE} ` : ""}If you did not ask for this, ignore the email and nothing happens.`,
    actionLabel: "Confirm subscription",
    actionUrl: opts.confirmUrl,
    footnote: "This link works for 7 days.",
    footerAddress: opts.footerAddress,
    reason: `You asked to confirm this address for ${opts.wordmark} news.`,
  });
  return { subject, ...rendered };
}

/** Confirmation, welcome, and "already subscribed" messages are built here too. */
export function renderSystemEmail(opts: {
  heading: string;
  body: string;
  actionLabel?: string;
  actionUrl?: string;
  footnote?: string;
  footerAddress: string;
  /** Why this message was sent; system mail has no preference links. */
  reason?: string;
}): { html: string; text: string } {
  const action = opts.actionLabel && opts.actionUrl ? button(opts.actionLabel, opts.actionUrl) : "";

  const body =
    `<h1 style="margin:0 0 14px;font-family:${FONT};font-size:24px;line-height:1.25;font-weight:600;letter-spacing:-0.01em;color:${C.ink};">${esc(opts.heading)}</h1>` +
    `<p style="margin:0 0 12px;font-size:16px;line-height:1.62;color:${C.text}">${esc(opts.body)}</p>` +
    action +
    (opts.footnote
      ? `<p style="margin:0;font-size:13px;line-height:1.6;color:${C.muted}">${esc(opts.footnote)}</p>`
      : "");

  const html = shell({
    preview: "",
    body,
    footerAddress: opts.footerAddress,
    reason: opts.reason ?? "You asked Bydel to send this email.",
    links: null,
  });

  const text = [
    opts.heading,
    "",
    opts.body,
    opts.actionUrl ?? "",
    opts.footnote ?? "",
    "",
    opts.reason ?? "You asked Bydel to send this email.",
    opts.footerAddress,
  ]
    .filter(Boolean)
    .join("\n");
  return { html, text };
}
