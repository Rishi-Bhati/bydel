// Instance public landing page at `/` (design/14-self-hosting.md 14.8).
//
// A static, accessible page with no scripts and no inline styles: it links one same-origin
// stylesheet (`/home.css`, built from the public page tokens) and is sent with
// HOME_SECURITY_HEADERS. It shows a header with the instance name, a hero (title, one line of
// text, Subscribe button), a "Start here" row of Subscribe/Manage/Docs cards, a short "How it
// works" strip, the optional "Public lists", and the permanent "Built with Bydel" footer. Each
// action, card and step respects its show_* toggle. Projects are never listed unless an admin
// explicitly turns on `list_on_home` for that project.

import { esc } from "./http";
import { BLIP, BYDEL_SOURCE_URL, PUBLIC_PAGE_CSS } from "./pages";

/** Where the landing page stylesheet is served (shares the public page design tokens). */
export const HOME_CSS_PATH = "/home.css";

/** `instance_defaults` key storing JSON-serialized `LandingPageSettings`. */
export const LANDING_PAGE_DEFAULT_KEY = "landing_page";

export const LANDING_PAGE_TITLE_MAX = 120;
export const LANDING_PAGE_TEXT_MAX = 280;

export const DEFAULT_LANDING_PAGE_TEXT = "Subscribe for updates or manage your email preferences.";

/**
 * The default line of text, matched to the visible actions so it never mentions one an admin
 * hid. A custom `text` is always shown exactly as set.
 */
export function defaultLandingPageText(s: Pick<LandingPageSettings, "show_subscribe" | "show_manage">): string {
  if (s.show_subscribe && s.show_manage) return DEFAULT_LANDING_PAGE_TEXT;
  if (s.show_subscribe) return "Subscribe for updates by email.";
  if (s.show_manage) return "Manage your email preferences.";
  return "Updates by email.";
}

export interface LandingPageSettings {
  enabled: boolean;
  title: string | null;
  text: string | null;
  show_subscribe: boolean;
  show_manage: boolean;
  show_docs: boolean;
}

export const DEFAULT_LANDING_PAGE_SETTINGS: LandingPageSettings = {
  enabled: true,
  title: null,
  text: null,
  show_subscribe: true,
  show_manage: true,
  show_docs: true,
};

export interface HomeListedProject {
  /** Public name, the project's brand wordmark or name. */
  label: string;
  /** Hosted signup page path on this instance. */
  href: string;
}

/** Parse a stored `instance_defaults.landing_page` value safely, falling back to defaults. */
export function parseLandingPageSettings(raw: unknown): LandingPageSettings {
  let obj: Record<string, unknown> | null = null;
  if (typeof raw === "string" && raw.trim()) {
    try {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        obj = parsed as Record<string, unknown>;
      }
    } catch {
      // Fall back to defaults on corrupt stored JSON.
    }
  } else if (raw && typeof raw === "object" && !Array.isArray(raw)) {
    obj = raw as Record<string, unknown>;
  }
  if (!obj) return { ...DEFAULT_LANDING_PAGE_SETTINGS };

  const cleanLine = (val: unknown, max: number): string | null => {
    if (typeof val !== "string") return null;
    const trimmed = val.trim();
    if (!trimmed || /[\r\n\0]/.test(trimmed)) return null;
    return trimmed.slice(0, max);
  };

  return {
    enabled: typeof obj.enabled === "boolean" ? obj.enabled : DEFAULT_LANDING_PAGE_SETTINGS.enabled,
    title: cleanLine(obj.title, LANDING_PAGE_TITLE_MAX),
    text: cleanLine(obj.text, LANDING_PAGE_TEXT_MAX),
    show_subscribe:
      typeof obj.show_subscribe === "boolean"
        ? obj.show_subscribe
        : DEFAULT_LANDING_PAGE_SETTINGS.show_subscribe,
    show_manage:
      typeof obj.show_manage === "boolean"
        ? obj.show_manage
        : DEFAULT_LANDING_PAGE_SETTINGS.show_manage,
    show_docs:
      typeof obj.show_docs === "boolean" ? obj.show_docs : DEFAULT_LANDING_PAGE_SETTINGS.show_docs,
  };
}

export type LandingPageValidationResult =
  | { ok: true; value: LandingPageSettings }
  | { ok: false; code: string; message: string };

/**
 * Validate a partial or full `landing_page` settings update against `base`.
 * Unknown keys (including any attempt to remove or alter the footer) are ignored and never stored.
 */
