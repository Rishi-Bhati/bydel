// Bydel admin: the Integrate page (C6, design 16.4) and the Security monitoring page (S5, design 17.3).

import { barRows, renderHourlyChart } from "./charts.js";
import {
  api,
  clearDirty,
  copyText,
  currentProject,
  errText,
  every,
  fmtDateTime,
  fmtNum,
  fmtRate,
  fmtWhen,
  href,
  ihref,
  load,
  markDirty,
  papi,
  projectUrl,
  queryString,
  render,
  state,
} from "./core.js";
import {
  dataTable,
  el,
  errorRow,
  fieldWrap,
  figure,
  confirmButton,
  icon,
  kvList,
  pageHeader,
  row,
  sectionHead,
  segmented,
  skeletonRows,
  emailPreviewFrame,
  switchControl,
  tag,
  toast,
} from "./ui.js";

const local = { surface: "dropin", hours: 24 };
export function resetSecurityScreens() { local.surface = "dropin"; keyDraft = null; }

function codeBlock(code, label) {
  return el("div", { class: "code-block" },
    el("div", { class: "code-head" }, el("span", { class: "caption" }, label), el("button", { type: "button", class: "btn btn-ghost btn-sm", onClick: () => copyText(code, toast) }, "Copy")),
    el("pre", { class: "code" }, el("code", {}, code)),
  );
}

// --- Integrate (16.4) --------------------------------------------------------

const SURFACES = [
  ["link", "Link"],
  ["dropin", "Drop-in form"],
  ["ownform", "Own form"],
  ["checkbox", "Signup checkbox"],
  ["npm", "npm"],
  ["rust", "Rust"],
  ["kotlin", "Kotlin"],
  ["api", "HTTP API"],
];

function snippets(url) {
  return {
    link: [
      ["Link to the hosted signup page", `${url}/subscribe`],
      ["HTML", `<a href="${url}/subscribe">Subscribe to updates</a>`],
    ],
    dropin: [
      ["Add once, anywhere in the page", `<script src="${url}/embed/v1.js" defer></script>`],
      ["Where the form goes", `<div data-bydel-form></div>`],
      ["Optional: hide fields, force a theme", `<div data-bydel-form data-name="off" data-theme="auto"></div>`],
    ],
    ownform: [
      ["Your form, with one attribute", `<form data-bydel action="${url}/v1/subscribe" method="post">\n  <input type="email" name="email" required>\n  <input type="text" name="name">\n  <button type="submit">Subscribe</button>\n</form>\n<script src="${url}/embed/v1.js" defer></script>`],
    ],
    checkbox: [
      ["In your own sign-up form", `<label>\n  <input type="checkbox" name="newsletter" value="yes">\n  Email me news and updates\n</label>`],
      ["On your server, after you create the account", `if (form.newsletter === "yes") {\n  // Never let a newsletter problem block the sign-up: log it and carry on.\n  const res = await fetch("${url}/v1/subscribers", {\n    method: "POST",\n    headers: {\n      "content-type": "application/json",\n      authorization: \`Bearer \${process.env.BYDEL_API_KEY}\`,\n    },\n    body: JSON.stringify({\n      email: user.email,\n      name: user.name,\n      // True only if your app has checked the address.\n      email_verified: user.emailVerified,\n      // Your label for the wording next to the box.\n      consent_version: "signup-checkbox-1",\n    }),\n    signal: AbortSignal.timeout(5000),\n  }).catch(() => null);\n  if (!res?.ok) console.error("Newsletter signup failed", res?.status, await res?.text());\n}`],
      ["The same call with npm install @bydel/client (0.2 or later)", `import { BydelServer } from "@bydel/client/server";\n\nconst bydel = new BydelServer({\n  projectUrl: "${url}",\n  apiKey: process.env.BYDEL_API_KEY,\n});\n\nawait bydel.subscribe({\n  email: user.email,\n  name: user.name,\n  emailVerified: user.emailVerified,\n  consentVersion: "signup-checkbox-1",\n});`],
      ["To show the choice in your account settings", `// null when the person is not on the list\nconst person = await bydel.get(user.email);`],
      ["When someone switches the newsletter off", `await bydel.unsubscribe(user.email);`],
      ["When someone deletes their account", `await bydel.delete(user.email);`],
    ],
    npm: [
      ["Install", "npm install @bydel/client"],
      ["Use", `import { Bydel, localStorageStorage } from "@bydel/client";\n\nconst bydel = new Bydel({\n  projectUrl: "${url}",\n  platform: "website",\n  storage: localStorageStorage(),\n});\n\nawait bydel.sync();\nconst result = await bydel.prompt.subscribe({ email, name });`],
    ],
    rust: [
      ["Cargo.toml", `[dependencies]\nbydel-client = { path = "../bydel/clients/rust", features = ["ureq"] }`],
      ["Use", `use bydel_client::{Bydel, FileStorage, SubscribeParams};\n\nlet mut bydel = Bydel::builder()\n    .project_url("${url}")\n    .platform("linux")\n    .version(env!("CARGO_PKG_VERSION"))\n    .storage(FileStorage::new(app_data_dir.join("bydel.json")))\n    .http(bydel_client::UreqClient::new())\n    .build();\n\nbydel.sync();\nlet result = bydel.prompt().subscribe(SubscribeParams::new(&email));`],
    ],
    kotlin: [
      ["settings.gradle.kts", `dependencyResolutionManagement {\n    repositories {\n        mavenCentral()\n        maven { url = uri("https://jitpack.io") }\n    }\n}`],
      ["build.gradle.kts", `dependencies {\n    implementation("com.github.Rishi-Bhati.bydel:bydel-client-android:kotlin-v0.1.0")\n}`],
      ["Use", `val bydel = BydelAndroid.create(\n    context = applicationContext,\n    projectUrl = "${url}",\n    buildChannel = BuildChannel.STABLE,\n)\n\nbydel.sync() // on a background thread\nval result = bydel.prompt.subscribe(SubscribeParams(email = email))`],
    ],
    api: [
      ["Public config (what a client reads first)", `curl ${url}/v1/config`],
      ["Subscribe", `curl -X POST ${url}/v1/subscribe \\\n  -H "Content-Type: application/json" \\\n  -d '{"email":"someone@example.com","platform":"linux"}'`],
      ["Everything else", "docs/guides/api.md and clients/openapi.yaml in the Bydel repository."],
    ],
  };
}

