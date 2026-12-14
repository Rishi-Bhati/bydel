// Bydel first-run setup page (H11, design/14-self-hosting.md 14.3).
// Reuses the Precision admin stylesheet (/admin/admin.css); zero inline scripts or styles.

const API = "/api/admin";
const root = document.getElementById("setup-app");

const state = {
  authed: false,
  mustChangePassword: false,
  currentPassword: "bydel",
  status: null,
  step: 1, // 1: auth/password, 2: instance, 3: connection, 4: project, 5: test & finish
  projectId: "default",
  message: "",
  error: "",
  busy: false,
};

async function api(path, opts = {}) {
  const headers = { ...(opts.headers || {}) };
  if (opts.method && opts.method !== "GET") {
    headers["x-bydel-admin"] = "1";
  }
  if (opts.body !== undefined) {
    headers["content-type"] = "application/json";
  }
  const res = await fetch(`${API}${path}`, {
    method: opts.method || "GET",
    headers,
    body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
    credentials: "same-origin",
  });
  const data = await res.json().catch(() => ({ ok: false, error: "bad_response" }));
  return { status: res.status, data };
}

function el(tag, attrs = {}, ...children) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v === null || v === undefined || v === false) continue;
    if (k === "class") node.className = v;
    else if (k.startsWith("on") && typeof v === "function") node.addEventListener(k.slice(2), v);
    else if (v === true) node.setAttribute(k, "");
    else node.setAttribute(k, String(v));
  }
  for (const child of children.flat()) {
    if (child === null || child === undefined || child === false) continue;
    node.appendChild(typeof child === "string" ? document.createTextNode(child) : child);
  }
  return node;
}

function field(id, labelText, inputEl, hint = "") {
  return el(
    "div",
    { class: "field" },
    el("label", { class: "field-label", for: id }, labelText),
    inputEl,
    hint ? el("p", { class: "field-hint" }, hint) : null,
  );
}

async function refreshStatus() {
  const sess = await api("/session");
  if (!sess.data.admin) {
    state.authed = false;
    state.step = 1;
    render();
    return;
  }
  state.authed = true;
  const st = await api("/setup/status");
  if (st.status === 200 && st.data.ok) {
    state.status = st.data;
    state.mustChangePassword = Boolean(st.data.must_change_password);
    if (st.data.setup_done) {
      state.step = 6;
    } else if (state.mustChangePassword) {
      state.step = 1;
    } else if (state.step < 2) {
      state.step = 2;
    }
  }
  render();
}

function noticeBlock() {
  const items = [];
  if (state.error) items.push(el("p", { class: "field-error", role: "alert" }, state.error));
  if (state.message) items.push(el("p", { class: "field-hint" }, state.message));
  return items;
}

function stepHeader(num, title, subtitle) {
  return el(
    "div",
    { class: "login-head" },
    el("p", { class: "eyebrow" }, num ? `Step ${num} of 5 · First-run setup` : "First-run setup"),
    el("h1", {}, title),
    el("p", { class: "muted" }, subtitle),
  );
}

function renderAuthStep() {
  if (!state.authed) {
    const pw = el("input", {
      id: "login-pw",
      class: "input",
      type: "password",
      autocomplete: "current-password",
      value: "",
      placeholder: "Default password is bydel",
      required: true,
    });
    const form = el("form", {
      class: "login-form",
        onsubmit: async (e) => {
          e.preventDefault();
          state.error = "";
          state.message = "";
          state.busy = true;
          render();
          const res = await api("/login", { method: "POST", body: { password: pw.value } });
          state.busy = false;
          if (!res.data.ok) {
            state.error = `Sign-in failed: ${res.data.error || "invalid_password"}`;
            render();
            return;
          }
          state.currentPassword = pw.value;
          await refreshStatus();
        },
      },
      field("login-pw", "Admin password", pw, "New instances start with the default password 'bydel'."),
      ...noticeBlock(),
      el(
        "div",
        { class: "btn-row" },
        el("button", { class: "btn btn-primary", type: "submit", disabled: state.busy }, "Sign in"),
      ),
    );
    return [stepHeader(1, "Sign in to Bydel", "Sign in with the default password to begin setup."), form];
  }

  const nextPw = el("input", {
    id: "new-pw",
    class: "input",
    type: "password",
    autocomplete: "new-password",
    minlength: 12,
    required: true,
  });
  const confirmPw = el("input", {
    id: "confirm-pw",
    class: "input",
    type: "password",
    autocomplete: "new-password",
    minlength: 12,
    required: true,
  });
  const form = el("form", {
      class: "login-form",
      onsubmit: async (e) => {
        e.preventDefault();
        state.error = "";
        if (nextPw.value !== confirmPw.value) {
          state.error = "Passwords do not match.";
          render();
          return;
        }
        state.busy = true;
        render();
        const res = await api("/password", {
          method: "POST",
          body: { current_password: state.currentPassword, new_password: nextPw.value },
        });
        state.busy = false;
        if (!res.data.ok) {
          state.error = `Could not update password: ${res.data.error}`;
          render();
          return;
        }
        state.message = "Admin password updated.";
        state.step = 2;
        await refreshStatus();
      },
    },
    field("new-pw", "New admin password", nextPw, "At least 12 characters; cannot be 'bydel'."),
    field("confirm-pw", "Confirm password", confirmPw),
    ...noticeBlock(),
    el(
      "div",
      { class: "btn-row" },
      el("button", { class: "btn btn-primary", type: "submit", disabled: state.busy }, "Set password & continue"),
    ),
  );
  return [stepHeader(1, "Set your admin password", "Replace the default password before configuring Bydel."), form];
}