export function validateLandingPagePatch(
  input: unknown,
  base: LandingPageSettings = DEFAULT_LANDING_PAGE_SETTINGS,
): LandingPageValidationResult {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    return {
      ok: false,
      code: "invalid_landing_page",
      message: "landing_page must be an object.",
    };
  }
  const obj = input as Record<string, unknown>;
  const next: LandingPageSettings = { ...base };

  if (obj.enabled !== undefined) {
    if (typeof obj.enabled !== "boolean") {
      return { ok: false, code: "invalid_landing_page", message: "landing_page.enabled must be a boolean." };
    }
    next.enabled = obj.enabled;
  }

  if (obj.title !== undefined) {
    if (obj.title === null) {
      next.title = null;
    } else if (typeof obj.title !== "string") {
      return {
        ok: false,
        code: "invalid_landing_page_title",
        message: "landing_page.title must be a string or null.",
      };
    } else {
      const trimmed = obj.title.trim();
      if (!trimmed) {
        next.title = null;
      } else if (/[\r\n\0]/.test(trimmed)) {
        return {
          ok: false,
          code: "invalid_landing_page_title",
          message: "landing_page.title must be a single line of plain text.",
        };
      } else if (trimmed.length > LANDING_PAGE_TITLE_MAX) {
        return {
          ok: false,
          code: "invalid_landing_page_title",
          message: `landing_page.title must be at most ${LANDING_PAGE_TITLE_MAX} characters.`,
        };
      } else {
        next.title = trimmed;
      }
    }
  }

  if (obj.text !== undefined) {
    if (obj.text === null) {
      next.text = null;
    } else if (typeof obj.text !== "string") {
      return {
        ok: false,
        code: "invalid_landing_page_text",
        message: "landing_page.text must be a string or null.",
      };
    } else {
      const trimmed = obj.text.trim();
      if (!trimmed) {
        next.text = null;
      } else if (/[\r\n\0]/.test(trimmed)) {
        return {
          ok: false,
          code: "invalid_landing_page_text",
          message: "landing_page.text must be a single line of plain text.",
        };
      } else if (trimmed.length > LANDING_PAGE_TEXT_MAX) {
        return {
          ok: false,
          code: "invalid_landing_page_text",
          message: `landing_page.text must be at most ${LANDING_PAGE_TEXT_MAX} characters.`,
        };
      } else {
        next.text = trimmed;
      }
    }
  }

  for (const key of ["show_subscribe", "show_manage", "show_docs"] as const) {
    if (obj[key] !== undefined) {
      if (typeof obj[key] !== "boolean") {
        return {
          ok: false,
          code: "invalid_landing_page",
          message: `landing_page.${key} must be a boolean.`,
        };
      }
      next[key] = obj[key];
    }
  }

  return { ok: true, value: next };
}