const SURFACE_NOTES = {
  link: "No code and no CORS. Works in a README, an app menu or an email signature.",
  dropin: "Renders in a shadow DOM, so your CSS cannot break it. Sites with a strict Content Security Policy add the project host to script-src and connect-src, or use the own-form or npm route.",
  ownform: "Without JavaScript the form posts to Bydel and comes back to your page (allowed websites only). With the script it submits in place and shows the result.",
  checkbox: "For products that already have their own sign-up and login. Your server tells Bydel who ticked the box; Bydel keeps no users or passwords. Needs an API key with the Subscribers permission.",
  npm: "Works in browsers, Node and Electron. The React component is in @bydel/client/react.",
  rust: "Not on crates.io yet: point the path at a checkout of the Bydel repository. No required HTTP dependency: enable the ureq feature or bring your own client.",
  kotlin: "Not on JitPack yet: build it from a checkout of the Bydel repository (the client SDKs guide shows how). Use the :core artifact for plain JVM apps.",
  api: "Any language. A client can be generated from the OpenAPI file.",
};

async function loadIntegrate(quiet = false) {
  await load("integrate", async () => {
    const prev = state.data.integrate || {};
    const [detail, requests, blocked, keys, categories] = await Promise.all([papi(""), papi("/public-requests?limit=20"), papi("/blocked-origins?limit=50"), papi("/send-keys"), papi("/categories")]);
    return { project: detail.project, requests: requests.rows, blocked: blocked.rows, keys: keys.rows,
      transactional: categories.rows.filter((c) => c.type === "transactional"),
      // The one-time plaintext goes away once its key is revoked: it is useless then.
      newKey: prev.newKey && keys.rows.some((k) => k.id === prev.newKey.id && k.active) ? prev.newKey : null, configTest: state.data.integrate?.configTest || null, confirmPreview: state.data.integrate?.confirmPreview || null };
  }, { quiet });
}

async function saveOrigins(origins, msg) {
  const p = state.data.integrate.project;
  try {
    await papi("", { method: "PATCH", body: { config: { cors_origins: origins } } });
    toast(msg, "success");
    await loadIntegrate(true);
  } catch (ex) { toast(errText(ex, "Could not save the allowed websites"), "error"); }
  return p;
}

const RESULT_TONE = (r) => (/^(ok|304|check_email|done|subscribed|pending)$/.test(r) ? "ok" : /rate|challenge|honeypot|timing|origin|disposable|closed/.test(r) ? "fail" : /invalid/.test(r) ? "wait" : "muted");

