// Instance home page (design/14-self-hosting.md 14.8): what the instance's own address shows at `/`.
//
// A static page with no scripts and no inline styles: it links one same-origin stylesheet
// (`/home.css`, built from the public page tokens) and is sent with HOME_SECURITY_HEADERS.
// It shows only the instance name and the projects whose owners turned on `list_on_home`.

import { esc } from "./http";
import { BLIP, PUBLIC_PAGE_CSS } from "./pages";

/** Where the home page stylesheet is served (by the Worker, so it shares the public page tokens). */
export const HOME_CSS_PATH = "/home.css";

/** Bydel's public source repository, linked in the footer (AGPL-3.0 section 13). */
export const BYDEL_SOURCE_URL = "https://github.com/Rishi-Bhati/bydel";

export interface HomeListedProject {
  /** Public name, the project's brand wordmark. */
  label: string;
  /** Hosted signup page path on this instance. */
  href: string;
}

const HOME_EXTRA_CSS = `
.page { display: flex; flex-direction: column; padding-top: 72px; }
.page main { flex: 1 0 auto; }
.eyebrow { display: flex; align-items: center; gap: 8px; margin: 0 0 12px; }
.eyebrow svg { width: 26px; height: 12px; color: var(--signal); overflow: visible; }
.home-lede { margin-bottom: 0; }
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

/** The `/home.css` stylesheet: the public page tokens and components plus the home page layout. */
export const HOME_CSS = `${PUBLIC_PAGE_CSS}${HOME_EXTRA_CSS}`;

export function homePage(opts: { instanceName: string; projects: HomeListedProject[] }): string {
  const name = opts.instanceName.trim() || "Bydel";
  const signups = opts.projects.length
    ? `
    <section class="signups" aria-labelledby="signups-title">
      <h2 id="signups-title">Sign up</h2>
      <ul class="signup-list">
        ${opts.projects
          .map(
            (p) =>
              `<li><a href="${esc(p.href)}"><span class="signup-name">${esc(p.label)}</span><span class="signup-go">Signup page <span aria-hidden="true">&rarr;</span></span></a></li>`,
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
  <title>${esc(name)}</title>
  <meta name="description" content="This server runs Bydel, a self-hosted email engine." />
  <link rel="icon" type="image/svg+xml" href="/admin/favicon.svg" />
  <link rel="stylesheet" href="${HOME_CSS_PATH}" />
</head>
<body>
  <div class="page">
    <main>
      <section class="panel" aria-labelledby="home-title">
        <p class="caption eyebrow">${BLIP}<span>Bydel</span></p>
        <h1 id="home-title">${esc(name)}</h1>
        <p class="home-lede">This server runs Bydel, a self-hosted email engine.</p>
        <nav class="actions home-nav" aria-label="Instance">
          <a class="button" href="/docs">Read the docs</a>
          <a class="button quiet" href="/admin">Admin</a>
        </nav>
      </section>${signups}
    </main>
    <footer class="foot"><a href="${BYDEL_SOURCE_URL}">Bydel on GitHub</a><span>Free software under the AGPL-3.0.</span></footer>
  </div>
</body>
</html>`;
}
