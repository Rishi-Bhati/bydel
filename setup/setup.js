// Bydel first-run setup page (H11, design/14-self-hosting.md 14.3).
// Reuses the Precision admin stylesheet (/admin/admin.css); zero inline scripts or styles.

const API = "/api/admin";
const root = document.getElementById("setup-app");

const state = {
  authed: false,
  mustChangePassword: false,
  // The setup code (or password) typed at sign-in, sent again as current_password when the first password is
  // set. Empty after a reload: the password step then asks for the setup code again.
  currentPassword: "",
  status: null,
  step: 1, // 1: auth/password, 2: instance, 3: connection, 4: project, 5: test & finish
  projectId: "default",
  message: "",
  error: "",
  busy: false,
  errorField: null,
  // What the operator typed, by input id. Kept across re-renders so a failed save never
  // replaces the typed value with the last saved one.
  drafts: {},
};

// Every error code the setup API (and the sign-in and password routes it calls) can answer,
// as a sentence the operator can act on. Unknown codes fall back to a generic sentence that
// still names the code for support.
const ERROR_MESSAGES = {
  invalid_password: "That setup code or password is wrong.",
  invalid_credentials: "That setup code, password or two-factor code is wrong.",
  password_required: "Enter the setup code (or, once you have set one, your admin password).",
  password_already_set:
    "An admin password was already set for this instance, so the setup code no longer works. Sign in with that password.",
  totp_required: "Enter the code from your authenticator app.",
  invalid_totp: "That two-factor code is wrong or was already used.",
  account_locked: "Too many wrong attempts. Sign-in is locked for a while; try again later.",
  too_many_attempts: "Too many attempts. Wait a few minutes and try again.",
  password_too_short: "The new password must be at least 12 characters.",
  password_too_long: "The new password must be at most 200 characters.",
  password_not_new: "Choose a new password: it cannot be the setup code, 'bydel' or the current password.",
  password_change_required: "Set your admin password first.",
  unauthorized: "Your session ended. Reload the page and sign in again.",
  forbidden: "This request was refused. Reload the page and try again.",
  invalid_body: "The request could not be read. Reload the page and try again.",
  bad_response: "The server gave an unexpected answer. Check that Bydel is running and try again.",
  setup_already_done: "Setup is already finished. Open the admin instead.",
  name_required: "Enter a name.",
  invalid_public_url:
    "Enter the public URL as an origin only: http:// or https:// followed by the host and an optional port " +
    "(for example https://mail.example.com). No user name or password, path, query (?) or fragment (#).",
  adapter_required: "Choose a delivery adapter.",
  invalid_connection: "The connection settings are not valid.",
  invalid_project_slug:
    "Use 'default' or a slug of 2 to 32 lowercase letters, digits and hyphens that starts and ends with a letter or digit (for example acme).",
  invalid_preset: "Choose one of the category presets.",
  invalid_from_address: "Enter a valid sender From address, such as news@example.com.",
  invalid_reply_to: "Enter a valid Reply-To address, or leave it empty.",
  invalid_site_url: "The site URL must start with http:// or https://.",
  invalid_recipient: "Enter a valid email address for the test recipient.",
  unknown_project: "That project does not exist yet. Save the project step first.",
  not_found: "That setup step is not available. Reload the page.",
  internal_error: "Something went wrong on the server. Try again; if it keeps failing, check the Worker logs.",
};

function errorMessage(data) {
  const code = (data && data.error) || "bad_response";
  let text = ERROR_MESSAGES[code] || `The server refused this (${code}).`;
  if (code === "invalid_connection" && Array.isArray(data.problems) && data.problems.length) {
    const details = data.problems
      .map((p) => (typeof p === "string" ? p : p && (p.message || p.field || p.code)))
      .filter(Boolean);
    if (details.length) text += ` ${details.join(" ")}`;
  }
  if ((code === "account_locked" || code === "too_many_attempts") && data.retry_after) {
    const mins = Math.max(1, Math.ceil(Number(data.retry_after) / 60));
    text = text.replace(/try again later\.|Wait a few minutes and try again\./, `Try again in about ${mins} minute${mins === 1 ? "" : "s"}.`);
  }
  return text;
}