function liveTable(rows) {
  if (!rows.length) {
    return el("div", { class: "waiting" }, el("span", { class: "boot-node", "aria-hidden": "true" }), el("span", {}, "Waiting for the first request. Paste a snippet into your site or app and load it; the request shows up here within seconds."));
  }
  return dataTable([
    ["Time", false, (r) => el("span", { class: "cell-mono" }, fmtWhen(r.created_at))],
    ["Endpoint", false, (r) => el("span", { class: "cell-mono" }, r.endpoint)],
    ["Platform", false, (r) => el("span", { class: "cell-mono" }, r.platform || "—")],
    ["Version", false, (r) => el("span", { class: "cell-mono" }, r.version || "—")],
    ["Result", false, (r) => tag(r.result, RESULT_TONE(r.result))],
  ], rows, { caption: "Last public requests" });
}

// --- API keys (16.7) ----------------------------------------------------------

const PERMISSIONS = [
  ["subscribers", "Subscribers", "Add, look up, change and remove subscribers from your server."],
  ["send", "Send", "Send one-off email in the transactional categories you pick."],
];

/** What is typed into the new-key form, kept while the page re-renders. */
let keyDraft = null;
const newKeyDraft = () => ({ label: "", permissions: new Set(["subscribers"]), categories: new Set() });

function checkBlock(id, checked, title, note, onChange) {
  return el("label", { class: "check-block", for: id },
    el("input", { id, type: "checkbox", checked, onChange: (e) => onChange(e.currentTarget.checked) }),
    el("span", {}, title, note ? el("span", { class: "check-note" }, note) : null));
}

function keyForm(d) {
  keyDraft ??= newKeyDraft();
  const draft = keyDraft;
  const toggle = (set, value, on) => { if (on) set.add(value); else set.delete(value); };
  const err = el("p", { class: "field-error", role: "alert", id: "key-error" });
  /** Say what is wrong, mark the control and move there. */
  const refuse = (message, control) => {
    err.textContent = message;
    if (!control) return;
    control.setAttribute("aria-invalid", "true");
    control.setAttribute("aria-describedby", "key-error");
    control.focus();
  };
  const label = el("input", { id: "key-label", type: "text", maxlength: 100, "aria-required": "true", autocomplete: "off", placeholder: "App backend", value: draft.label, onInput: (e) => { draft.label = e.currentTarget.value; } });
  const cats = el("fieldset", { class: "check-group is-stacked", hidden: !draft.permissions.has("send") },
    el("legend", { class: "field-label" }, "Categories it may send"),
    d.transactional.length
      ? d.transactional.map((c) => checkBlock(`key-cat-${c.id}`, draft.categories.has(c.id), c.label, null, (on) => toggle(draft.categories, c.id, on)))
      : el("p", { class: "prose-note" }, "No transactional categories yet. Add one in ", el("a", { href: href("categories") }, "Categories"), " first."));
  const submit = el("button", { type: "submit", class: "btn btn-primary btn-sm" }, icon("plus"), "Create key");
  return el("form", { class: "stack measure", "aria-labelledby": "key-form-title", novalidate: true, onSubmit: async (e) => {
    e.preventDefault();
    err.textContent = "";
    for (const bad of e.currentTarget.querySelectorAll("[aria-invalid]")) bad.removeAttribute("aria-invalid");
    if (!draft.label.trim()) { refuse("Enter a label for the key.", label); return; }
    if (!draft.permissions.size) { refuse("Pick at least one permission.", document.getElementById("key-perm-subscribers")); return; }
    const send = draft.permissions.has("send");
    if (send && !draft.categories.size) { refuse("Pick at least one category this key may send.", cats.querySelector("input")); return; }
    submit.disabled = true;
    try {
      const res = await papi("/send-keys", { method: "POST", body: { label: draft.label.trim(), permissions: [...draft.permissions], ...(send ? { categories: [...draft.categories] } : {}) } });
      keyDraft = null;
      state.data.integrate.newKey = { id: res.api_key.id, label: res.api_key.label, key: res.key };
      toast("API key created.", "success");
      await loadIntegrate(true);
      document.getElementById("key-once-title")?.focus();
    } catch (ex) { err.textContent = errText(ex, "Could not create the key"); } finally { submit.disabled = false; }
  } },
    el("h3", { class: "caption", id: "key-form-title" }, "New key"),
    fieldWrap("key-label", "Label", label, "Where this key is used."),
    el("fieldset", { class: "check-group is-stacked" }, el("legend", { class: "field-label" }, "What it may do"),
      PERMISSIONS.map(([id, title, note]) => checkBlock(`key-perm-${id}`, draft.permissions.has(id), title, note, (on) => { toggle(draft.permissions, id, on); cats.hidden = !draft.permissions.has("send"); }))),
    cats,
    err,
    el("div", { class: "btn-group" }, submit));
}

