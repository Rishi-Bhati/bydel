/**
 * Built-in sequence presets (Q3, design/19-sequences.md 19.8).
 * Shipped as starting points a project can copy and edit:
 *   - welcome: Welcome series on `confirmed`
 *   - beta_onboarding: Beta onboarding on `channel_changed` to beta
 *   - reconfirm: Re-confirm for single opt-in subscribers (11.5), one-step `manual` sequence
 */
import type { SequenceStatus, SequenceTrigger } from "../data";
import type { SequenceStepConditions, SequenceTriggerFilter } from "./types";

export interface SequencePresetStep {
  delay_minutes: number;
  preferred_category_id: string;
  preferred_category_type: "topic" | "important";
  subject: string;
  preheader: string;
  body_md: string;
  conditions: SequenceStepConditions | null;
}

export interface SequencePreset {
  id: string;
  name: string;
  description: string;
  trigger: SequenceTrigger;
  trigger_filter: SequenceTriggerFilter | null;
  exit_channels: string[] | null;
  allow_reentry: boolean;
  steps: SequencePresetStep[];
}

const DAY_MINUTES = 24 * 60;

export const SEQUENCE_PRESETS: readonly SequencePreset[] = [
  {
    id: "welcome",
    name: "Welcome series",
    description:
      "Four-step onboarding sequence sent after a subscriber confirms: day 0 welcome, day 2 tip, day 7 platforms, day 30 check-in.",
    trigger: "confirmed",
    trigger_filter: null,
    exit_channels: null,
    allow_reentry: false,
    steps: [
      {
        delay_minutes: 0,
        preferred_category_id: "updates",
        preferred_category_type: "topic",
        subject: "Welcome aboard",
        preheader: "Glad to have you here — here is what to expect.",
        body_md:
          "Thanks for subscribing. You will get occasional updates when something worth reading ships.\n\nYou can change your channel or topics anytime from your preferences link below.",
        conditions: { subscribed: true },
      },
      {
        delay_minutes: 2 * DAY_MINUTES,
        preferred_category_id: "updates",
        preferred_category_type: "topic",
        subject: "A quick tip to get the most out of it",
        preheader: "One small shortcut that saves time.",
        body_md:
          "Here is a quick tip after your first couple of days.\n\nExplore the settings and choose the release channel that fits you best — stable for polished releases, or beta to try new changes early.",
        conditions: { subscribed: true },
      },
      {
        delay_minutes: 5 * DAY_MINUTES,
        preferred_category_id: "updates",
        preferred_category_type: "topic",
        subject: "Available on your other devices too",
        preheader: "Use it wherever you work.",
        body_md:
          "A week in — just a quick note that you can stay in sync across your other platforms as well.\n\nVisit our site to grab the build for your other devices.",
        conditions: { subscribed: true },
      },
      {
        delay_minutes: 23 * DAY_MINUTES,
        preferred_category_id: "updates",
        preferred_category_type: "topic",
        subject: "How is it going so far?",
        preheader: "Hit reply and let us know.",
        body_md:
          "It has been about a month since you joined. If anything feels rough or you have an idea you would like to see, just reply to this email — a real person reads every reply.",
        conditions: { subscribed: true },
      },
    ],
  },
  {
    id: "beta_onboarding",
    name: "Beta onboarding",
    description:
      "Two-step sequence when a subscriber switches to the beta channel: what is in beta and how to report a bug. Exits if they return to stable.",
    trigger: "channel_changed",
    trigger_filter: { channel: "beta" },
    exit_channels: ["stable"],
    allow_reentry: false,
    steps: [
      {
        delay_minutes: 0,
        preferred_category_id: "updates",
        preferred_category_type: "topic",
        subject: "Welcome to the beta channel",
        preheader: "What changed in this beta and what to watch for.",
        body_md:
          "Thanks for helping test upcoming releases on the beta channel.\n\nBeta builds include features still being polished. You can switch back to the stable channel at any time from your preferences page.",
        conditions: { subscribed: true, channel: "beta" },
      },
      {
        delay_minutes: 3 * DAY_MINUTES,
        preferred_category_id: "updates",
        preferred_category_type: "topic",
        subject: "How to report a beta bug",
        preheader: "The details that help us fix issues fast.",
        body_md:
          "Spotted something odd in the beta? Reply to this email or open an issue with:\n\n- Your platform and app version\n- What you expected to happen\n- What happened instead\n\nThank you for testing.",
        conditions: { subscribed: true, channel: "beta" },
      },
    ],
  },
  {
    id: "reconfirm",
    name: "Re-confirm single opt-in",
    description:
      "One-step manual sequence for subscribers who joined without a confirmation email (single opt-in), asking them to review or confirm their subscription.",
    trigger: "manual",
    trigger_filter: null,
    exit_channels: null,
    allow_reentry: false,
    steps: [
      {
        delay_minutes: 0,
        preferred_category_id: "important",
        preferred_category_type: "important",
        subject: "Please confirm you still want our emails",
        preheader: "Keep your subscription active or unsubscribe in one click.",
        body_md:
          "You signed up without email confirmation. We want to make sure you actually want to hear from us.\n\nIf you want to keep receiving updates, you can review your preferences using the link below. If not, use the one-click unsubscribe link and we will stop immediately.",
        conditions: { subscribed: true },
      },
    ],
  },
];

export function listSequencePresets(): readonly SequencePreset[] {
  return SEQUENCE_PRESETS;
}

export function getSequencePreset(presetId: string): SequencePreset | null {
  return SEQUENCE_PRESETS.find((p) => p.id === presetId) ?? null;
}

export interface CopyPresetOptions {
  id?: string;
  name?: string;
  status?: Extract<SequenceStatus, "draft" | "active">;
}