const HOME_EXTRA_CSS = `
.skip-link { position: absolute; left: 16px; top: -48px; z-index: 10; padding: 8px 14px; border-radius: 5px; background: var(--ink); color: var(--on-ink); font-size: 14px; font-weight: 500; text-decoration: none; }
.skip-link:focus, .skip-link:focus-visible { top: 12px; color: var(--on-ink); }
.page.home { display: flex; flex-direction: column; max-width: 1040px; padding-top: 28px; padding-bottom: 40px; }
.page.home main { flex: 1 0 auto; }
.home-top { margin-bottom: 40px; padding-bottom: 18px; border-bottom: 1px solid var(--line); }
.home-top .wordmark { display: inline; min-width: 0; overflow-wrap: anywhere; line-height: 1.25; }
.home-top .wordmark svg { display: inline-block; margin-left: 7px; vertical-align: -1px; }
.home-top .caption { flex-shrink: 0; }
.hero { padding: 56px 48px 52px; }
.hero::before { left: -32px; top: 63px; }
.hero::after { content: ""; position: absolute; inset: 0 0 0 46%; background-image: linear-gradient(var(--line) 1px, transparent 1px), linear-gradient(90deg, var(--line) 1px, transparent 1px); background-size: 28px 28px; background-position: -1px -1px; border-radius: 0 7px 7px 0; -webkit-mask-image: linear-gradient(90deg, transparent, #000 55%); mask-image: linear-gradient(90deg, transparent, #000 55%); pointer-events: none; }
.hero-body { position: relative; z-index: 1; max-width: 600px; }
.eyebrow { display: flex; align-items: center; gap: 8px; margin: 0 0 18px; }
.eyebrow svg { width: 26px; height: 12px; color: var(--signal); overflow: visible; }
.hero h1 { margin: 0 0 18px; font-size: 52px; font-weight: 400; line-height: 1.04; letter-spacing: -0.035em; color: var(--ink); overflow-wrap: anywhere; }
.home-lede { max-width: 52ch; margin: 0; font-size: 18px; line-height: 1.55; overflow-wrap: anywhere; }
.hero-actions { margin-top: 32px; }
.hero-trace { position: absolute; z-index: 1; right: 40px; top: 50%; width: 300px; height: 112px; transform: translateY(-50%); color: var(--signal); overflow: visible; pointer-events: none; }
.hero-trace .trace-base { stroke: var(--line-2); }
.hero-trace .trace-ring { fill: var(--surface); stroke: currentColor; }
.home-section { position: relative; margin-top: 56px; }
.home-section::before { content: ""; position: absolute; left: -32px; top: 6px; width: 7px; height: 7px; border-radius: 50%; background: var(--bg); box-shadow: inset 0 0 0 1.5px var(--line-2); }
.section-title { display: flex; align-items: center; gap: 14px; margin: 0 0 16px; font-family: var(--font-mono); font-size: 10.5px; font-weight: 500; letter-spacing: 0.1em; line-height: 1.6; text-transform: uppercase; color: var(--muted); }
.section-title::after { content: ""; flex: 1; border-top: 1px solid var(--line); }
.feature-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(230px, 1fr)); gap: 16px; margin: 0; padding: 0; list-style: none; }
.feature-grid.count-1 { max-width: 520px; }
.feature { position: relative; display: flex; flex-direction: column; min-height: 100%; padding: 24px 24px 20px; border: 1px solid var(--line-2); border-radius: 8px; background: var(--surface); }
.feature:hover { border-color: var(--control); }
.feature-icon { display: inline-flex; align-items: center; justify-content: center; width: 40px; height: 40px; margin-bottom: 18px; border-radius: 6px; background: var(--signal-wash); color: var(--signal); }
.feature-icon svg { width: 20px; height: 20px; }
.feature h3 { margin: 0 0 8px; font-family: var(--font-display); font-size: 20px; font-weight: 500; line-height: 1.25; letter-spacing: -0.015em; }
.feature-link { color: var(--ink); text-decoration: none; }
.feature-link::after { content: ""; position: absolute; inset: 0; border-radius: 8px; }
.feature-link:hover { color: var(--ink); }
.feature p { flex: 1 0 auto; margin: 0 0 18px; font-size: 15px; line-height: 1.55; }
.feature-go { font-family: var(--font-mono); font-size: 12px; color: var(--muted); }
.feature:hover .feature-go { color: var(--signal); }
.feature:has(.feature-link:focus-visible) { outline: 2px solid var(--signal); outline-offset: 2px; }
.feature .feature-link:focus-visible { outline: none; }
@supports not selector(:has(*)) { .feature .feature-link:focus-visible { outline: 2px solid var(--signal); } }
.step-list { display: grid; grid-template-columns: repeat(auto-fit, minmax(200px, 1fr)); margin: 0; padding: 0; list-style: none; border: 1px solid var(--line-2); border-radius: 8px; background: var(--surface); counter-reset: step; overflow: hidden; }
.step { display: flex; gap: 14px; padding: 20px 24px; counter-increment: step; }
.step + .step { border-left: 1px solid var(--line); }
.step::before { content: "0" counter(step); flex-shrink: 0; min-width: 22px; padding-top: 2px; font-family: var(--font-mono); font-size: 12px; font-weight: 500; color: var(--signal); }
.step strong { display: block; margin-bottom: 2px; font-size: 15px; }
.step span { display: block; color: var(--ink-2); font-size: 14.5px; line-height: 1.5; }
.signup-list { display: grid; grid-template-columns: repeat(auto-fill, minmax(300px, 1fr)); gap: 10px; margin: 0; padding: 0; list-style: none; }
.signup-list a { display: flex; align-items: center; justify-content: space-between; gap: 16px; min-height: 56px; padding: 12px 18px; border: 1px solid var(--line-2); border-radius: 8px; background: var(--surface); color: var(--ink); text-decoration: none; }
.signup-list a:hover { border-color: var(--signal); background: var(--signal-wash); color: var(--ink); }
.signup-name { display: flex; align-items: center; gap: 12px; min-width: 0; overflow-wrap: anywhere; font-weight: 500; }
.signup-name::before { content: ""; flex-shrink: 0; width: 6px; height: 6px; border-radius: 50%; background: var(--signal); }
.signup-go { flex-shrink: 0; font-family: var(--font-mono); font-size: 12px; color: var(--muted); }
.signup-list a:hover .signup-go { color: var(--signal); }
.page.home > .foot { align-items: center; margin-top: 72px; padding-top: 20px; border-top: 1px solid var(--line); }
@media (max-width: 760px) {
  .hero { padding: 40px 32px 36px; }
  .hero::before { top: 47px; }
  .hero::after { inset: 0 0 45% 30%; -webkit-mask-image: linear-gradient(200deg, #000, transparent 70%); mask-image: linear-gradient(200deg, #000, transparent 70%); }
  .hero-trace { display: none; }
  .hero h1 { font-size: 40px; }
  .step + .step { border-left: 0; border-top: 1px solid var(--line); }
}
@media (max-width: 480px) {
  .page.home { padding-top: 16px; padding-bottom: 32px; }
  .home-top { margin-bottom: 28px; padding-bottom: 14px; }
  .home-top .wordmark { font-size: 19px; }
  .hero { padding: 30px 20px 26px; }
  .hero::before { left: -23px; top: 37px; }
  .hero h1 { font-size: 34px; }
  .home-lede { font-size: 16.5px; }
  .hero-actions .button { flex: 1 1 auto; }
  .home-section { margin-top: 40px; }
  .home-section::before { left: -23px; }
  .feature { padding: 20px 20px 18px; }
  .feature-icon { margin-bottom: 14px; }
  .step { padding: 16px 18px; }
  .signup-list { grid-template-columns: 1fr; }
  .page.home > .foot { margin-top: 48px; }
}
`;