function keysSection(d) {
  const labels = new Map(d.transactional.map((c) => [c.id, c.label]));
  const permWords = (k) => k.permissions.map((p) => (p === "send" ? `Send: ${k.categories.map((id) => labels.get(id) || id).join(", ")}` : "Subscribers")).join(" · ");
  const active = d.keys.filter((k) => k.active);
  return el("div", { class: "stack" },
    sectionHead("API keys", el("span", { class: "section-meta" }, `${active.length} active`)),
    el("p", { class: "prose-note" }, "For your own server only. Never put a key in a website, app or repository: anyone who has it can use it."),
    d.newKey ? el("div", { class: "alert is-ok measure", role: "status" }, el("div", { class: "stack" },
      el("p", { class: "alert-title", id: "key-once-title", tabindex: "-1" }, "Copy this key now. You will not see it again."),
      el("p", { class: "prose-note" }, `"${d.newKey.label}". Save it as BYDEL_API_KEY in your server's secrets.`),
      el("div", { class: "copy-field" }, el("code", { class: "mono" }, d.newKey.key), el("button", { type: "button", class: "btn btn-sm", onClick: () => copyText(d.newKey.key, toast) }, "Copy")),
      el("div", { class: "btn-group" }, el("button", { type: "button", class: "btn btn-sm", onClick: () => { d.newKey = null; render(); } }, "Dismiss")))) : null,
    d.keys.length ? dataTable([
      ["Key", false, (k) => el("div", {}, el("div", { class: "cell-primary" }, k.label), el("div", { class: "cell-secondary mono" }, `${k.key_prefix}…`))],
      ["May", false, (k) => el("span", {}, permWords(k))],
      ["Last used", false, (k) => el("span", { class: k.last_used_at ? "cell-mono" : "prose-note" }, k.last_used_at ? fmtWhen(k.last_used_at) : "Never")],
      ["Status", false, (k) => tag(k.active ? "active" : "revoked", k.active ? "ok" : "off")],
      ["", false, (k) => (k.active ? confirmButton({ label: "Revoke", ariaLabel: `Revoke ${k.label}`, prompt: `Revoke "${k.label}"?`, confirmLabel: "Revoke", small: true, onConfirm: async () => {
        try {
          await papi(`/send-keys/${encodeURIComponent(k.id)}/revoke`, { method: "POST", body: {} });
          toast(`Key "${k.label}" revoked.`, "success");
          await loadIntegrate(true);
        } catch (ex) { toast(errText(ex, "Revoke failed"), "error"); }
      } }) : "")],
    ], d.keys, { caption: "Project API keys" }) : null,
    keyForm(d));
}

/** Switch tabs; the page re-renders, so put the focus back on the tab. */
function pickSurface(id) {
  local.surface = id;
  render();
  document.getElementById(`surface-tab-${id}`)?.focus();
}