function renderInstanceStep() {
  const inst = state.status?.instance || { name: "Bydel", public_url: location.origin };
  const nameIn = el("input", { id: "inst-name", class: "input", type: "text", value: inst.name || "Bydel", required: true });
  const urlIn = el("input", {
    id: "inst-url",
    class: "input",
    type: "url",
    value: inst.public_url === "https://example.com" ? location.origin : inst.public_url,
    required: true,
  });
  const form = el("form", {
      class: "login-form",
      onsubmit: async (e) => {
        e.preventDefault();
        state.error = "";
        state.busy = true;
        render();
        const res = await api("/setup/instance", {
          method: "POST",
          body: { name: nameIn.value.trim(), public_url: urlIn.value.trim() },
        });
        state.busy = false;
        if (!res.data.ok) {
          state.error = `Could not save instance: ${res.data.error}`;
          render();
          return;
        }
        state.message = "Instance saved.";
        state.step = 3;
        await refreshStatus();
      },
    },
    field("inst-name", "Instance name", nameIn, "Shown in the admin and system emails."),
    field("inst-url", "Public URL", urlIn, "Base URL for subscribe, confirm, and unsubscribe links."),
    ...noticeBlock(),
    el(
      "div",
      { class: "btn-row" },
      el("button", { class: "btn btn-primary", type: "submit", disabled: state.busy }, "Save & continue"),
    ),
  );
  return [stepHeader(2, "Instance details", "Name your Bydel instance and set its public URL."), form];
}

function renderConnectionStep() {
  const adapters = state.status?.adapters || [{ kind: "outbox", label: "Outbox (local)" }];
  const adapterSel = el(
    "select",
    { id: "conn-adapter", class: "input" },
    ...adapters.map((a) => el("option", { value: a.kind }, `${a.label} (${a.kind})`)),
  );
  const labelIn = el("input", { id: "conn-label", class: "input", type: "text", value: "Primary delivery" });
  const apiKeyIn = el("input", {
    id: "conn-key",
    class: "input",
    type: "password",
    placeholder: "API key (leave blank for Outbox)",
  });
  const baseUrlIn = el("input", {
    id: "conn-url",
    class: "input",
    type: "url",
    placeholder: "Optional base URL (e.g. for Unsent HTTP)",
  });

  const form = el("form", {
      class: "login-form",
      onsubmit: async (e) => {
        e.preventDefault();
        state.error = "";
        state.busy = true;
        render();
        const adapter = adapterSel.value;
        const settings = baseUrlIn.value.trim() ? { base_url: baseUrlIn.value.trim() } : {};
        const secrets = apiKeyIn.value.trim() ? { api_key: apiKeyIn.value.trim() } : {};
        const res = await api("/setup/connection", {
          method: "POST",
          body: { adapter, label: labelIn.value.trim() || `${adapter} primary`, settings, secrets, test: true },
        });
        state.busy = false;
        if (!res.data.ok) {
          state.error = `Connection error: ${res.data.error}`;
          render();
          return;
        }
        state.message = res.data.check?.ok
          ? `Connection saved and tested (${res.data.connection.adapter}).`
          : `Connection saved (test note: ${res.data.check?.detail || "unchecked"}).`;
        state.step = 4;
        await refreshStatus();
      },
    },
    field("conn-adapter", "Delivery adapter", adapterSel, "Use Outbox to test locally without sending real email."),
    field("conn-label", "Connection label", labelIn),
    field("conn-key", "API key / secret", apiKeyIn, "Stored encrypted at rest (AES-256-GCM)."),
    field("conn-url", "Service URL (optional)", baseUrlIn),
    ...noticeBlock(),
    el(
      "div",
      { class: "btn-row" },
      el("button", { class: "btn btn-primary", type: "submit", disabled: state.busy }, "Save & test connection"),
    ),
  );
  return [stepHeader(3, "First delivery connection", "Choose how Bydel delivers email and run a connection check."), form];
}