// Keeps an input's typed value in state.drafts and restores it on re-render. Password inputs
// are restored too (the page never sends them anywhere else); they are cleared only on success.
function keep(input, fallback = "") {
  const id = input.id;
  if (Object.prototype.hasOwnProperty.call(state.drafts, id)) input.value = state.drafts[id];
  else if (fallback !== undefined && fallback !== null) input.value = String(fallback);
  const save = () => {
    state.drafts[id] = input.value;
  };
  input.addEventListener("input", save);
  input.addEventListener("change", save);
  return input;
}

function clearDrafts(...ids) {
  for (const id of ids) delete state.drafts[id];
}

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
  if (hint) inputEl.setAttribute("aria-describedby", `${id}-hint`);
  if (state.errorField === id) inputEl.setAttribute("aria-invalid", "true");
  return el(
    "div",
    { class: "field" },
    el("label", { class: "field-label", for: id }, labelText),
    inputEl,
    hint ? el("p", { class: "field-hint", id: `${id}-hint` }, hint) : null,
  );
}

// The input each error code is about, so a failed save marks and focuses that field.
const ERROR_FIELDS = {
  invalid_password: "login-pw",
  invalid_credentials: "login-pw",
  password_required: "login-pw",
  password_already_set: "login-pw",
  password_too_short: "new-pw",
  password_too_long: "new-pw",
  password_not_new: "new-pw",
  name_required: null, // instance or project name: set per step below
  invalid_public_url: "inst-url",
  adapter_required: "conn-adapter",
  invalid_project_slug: "proj-slug",
  invalid_from_address: "proj-from-addr",
  invalid_reply_to: "proj-reply-to",
  invalid_recipient: "test-to",
};

