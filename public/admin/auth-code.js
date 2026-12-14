// Shared two-factor helpers for every admin form that takes "an authenticator code or a recovery code":
// the main sign-in, password change, turning two-factor off, and the /admin/cli-auth sign-in (design 17.6,
// security round 4 R4-M2). One module, so the forms cannot drift apart again: a recovery code sent as
// `totp_code` fails, counts as a wrong attempt and can lock the admin out.

/**
 * Build the second-factor part of a request body from what the admin typed.
 * Exactly six digits (spaces ignored) is an authenticator code; anything else is a recovery code.
 * `totpField` names the authenticator field (`totp_code` for sign-in and password change, `code` for
 * turning two-factor off).
 */
export function secondFactorPayload(raw, opts = {}) {
  const totpField = opts.totpField || "totp_code";
  const code = String(raw ?? "").trim();
  if (!code) return {};
  const compact = code.replace(/\s/g, "");
  return /^\d{6}$/.test(compact) ? { [totpField]: compact } : { recovery_code: code };
}

/** Sign-in errors that mean "show or re-check the code field". */
const SECOND_FACTOR_ERRORS = new Set(["totp_required", "invalid_totp", "invalid_recovery_code", "invalid_credentials"]);

/**
 * What a failed `POST /api/admin/login` means for a sign-in form.
 * `code` is the API error, `status` the HTTP status, `firstPrompt` true when the code field was not shown yet.
 * Returns the message, whether the code field must be shown, which fields to mark invalid and what to focus.
 */
export function describeLoginError({ code, status, firstPrompt = false }) {
  if (SECOND_FACTOR_ERRORS.has(code)) {
    if (code === "totp_required") {
      return {
        message: "Enter the code from your authenticator app.",
        needsCode: true,
        codeInvalid: !firstPrompt,
        passwordInvalid: false,
        focus: "code",
      };
    }
    if (code === "invalid_credentials") {
      return {
        message: "Wrong password or code. Codes change every 30 seconds.",
        needsCode: true,
        codeInvalid: true,
        passwordInvalid: true,
        focus: "code",
      };
    }
    return {
      message:
        code === "invalid_recovery_code"
          ? "That recovery code did not work."
          : "That code did not work. Codes change every 30 seconds.",
      needsCode: true,
      codeInvalid: true,
      passwordInvalid: false,
      focus: "code",
    };
  }
  return {
    message:
      status === 401
        ? "Wrong password."
        : status === 429
          ? "Too many attempts. Try again in 15 minutes."
          : `Sign in failed (${code}).`,
    needsCode: false,
    codeInvalid: false,
    passwordInvalid: true,
    focus: "password",
  };
}