export const integrateScreen = {
  load: async () => {
    await loadIntegrate();
    const pid = state.projectId;
    every(10_000, async () => {
      if (state.route.section !== "integrate" || state.projectId !== pid || document.hidden) return;
      try {
        const res = await papi("/public-requests?limit=20");
        if (state.data.integrate && !state.data.integrate.error) {
          state.data.integrate.requests = res.rows;
          document.getElementById("live-slot")?.replaceChildren(liveTable(res.rows));
          const stamp = document.getElementById("live-stamp");
          if (stamp) stamp.textContent = `checked ${new Date().toISOString().slice(11, 19)} UTC`;
        }
      } catch { /* next tick */ }
    });
  },
  render(canvas) {
    const d = state.data.integrate;
    canvas.appendChild(pageHeader("LINK", "Integrate", el("p", { class: "page-sub" }, "Everything a website or app needs is the project URL. Copy a snippet, paste it in, and watch the first request arrive.")));
    if (!d) { canvas.appendChild(skeletonRows(3)); return; }
    if (d.error) { canvas.appendChild(errorRow("The integrate page did not load.", d.error, () => loadIntegrate())); return; }
    const p = d.project;
    const url = projectUrl({ ...currentProject(), ...p });

    for (const w of p.warnings || []) {
      canvas.appendChild(row("WARN", el("div", { class: "alert is-error", role: "alert" },
        el("div", {}, el("p", { class: "alert-title" }, w.message)),
        w.code === "no_sender" ? el("a", { class: "btn btn-sm", href: href("senders") }, "Open Senders") : null,
      ), { node: "error" }));
    }

    // 1. Project URL + Test
    const testOut = el("div", { class: "result-line", "aria-live": "polite" }, d.configTest || "");
    canvas.appendChild(row("URL", el("div", { class: "stack" },
      el("div", { class: "url-hero" },
        el("code", { class: "url-hero-value" }, url),
        el("div", { class: "btn-group" },
          el("button", { type: "button", class: "btn btn-sm", onClick: () => copyText(url, toast) }, "Copy"),
          el("button", { type: "button", class: "btn btn-sm btn-primary", onClick: async () => {
            // The admin CSP allows only same-origin requests, so the test goes through this instance's /p/<id> path.
            // That checks the project answers; whether a custom host's DNS points here shows in the live check below.
            const sameOrigin = new URL(url, location.href).origin === location.origin;
            const target = sameOrigin ? `${url}/v1/config` : `/p/${encodeURIComponent(state.projectId)}/v1/config`;
            testOut.textContent = "Calling /v1/config…";
            try {
              const res = await fetch(target, { headers: { accept: "application/json" } });
              const body = await res.json().catch(() => null);
              const words = res.ok && body
                ? `${res.status} OK · ${body.channels?.length ?? 0} channels · ${body.topics?.length ?? 0} topics · bot check ${body.turnstile?.mode || "off"}${body.attack_mode ? " · attack mode on" : ""}${sameOrigin ? "" : " · checked through this instance"}`
                : `${res.status} · ${body?.error || "unexpected answer"}`;
              testOut.textContent = words;
              d.configTest = words;
            } catch {
              testOut.textContent = "The project did not answer. Check that the project is active, or test from a terminal with the HTTP API snippet.";
            }
          } }, "Test"),
        ),
      ),
      el("p", { class: "prose-note" }, "Public and safe to share: it carries no secret. ", p.hosts?.length ? "It uses the project's primary host." : el("span", {}, "Add a host in ", el("a", { href: href("settings") }, "Settings"), " to use your own domain.")),
      testOut,
    ), { node: "live" }));

    // 2. Pick your surface
    const sn = snippets(url);
    const tabs = el("div", { class: "tabs", role: "tablist", "aria-label": "Ways to integrate" }, SURFACES.map(([k, label]) =>
      el("button", { type: "button", class: "tab", role: "tab", id: `surface-tab-${k}`, "aria-controls": "surface-panel", tabindex: local.surface === k ? "0" : "-1", "aria-selected": local.surface === k ? "true" : "false", onClick: () => pickSurface(k), onKeydown: (e) => {
        const step = { ArrowRight: 1, ArrowLeft: -1 }[e.key];
        if (!step) return;
        e.preventDefault();
        const at = SURFACES.findIndex(([id]) => id === k);
        pickSurface(SURFACES[(at + step + SURFACES.length) % SURFACES.length][0]);
      } }, label)));
    canvas.appendChild(row("CODE", el("div", { class: "stack" },
      sectionHead("Pick your surface", el("span", { class: "section-meta" }, "easiest first")),
      tabs,
      el("div", { class: "stack", id: "surface-panel", role: "tabpanel", "aria-labelledby": `surface-tab-${local.surface}` },
      el("p", { class: "prose-note" }, SURFACE_NOTES[local.surface]),
      local.surface === "checkbox" ? el("p", { class: "prose-note" }, p.config.confirmation?.trust_verified_email
        ? "This project trusts addresses your app has verified, so those people are subscribed at once. Everyone else gets a confirmation email."
        : "Everyone gets a confirmation email. If your app already verifies addresses, turn on \"Trust addresses my app has verified\" in ",
        p.config.confirmation?.trust_verified_email ? null : el("a", { href: href("settings") }, "Settings"), p.config.confirmation?.trust_verified_email ? null : " to skip it.") : null,
      sn[local.surface].map(([label, code]) => codeBlock(code, label))),
    )));

    // 3. API keys for the project's own server
    canvas.appendChild(row("KEYS", keysSection(d)));

    // 4. Allowed websites + blocked origins
    const origins = p.config.cors_origins || [];
    const originInput = el("input", { id: "ig-origin", type: "url", placeholder: "https://www.example.com" });
    const byOrigin = new Map();
    for (const b of d.blocked) {
      if (origins.includes(b.origin)) continue;
      const cur = byOrigin.get(b.origin) || { origin: b.origin, today: 0, total: 0, last: b.last_seen };
      cur.total += b.count;
      if (b.day === new Date().toISOString().slice(0, 10)) cur.today += b.count;
      if (b.last_seen > cur.last) cur.last = b.last_seen;
      byOrigin.set(b.origin, cur);
    }
    canvas.appendChild(row("CORS", el("div", { class: "split" },
      el("div", { class: "pane stack" },
        sectionHead("Allowed websites", el("span", { class: "section-meta" }, `${origins.length} origins`)),
        el("p", { class: "prose-note" }, "Browsers on these sites may call the project. It does not stop scripts; confirmation emails and rate limits do that."),
        origins.length ? el("ul", { class: "plain-list host-list" }, origins.map((o) => el("li", {}, el("span", { class: "mono" }, o),
          el("button", { type: "button", class: "btn btn-ghost btn-sm", onClick: () => saveOrigins(origins.filter((x) => x !== o), `${o} removed.`) }, "Remove")))) : el("p", { class: "prose-note" }, "None yet: only the hosted pages and apps can sign people up."),
        el("form", { class: "test-bar", onSubmit: (e) => {
          e.preventDefault();
          let o = originInput.value.trim().replace(/\/+$/, "");
          try { o = new URL(o).origin; } catch { toast("Enter a full origin such as https://www.example.com.", "error"); return; }
          if (origins.includes(o)) { toast("Already allowed.", "info"); return; }
          saveOrigins([...origins, o], `${o} allowed.`);
        } }, el("label", { class: "field-label", for: "ig-origin" }, "Allow"), originInput, el("button", { type: "submit", class: "btn btn-sm" }, "Add")),
      ),
      el("div", { class: "pane stack" },
        sectionHead("Blocked", el("span", { class: "section-meta" }, "not on the list")),
        byOrigin.size
          ? el("ul", { class: "plain-list blocked-list" }, [...byOrigin.values()].map((b) => el("li", {},
              el("div", {}, el("div", { class: "mono" }, b.origin), el("div", { class: "cell-secondary" }, `${fmtNum(b.today)} ${b.today === 1 ? "try" : "tries"} today · last ${fmtWhen(b.last)}`)),
              el("button", { type: "button", class: "btn btn-sm", onClick: () => saveOrigins([...origins, b.origin], `${b.origin} allowed.`) }, "Allow"))))
          : el("p", { class: "prose-note" }, "No blocked browser requests. A site that is missing from the list shows up here with an Allow button."),
      ),
    ), { flush: true }));

    // 5. Live check
    canvas.appendChild(row("LIVE", el("div", { class: "stack" },
      sectionHead("Live check", el("span", { class: "section-meta", id: "live-stamp" }, "refreshes every 10 s")),
      el("p", { class: "prose-note" }, "The last 20 public requests for this project. No email addresses are kept."),
      el("div", { id: "live-slot" }, liveTable(d.requests)),
    ), { node: d.requests.length ? "live" : "wait" }));

    // 6. Test signup
    const frame = d.confirmPreview ? emailPreviewFrame("Confirmation email preview", d.confirmPreview.html || "", "preview-frame is-short") : null;
    canvas.appendChild(row("TEST", el("div", { class: "stack measure" },
      sectionHead("Send a test signup", null),
      el("p", { class: "prose-note" }, "Open the hosted signup page and sign up with your own address. The request appears in the live check; with the Outbox connection the confirmation lands in this project's Outbox instead of an inbox."),
      el("div", { class: "btn-group" },
        el("a", { class: "btn btn-primary btn-sm", href: `${url}/subscribe`, target: "_blank", rel: "noopener" }, "Open signup page", icon("arrow")),
        el("a", { class: "btn btn-sm", href: href("outbox") }, "Open Outbox"),
        el("button", { type: "button", class: "btn btn-sm btn-ghost", onClick: async () => {
          try { d.confirmPreview = await papi("/templates/confirm/preview", { method: "POST", body: {} }); render(); }
          catch (ex) { toast(errText(ex, "Preview failed"), "error"); }
        } }, d.confirmPreview ? "Refresh preview" : "Show the confirmation email"),
      ),
      d.confirmPreview ? el("div", { class: "stack" }, el("p", { class: "preview-subject" }, d.confirmPreview.subject), frame) : null,
    )));
  },
};