function failWith(data, prefix, nameField) {
  state.error = `${prefix} ${errorMessage(data)}`;
  const code = data && data.error;
  state.errorField = code === "name_required" ? nameField : ERROR_FIELDS[code] || null;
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
    const pw = keep(
      el("input", {
        id: "login-pw",
        class: "input",
        type: "password",
        autocomplete: "current-password",
        placeholder: "xxxx-xxxx-xxxx-xxxx",
        spellcheck: false,
        required: true,
      }),
    );
    const form = el("form", {
      class: "login-form",
        onsubmit: async (e) => {
          e.preventDefault();
          state.error = "";
          state.errorField = null;
          state.message = "";
          state.busy = true;
          render();
          let signedIn = false;
          try {
            const res = await api("/login", { method: "POST", body: { password: pw.value } });
            if (!res.data.ok) {
              failWith(res.data, "Sign-in failed.");
              // Only the wrong password itself is cleared; nothing else on this form is typed.
              if (res.data.error === "invalid_password" || res.data.error === "invalid_credentials") {
                clearDrafts("login-pw");
              }
              return;
            }
            signedIn = true;
            state.authed = true;
            state.currentPassword = pw.value;
            clearDrafts("login-pw");
            await refreshStatus();
          } catch {
            state.error = signedIn
              ? "Signed in, but could not refresh setup status. Reload the page to continue."
              : "Could not reach the server. Check that Bydel is running and try again.";
          } finally {
            state.busy = false;
            render();
          }
        },
      },
      field(
        "login-pw",
        "Setup code",
        pw,
        "Printed when you installed Bydel and in the server log (docker logs, or Workers Logs on Cloudflare). " +
          "Already set a password? Enter that instead.",
      ),
      ...noticeBlock(),
      el(
        "div",
        { class: "btn-row" },
        el("button", { class: "btn btn-primary", type: "submit", disabled: state.busy, "aria-busy": state.busy ? "true" : null }, "Sign in"),
      ),
    );
    return [
      stepHeader(1, "Sign in to Bydel", "Only the person who installed this instance has its setup code. Enter it to begin."),
      form,
    ];
  }

  const nextPw = keep(
    el("input", {
      id: "new-pw",
      class: "input",
      type: "password",
      autocomplete: "new-password",
      minlength: 12,
      required: true,
    }),
  );
  // Signed in before this page loaded (for example in the admin): the setup code is needed again.
  const askCode = !state.currentPassword;
  const codeIn = askCode
    ? keep(
        el("input", {
          id: "cur-code",
          class: "input",
          type: "password",
          autocomplete: "current-password",
          placeholder: "xxxx-xxxx-xxxx-xxxx",
          spellcheck: false,
          required: true,
        }),
      )
    : null;
  const confirmPw = keep(
    el("input", {
      id: "confirm-pw",
      class: "input",
      type: "password",
      autocomplete: "new-password",
      minlength: 12,
      required: true,
    }),
  );
  const form = el("form", {
      class: "login-form",
      onsubmit: async (e) => {
        e.preventDefault();
        state.error = "";
        state.errorField = null;
        if (nextPw.value !== confirmPw.value) {
          state.error = "Passwords do not match.";
          // Marks the confirm field invalid and moves focus to it (see the end of render()).
          state.errorField = "confirm-pw";
          render();
          return;
        }
        state.busy = true;
        render();
        try {
          const res = await api("/password", {
            method: "POST",
            body: { current_password: askCode ? codeIn.value : state.currentPassword, new_password: nextPw.value },
          });
          if (!res.data.ok) {
            failWith(res.data, "Could not update the password.");
            if (askCode && res.data.error === "invalid_password") {
              state.errorField = "cur-code";
              clearDrafts("cur-code");
            }
            return;
          }
          clearDrafts("cur-code", "new-pw", "confirm-pw");
          state.message = "Admin password updated.";
          state.step = 2;
          await refreshStatus();
        } catch {
          state.error = "Could not reach the server. Check that Bydel is running and try again.";
        } finally {
          state.busy = false;
          render();
        }
      },
    },
    askCode
      ? field("cur-code", "Setup code", codeIn, "The setup code you signed in with, from the install output or server log.")
      : null,
    field("new-pw", "New admin password", nextPw, "At least 12 characters; cannot be the setup code."),
    field("confirm-pw", "Confirm password", confirmPw),
    ...noticeBlock(),
    el(
      "div",
      { class: "btn-row" },
      el("button", { class: "btn btn-primary", type: "submit", disabled: state.busy, "aria-busy": state.busy ? "true" : null }, "Set password & continue"),
    ),
  );
  return [
    stepHeader(1, "Set your admin password", "The setup code works once. Choose the password you will sign in with from now on."),
    form,
  ];
}

function renderInstanceStep() {
  const inst = state.status?.instance || { name: "Bydel", public_url: location.origin };
  const nameIn = keep(el("input", { id: "inst-name", class: "input", type: "text", required: true }), inst.name || "Bydel");
  const urlIn = keep(
    el("input", {
      id: "inst-url",
      class: "input",
      type: "url",
      required: true,
    }),
    inst.public_url === "https://example.com" ? location.origin : inst.public_url,
  );
  const form = el("form", {
      class: "login-form",
      onsubmit: async (e) => {
        e.preventDefault();
        state.error = "";
        state.errorField = null;
        state.busy = true;
        render();
        try {
          const res = await api("/setup/instance", {
            method: "POST",
            body: { name: nameIn.value.trim(), public_url: urlIn.value.trim() },
          });
          if (!res.data.ok) {
            failWith(res.data, "Could not save the instance.", "inst-name");
            return;
          }
          clearDrafts("inst-name", "inst-url");
          state.message = "Instance saved.";
          state.step = 3;
          await refreshStatus();
        } catch {
          state.error = "Could not reach the server. Check that Bydel is running and try again.";
        } finally {
          state.busy = false;
          render();
        }
      },
    },
    field("inst-name", "Instance name", nameIn, "Shown in the admin and system emails."),
    field(
      "inst-url",
      "Public URL",
      urlIn,
      "Base URL for subscribe, confirm, and unsubscribe links: http:// or https://, the host and an optional port, nothing after it.",
    ),
    ...noticeBlock(),
    el(
      "div",
      { class: "btn-row" },
      el("button", { class: "btn btn-primary", type: "submit", disabled: state.busy }, "Save & continue"),
    ),
  );
  return [stepHeader(2, "Instance details", "Name your Bydel instance and set its public URL."), form];
}

