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
  load,
  markDirty,
  papi,
  projectUrl,
  queryString,
  render,
  state,
} from "./core.js";
import {
  confirmButton,
  dataTable,
  el,
  emptyState,
  errorRow,
  fieldWrap,
  figure,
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
export function resetSecurityScreens() { local.surface = "dropin"; }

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
    npm: [
      ["Install", "npm install bydel-client"],
      ["Use", `import { Bydel, localStorageStorage } from "bydel-client";\n\nconst bydel = new Bydel({\n  projectUrl: "${url}",\n  platform: "website",\n  storage: localStorageStorage(),\n});\n\nawait bydel.sync();\nconst result = await bydel.prompt.subscribe({ email, name });`],
    ],
    rust: [
      ["Cargo.toml", `[dependencies]\nbydel-client = { version = "0.1", features = ["ureq"] }`],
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
  npm: "Works in browsers, Node and Electron. The React component is in bydel-client/react.",
  rust: "No required HTTP dependency: enable the ureq feature or bring your own client.",
  kotlin: "Android library on JitPack; the :core artifact for plain JVM apps.",
  api: "Any language. A client can be generated from the OpenAPI file.",
};

async function loadIntegrate(quiet = false) {
  await load("integrate", async () => {
    const [detail, requests, blocked] = await Promise.all([papi(""), papi("/public-requests?limit=20"), papi("/blocked-origins?limit=50")]);
    return { project: detail.project, requests: requests.rows, blocked: blocked.rows, configTest: state.data.integrate?.configTest || null, confirmPreview: state.data.integrate?.confirmPreview || null };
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
      el("button", { type: "button", class: "tab", role: "tab", "aria-selected": local.surface === k ? "true" : "false", onClick: () => { local.surface = k; render(); } }, label)));
    canvas.appendChild(row("CODE", el("div", { class: "stack" },
      sectionHead("Pick your surface", el("span", { class: "section-meta" }, "easiest first")),
      tabs,
      el("p", { class: "prose-note" }, SURFACE_NOTES[local.surface]),
      sn[local.surface].map(([label, code]) => codeBlock(code, label)),
    )));

    // 3. Allowed websites + blocked origins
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

    // 4. Live check
    canvas.appendChild(row("LIVE", el("div", { class: "stack" },
      sectionHead("Live check", el("span", { class: "section-meta", id: "live-stamp" }, "refreshes every 10 s")),
      el("p", { class: "prose-note" }, "The last 20 public requests for this project. No email addresses are kept."),
      el("div", { id: "live-slot" }, liveTable(d.requests)),
    ), { node: d.requests.length ? "live" : "wait" }));

    // 5. Test signup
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
    const [mon, ts, sess] = await Promise.all([
      papi(`/security/monitoring?hours=${local.hours}`),
      api(`/security/turnstile${queryString({ project: state.projectId })}`).catch(() => null),
      api("/sessions").catch(() => null),
    ]);
    return { mon, turnstile: ts?.turnstile || null, sessions: sess?.sessions || null };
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

    // Active admin sessions (S4, design/17-security.md 17.6/17.7)
    if (Array.isArray(d.sessions)) {
      const fmtSec = (sec) => (sec ? fmtDateTime(new Date(Number(sec) * 1000).toISOString()) : "—");
      const logoutAllBtn = confirmButton({
        label: "Log out everywhere",
        prompt: "Sign out every browser session and revoke active tokens?",
        confirmLabel: "Log out all",
        small: true,
        onConfirm: async () => {
          try {
            await api("/sessions/revoke-all", { method: "POST", body: { keep_current: false } });
            toast("Signed out everywhere.", "success");
            location.reload();
          } catch (ex) { toast(errText(ex, "Could not sign out sessions"), "error"); }
        },
      });
      canvas.appendChild(row("SESS", el("div", { class: "stack" },
        sectionHead("Active sessions", logoutAllBtn),
        el("p", { class: "prose-note" }, "Signed-in admin browser sessions across this instance. Revoke a session to sign it out immediately."),
        d.sessions.length
          ? dataTable([
              ["Browser", false, (s) => el("div", {},
                el("div", { class: "cell-primary" }, (s.user_agent || "Unknown browser").slice(0, 80), s.current ? el("span", { class: "chip" }, "this session") : null),
              )],
              ["Signed in", false, (s) => el("span", { class: "cell-mono" }, fmtSec(s.created_at))],
              ["Last seen", false, (s) => el("span", { class: "cell-mono" }, fmtSec(s.last_seen))],
              ["Expires", false, (s) => el("span", { class: "cell-mono" }, fmtSec(s.expires_at))],
              ["", true, (s) => el("button", {
                type: "button",
                class: "btn btn-ghost btn-sm",
                onClick: async () => {
                  try {
                    await api(`/sessions/${encodeURIComponent(s.jti)}`, { method: "DELETE" });
                    toast(s.current ? "Signed out." : "Session revoked.", "success");
                    if (s.current) location.reload();
                    else await loadSecurity(true);
                  } catch (ex) { toast(errText(ex, "Could not revoke session"), "error"); }
                },
              }, "Revoke")],
            ], d.sessions, { caption: "Active sessions" })
          : emptyState({ title: "No active sessions", body: "Signed-in admin sessions appear here." }),
      )));
    }
  },
};