/** The `/home.css` stylesheet: the public page tokens and components plus the landing page layout. */
export const HOME_CSS = `${PUBLIC_PAGE_CSS}${HOME_EXTRA_CSS}`;

// Decorative inline icons (no external images). All are aria-hidden and use currentColor.
const svgIcon = (body: string): string =>
  `<svg viewBox="0 0 24 24" aria-hidden="true" focusable="false" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round">${body}</svg>`;

const ICON_SUBSCRIBE = svgIcon(
  '<rect x="3" y="5" width="18" height="14" rx="2"/><path d="m3.5 6.5 8.5 6.5 8.5-6.5"/>',
);
const ICON_MANAGE = svgIcon(
  '<path d="M4 7h9M17 7h3M4 17h3M11 17h9"/><circle cx="15" cy="7" r="2"/><circle cx="9" cy="17" r="2"/>',
);
const ICON_DOCS = svgIcon(
  '<path d="M4 5.5A1.5 1.5 0 0 1 5.5 4H11v16H5.5A1.5 1.5 0 0 1 4 18.5z"/><path d="M20 5.5A1.5 1.5 0 0 0 18.5 4H13v16h5.5a1.5 1.5 0 0 0 1.5-1.5z"/>',
);

// A large, quiet version of the BLIP signal trace drawn across the hero (decorative only).
const HERO_TRACE =
  '<svg class="hero-trace" viewBox="0 0 300 112" aria-hidden="true" focusable="false" fill="none" stroke-linecap="round" stroke-linejoin="round"><path class="trace-base" d="M0 64h300" stroke-width="1" stroke-dasharray="2 5"/><path d="M0 64h96l14-36 22 70 16-46 10 12h84" stroke="currentColor" stroke-width="2"/><circle class="trace-ring" cx="252" cy="64" r="7" stroke-width="2"/><circle cx="252" cy="64" r="2.5" fill="currentColor"/></svg>';

interface HomeFeature {
  title: string;
  href: string;
  blurb: string;
  go: string;
  icon: string;
}

interface HomeStep {
  title: string;
  body: string;
}