/** The saved connection that choosing this service edits: the one in use, or else the first one saved. */
function savedConnection(kind) {
  const ofKind = (state.status?.connections || []).filter((c) => c.adapter === kind);
  return ofKind.find((c) => c.is_default) || ofKind[0] || null;
}

/** The connection mail really goes out through, or null while that is only the Outbox. */
function liveConnection() {
  return (state.status?.connections || []).find((c) => c.is_default && c.adapter !== "outbox") || null;
}

const connFieldId = (kind, key) => `conn-${kind}-${key}`;

/** One input for a field of the adapter's settings schema, showing what is saved. A secret only shows that it is saved. */
function schemaField(kind, spec, saved) {
  const id = connFieldId(kind, spec.key);
  const hasSecret = Boolean(spec.secret && saved && saved.secrets_set && spec.key in saved.secrets_set);
  const value = saved?.settings?.[spec.key] ?? spec.default;
  let input;
  if (spec.type === "select" || spec.type === "boolean") {
    const options =
      spec.type === "boolean" ? [{ value: "true", label: "Yes" }, { value: "false", label: "No" }] : spec.options || [];
    input = el("select", { id, class: "input" }, ...options.map((o) => el("option", { value: o.value }, o.label)));
    keep(input, value ?? (spec.type === "boolean" ? "false" : options[0]?.value));
  } else {
    const secret = Boolean(spec.secret);
    input = el("input", {
      id,
      class: "input",
      type: secret ? "password" : spec.type === "number" || spec.type === "url" ? spec.type : "text",
      autocomplete: secret ? "new-password" : "off",
      placeholder: hasSecret ? "Saved. Leave empty to keep it." : spec.placeholder,
      required: Boolean(spec.required) && !hasSecret,
    });
    keep(input, secret ? "" : value);
  }
  return { spec, input, node: field(id, `${spec.label}${spec.required ? "" : " (optional)"}`, input, spec.help) };
}

/** Settings and secrets to send. An empty secret is left out, which keeps the saved one. */
function readSchemaFields(fields, saved) {
  const settings = {};
  const secrets = {};
  for (const { spec, input } of fields) {
    const raw = input.value.trim();
    if (spec.secret) {
      if (raw) secrets[spec.key] = raw;
    } else if (raw) {
      settings[spec.key] = spec.type === "number" ? Number(raw) : spec.type === "boolean" ? raw === "true" : raw;
    } else if (saved?.settings && spec.key in saved.settings) {
      settings[spec.key] = ""; // cleared by the operator
    }
  }
  return { settings, secrets };
}

