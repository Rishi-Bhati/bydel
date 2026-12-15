/**
 * Source-level and page checks for the fixes from admin UI review 3 (14 items). Browser verification lives in
 * the review-3 fixes report; these tests keep the fixes from regressing.
 */
import { beforeAll, describe, expect, it } from "vitest";
import { env, SELF } from "cloudflare:test";
import { SETUP_PAGE_JS } from "../src/setup-page.generated";
import { setupTestDb } from "./helpers";

beforeAll(setupTestDb);

async function readAdminAsset(name: string): Promise<string> {
  const res = await env.ASSETS.fetch(new Request(`https://example.com/admin/${name}`));
  expect(res.status).toBe(200);
  return res.text();
}

async function cliAuthPage(query = ""): Promise<{ status: number; html: string; csp: string }> {
  const res = await SELF.fetch(`https://example.com/admin/cli-auth${query}`);
  return { status: res.status, html: await res.text(), csp: res.headers.get("content-security-policy") ?? "" };
}

describe("Admin UI review 3", () => {
  it("CLI auth: sign-in errors sit in the form as an alert; page notices are an .alert (item 1)", async () => {
    const { html } = await cliAuthPage();
    expect(html).toMatch(/<form id="cli-signin-form"[\s\S]*<p id="cli-signin-error" class="field-error" role="alert"><\/p>[\s\S]*<\/form>/);
    expect(html).toContain('<div id="cli-auth-status" class="alert cli-auth-status" role="status" hidden>');
    expect(html).not.toContain('id="cli-auth-status" class="field-hint"');
    const css = await readAdminAsset("admin.css");
    expect(css).toMatch(/\.cli-auth-status \{ margin-bottom: var\(--s-4\); \}/);
    const js = await readAdminAsset("cli-auth.js");
    // Errors are assertive, confirmations polite; sign-in failures go to the in-form error line.
    expect(js).toContain('statusEl.setAttribute("role", kind === "error" ? "alert" : "status");');
    expect(js).toContain("showSigninError(outcome.message);");
    expect(js).toContain('"Device authorized. You can close this tab and return to your terminal.", "ok"');
  });

  it("CLI auth: the invalid-callback page uses the sign-in layout, theme.js and stays under the strict CSP (item 2)", async () => {
    const { status, html, csp } = await cliAuthPage("?redirect_uri=https%3A%2F%2Fexample.com%2Fcallback");
    expect(status).toBe(400);
    expect(html).toContain('<main class="login-wrap" id="main">');
    expect(html).toContain('<section class="login-box" aria-labelledby="cli-auth-title">');
    expect(html).toContain('<div class="login-head">');
    expect(html).toContain('<meta name="color-scheme" content="dark light" />');
    expect(html).toContain('<script src="/admin/theme.js"></script>');
    expect(html).not.toMatch(/class="signin(-card|-head)?"/);
    // Still no inline script or style.
    expect(html).not.toMatch(/<script>(?!<\/script>)/);
    expect(html).not.toMatch(/<style|style="/);
    expect(csp).toContain("script-src 'self'");
  });

  it("CLI auth: every form disables its buttons and sets aria-busy while a request is in flight (item 3)", async () => {
    const js = await readAdminAsset("cli-auth.js");
    expect(js).toContain("function setBusy(buttons, busy)");
    expect(js).toContain('btn.setAttribute("aria-busy", "true")');
    expect(js).toContain("setBusy([signinBtn], true);");
    expect(js).toContain("setBusy([signinBtn], false);");
    expect(js.match(/setBusy\(\[approveBtn, denyBtn\], true\);/g)?.length).toBe(3);
    expect(js).toContain("if (signinBtn?.disabled) return;");
    expect(js).toContain("if (approveBtn?.disabled) return;");
    expect(js).toContain("if (denyBtn.disabled) return;");
    // The security plumbing is untouched: shared helper, CSRF header, lockout-aware messages.
    expect(js).toContain('import { describeLoginError, secondFactorPayload } from "./auth-code.js";');
    expect(js).toContain('headers["x-bydel-admin"] = "1";');
    expect(js).toContain("describeLoginError({ code: data.error || \"unknown_error\", status, firstPrompt: !codeShown })");
  });

  it("Sign-in screen: every current-password field shares a width and hint, and is called Current password (item 4)", async () => {
    const src = await readAdminAsset("screens-signin.js");
    expect(src).toContain('const CURRENT_PASSWORD_HINT = "Needed to confirm it is you.";');
    for (const id of ["tf-setup-password", "tf-enable-password", "tf-off-password", "al-password", "to-password"]) {
      expect(src, id).toMatch(new RegExp(`fieldWrap\\("${id}", "Current password", \\w+, CURRENT_PASSWORD_HINT\\)`));
    }
    expect(src).not.toContain('"Admin password", pw');
    expect(src).not.toContain("measure-sm");
    expect(src).not.toContain("Needed to save these settings.");
  });

  it("fieldWrap ties a hint to its control with aria-describedby, keeping existing ids (item 5)", async () => {
    const src = await readAdminAsset("ui.js");
    expect(src).toContain('const hintId = `${id}-hint`;');
    expect(src).toContain('if (!ids.includes(hintId)) control.setAttribute("aria-describedby", [...ids, hintId].join(" "));');
  });

  it("the empty-audience warning is a labelled region, not a dialog (item 6)", async () => {
    const src = await readAdminAsset("screens-mail.js");
    expect(src).not.toContain('role: "alertdialog"');
    expect(src).toContain('{ class: "alert is-warn", role: "region", "aria-labelledby": "c-empty-title" }');
    expect(src).toContain('id: "c-empty-keep", "aria-describedby": "c-empty-body"');
  });

  it("the empty Subscribers screen has one primary Add subscriber button (item 7)", async () => {
    const src = await readAdminAsset("screens-mail.js");
    expect(src).toContain('addSubscriberButton({ small: true, primary: false, id: "sub-add-empty" })');
    expect(src).toContain('class: `btn${primary ? " btn-primary" : ""}${small ? " btn-sm" : ""}`');
  });

  it("the pre-setup banner follows the page header, uses a secondary button and is not a live region (item 8)", async () => {
    const src = await readAdminAsset("admin.js");
    expect(src).toContain('role: "region", "aria-label": "First-run setup", id: "setup-banner"');
    expect(src).toContain('el("a", { class: "btn btn-sm", href: "/setup" }, "Continue setup")');
    expect(src).not.toContain('class: "btn btn-primary btn-sm", href: "/setup"');
    // Inserted after the screen renders, under its header row.
    expect(src).toMatch(/screen\.render\(canvas\);[\s\S]{0,200}const banner = setupBanner\(\);[\s\S]{0,120}head\.after\(banner\)/);
  });

  it("failing inputs get aria-invalid in the sign-in, password and setup forms (item 9)", async () => {
    const signin = await readAdminAsset("screens-signin.js");
    expect(signin).toContain('pw.setAttribute("aria-invalid", "true"); pw.focus(); return;');
    expect(signin).toContain('code.setAttribute("aria-invalid", "true"); code.focus(); return;');
    expect(signin).toContain('emailInput.removeAttribute("aria-invalid");');
    expect(signin.match(/emailInput\.setAttribute\("aria-invalid", "true"\)/g)?.length).toBe(3);
    expect(signin).toContain('if (err.code === "invalid_alert_email") {');

    const admin = await readAdminAsset("admin.js");
    expect(admin).toContain('newInput.setAttribute("aria-invalid", "true"); newInput.focus(); return;');
    expect(admin).toContain('repeatInput.setAttribute("aria-invalid", "true"); repeatInput.focus(); return;');
    expect(admin).toContain('err.code === "password_too_short" || err.code === "password_too_long" || err.code === "password_not_new"');

    expect(SETUP_PAGE_JS).toMatch(/state\.error = "Passwords do not match\.";[\s\S]{0,140}state\.errorField = "confirm-pw";/);
  });

  it("code inputs use the mono face and the password-change code field matches sign-in (item 10)", async () => {
    const admin = await readAdminAsset("admin.js");
    expect(admin).toMatch(/id: "login-code", class: "mono"/);
    expect(admin).toMatch(/id: "pw-code", class: "mono"/);
    expect(admin).toContain('fieldWrap("pw-code", "Code from your authenticator app", codeInput, "Or one of your recovery codes. Required because two-factor sign-in is on.")');
    expect(admin).not.toContain("123456 or recovery code");
    const { html } = await cliAuthPage();
    expect(/<input id="cli-totp"[^>]*>/.exec(html)?.[0]).toContain('class="mono"');
    const userCode = /<input id="cli-user-code"[^>]*>/.exec(html)?.[0] ?? "";
    expect(userCode).toContain('class="mono"');
    expect(userCode).toContain('spellcheck="false"');
    expect(userCode).toContain('autocomplete="off"');
  });

  it("the volume legend has no stray class and no gap before the colon (item 11)", async () => {
    const src = await readAdminAsset("charts.js");
    expect(src).not.toContain("legend-total");
    expect(src).toContain('"Handed ", el("b", {}, `${fmt(totals.total)}:`)');
  });

  it("CLI auth: labelled section, focus on the password, readable approval errors (item 12)", async () => {
    const { html } = await cliAuthPage();
    expect(html).toContain('<section class="login-box" aria-labelledby="cli-auth-title">');
    expect(html).toContain('<h1 id="cli-auth-title">Authorize CLI access</h1>');
    const js = await readAdminAsset("cli-auth.js");
    expect(js).toMatch(/if \(signinForm\) signinForm\.hidden = false;\s*passwordInput\?\.focus\?\.\(\);/);
    expect(js).toMatch(/passwordInput\?\.setAttribute\("aria-invalid", "true"\);\s*passwordInput\?\.select\?\.\(\);/);
    expect(js).toContain("const APPROVAL_ERRORS = {");
    for (const code of ["session_required", "rate_limited", "invalid_user_code", "not_found", "expired_token", "code_already_used", "unknown_project"]) {
      expect(js, code).toMatch(new RegExp(`\\b${code}: "`));
    }
    // No raw API code is pasted into a sentence any more.
    expect(js).not.toContain("Authorization failed: ${");
    expect(js).not.toContain("Approval failed: ${");
    expect(js).not.toContain("Deny failed: ${");
  });

  it("Add subscriber marks the consent box invalid and both forms set aria-busy (item 13)", async () => {
    const mail = await readAdminAsset("screens-mail.js");
    expect(mail).toContain('consent.setAttribute("aria-invalid", "true"); consent.focus(); return;');
    expect(mail).toContain('saveBtn.setAttribute("aria-busy", "true");');
    expect(mail).toContain('saveBtn.removeAttribute("aria-busy");');
    const admin = await readAdminAsset("admin.js");
    expect(admin.match(/submitBtn\.setAttribute\("aria-busy", "true"\);/g)?.length).toBe(2);
    expect(admin.match(/submitBtn\.removeAttribute\("aria-busy"\);/g)?.length).toBe(2);
    const css = await readAdminAsset("admin.css");
    expect(css).toContain('input[type="checkbox"][aria-invalid="true"]');
  });

  it("a wrong current password is cleared on Password change, like on the Sign-in screen (item 14)", async () => {
    const admin = await readAdminAsset("admin.js");
    expect(admin).toMatch(/err\.code === "invalid_password"\) \{[\s\S]{0,200}currentInput\.value = "";\s*currentInput\.focus\(\);/);
  });
});

describe("Admin UI review 4 nits", () => {
  it("CLI auth: stale aria-invalid is cleared, deny marks a bad code, focus moves into the approve step", async () => {
    const js = await readAdminAsset("cli-auth.js");
    expect(js.match(/userCodeInput\?\.removeAttribute\("aria-invalid"\);/g)?.length).toBe(2);
    expect(js.match(/data\.error === "invalid_user_code" \|\| data\.error === "not_found"/g)?.length).toBe(2);
    expect(js).toMatch(/async function showApproveForm\(\) \{[\s\S]*?first\?\.focus\?\.\(\);/);
  });

  it("CLI auth: network failures are shown, and the change-password notice links to the admin", async () => {
    const js = await readAdminAsset("cli-auth.js");
    expect(js.match(/\} catch \{\s*show(Status|SigninError)\(NETWORK_ERROR/g)?.length).toBe(3);
    expect(js).toContain('init().catch(() => showStatus(NETWORK_ERROR, "error"));');
    expect(js).toContain('showStatus(MUST_CHANGE_PASSWORD, "info", "", { adminLink: true });');
    const { html } = await cliAuthPage();
    expect(html).toContain('<p class="cli-auth-status-link" id="cli-auth-status-link" hidden><a class="btn btn-sm" href="/admin">');
    expect(html).not.toMatch(/id="cli-auth-status"[\s\S]{0,120}class="stack"/);
  });

  it("Sign-in: two-factor buttons are busy while in flight; only one primary button at rest", async () => {
    const js = await readAdminAsset("screens-signin.js");
    expect(js).toContain('setupBtn.setAttribute("aria-busy", "true");');
    expect(js.match(/btn\.setAttribute\("aria-busy", "true"\);/g)?.length).toBeGreaterThanOrEqual(2);
    expect(js).toContain('class: "btn" }, "Save alerts"');
    expect(js).toContain('class: "btn" }, "Save timeouts"');
  });
});
