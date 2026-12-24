interface EmbedBrand {
  wordmark?: string;
  accent?: string;
  site_url?: string | null;
  privacy_url?: string | null;
}

interface EmbedChannel {
  id: string;
  label: string;
  default?: boolean;
  beta?: boolean;
}

interface EmbedTopic {
  id: string;
  label: string;
  description?: string;
}

interface EmbedConfig {
  ok: boolean;
  project?: {
    id?: string;
    name?: string;
    public_signup?: boolean;
    brand?: EmbedBrand;
  };
  channels?: EmbedChannel[];
  topics?: EmbedTopic[];
  turnstile?: {
    mode?: "off" | "suspicious" | "always";
    site_key?: string | null;
  };
  texts?: Record<string, string>;
  hosted_subscribe_url?: string;
}

interface SubscribeReply {
  ok: boolean;
  next?: "check_email" | "done";
  error?: string;
  challenge_url?: string;
  retry_after?: number;
}

interface TurnstileApi {
  render: (
    container: HTMLElement,
    options: {
      sitekey: string;
      theme?: "auto" | "light" | "dark";
      callback?: (token: string) => void;
      "expired-callback"?: () => void;
      "error-callback"?: () => void;
    },
  ) => string;
  reset?: (widgetId: string) => void;
}

function getTurnstile(): TurnstileApi | undefined {
  return (window as unknown as { turnstile?: TurnstileApi }).turnstile;
}

const TOKEN_PLACEHOLDER = "__BYDEL_PROJECT_URL__";
const HEX_RE = /^#[0-9a-f]{6}$/i;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;

