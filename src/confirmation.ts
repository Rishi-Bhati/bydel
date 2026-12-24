/**
 * Confirmation setting (design/11-email-config.md section 11.5, design/17-security.md task S6).
 *
 * Single source of truth for:
 * - Lookup order: per-source -> project default -> instance default
 * - Effective confirmation provenance and plain-words summaries
 * - Transition detection for warnings and automatic protections
 * - Deterministic consent_text_version hashing of the signup wording shown to subscribers
 */
import type { ConfirmationChoice, ProjectConfig } from "./config";
import type { resolvePageTexts } from "./pages";
import { CONFIRMATION_OFF_WARNING_TEXT } from "./email-config/safety";

type ResolvedPageTexts = ReturnType<typeof resolvePageTexts>;

export { CONFIRMATION_OFF_WARNING_TEXT };

export const ATTACK_FALLBACK_OFF_WARNING_TEXT =
  "During attack mode, signups will continue to be subscribed at once without confirmation emails. Turn this off only if you have another way to stop list bombing.";

export const CONFIRMATION_SOURCES = ["website", "hosted_page", "app", "api"] as const;
export type ConfirmationSource = (typeof CONFIRMATION_SOURCES)[number];
export type ConfirmationProvenance = "source" | "project" | "instance";

export interface EffectiveConfirmationEntry {
  value: "on" | "off";
  source: ConfirmationProvenance;
}

export type EffectiveConfirmationMap = Record<ConfirmationSource, EffectiveConfirmationEntry>;
export type EffectiveConfirmationSummaryMap = Record<ConfirmationSource, string>;

const SOURCE_LABELS: Record<ConfirmationSource, string> = {
  website: "Website signups",
  hosted_page: "Hosted page signups",
  app: "App signups",
  api: "API signups",
};

const PROVENANCE_LABELS: Record<ConfirmationProvenance, string> = {
  source: "set for this source",
  project: "set on this project",
  instance: "inherited from instance default",
};

export function normalizeInstanceConfirmation(raw: string | null | undefined): "on" | "off" {
  return raw === "off" ? "off" : "on";
}

/**
 * Resolve effective confirmation value and provenance for every signup source.
 * Most specific non-'inherit' value wins: source -> project -> instance.
 */
export function resolveEffectiveConfirmation(
  instanceDefault: "on" | "off",
  projectDefault: ConfirmationChoice,
  perSource: Record<ConfirmationSource, ConfirmationChoice>,
): EffectiveConfirmationMap {
  const out = {} as EffectiveConfirmationMap;
  for (const s of CONFIRMATION_SOURCES) {
    const srcChoice = perSource[s];
    if (srcChoice && srcChoice !== "inherit") {
      out[s] = { value: srcChoice, source: "source" };
    } else if (projectDefault !== "inherit") {
      out[s] = { value: projectDefault, source: "project" };
    } else {
      out[s] = { value: instanceDefault, source: "instance" };
    }
  }
  return out;
}

export function resolveEffectiveConfirmationFromConfig(
  instanceDefault: string | null | undefined,
  config: ProjectConfig,
): EffectiveConfirmationMap {
  return resolveEffectiveConfirmation(
    normalizeInstanceConfirmation(instanceDefault),
    config.confirmation.default,
    {
      website: config.confirmation.website,
      hosted_page: config.confirmation.hosted_page,
      app: config.confirmation.app,
      api: config.confirmation.api,
    },
  );
}

/**
 * Boolean helper for the public subscribe path: true = confirmation email required (double opt-in),
 * false = subscribed at once (single opt-in).
 */
export function resolveConfirmationForSource(
  config: ProjectConfig,
  instanceConfirmation: string | null | undefined,
  source: ConfirmationSource,
): boolean {
  const effective = resolveEffectiveConfirmationFromConfig(instanceConfirmation, config);
  return effective[source].value === "on";
}

/**
 * Plain-words summary for each signup source (design/11-email-config.md 11.5):
 * e.g. "Website signups: confirmation email, set on this project".
 *
 * Without an API key nobody can prove a source, so confirmation on the website or the hosted page holds
 * for every caller without one (17.4). The summary says what happens, not only what is set.
 */