// --- Security monitoring (17.3, S5) ---------------------------------------------

const REASON_WORDS = {
  rate_limited: "Too many from one place",
  challenge_required: "Asked for the bot check",
  honeypot: "Filled the hidden field",
  timing_rejected: "Sent too fast",
  origin_not_allowed: "Website not allowed",
  disposable_email: "Disposable address",
  signup_closed: "Signups closed",
  invalid_input: "Bad input",
};

async function loadSecurity(quiet = false) {
  await load("security", async () => {
    const [mon, ts] = await Promise.all([
      papi(`/security/monitoring?hours=${local.hours}`),
      api(`/security/turnstile${queryString({ project: state.projectId })}`).catch(() => null),
    ]);
    return { mon, turnstile: ts?.turnstile || null };
  }, { quiet });
}

export const securityScreen = {
  load: () => loadSecurity(),
  render(canvas) {
    const d = state.data.security;
    const seg = segmented({ label: "Window", value: local.hours, options: [[24, "24h"], [72, "3d"], [168, "7d"], [720, "30d"]], onChange: (h) => { local.hours = h; loadSecurity(); } });
    canvas.appendChild(pageHeader("GUARD", "Security", el("p", { class: "page-sub" }, "Signups and confirmations per hour, what was refused and why, attack mode and the bot check."), seg));
    if (!d) { canvas.appendChild(skeletonRows(4, { figures: true })); return; }
    if (d.error) { canvas.appendChild(errorRow("Security data did not load.", d.error, () => loadSecurity())); return; }
    const m = d.mon;

    // Anomalies first: they are the reason to open this page.
    canvas.appendChild(row("WATCH", m.anomalies.length
      ? el("div", { class: "stack" }, m.anomalies.map((a) => el("div", { class: `alert${a.level === "alert" ? " is-error" : " is-warn"}`, role: a.level === "alert" ? "alert" : "status" },
          el("div", {}, el("p", { class: "alert-title" }, ({ attack_mode: "Attack mode is on", signup_spike: "Signup spike", confirmation_drop: "Confirmation rate dropped", blocked_share: "Many requests refused" })[a.kind] || a.kind), el("p", { class: "prose-note" }, a.message)))))
      : el("p", { class: "all-clear" }, el("span", { class: "tag-dot", "aria-hidden": "true" }), "Nothing unusual in this window."),
    { node: m.anomalies.some((a) => a.level === "alert") ? "error" : m.anomalies.length ? "wait" : "live" }));

    const rate = m.confirmation_rate;
    const rateNote = rate.previous_rate === null ? "no earlier data" : `${fmtRate(rate.previous_rate)} the window before`;
    canvas.appendChild(row("METER", el("div", { class: "figures" },
      figure({ value: fmtNum(m.totals.signups), label: "Signups", note: `${fmtNum(m.totals.requests)} public requests` }),
      figure({ value: fmtNum(m.totals.confirmed), label: "Confirmed", tone: "ok", note: `${fmtNum(rate.sent)} confirmations sent` }),
      figure({ value: fmtRate(rate.rate), label: "Confirmation rate", tone: rate.rate !== null && rate.previous_rate !== null && rate.rate < rate.previous_rate * 0.5 ? "wait" : "", note: rateNote }),
      figure({ value: fmtNum(m.totals.blocked), label: "Refused", tone: m.totals.blocked ? "fail" : "", note: m.totals.requests ? `${Math.round((m.totals.blocked / m.totals.requests) * 100)}% of requests` : "none" }),
    ), { flush: true, node: "live" }));

    const chartBox = el("div", { class: "chart" });
    const legend = el("div", { class: "legend", "aria-hidden": "true" });
    const readout = el("p", { class: "chart-readout", "aria-live": "polite" });
    canvas.appendChild(row(`${m.hours}H`, el("div", {}, sectionHead(el("span", {}, "Per hour ", el("span", { class: "section-meta" }, "UTC")), legend), readout, chartBox), { node: "live" }));
    requestAnimationFrame(() => { if (chartBox.isConnected) renderHourlyChart(chartBox, m.series, { legendEl: legend, readoutEl: readout }); });

    canvas.appendChild(row("WHY", el("div", { class: "split" },
      el("div", { class: "pane" }, sectionHead("Refused, by reason", el("span", { class: "section-meta" }, `${fmtNum(m.totals.blocked)} in all`)),
        m.blocked_by_reason.length
          ? barRows(m.blocked_by_reason.map((r) => ({ label: REASON_WORDS[r.reason] || r.reason, value: r.count, tone: "fail" })), { label: "Refused requests by reason" })
          : el("p", { class: "prose-note" }, "Nothing was refused in this window.")),
      el("div", { class: "pane" }, sectionHead("By endpoint", el("span", { class: "section-meta" }, "accepted / refused")),
        m.by_endpoint.length
          ? dataTable([
              ["Endpoint", false, (r) => el("span", { class: "cell-mono" }, r.endpoint)],
              ["Accepted", true, (r) => fmtNum(r.accepted)],
              ["Refused", true, (r) => fmtNum(r.blocked)],
            ], m.by_endpoint, { caption: "Requests by endpoint" })
          : el("p", { class: "prose-note" }, "No public requests in this window.")),
    ), { flush: true }));

    // Attack mode
    const at = m.attack_mode || {};
    canvas.appendChild(row("ATTACK", el("div", { class: "stack measure" },
      sectionHead("Attack mode", tag(at.active ? "on" : "off", at.active ? "fail" : "ok")),
      el("p", { class: "prose-note" }, "While on, every signup without a bot check gets a challenge (apps open the hosted page) and confirmation emails are forced on. It switches on by itself when signups jump, and off again when they calm down."),
      kvList([
        ["Switched on by", at.manual ? "you (stays on until you switch it off)" : at.auto ? "the signup rate" : "—"],
        ["Since", fmtDateTime(at.triggeredAt)],
        ["Reason", at.reason || "—"],
        ["Usual signups per minute", fmtNum(at.baselinePerWindow)],
        ["Last minute", fmtNum(at.lastWindowCount)],
      ], "kv-tight"),
      el("div", { class: "switch-row" }, el("div", {}, el("label", { class: "switch-row-title", for: "sec-manual" }, "Attack mode by hand"), el("p", { class: "prose-note" }, "Turn it on yourself when you see junk signups arriving.")),
        switchControl({ id: "sec-manual", checked: at.manual, label: "Manual attack mode", onChange: async (on) => {
          try { await papi("/security/attack-mode", { method: "PUT", body: { manual: on, reset_auto: !on } }); toast(on ? "Attack mode on." : "Attack mode off.", "success"); await loadSecurity(true); }
          catch (ex) { toast(errText(ex, "Could not change attack mode"), "error"); await loadSecurity(true); }
        } })),
    ), { node: at.active ? "error" : "idle" }));

    // Bot check (Turnstile, S2)
    const ts = d.turnstile;
    if (ts) {
      const draft = { mode: ts.mode, site_key: ts.site_key || "", secret_key: "", allowed_hostnames: (ts.allowed_hostnames || []).join(", "), min_submit_ms: ts.min_submit_ms };
      const err = el("div", { class: "field-error", role: "alert" });
      const bind = (k, node) => { node.addEventListener("input", () => { draft[k] = node.value; markDirty("bot check settings"); }); node.addEventListener("change", () => { draft[k] = node.value; markDirty("bot check settings"); }); return node; };
      canvas.appendChild(row("BOT", el("div", { class: "form-grid measure" },
        sectionHead("Bot check", el("span", { class: "section-meta" }, "Cloudflare Turnstile")),
        el("p", { class: "prose-note" }, "Runs on the hosted page and the drop-in form. No puzzles for most people and no tracking cookies."),
        el("div", { class: "form-grid-2" },
          fieldWrap("ts-mode", "When to ask", bind("mode", el("select", { id: "ts-mode" }, [["always", "Always"], ["suspicious", "Only when a signup looks risky"], ["off", "Never"]].map(([v, t]) => el("option", { value: v, selected: ts.mode === v }, t))))),
          fieldWrap("ts-ms", "Fastest human submit (ms)", bind("min_submit_ms", el("input", { id: "ts-ms", type: "number", min: 0, value: ts.min_submit_ms ?? 1500 })), "Faster submits are treated as bots and get a silent fake success."),
        ),
        el("div", { class: "form-grid-2" },
          fieldWrap("ts-site", "Site key", bind("site_key", el("input", { id: "ts-site", type: "text", value: ts.site_key || "", class: "mono" }))),
          fieldWrap("ts-secret", "Secret key", bind("secret_key", el("input", { id: "ts-secret", type: "password", autocomplete: "new-password", placeholder: ts.has_secret ? "Saved. Leave empty to keep it." : "From the Turnstile dashboard" }))),
        ),
        fieldWrap("ts-hosts", "Allowed hostnames", bind("allowed_hostnames", el("input", { id: "ts-hosts", type: "text", value: draft.allowed_hostnames, placeholder: "Empty: the project's hosts and allowed websites" })), "Comma separated."),
        err,
        el("div", { class: "composer-bar" }, el("button", { type: "button", class: "btn btn-primary", onClick: async () => {
          err.textContent = "";
          const body = { project_id: state.projectId, mode: draft.mode, site_key: draft.site_key || null, allowed_hostnames: draft.allowed_hostnames.split(",").map((s) => s.trim()).filter(Boolean), min_submit_ms: Number(draft.min_submit_ms) };
          if (draft.secret_key) body.secret_key = draft.secret_key;
          try { await api(`/security/turnstile${queryString({ project: state.projectId })}`, { method: "PUT", body }); clearDirty(); toast("Bot check saved.", "success"); await loadSecurity(true); }
          catch (ex) { err.textContent = errText(ex, "Could not save the bot check"); }
        } }, "Save bot check"), el("span", { class: "result-line" }, ts.has_secret ? "secret saved" : "no secret yet")),
      )));
    }

    // Admin sign-in and sessions are instance-wide: they live on Instance → Sign-in.
    canvas.appendChild(row("LOGIN", el("p", { class: "prose-note" }, "Admin sign-in and sessions are under ", el("a", { href: ihref("signin") }, "Instance → Sign-in"), "."), { node: "idle" }));
  },
};