const STYLES = `
:host { display: block; }
:host([hidden]) { display: none; }
.root {
  all: initial;
  display: block;
  box-sizing: border-box;
  font-family: var(--bydel-font, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, system-ui, sans-serif);
  font-size: 15px;
  line-height: 1.5;
  text-align: left;
  direction: ltr;
  --_bg: #ffffff;
  --_sunk: #fafaf9;
  --_ink: #141518;
  --_ink2: #45484e;
  --_muted: #5c6068;
  --_line: #d6d5d0;
  --_ctrl: #767980;
  --_on-ink: #ffffff;
  --_ok: #1c7a4f;
  --_ok-bg: #eef8f3;
  --_fail: #b3232f;
  --_fail-bg: #fdf2f3;
  --_r: var(--bydel-radius, 6px);
  --_accent: var(--bydel-accent, var(--_brand-accent, #3a5aff));
  color: var(--_ink);
  color-scheme: light;
}
.root.theme-dark {
  color-scheme: dark;
  --_bg: #121317;
  --_sunk: #1a1c22;
  --_ink: #ecedee;
  --_ink2: #b6bac0;
  --_muted: #9aa0a8;
  --_line: #2c2f34;
  --_ctrl: #6d737c;
  --_on-ink: #0b0c0e;
  --_ok: #5ccf9c;
  --_ok-bg: #12261d;
  --_fail: #ff8f8f;
  --_fail-bg: #2a1417;
}
@media (prefers-color-scheme: dark) {
  .root.theme-auto {
    color-scheme: dark;
    --_bg: #121317;
    --_sunk: #1a1c22;
    --_ink: #ecedee;
    --_ink2: #b6bac0;
    --_muted: #9aa0a8;
    --_line: #2c2f34;
    --_ctrl: #6d737c;
    --_on-ink: #0b0c0e;
    --_ok: #5ccf9c;
    --_ok-bg: #12261d;
    --_fail: #ff8f8f;
    --_fail-bg: #2a1417;
  }
}
*, *::before, *::after { box-sizing: border-box; }
.card {
  width: 100%;
  background: var(--_bg);
  color: var(--_ink);
  border: 1px solid var(--_line);
  border-radius: var(--_r);
  padding: 20px;
}
.brand {
  display: flex;
  align-items: center;
  gap: 8px;
  margin: 0 0 12px;
  font-size: 13px;
  font-weight: 600;
  color: var(--_ink2);
}
.blip { width: 24px; height: 11px; color: var(--_accent); flex-shrink: 0; }
.title { margin: 0 0 6px; font-size: 20px; font-weight: 600; line-height: 1.25; color: var(--_ink); }
.desc { margin: 0 0 16px; font-size: 14px; color: var(--_ink2); }
.field { margin: 0 0 14px; }
.label { display: block; margin: 0 0 6px; font-size: 13.5px; font-weight: 500; color: var(--_ink); }
.opt { font-weight: 400; color: var(--_muted); }
.input {
  display: block;
  width: 100%;
  min-height: 44px;
  padding: 9px 12px;
  border: 1px solid var(--_ctrl);
  border-radius: calc(var(--_r) * 0.8);
  background: var(--_bg);
  color: var(--_ink);
  font: inherit;
  font-size: 15px;
}
.input:hover { border-color: var(--_ink2); }
.input[aria-invalid="true"] { border-color: var(--_fail); }
.input:focus-visible, .btn:focus-visible, a:focus-visible, input:focus-visible, .alert:focus-visible {
  outline: 2px solid var(--_accent);
  outline-offset: 2px;
}
.fieldset { margin: 0 0 14px; padding: 0; border: 0; min-width: 0; }
.legend { margin: 0 0 8px; padding: 0; font-size: 13.5px; font-weight: 500; color: var(--_ink); }
.choice {
  display: flex;
  align-items: flex-start;
  gap: 10px;
  min-height: 44px;
  padding: 9px 12px;
  margin: 0 0 6px;
  border: 1px solid var(--_line);
  border-radius: calc(var(--_r) * 0.8);
  background: var(--_sunk);
  cursor: pointer;
}
.choice:last-child { margin-bottom: 0; }
.choice:hover { border-color: var(--_ctrl); }
.choice:has(input:checked) { border-color: var(--_accent); box-shadow: inset 3px 0 0 var(--_accent); }
.choice input { margin: 3px 0 0; width: 16px; height: 16px; flex-shrink: 0; accent-color: var(--_accent); }
.choice-text { display: block; font-size: 14px; color: var(--_ink); }
.choice-desc { display: block; margin-top: 2px; font-size: 13px; color: var(--_muted); }
.alert {
  margin: 0 0 14px;
  padding: 10px 12px;
  border-radius: calc(var(--_r) * 0.8);
  border: 1px solid var(--_fail);
  background: var(--_fail-bg);
  color: var(--_fail);
  font-size: 13.5px;
}
.alert:empty { margin: 0; padding: 0; border: 0; background: transparent; }
.alert a, .status a { color: inherit; font-weight: 600; text-decoration: underline; }
.status {
  padding: 4px 0;
  color: var(--_ink);
}
.status:focus { outline: none; }
.badge {
  display: inline-block;
  margin: 0 0 10px;
  padding: 2px 9px;
  border-radius: 999px;
  font-size: 12.5px;
  font-weight: 600;
  background: var(--_ok-bg);
  color: var(--_ok);
}
.actions { margin-top: 16px; }
.btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 100%;
  min-height: 44px;
  padding: 10px 18px;
  border: 1px solid var(--_ink);
  border-radius: calc(var(--_r) * 0.8);
  background: var(--_ink);
  color: var(--_on-ink);
  font: inherit;
  font-size: 15px;
  font-weight: 500;
  cursor: pointer;
}
.btn:hover:not(:disabled) { opacity: 0.9; }
.btn:disabled { opacity: 0.65; cursor: progress; }
.hp { position: absolute; left: -9999px; width: 1px; height: 1px; opacity: 0; pointer-events: none; }
.turnstile { margin: 0 0 14px; }
.foot { margin: 12px 0 0; font-size: 12.5px; color: var(--_muted); display: flex; justify-content: space-between; gap: 8px; }
.foot a { color: var(--_muted); text-decoration: underline; }
.foot a:hover { color: var(--_ink); }
@media (prefers-reduced-motion: reduce) {
  *, *::before, *::after { transition: none !important; animation: none !important; }
}
`;

const mounted = new WeakSet<Element>();
const configCache = new Map<string, Promise<EmbedConfig>>();
let turnstilePromise: Promise<void> | null = null;
let statusSeq = 0;