export function homePage(opts: {
  instanceName: string;
  settings: LandingPageSettings;
  subscribeHref: string;
  manageHref: string;
  projects: HomeListedProject[];
}): string {
  const { settings } = opts;
  const instanceName = opts.instanceName.trim() || "Bydel";
  const title = (settings.title ?? instanceName).trim() || "Bydel";
  const fallbackText = defaultLandingPageText(settings);
  const text = (settings.text ?? fallbackText).trim() || fallbackText;

  // Every action, card and step below is gated by its own show_* toggle: a hidden action never
  // appears anywhere on the page. The copy is deliberately generic so it is true on any instance.
  const features: HomeFeature[] = [];
  if (settings.show_subscribe) {
    features.push({
      title: "Subscribe",
      href: opts.subscribeHref,
      blurb: "Add your email address to start receiving updates.",
      go: "Sign up",
      icon: ICON_SUBSCRIBE,
    });
  }
  if (settings.show_manage) {
    features.push({
      title: "Manage subscription",
      href: opts.manageHref,
      blurb: "Change what you receive or unsubscribe with the personal link in any update email.",
      go: "Open preferences",
      icon: ICON_MANAGE,
    });
  }
  if (settings.show_docs) {
    features.push({
      title: "Docs",
      href: "/docs",
      blurb: "Read the Bydel user guide to learn how this service works.",
      go: "Read the guide",
      icon: ICON_DOCS,
    });
  }

  const steps: HomeStep[] = [];
  if (settings.show_subscribe) {
    steps.push({ title: "Subscribe", body: "Sign up with your email address." });
  }
  steps.push({ title: "Get updates", body: "Emails arrive when there is something new to share." });
  if (settings.show_manage) {
    steps.push({
      title: "Stay in control",
      body: "Use the link in any update email to change or stop them.",
    });
  }

  const heroCta = settings.show_subscribe
    ? `
          <p class="actions hero-actions"><a class="button" href="${esc(opts.subscribeHref)}">Subscribe</a></p>`
    : "";

  const featureNav = features.length
    ? `
      <nav class="home-section features" aria-labelledby="features-title">
        <h2 class="section-title" id="features-title">Start here</h2>
        <ul class="feature-grid count-${features.length}">
          ${features
            .map(
              (f) => `<li class="feature">
            <span class="feature-icon">${f.icon}</span>
            <h3><a class="feature-link" href="${esc(f.href)}">${esc(f.title)}</a></h3>
            <p>${esc(f.blurb)}</p>
            <span class="feature-go" aria-hidden="true">${esc(f.go)} &rarr;</span>
          </li>`,
            )
            .join("\n          ")}
        </ul>
      </nav>`
    : "";

  // A single step is not a "how it works" sequence, so the strip needs at least two.
  const stepStrip =
    steps.length >= 2
      ? `
      <section class="home-section steps" aria-labelledby="steps-title">
        <h2 class="section-title" id="steps-title">How it works</h2>
        <ol class="step-list">
          ${steps.map((s) => `<li class="step"><div><strong>${esc(s.title)}</strong><span>${esc(s.body)}</span></div></li>`).join("\n          ")}
        </ol>
      </section>`
      : "";

  const signups = opts.projects.length
    ? `
      <section class="home-section signups" aria-labelledby="signups-title">
        <h2 class="section-title" id="signups-title">Public lists</h2>
        <ul class="signup-list">
          ${opts.projects
            .map(
              (p) =>
                `<li><a href="${esc(p.href)}"><span class="signup-name">${esc(p.label)}</span><span class="signup-go">Subscribe <span aria-hidden="true">&rarr;</span></span></a></li>`,
            )
            .join("\n          ")}
        </ul>
      </section>`
    : "";

  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <meta name="robots" content="noindex" />
  <meta name="color-scheme" content="light dark" />
  <title>${esc(title)}</title>
  <meta name="description" content="${esc(text)}" />
  <link rel="icon" type="image/svg+xml" href="/admin/favicon.svg" />
  <link rel="stylesheet" href="${HOME_CSS_PATH}" />
</head>
<body>
  <a class="skip-link" href="#main">Skip to content</a>
  <div class="page home">
    <header class="brand home-top">
      <span class="wordmark">${esc(instanceName)}${BLIP}</span>
      <span class="caption">Email updates</span>
    </header>
    <main id="main">
      <section class="panel hero" aria-labelledby="home-title">
        <div class="hero-body">
          <p class="caption eyebrow">${BLIP}<span>Bydel</span></p>
          <h1 id="home-title">${esc(title)}</h1>
          <p class="home-lede">${esc(text)}</p>${heroCta}
        </div>
        ${HERO_TRACE}
      </section>${featureNav}${stepStrip}${signups}
    </main>
    <footer class="foot"><a href="${BYDEL_SOURCE_URL}">Built with Bydel</a><span>No scripts or tracking on this page.</span></footer>
  </div>
</body>
</html>`;
}