function renderConnectionStep() {
  const adapters = state.status?.adapters || [{ kind: "outbox", label: "Outbox (local)", settings_schema: [] }];
  const live = liveConnection();
  const adapterSel = keep(
    el(
      "select",
      {
        id: "conn-adapter",
        class: "input",
        // Each service has its own fields.
        onchange: () => {
          state.drafts["conn-adapter"] = adapterSel.value;
          render();
          document.getElementById("conn-adapter")?.focus();
        },
      },
      ...adapters.map((a) => el("option", { value: a.kind }, `${a.label} (${a.kind})`)),
    ),
    live?.adapter || adapters[0]?.kind,
  );
  const kind = adapterSel.value;
  const saved = savedConnection(kind);
  const labelIn = keep(
    el("input", { id: "conn-label", class: "input", type: "text" }),
    saved && saved.adapter !== "outbox" ? saved.label : "Primary delivery",
  );
  const schema = adapters.find((a) => a.kind === kind)?.settings_schema || [];
  const fields = schema.map((spec) => schemaField(kind, spec, saved));

  const leave = (message) => {
    clearDrafts("conn-adapter", "conn-label", ...fields.map(({ input }) => input.id));
    state.message = message;
    state.step = 4;
  };
  const form = el("form", {
      class: "login-form",
      onsubmit: async (e) => {
        e.preventDefault();
        state.error = "";
        state.errorField = null;
        state.busy = true;
        render();
        try {
          const res = await api("/setup/connection", {
            method: "POST",
            body: {
              adapter: kind,
              id: saved?.id,
              label: labelIn.value.trim() || `${kind} primary`,
              ...readSchemaFields(fields, saved),
              // The operator sees which service is chosen here, and what it replaces.
              set_default: true,
              test: true,
            },
          });
          if (!res.data.ok) {
            failWith(res.data, "Could not save the connection.");
            const problem = Array.isArray(res.data.problems) ? res.data.problems.find((p) => p && p.field) : null;
            if (problem) state.errorField = connFieldId(kind, problem.field);
            return;
          }
          leave(
            res.data.check?.ok
              ? `Connection saved and tested (${res.data.connection.adapter}).`
              : `Connection saved (test note: ${res.data.check?.message || "unchecked"}).`,
          );
          await refreshStatus();
        } catch {
          state.error = "Could not reach the server. Check that Bydel is running and try again.";
        } finally {
          state.busy = false;
          render();
        }
      },
    },
    live
      ? el(
          "p",
          { class: "field-hint" },
          `Bydel already sends through ${live.label} (${live.adapter}). ` +
            (live.status === "ok"
              ? "Its last check passed."
              : live.status === "error"
                ? `Its last check failed: ${live.status_detail || "no details"}`
                : "It has not been checked yet."),
        )
      : null,
    field(
      "conn-adapter",
      "Delivery adapter",
      adapterSel,
      live && kind !== live.adapter
        ? `Saving this makes it the default in place of ${live.label}.`
        : "Use Outbox to test locally without sending real email.",
    ),
    field("conn-label", "Connection label", labelIn),
    ...fields.map(({ node }) => node),
    schema.some((spec) => spec.secret)
      ? el("p", { class: "field-hint" }, "Secrets are stored encrypted (AES-256-GCM) and never shown again.")
      : null,
    ...noticeBlock(),
    el(
      "div",
      { class: "btn-row" },
      el("button", { class: live ? "btn" : "btn btn-primary", type: "submit", disabled: state.busy }, "Save & test connection"),
      live
        ? el(
            "button",
            {
              class: "btn btn-primary",
              type: "button",
              disabled: state.busy,
              onclick: () => {
                state.error = "";
                state.errorField = null;
                leave(`Kept ${live.label} as it is.`);
                render();
              },
            },
            `Keep ${live.label} & continue`,
          )
        : null,
    ),
  );
  return [stepHeader(3, "First delivery connection", "Choose how Bydel delivers email and run a connection check."), form];
}

/** What to show for a project slug: what is saved for it, or suggestions when nothing is. */
function projectValues(slug) {
  const saved = (state.status?.projects || []).find((p) => p.id === slug)?.saved;
  return {
    "proj-name": saved?.name || "My Project",
    "proj-from-name": saved ? saved.from_name || "" : "My Project",
    "proj-from-addr": saved ? saved.from_address || "" : "news@example.com",
    "proj-reply-to": saved?.reply_to || "",
  };
}