function trimSlash(url: string): string {
  return url.replace(/\/+$/, "");
}

function detectScriptProjectUrl(): string {
  if (/^https?:\/\//i.test(TOKEN_PLACEHOLDER)) {
    return trimSlash(TOKEN_PLACEHOLDER);
  }
  const cur = document.currentScript as HTMLScriptElement | null;
  const scripts = cur ? [cur] : Array.from(document.scripts);
  for (let i = scripts.length - 1; i >= 0; i--) {
    const src = scripts[i]?.src || "";
    const idx = src.indexOf("/embed/v1.js");
    if (idx > 0) return trimSlash(src.slice(0, idx));
  }
  return "";
}

const SCRIPT_PROJECT_URL = detectScriptProjectUrl();

function projectUrlFor(el: Element): string {
  const attr = el.getAttribute("data-project-url") || el.getAttribute("data-bydel-url");
  if (attr) {
    const safe = safeHttpUrl(attr.trim());
    if (safe) return trimSlash(safe);
  }
  if (el.tagName === "FORM") {
    const action = el.getAttribute("action");
    if (action) {
      try {
        const abs = new URL(action, location.href).toString();
        const m = /^(.*?)\/v1\/subscribe\/?$/.exec(abs);
        if (m?.[1]) {
          const safe = safeHttpUrl(m[1]);
          if (safe) return trimSlash(safe);
        }
      } catch {
        // ignore invalid action
      }
    }
  }
  return SCRIPT_PROJECT_URL;
}

function safeHttpUrl(raw: string | null | undefined): string | null {
  if (!raw) return null;
  try {
    const u = new URL(raw);
    return u.protocol === "https:" || u.protocol === "http:" ? u.toString() : null;
  } catch {
    return null;
  }
}

function safeChallengeUrl(raw: string | null | undefined, projectUrl?: string): string | null {
  if (!raw || !projectUrl) return null;
  try {
    const u = new URL(raw);
    const base = new URL(projectUrl);
    if (u.username || u.password) return null;
    if (u.origin !== base.origin) return null;
    if (u.protocol === "https:") return u.toString();
    if (u.protocol === "http:") {
      const h = u.hostname.toLowerCase();
      return h === "localhost" || h === "127.0.0.1" || h === "[::1]" ? u.toString() : null;
    }
    return null;
  } catch {
    return null;
  }
}

function isValidEmail(raw: string): boolean {
  const v = raw.trim();
  return v.length > 0 && v.length <= 254 && !/[\r\n]/.test(v) && EMAIL_RE.test(v);
}

function errorText(code: string | undefined, retryAfter?: number): string {
  switch (code) {
    case "invalid_email":
      return "Please enter a valid email address.";
    case "signup_closed":
      return "New subscriptions are closed right now.";
    case "challenge_required":
      return "Verification is required to finish subscribing.";
    case "origin_not_allowed":
      return "This website is not allowed to submit signups for this project.";
    case "invalid_channel":
      return "Please choose an available channel.";
    case "invalid_topics":
      return "One or more selected topics are not available.";
    case "rate_limited":
    case "too_many_requests":
      return retryAfter
        ? `Too many attempts. Please wait ${retryAfter} seconds and try again.`
        : "Too many attempts. Please try again in a few minutes.";
    case "project_paused":
      return "Subscriptions are temporarily paused.";
    default:
      return "Could not subscribe right now. Please try again.";
  }
}

function fetchConfig(projectUrl: string): Promise<EmbedConfig> {
  const existing = configCache.get(projectUrl);
  if (existing) return existing;
  const p = fetch(`${projectUrl}/v1/config`, {
    method: "GET",
    headers: { Accept: "application/json" },
    credentials: "omit",
  }).then(async (res) => {
    const data = (await res.json().catch(() => null)) as (EmbedConfig & { error?: string }) | null;
    if (!res.ok || !data?.ok) {
      throw new Error(data?.error || `http_${res.status}`);
    }
    return data;
  });
  configCache.set(projectUrl, p);
  return p;
}

