/**
 * Source-level and API checks for the admin and setup UI fixes from the fresh-instance E2E retest.
 * Browser verification lives in the retest-fixes report; these tests keep the fixes from regressing.
 */
import { describe, expect, it } from "vitest";
import { env } from "cloudflare:test";
import { SETUP_PAGE_JS } from "../src/setup-page.generated";
import { SEQUENCE_PRESETS } from "../src/sequences/presets";
import { createClashContext, jsonPost } from "./clash-helpers";

async function readAdminAsset(name: string): Promise<string> {
  const res = await env.ASSETS.fetch(new Request(`https://example.com/admin/${name}`));
  expect(res.status).toBe(200);
  return res.text();
}

describe("Admin UI retest fixes", () => {
  it("setup page maps error codes to sentences and keeps what the operator typed (item 1)", () => {
    expect(SETUP_PAGE_JS).toContain("const ERROR_MESSAGES = {");
    // invalid_public_url explains what is allowed: an http/https origin, nothing after it.
    expect(SETUP_PAGE_JS).toMatch(/invalid_public_url:[\s\S]{0,80}origin only/);
    expect(SETUP_PAGE_JS).toContain("No user name or password, path, query (?) or fragment (#).");
    for (const code of ["invalid_password", "password_too_short", "invalid_project_slug", "invalid_from_address", "invalid_recipient", "setup_already_done"]) {
      expect(SETUP_PAGE_JS).toContain(`${code}:`);
    }
    // Typed values live in state.drafts and are cleared only on success.
    expect(SETUP_PAGE_JS).toContain("function keep(input, fallback");
    expect(SETUP_PAGE_JS).toContain('clearDrafts("inst-name", "inst-url")');
    // The failing field is marked and focused.
    expect(SETUP_PAGE_JS).toContain('inputEl.setAttribute("aria-invalid", "true")');
    expect(SETUP_PAGE_JS).toContain("invalid_public_url: \"inst-url\"");
  });

  it("sign-in forms clear only the wrong password and keep the two-factor code (item 2)", async () => {
    const src = await readAdminAsset("screens-signin.js");
    expect(src).toContain("export function markFailedFields(err, { password = null, code = null } = {})");
    // Every form with a current password goes through markFailedFields.
    expect(src.match(/markFailedFields\(/g)?.length ?? 0).toBeGreaterThanOrEqual(6);
    // No form wipes the code field on a password error any more.
    expect(src).not.toMatch(/code(Input)?\.value = "";/);
  });

  it("says the alert address also gets the two-factor on/off alerts (item 3)", async () => {
    const src = await readAdminAsset("screens-signin.js");
    expect(src).toContain("Also gets an alert whenever two-factor is turned on or off");
  });

  it("campaign composer warns before queueing to 0 recipients (item 4)", async () => {
    const src = await readAdminAsset("screens-mail.js");
    expect(src).toContain('e.code === "no_recipients"');
    expect(src).toContain("allow_empty: true");
    expect(src).toContain("Nobody will receive this campaign");
    // An inline labelled region, not a dialog (UI review 3, item 6).
    expect(src).not.toContain('role: "alertdialog"');
    // The flag lands on the live composer, not one replaced by a reload during the save.
    expect(src).toContain("if (local.composer) local.composer.emptyAudience = true;");
  });

  it("subscribers empty state offers controls that exist (item 5)", async () => {
    const src = await readAdminAsset("screens-mail.js");
    expect(src).toContain("function openAddSubscriberDrawer");
    expect(src).toContain('await papi("/subscribers", { method: "POST"');
    expect(src).toContain("Open Integrate");
    expect(src).not.toMatch(/[Ii]mport (a )?CSV/);
    // Adding someone refreshes the rail count.
    expect(src).toContain("state.counts.subscribers = o.cards.subscribed");
  });

  it("instance runtime explains SITE_ORIGIN against the Public URL (item 6)", async () => {
    const src = await readAdminAsset("screens-instance.js");
    expect(src).toContain("Links in email");
    expect(src).toContain("SITE_ORIGIN (deployment)");

    const ctx = await createClashContext({ withAdmin: true });
    const res = await ctx.adminFetch("/api/admin/instance");
    expect(res.status).toBe(200);
    const body = (await res.json()) as { runtime: { emailLinkOrigin: string; emailLinkOriginSource: string; siteOriginSet: boolean } };
    expect(typeof body.runtime.emailLinkOrigin).toBe("string");
    expect(["public_url", "site_origin", "default"]).toContain(body.runtime.emailLinkOriginSource);
    expect(typeof body.runtime.siteOriginSet).toBe("boolean");
  });

  it("volume chart legend totals the handed count, like the KPI (item 7)", async () => {
    const src = await readAdminAsset("charts.js");
    expect(src).toContain("IN_FLIGHT");
    expect(src).toMatch(/Handed /);
  });

  it("shows a pre-setup banner while first-run setup is unfinished (item 9)", async () => {
    const src = await readAdminAsset("admin.js");
    expect(src).toContain("export function setupBanner()");
    expect(src).toContain("First-run setup is not finished");
    expect(src).toContain('href: "/setup"');
  });

  it("styles placeholders once, faded and italic (item 12)", async () => {
    const css = await readAdminAsset("admin.css");
    expect(css).toContain("--placeholder:");
    expect(css).toMatch(/input::placeholder, textarea::placeholder \{[^}]*color: var\(--placeholder\)[^}]*font-style: italic/);
  });

  it("refreshes the Outbox count after a test send (item 13)", async () => {
    const src = await readAdminAsset("screens-mail.js");
    expect(src).toContain('await papi("/outbox").then((o) => { state.counts.outbox = (o.rows || []).length; })');
  });

  it("previews the built-in confirmation email when there is no custom template (item 14)", async () => {
    const ctx = await createClashContext({ withAdmin: true });
    const res = await ctx.adminFetch("/api/admin/projects/default/templates/confirm/preview", jsonPost({}));
    expect(res.status).toBe(200);
    const body = (await res.json()) as { builtin?: boolean; html: string; subject: string };
    expect(body.builtin).toBe(true);
    expect(body.subject).toMatch(/^Confirm your /);
    expect(body.html).toContain("Confirm subscription");
    expect(body.html).toContain("style=");
    expect(body.html).not.toContain("_Nothing written yet._");
  });

  it("uses no internal doc references in operator-facing text (item 15)", async () => {
    const reconfirm = SEQUENCE_PRESETS.find((p) => p.id === "reconfirm");
    expect(reconfirm?.description).not.toMatch(/section \d|rule \d/);
    const email = await readAdminAsset("screens-email.js");
    expect(email).not.toContain("(rule 5.10)");
  });

  it("never draws a negative label on the refused scale (item 16)", async () => {
    const src = await readAdminAsset("charts.js");
    expect(src).toContain("textContent = fmt(maxDown)");
    expect(src).not.toMatch(/textContent = `[−-]\$\{fmt\(maxDown\)\}`/);
  });

  it("copy buttons confirm with a Copied toast and label, with a fallback (item 17)", async () => {
    const src = await readAdminAsset("core.js");
    expect(src).toContain('toastFn?.("Copied", "success")');
    expect(src).toContain('btn.textContent = "Copied"');
    expect(src).toContain("function legacyCopy(");
  });

  it("history rows say what changed, to the second (item 18)", async () => {
    const src = await readAdminAsset("screens-config.js");
    expect(src).toContain("export function changeSummary(");
    expect(src).toContain("fmtSeconds");
  });

  it("hides a token's plaintext once it is revoked (item 19)", async () => {
    const src = await readAdminAsset("screens-instance.js");
    expect(src).toContain("if (state.data.tokens?.newToken?.record?.id === t.id) state.data.tokens.newToken = null;");
    expect(src).toContain("!t.revoked_at");
  });

  it("keeps the last numeric column and tab underlines tidy (items 20, 21)", async () => {
    const css = await readAdminAsset("admin.css");
    expect(css).toContain("td.num:last-child");
    expect(css).toMatch(/\.tab[^{]*\{[^}]*text-decoration: none/);
  });
});