function renderProjectStep() {
  const projects = state.status?.projects || [];
  // `default` always exists; start on another project only when that is the one already set up.
  const start = projects.find((p) => p.id === "default" && p.saved) || projects.find((p) => p.saved);
  const slugIn = keep(el("input", { id: "proj-slug", class: "input", type: "text", required: true }), start?.id || "default");
  const slug = () => slugIn.value.trim().toLowerCase() || "default";
  const values = projectValues(slug());
  const text = (id, attrs) => keep(el("input", { id, class: "input", type: "text", ...attrs }), values[id]);

  const nameIn = text("proj-name", { required: true });
  const presetSel = keep(
    el(
      "select",
      { id: "proj-preset", class: "input" },
      el("option", { value: "newsletter" }, "Newsletter (Updates, Promotions)"),
      el("option", { value: "release" }, "Software releases (Updates, Important)"),
      el("option", { value: "empty" }, "Empty (system categories only)"),
    ),
    "newsletter",
  );
  const fromNameIn = text("proj-from-name");
  const fromAddrIn = text("proj-from-addr", { type: "email", required: true });
  const replyToIn = text("proj-reply-to", { type: "email", placeholder: "hello@example.com (optional)" });
  // Another slug means another project: show what is saved for that one, except where something was typed.
  slugIn.addEventListener("change", () => {
    const next = projectValues(slug());
    for (const input of [nameIn, fromNameIn, fromAddrIn, replyToIn]) {
      if (!Object.prototype.hasOwnProperty.call(state.drafts, input.id)) input.value = next[input.id];
    }
  });

  const form = el("form", {
      class: "login-form",
      onsubmit: async (e) => {
        e.preventDefault();
        state.error = "";
        state.errorField = null;
        state.busy = true;
        render();
        try {
          const id = slug();
          const res = await api("/setup/project", {
            method: "POST",
            body: {
              id,
              name: nameIn.value.trim(),
              preset: presetSel.value,
              from_name: fromNameIn.value.trim(),
              from_address: fromAddrIn.value.trim(),
              reply_to: replyToIn.value.trim(),
            },
          });
          if (!res.data.ok) {
            failWith(res.data, "Could not save the project.", "proj-name");
            return;
          }
          state.projectId = id;
          state.message = `Project "${res.data.project.name}" ready.`;
          state.step = 5;
          await refreshStatus();
        } catch {
          state.error = "Could not reach the server. Check that Bydel is running and try again.";
        } finally {
          state.busy = false;
          render();
        }
      },
    },
    field("proj-slug", "Project slug", slugIn, "Use 'default' or a lowercase slug like 'acme'."),
    field("proj-name", "Project name", nameIn),
    field("proj-preset", "Category preset", presetSel, "Only for a new project. A project that exists keeps its categories."),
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
  const toIn = keep(
    el("input", {
      id: "test-to",
      class: "input",
      type: "email",
      required: true,
    }),
    "operator@example.com",
  );
  const form = el("form", {
      class: "login-form",
      onsubmit: async (e) => {
        e.preventDefault();
        state.error = "";
        state.errorField = null;
        state.busy = true;
        render();
        try {
          const res = await api("/setup/test-email", {
            method: "POST",
            body: { to: toIn.value.trim(), project_id: state.projectId },
          });
          if (!res.data.ok) {
            state.error = res.data.outcome?.error
              ? `The test email failed: ${res.data.outcome.error}`
              : `The test email failed. ${errorMessage(res.data)}`;
            state.errorField = res.data.error === "invalid_recipient" ? "test-to" : null;
          } else {
            state.message = `Test email sent (${res.data.outcome?.status || "ok"}).`;
          }
        } catch {
          state.error = "Could not reach the server. Check that Bydel is running and try again.";
        } finally {
          state.busy = false;
          render();
        }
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
            state.errorField = null;
            state.busy = true;
            render();
            try {
              const res = await api("/setup/complete", { method: "POST", body: {} });
              if (!res.data.ok) {
                failWith(res.data, "Could not finish setup.");
                return;
              }
              state.step = 6;
            } catch {
              state.error = "Could not reach the server. Check that Bydel is running and try again.";
            } finally {
              state.busy = false;
              render();
            }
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
  // The user guide, served by every deployment at /docs (design 14.8). A new tab keeps setup open.
  root.appendChild(
    el(
      "div",
      { class: "login-foot" },
      el("span", { class: "caption" }, "Need help?"),
      el("a", { href: "/docs/", target: "_blank", rel: "noopener", "aria-label": "Read the guide (opens in a new tab)" }, "Read the guide"),
    ),
  );
  if (state.errorField) {
    const bad = document.getElementById(state.errorField);
    if (bad) bad.focus();
  }
}

refreshStatus();