function renderProjectStep() {
  const slugIn = el("input", { id: "proj-slug", class: "input", type: "text", value: "default", required: true });
  const nameIn = el("input", { id: "proj-name", class: "input", type: "text", value: "My Project", required: true });
  const presetSel = el(
    "select",
    { id: "proj-preset", class: "input" },
    el("option", { value: "newsletter" }, "Newsletter (Updates, Promotions)"),
    el("option", { value: "release" }, "Software releases (Updates, Important)"),
    el("option", { value: "empty" }, "Empty (system categories only)"),
  );
  const fromNameIn = el("input", { id: "proj-from-name", class: "input", type: "text", value: "My Project" });
  const fromAddrIn = el("input", {
    id: "proj-from-addr",
    class: "input",
    type: "email",
    value: "news@example.com",
    required: true,
  });
  const replyToIn = el("input", {
    id: "proj-reply-to",
    class: "input",
    type: "email",
    placeholder: "hello@example.com (optional)",
  });

  const form = el("form", {
      class: "login-form",
      onsubmit: async (e) => {
        e.preventDefault();
        state.error = "";
        state.busy = true;
        render();
        const id = slugIn.value.trim().toLowerCase() || "default";
        const res = await api("/setup/project", {
          method: "POST",
          body: {
            id,
            name: nameIn.value.trim(),
            preset: presetSel.value,
            from_name: fromNameIn.value.trim(),
            from_address: fromAddrIn.value.trim(),
            reply_to: replyToIn.value.trim() || undefined,
          },
        });
        state.busy = false;
        if (!res.data.ok) {
          state.error = `Could not save project: ${res.data.error}`;
          render();
          return;
        }
        state.projectId = id;
        state.message = `Project "${nameIn.value.trim()}" ready.`;
        state.step = 5;
        await refreshStatus();
      },
    },
    field("proj-slug", "Project slug", slugIn, "Use 'default' or a lowercase slug like 'acme'."),
    field("proj-name", "Project name", nameIn),
    field("proj-preset", "Category preset", presetSel),
    field("proj-from-name", "Sender From name", fromNameIn),
    field("proj-from-addr", "Sender From address", fromAddrIn),
    field("proj-reply-to", "Reply-To address", replyToIn),
    ...noticeBlock(),
    el(
      "div",
      { class: "btn-row" },
      el("button", { class: "btn btn-primary", type: "submit", disabled: state.busy }, "Save project & continue"),
    ),
  );
  return [stepHeader(4, "First project", "Configure your first project and sender address."), form];
}

function renderTestAndFinishStep() {
  const toIn = el("input", {
    id: "test-to",
    class: "input",
    type: "email",
    value: "operator@example.com",
    required: true,
  });
  const form = el("form", {
      class: "login-form",
      onsubmit: async (e) => {
        e.preventDefault();
        state.error = "";
        state.busy = true;
        render();
        const res = await api("/setup/test-email", {
          method: "POST",
          body: { to: toIn.value.trim(), project_id: state.projectId },
        });
        state.busy = false;
        if (!res.data.ok) {
          state.error = `Test email failed: ${res.data.outcome?.error || res.data.error}`;
        } else {
          state.message = `Test email sent (${res.data.outcome?.status || "ok"}).`;
        }
        render();
      },
    },
    field("test-to", "Test recipient email", toIn, "Sends a test email through your default connection."),
    ...noticeBlock(),
    el(
      "div",
      { class: "btn-row" },
      el("button", { class: "btn", type: "submit", disabled: state.busy }, "Send test email"),
      el(
        "button",
        {
          class: "btn btn-primary",
          type: "button",
          disabled: state.busy,
          onclick: async () => {
            state.error = "";
            state.busy = true;
            render();
            const res = await api("/setup/complete", { method: "POST", body: {} });
            state.busy = false;
            if (!res.data.ok) {
              state.error = `Could not complete setup: ${res.data.error}`;
              render();
              return;
            }
            state.step = 6;
            render();
          },
        },
        "Finish setup",
      ),
    ),
  );
  return [stepHeader(5, "Send a test email", "Verify end-to-end delivery, then lock /setup and open the admin."), form];
}

function renderDoneStep() {
  return [
    stepHeader(0, "Setup complete", "Your Bydel instance is ready and /setup is now locked."),
    el(
      "div",
      { class: "btn-row" },
      el("a", { class: "btn btn-primary", href: "/admin" }, "Open Bydel admin"),
    ),
  ];
}

function render() {
  if (!root) return;
  root.replaceChildren();
  let nodes;
  if (state.step === 1) nodes = renderAuthStep();
  else if (state.step === 2) nodes = renderInstanceStep();
  else if (state.step === 3) nodes = renderConnectionStep();
  else if (state.step === 4) nodes = renderProjectStep();
  else if (state.step === 5) nodes = renderTestAndFinishStep();
  else nodes = renderDoneStep();
  for (const n of nodes) root.appendChild(n);
}

refreshStatus();