function postSubscribe(subscribeUrl: string, payload: Record<string, unknown>): Promise<SubscribeReply> {
  return fetch(subscribeUrl, {
    method: "POST",
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      Accept: "application/json",
    },
    credentials: "omit",
    body: JSON.stringify(payload),
  }).then(async (res) => {
    const data = (await res.json().catch(() => null)) as SubscribeReply | null;
    if (!data || typeof data.ok !== "boolean") {
      return { ok: false, error: `http_${res.status}` };
    }
    return data;
  });
}

function loadTurnstile(): Promise<void> {
  if (getTurnstile()) return Promise.resolve();
  if (turnstilePromise) return turnstilePromise;
  turnstilePromise = new Promise((resolve, reject) => {
    const s = document.createElement("script");
    s.src = "https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit";
    s.async = true;
    s.defer = true;
    s.onload = () => resolve();
    s.onerror = () => reject(new Error("turnstile_load_failed"));
    document.head.appendChild(s);
  });
  return turnstilePromise;
}

function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  attrs?: Record<string, string>,
  text?: string,
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (attrs) {
    for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, v);
  }
  if (text !== undefined) node.textContent = text;
  return node;
}

function makeBlipSvg(): SVGSVGElement {
  const ns = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(ns, "svg");
  svg.setAttribute("viewBox", "0 0 30 14");
  svg.setAttribute("class", "blip");
  svg.setAttribute("aria-hidden", "true");
  const path = document.createElementNS(ns, "path");
  path.setAttribute("d", "M1 8h7l2.2-5.5 3.6 10 2.6-7 1.6 2.5h4.5");
  path.setAttribute("fill", "none");
  path.setAttribute("stroke", "currentColor");
  path.setAttribute("stroke-width", "1.5");
  path.setAttribute("stroke-linecap", "round");
  path.setAttribute("stroke-linejoin", "round");
  const dot = document.createElementNS(ns, "circle");
  dot.setAttribute("cx", "25.5");
  dot.setAttribute("cy", "8");
  dot.setAttribute("r", "1.9");
  dot.setAttribute("fill", "currentColor");
  svg.append(path, dot);
  return svg;
}

function showMessage(
  container: HTMLElement,
  text: string,
  challengeUrl?: string,
  focus = false,
  projectUrl?: string,
): void {
  container.replaceChildren();
  container.appendChild(document.createTextNode(text));
  const safeChallenge = safeChallengeUrl(challengeUrl, projectUrl);
  if (safeChallenge) {
    container.appendChild(document.createTextNode(" "));
    const link = el("a", { href: safeChallenge, target: "_blank", rel: "noopener noreferrer" }, "Complete verification");
    container.appendChild(link);
  }
  if (focus) container.focus();
}

