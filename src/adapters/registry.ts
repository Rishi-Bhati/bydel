// Delivery adapter registry (design 7.4 order).
import type { Adapter } from "./types";
import { outboxAdapter } from "./outbox";
// import { unsentAdapter } from "./unsent"; // Built in parallel; uncomment when merged.
import { resendAdapter } from "./resend";
import { postmarkAdapter } from "./postmark";
import { sesAdapter } from "./ses";
import { smtpAdapter } from "./smtp";
import { sendgridAdapter } from "./sendgrid";
import { mailgunAdapter } from "./mailgun";

export const ADAPTERS: readonly Adapter[] = [
  outboxAdapter,
  // unsentAdapter, // Built in parallel; uncomment when merged.
  resendAdapter,
  postmarkAdapter,
  sesAdapter,
  smtpAdapter,
  sendgridAdapter,
  mailgunAdapter,
];

const BUILTIN_BY_KIND = new Map<string, Adapter>(ADAPTERS.map((a) => [a.kind, a]));
const TEST_OVERRIDES = new Map<string, Adapter>();

export function getAdapter(kind: string): Adapter | undefined {
  return TEST_OVERRIDES.get(kind) ?? BUILTIN_BY_KIND.get(kind);
}

export function listAdapters(): readonly Adapter[] {
  return ADAPTERS;
}

/** Register an adapter override for tests (e.g. fake capability adapters). */
export function registerTestAdapter(adapter: Adapter): void {
  TEST_OVERRIDES.set(adapter.kind, adapter);
}

/** Remove one or all test adapter overrides. */
export function clearTestAdapters(kind?: string): void {
  if (kind) TEST_OVERRIDES.delete(kind);
  else TEST_OVERRIDES.clear();
}
