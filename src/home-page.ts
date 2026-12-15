// Instance public landing page at `/` (design/14-self-hosting.md 14.8).
//
// A static, accessible page with no scripts and no inline styles: it links one same-origin
// stylesheet (`/home.css`, built from the public page tokens) and is sent with
// HOME_SECURITY_HEADERS. By default it shows only the instance name, one line of text,
// Subscribe/Manage/Docs links, and the permanent "Built with Bydel" footer. Projects are
// never listed unless an admin explicitly turns on `list_on_home` for that project.

import { esc } from "./http";
import { BLIP, BYDEL_SOURCE_URL, PUBLIC_PAGE_CSS } from "./pages";

/** Where the landing page stylesheet is served (shares the public page design tokens). */
export const HOME_CSS_PATH = "/home.css";

/** `instance_defaults` key storing JSON-serialized `LandingPageSettings`. */
export const LANDING_PAGE_DEFAULT_KEY = "landing_page";

export const LANDING_PAGE_TITLE_MAX = 120;
export const LANDING_PAGE_TEXT_MAX = 280;

export const DEFAULT_LANDING_PAGE_TEXT = "Subscribe for updates or manage your email preferences.";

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
.page { display: flex; flex-direction: column; padding-top: 72px; }
.page main { flex: 1 0 auto; }
.eyebrow { display: flex; align-items: center; gap: 8px; margin: 0 0 12px; }
.eyebrow svg { width: 26px; height: 12px; color: var(--signal); overflow: visible; }
.home-lede { margin-bottom: 0; overflow-wrap: anywhere; }
.home-nav { margin-top: 24px; }
.signups { position: relative; margin-top: 28px; }
.signups::before { content: ""; position: absolute; left: -32px; top: 8px; width: 7px; height: 7px; border-radius: 50%; background: var(--bg); box-shadow: inset 0 0 0 1.5px var(--line-2); }
.signups h2 { margin: 0 0 10px; font-family: var(--font-mono); font-size: 10.5px; font-weight: 500; letter-spacing: 0.1em; text-transform: uppercase; color: var(--muted); }
.signup-list { list-style: none; margin: 0; padding: 0; border: 1px solid var(--line-2); border-radius: 8px; background: var(--surface); overflow: hidden; }
.signup-list li + li { border-top: 1px solid var(--line); }
.signup-list a { display: flex; align-items: center; justify-content: space-between; gap: 16px; min-height: 48px; padding: 10px 16px; color: var(--ink); text-decoration: none; }
.signup-list a:hover { background: var(--signal-wash); color: var(--ink); }
.signup-list a:focus-visible { outline-offset: -2px; border-radius: 0; }
.signup-name { overflow-wrap: anywhere; font-weight: 500; }
.signup-go { flex-shrink: 0; font-family: var(--font-mono); font-size: 12px; color: var(--muted); }
.signup-list a:hover .signup-go { color: var(--signal); }
.page > .foot { margin-top: 40px; }
@media (max-width: 480px) {
  .page { padding-top: 40px; }
  .signups::before { left: -23px; }
}
`;

/** The `/home.css` stylesheet: the public page tokens and components plus the landing page layout. */
export const HOME_CSS = `${PUBLIC_PAGE_CSS}${HOME_EXTRA_CSS}`;

export function homePage(opts: {
  instanceName: string;
  settings: LandingPageSettings;
  subscribeHref: string;
  manageHref: string;
  projects: HomeListedProject[];
}): string {
  const title = (opts.settings.title ?? opts.instanceName).trim() || "Bydel";
  const text = (opts.settings.text ?? DEFAULT_LANDING_PAGE_TEXT).trim() || DEFAULT_LANDING_PAGE_TEXT;

  const links: string[] = [];
  if (opts.settings.show_subscribe) {
    links.push(`<a class="button" href="${esc(opts.subscribeHref)}">Subscribe</a>`);
  }
  if (opts.settings.show_manage) {
    links.push(`<a class="button quiet" href="${esc(opts.manageHref)}">Manage subscription</a>`);
  }
  if (opts.settings.show_docs) {
    links.push(`<a class="button quiet" href="/docs">Docs</a>`);
  }

  const nav = links.length
    ? `
        <nav class="actions home-nav" aria-label="Quick links">
          ${links.join("\n          ")}
        </nav>`
    : "";

  const signups = opts.projects.length
    ? `
    <section class="signups" aria-labelledby="signups-title">
      <h2 id="signups-title">Public lists</h2>
      <ul class="signup-list">
        ${opts.projects
          .map(
            (p) =>
              `<li><a href="${esc(p.href)}"><span class="signup-name">${esc(p.label)}</span><span class="signup-go">Subscribe <span aria-hidden="true">&rarr;</span></span></a></li>`,
          )
          .join("\n        ")}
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
  <div class="page">
    <main>
      <section class="panel" aria-labelledby="home-title">
        <p class="caption eyebrow">${BLIP}<span>Bydel</span></p>
        <h1 id="home-title">${esc(title)}</h1>
        <p class="home-lede">${esc(text)}</p>${nav}
      </section>${signups}
    </main>
    <footer class="foot"><a href="${BYDEL_SOURCE_URL}">Built with Bydel</a></footer>
  </div>
</body>
</html>`;
}