function mountDropInForm(host: Element): void {
  if (mounted.has(host) || host.shadowRoot) return;
  mounted.add(host);

  const shadow = host.attachShadow({ mode: "open" });
  const style = el("style");
  style.textContent = STYLES;

  const themeAttr = (host.getAttribute("data-theme") || "auto").toLowerCase();
  const themeClass = themeAttr === "light" ? "theme-light" : themeAttr === "dark" ? "theme-dark" : "theme-auto";
  const root = el("div", { class: `root ${themeClass}`, part: "root" });
  const card = el("div", { class: "card", part: "card", "aria-busy": "true" });
  card.appendChild(el("p", { class: "desc", role: "status" }, "Loading signup form…"));
  root.appendChild(card);
  shadow.append(style, root);

  const projectUrl = projectUrlFor(host);
  if (!projectUrl) {
    card.removeAttribute("aria-busy");
    const err = el("div", { class: "alert", role: "alert" });
    showMessage(err, "Missing Bydel project URL.");
    card.replaceChildren(err);
    return;
  }

  fetchConfig(projectUrl)
    .then((cfg) => {
      card.removeAttribute("aria-busy");
      const accent = cfg.project?.brand?.accent;
      if (accent && HEX_RE.test(accent)) {
        root.style.setProperty("--_brand-accent", accent);
      }

      const t = cfg.texts || {};
      const wordmark = cfg.project?.brand?.wordmark || cfg.project?.name || "Bydel";
      const hideBrand = host.getAttribute("data-brand") === "off";
      const hideName = host.getAttribute("data-name") === "off";
      const hideTopics = host.getAttribute("data-topics") === "off";
      const chAttr = host.getAttribute("data-channel") || host.getAttribute("data-channels");
      const hideChannels = chAttr === "off";
      const platform = host.getAttribute("data-platform") || "website";
      const source = host.getAttribute("data-source") || "website";

      const nodes: Node[] = [];
      if (!hideBrand) {
        const brand = el("div", { class: "brand" });
        brand.append(makeBlipSvg(), el("span", undefined, wordmark));
        nodes.push(brand);
      }

      if (cfg.project?.public_signup === false) {
        nodes.push(
          el("h2", { class: "title" }, t.closed_heading || "Signups are closed"),
          el("p", { class: "desc" }, t.closed_body || "New subscriptions are not open right now."),
        );
        card.replaceChildren(...nodes);
        return;
      }

      const hId = "bydel-h";
      const dId = "bydel-d";
      const eId = "bydel-err";
      const title = el("h2", { class: "title", id: hId }, t.prompt_heading || "Stay up to date");
      const desc = el("p", { class: "desc", id: dId }, t.prompt_body || "Get release notes and occasional news.");
      const form = el("form", { novalidate: "", "aria-labelledby": hId, "aria-describedby": dId });
      const alertBox = el("div", { class: "alert", id: eId, role: "alert", "aria-live": "assertive", tabindex: "-1" });
      form.appendChild(alertBox);

      // Email
      const emailField = el("div", { class: "field" });
      emailField.appendChild(el("label", { class: "label", for: "bydel-email" }, t.email_label || "Email"));
      const emailInput = el("input", {
        class: "input",
        id: "bydel-email",
        name: "email",
        type: "email",
        required: "",
        maxlength: "254",
        autocomplete: "email",
        placeholder: "you@example.com",
      });
      emailField.appendChild(emailInput);
      form.appendChild(emailField);

      // Optional Name
      let nameInput: HTMLInputElement | null = null;
      if (!hideName) {
        const nameField = el("div", { class: "field" });
        const lbl = el("label", { class: "label", for: "bydel-name" }, `${t.name_label || "Name"} `);
        lbl.appendChild(el("span", { class: "opt" }, "(optional)"));
        nameInput = el("input", {
          class: "input",
          id: "bydel-name",
          name: "name",
          type: "text",
          maxlength: "100",
          autocomplete: "name",
        });
        nameField.append(lbl, nameInput);
        form.appendChild(nameField);
      }

      // Channels (when beta or >1 channel exists)
      const channels = cfg.channels || [];
      const showChannels = !hideChannels && (channels.length > 1 || channels.some((c) => c.beta));
      let defaultChannel = channels.find((c) => c.default)?.id || channels[0]?.id || "";
      if (chAttr && chAttr !== "off" && channels.some((c) => c.id === chAttr)) {
        defaultChannel = chAttr;
      }
      if (showChannels) {
        const fs = el("fieldset", { class: "fieldset" });
        fs.appendChild(el("legend", { class: "legend" }, t.channel_label || "Channel"));
        for (const ch of channels) {
          const lbl = el("label", { class: "choice" });
          const radio = el("input", { type: "radio", name: "channel", value: ch.id });
          if (ch.id === defaultChannel) radio.checked = true;
          const span = el("span", { class: "choice-text" }, ch.label);
          lbl.append(radio, span);
          fs.appendChild(lbl);
        }
        form.appendChild(fs);
      }

      // Topics
      const topics = cfg.topics || [];
      const showTopics = !hideTopics && topics.length > 0;
      if (showTopics) {
        const fs = el("fieldset", { class: "fieldset" });
        fs.appendChild(el("legend", { class: "legend" }, t.topics_label || "Topics"));
        for (const tp of topics) {
          const lbl = el("label", { class: "choice" });
          const cb = el("input", { type: "checkbox", name: "topics", value: tp.id });
          cb.checked = true;
          const wrap = el("span", { class: "choice-text" }, tp.label);
          if (tp.description) {
            wrap.appendChild(el("span", { class: "choice-desc" }, tp.description));
          }
          lbl.append(cb, wrap);
          fs.appendChild(lbl);
        }
        form.appendChild(fs);
      }

      // Honeypot
      const hpInput = el("input", {
        class: "hp",
        type: "text",
        name: "hp",
        tabindex: "-1",
        "aria-hidden": "true",
        autocomplete: "off",
      });
      form.appendChild(hpInput);

      // Turnstile (only if site_key is configured)
      let turnstileToken = "";
      let tsWidgetId: string | null = null;
      const siteKey = cfg.turnstile?.mode && cfg.turnstile.mode !== "off" ? cfg.turnstile.site_key : null;
      if (siteKey) {
        const tsWrap = el("div", { class: "turnstile" });
        tsWrap.appendChild(el("slot", { name: "turnstile" }));
        form.appendChild(tsWrap);
        const lightSlot = el("div", { slot: "turnstile" });
        host.appendChild(lightSlot);
        loadTurnstile()
          .then(() => {
            const ts = getTurnstile();
            if (!ts) return;
            tsWidgetId = ts.render(lightSlot, {
              sitekey: siteKey,
              theme: themeAttr === "light" || themeAttr === "dark" ? themeAttr : "auto",
              callback: (tok: string) => {
                turnstileToken = tok;
              },
              "expired-callback": () => {
                turnstileToken = "";
              },
              "error-callback": () => {
                turnstileToken = "";
              },
            });
          })
          .catch(() => {
            // Fall back to server challenge_url if Turnstile cannot load
          });
      }

      // Submit button
      const actions = el("div", { class: "actions" });
      const btnText = t.subscribe_button || "Subscribe";
      const submitBtn = el("button", { class: "btn", type: "submit" }, btnText);
      actions.appendChild(submitBtn);
      form.appendChild(actions);

      const startedAt = Date.now();
      const shownAt = performance.now();
      let busy = false;

      form.addEventListener("submit", async (e) => {
        e.preventDefault();
        if (busy) return;
        alertBox.textContent = "";
        emailInput.removeAttribute("aria-invalid");
        emailInput.removeAttribute("aria-describedby");

        const email = emailInput.value.trim();
        if (!isValidEmail(email)) {
          emailInput.setAttribute("aria-invalid", "true");
          emailInput.setAttribute("aria-describedby", eId);
          showMessage(alertBox, errorText("invalid_email"));
          emailInput.focus();
          return;
        }

        const payload: Record<string, unknown> = {
          email,
          platform,
          source,
          hp: hpInput.value,
          started_at: startedAt,
          // Unlike started_at, right even when this device's clock is wrong.
          elapsed_ms: Math.round(performance.now() - shownAt),
        };
        if (nameInput && nameInput.value.trim()) payload.name = nameInput.value.trim();
        if (showChannels) {
          const checked = form.querySelector<HTMLInputElement>('input[name="channel"]:checked');
          if (checked) payload.channel = checked.value;
        } else if (defaultChannel) {
          payload.channel = defaultChannel;
        }
        if (showTopics) {
          payload.topics = Array.from(form.querySelectorAll<HTMLInputElement>('input[name="topics"]:checked')).map(
            (x) => x.value,
          );
        }
        if (turnstileToken) payload.turnstile_token = turnstileToken;

        busy = true;
        submitBtn.disabled = true;
        submitBtn.setAttribute("aria-busy", "true");
        submitBtn.textContent = "Subscribing…";

        try {
          const res = await postSubscribe(`${projectUrl}/v1/subscribe`, payload);
          if (res.ok) {
            const isDone = res.next === "done";
            const status = el("div", { class: "status", role: "status", "aria-live": "polite", tabindex: "-1" });
            status.appendChild(el("span", { class: "badge" }, isDone ? "Subscribed" : "Confirmation sent"));
            status.appendChild(
              el(
                "h2",
                { class: "title" },
                isDone ? t.done_heading || "You're subscribed" : t.check_email_heading || "Check your inbox",
              ),
            );
            status.appendChild(
              el(
                "p",
                { class: "desc" },
                isDone
                  ? t.done_body || "Thanks for signing up."
                  : t.check_email_body || "Click the confirmation link we just sent you.",
              ),
            );
            const replaceNodes: Node[] = [];
            if (!hideBrand) {
              const b = el("div", { class: "brand" });
              b.append(makeBlipSvg(), el("span", undefined, wordmark));
              replaceNodes.push(b);
            }
            replaceNodes.push(status);
            card.replaceChildren(...replaceNodes);
            status.focus();
          } else {
            const ts = getTurnstile();
            if (tsWidgetId && ts?.reset) {
              turnstileToken = "";
              ts.reset(tsWidgetId);
            }
            if (res.error === "invalid_email") {
              emailInput.setAttribute("aria-invalid", "true");
              emailInput.setAttribute("aria-describedby", eId);
              showMessage(alertBox, errorText(res.error, res.retry_after), res.challenge_url, false, projectUrl);
              emailInput.focus();
            } else {
              showMessage(alertBox, errorText(res.error, res.retry_after), res.challenge_url, true, projectUrl);
            }
          }
        } catch {
          showMessage(alertBox, errorText("network_error"), undefined, true);
        } finally {
          busy = false;
          if (submitBtn.isConnected) {
            submitBtn.disabled = false;
            submitBtn.removeAttribute("aria-busy");
            submitBtn.textContent = btnText;
          }
        }
      });

      nodes.push(title, desc, form);
      const privacyUrl = safeHttpUrl(cfg.project?.brand?.privacy_url);
      if (privacyUrl) {
        const foot = el("div", { class: "foot" });
        foot.appendChild(el("span", undefined, "Sent with Bydel"));
        foot.appendChild(el("a", { href: privacyUrl, target: "_blank", rel: "noopener noreferrer" }, "Privacy"));
        nodes.push(foot);
      }
      card.replaceChildren(...nodes);
    })
    .catch((err: unknown) => {
      card.removeAttribute("aria-busy");
      const code = err instanceof Error ? err.message : undefined;
      const alertBox = el("div", { class: "alert", role: "alert" });
      showMessage(alertBox, errorText(code));
      const fallback = el("p", { class: "desc" });
      const link = el("a", { href: `${projectUrl}/subscribe`, target: "_blank", rel: "noopener noreferrer" }, "Open signup page");
      fallback.appendChild(link);
      card.replaceChildren(alertBox, fallback);
    });
}