export function formatConfirmationSummary(effective: EffectiveConfirmationMap): EffectiveConfirmationSummaryMap {
  const out = {} as EffectiveConfirmationSummaryMap;
  const publicOn = effective.website.value === "on" || effective.hosted_page.value === "on";
  for (const s of CONFIRMATION_SOURCES) {
    const entry = effective[s];
    if (publicOn && entry.value === "off") {
      const provenance = PROVENANCE_LABELS[entry.source];
      out[s] =
        s === "website" || s === "hosted_page"
          ? `${SOURCE_LABELS[s]}: confirmation email, because ${s === "website" ? "hosted page" : "website"} signups need it`
          : `${SOURCE_LABELS[s]}: subscribed at once with a Subscribers API key, confirmation email without one, ${provenance}`;
      continue;
    }
    const modeLabel = entry.value === "on" ? "confirmation email" : "subscribed at once";
    out[s] = `${SOURCE_LABELS[s]}: ${modeLabel}, ${PROVENANCE_LABELS[entry.source]}`;
  }
  return out;
}

export interface ConfirmationTransition {
  turnedOffSources: ConfirmationSource[];
  turnedOnSources: ConfirmationSource[];
  anyTurnedOff: boolean;
  webTurnedOff: boolean;
  attackFallbackTurnedOff: boolean;
}

/**
 * Compare effective confirmation before and after a configuration change to determine
 * whether warnings and automatic protections (Turnstile + welcome email) should fire.
 */
export function detectConfirmationTransitions(
  before: EffectiveConfirmationMap,
  after: EffectiveConfirmationMap,
  beforeAttackFallback: boolean,
  afterAttackFallback: boolean,
): ConfirmationTransition {
  const turnedOffSources: ConfirmationSource[] = [];
  const turnedOnSources: ConfirmationSource[] = [];
  for (const s of CONFIRMATION_SOURCES) {
    if (before[s].value === "on" && after[s].value === "off") {
      turnedOffSources.push(s);
    } else if (before[s].value === "off" && after[s].value === "on") {
      turnedOnSources.push(s);
    }
  }
  return {
    turnedOffSources,
    turnedOnSources,
    anyTurnedOff: turnedOffSources.length > 0,
    webTurnedOff: turnedOffSources.includes("website") || turnedOffSources.includes("hosted_page"),
    attackFallbackTurnedOff: beforeAttackFallback && !afterAttackFallback,
  };
}

/**
 * Compute a deterministic, content-addressed version identifier (`v1:<12-hex>`) of the
 * signup wording shown to the subscriber so the operator can prove consent later (11.5).
 */
export async function computeConsentTextVersion(
  texts: ResolvedPageTexts,
  brand: { wordmark: string; privacy_url?: string | null },
): Promise<string> {
  const canonical = JSON.stringify({
    wordmark: brand.wordmark ?? "",
    privacy_url: brand.privacy_url ?? null,
    prompt: {
      heading: texts.prompt.heading ?? "",
      body: texts.prompt.body ?? "",
      cta: texts.prompt.cta ?? "",
    },
    subscribe: {
      heading: texts.subscribe.heading ?? "",
      body: texts.subscribe.body ?? "",
      button: texts.subscribe.button ?? "",
    },
  });
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(canonical));
  const hex = [...new Uint8Array(digest)]
    .slice(0, 6)
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
  return `v1:${hex}`;
}

/**
 * Ensure the built-in `welcome` category exists and is enabled for a project (11.5 automatic
 * protection when confirmation is turned off). Returns true if it was created or toggled on.
 */
export async function ensureWelcomeCategoryEnabled(projDb: {
  getCategory(id: string): Promise<{ enabled: number } | null>;
  updateCategory(id: string, patch: { enabled?: boolean }): Promise<unknown>;
  createCategory(input: {
    id: string;
    type: "system" | "transactional" | "topic" | "important";
    label: string;
    description?: string;
    enabled?: boolean;
    defaultAudience?: string | null;
    priority?: "immediate" | "normal";
    builtin?: boolean;
  }): Promise<void>;
}): Promise<boolean> {
  const welcomeCat = await projDb.getCategory("welcome");
  if (!welcomeCat) {
    await projDb.createCategory({
      id: "welcome",
      type: "system",
      label: "Welcome",
      description: "Welcome email after subscribing",
      enabled: true,
      defaultAudience: null,
      priority: "immediate",
      builtin: true,
    });
    return true;
  }
  if (welcomeCat.enabled !== 1) {
    await projDb.updateCategory("welcome", { enabled: true });
    return true;
  }
  return false;
}