function outcomeMessage(code: string): { ok: boolean; text: string } {
  if (code === "check_email") return { ok: true, text: "Check your inbox — click the confirmation link we just sent you." };
  if (code === "done") return { ok: true, text: "You're subscribed — thanks for signing up." };
  return { ok: false, text: errorText(code) };
}

function ensureStatusEl(form: HTMLFormElement): HTMLElement {
  let status = form.querySelector<HTMLElement>("[data-bydel-status]");
  if (!status) {
    status = el("div", { "data-bydel-status": "", tabindex: "-1" });
    form.appendChild(status);
  }
  if (!status.id) status.id = `bydel-status-${++statusSeq}`;
  if (!status.hasAttribute("tabindex")) status.setAttribute("tabindex", "-1");
  return status;
}

function bindOwnForm(form: HTMLFormElement): void {
  if (mounted.has(form)) return;
  mounted.add(form);

  const startedAt = Date.now();
  const baseUrl = projectUrlFor(form);
  const rawAction = form.getAttribute("action");
  const subscribeUrl = rawAction && /\/v1\/subscribe\/?$/.test(rawAction)
    ? new URL(rawAction, location.href).toString()
    : baseUrl
      ? `${baseUrl}/v1/subscribe`
      : "";
  if (subscribeUrl) form.noValidate = true;

  const urlParam = new URLSearchParams(location.search).get("bydel");
  if (urlParam) {
    const status = ensureStatusEl(form);
    const msg = outcomeMessage(urlParam);
    status.setAttribute("role", msg.ok ? "status" : "alert");
    status.setAttribute("aria-live", msg.ok ? "polite" : "assertive");
    status.setAttribute("data-state", urlParam);
    showMessage(status, msg.text);
  }

  let busy = false;
  form.addEventListener("submit", async (e) => {
    if (!subscribeUrl) return;
    e.preventDefault();
    if (busy) return;

    const status = ensureStatusEl(form);
    const emailInput = form.querySelector<HTMLInputElement>('input[name="email"]');
    if (emailInput) {
      emailInput.removeAttribute("aria-invalid");
      if (emailInput.getAttribute("aria-describedby") === status.id) {
        emailInput.removeAttribute("aria-describedby");
      }
    }

    const fd = new FormData(form);
    const email = String(fd.get("email") || "").trim();
    if (!isValidEmail(email)) {
      status.setAttribute("role", "alert");
      status.setAttribute("aria-live", "assertive");
      status.setAttribute("data-state", "invalid_email");
      showMessage(status, errorText("invalid_email"));
      if (emailInput) {
        emailInput.setAttribute("aria-invalid", "true");
        if (!emailInput.hasAttribute("aria-describedby")) {
          emailInput.setAttribute("aria-describedby", status.id);
        }
        emailInput.focus();
      } else {
        status.focus();
      }
      return;
    }

    const payload: Record<string, unknown> = {
      email,
      platform: String(fd.get("platform") || "website"),
      source: String(fd.get("source") || "website"),
      started_at: startedAt,
      // Since the page opened: the form was there before this script was.
      elapsed_ms: Math.round(performance.now()),
    };
    const name = fd.get("name");
    if (typeof name === "string" && name.trim()) payload.name = name.trim();
    const channel = fd.get("channel");
    if (typeof channel === "string" && channel.trim()) payload.channel = channel.trim();
    if (form.querySelector('[name="topics"]')) {
      payload.topics = fd.getAll("topics").map(String);
    }
    const hp = fd.get("hp");
    if (typeof hp === "string") payload.hp = hp;
    const ts = fd.get("turnstile_token") || fd.get("cf-turnstile-response");
    if (typeof ts === "string" && ts) payload.turnstile_token = ts;

    const submitBtns = Array.from(form.querySelectorAll<HTMLButtonElement | HTMLInputElement>('button[type="submit"], button:not([type]), input[type="submit"]'));
    busy = true;
    for (const b of submitBtns) {
      b.disabled = true;
      b.setAttribute("aria-busy", "true");
    }

    try {
      const res = await postSubscribe(subscribeUrl, payload);
      if (res.ok && res.next) {
        const msg = outcomeMessage(res.next);
        status.setAttribute("role", "status");
        status.setAttribute("aria-live", "polite");
        status.setAttribute("data-state", res.next);
        showMessage(status, msg.text, undefined, true);
        form.reset();
      } else {
        status.setAttribute("role", "alert");
        status.setAttribute("aria-live", "assertive");
        status.setAttribute("data-state", res.error || "error");
        showMessage(status, errorText(res.error, res.retry_after), res.challenge_url, res.error !== "invalid_email", subscribeUrl);
        if (res.error === "invalid_email" && emailInput) {
          emailInput.setAttribute("aria-invalid", "true");
          if (!emailInput.hasAttribute("aria-describedby")) {
            emailInput.setAttribute("aria-describedby", status.id);
          }
          emailInput.focus();
        }
      }
    } catch {
      status.setAttribute("role", "alert");
      status.setAttribute("aria-live", "assertive");
      status.setAttribute("data-state", "network_error");
      showMessage(status, errorText("network_error"), undefined, true);
    } finally {
      busy = false;
      for (const b of submitBtns) {
        b.disabled = false;
        b.removeAttribute("aria-busy");
      }
    }
  });
}

function scan(): void {
  document.querySelectorAll("[data-bydel-form]").forEach(mountDropInForm);
  document.querySelectorAll("form[data-bydel]").forEach((f) => {
    if (f instanceof HTMLFormElement) bindOwnForm(f);
  });
}

if (typeof document !== "undefined") {
  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", scan, { once: true });
  } else {
    scan();
  }
  if (typeof MutationObserver !== "undefined" && document.documentElement) {
    new MutationObserver(scan).observe(document.documentElement, { childList: true, subtree: true });
  }
}
