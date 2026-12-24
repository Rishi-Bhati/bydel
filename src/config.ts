/**
 * Pure project configuration validator (design/06-schema.md).
 * Validates `projects.config` JSON, fills defaults, and returns path-addressed errors.
 */
import { isHttpUrl } from "./http";
import { isValidIanaTimeZone, type SendWindowConfig } from "./send-window";

export type { SendWindowConfig };

export type ConfirmationChoice = "inherit" | "on" | "off";

export interface BrandConfig {
  wordmark: string;
  accent: string;
  logo_url: string | null;
  site_url: string;
  privacy_url: string | null;
  footer_address: string;
}

export interface ProjectDefaults {
  sender_id: string;
  layout_id: string;
  connection_id: string | null;
}

export interface ChannelConfig {
  id: string;
  label: string;
  includes: string[];
  default?: boolean;
  beta?: boolean;
}

export interface ConfirmationPolicy {
  default: ConfirmationChoice;
  website: ConfirmationChoice;
  hosted_page: ConfirmationChoice;
  app: ConfirmationChoice;
  api: ConfirmationChoice;
  attack_fallback: boolean;
  /**
   * Trust `email_verified: true` from a server that holds an API key with the `subscribers`
   * permission, and subscribe at once instead of sending a confirmation email. Off by default.
   */
  trust_verified_email: boolean;
}

export interface PromptPolicy {
  first_ask_after_days: number;
  reask_after_days: number;
  max_asks: number;
}

export type TurnstileMode = "off" | "suspicious" | "always";

export interface TurnstileConfig {
  mode: TurnstileMode;
  site_key: string | null;
  allowed_hostnames?: string[];
  min_submit_ms?: number;
}

export interface RateLimitConfig {
  window_seconds: number;
  subscribe_per_ip: number;
  subscribe_with_token_per_ip: number;
  subscribe_per_project: number;
}

export interface AttackModeConfig {
  enabled: boolean;
  window_seconds: number;
  baseline_windows: number;
  spike_multiplier: number;
  min_threshold: number;
  clear_multiplier: number;
  clear_threshold: number;
  cooldown_windows: number;
}

export interface SecurityConfig {
  block_disposable_domains: boolean | null;
  disposable_allow: string[];
  disposable_block: string[];
}

export interface SequencesConfig {
  /** Max sequence emails per person per UTC day in this project (default 1; 0 disables cap). */
  daily_cap_per_subscriber: number;
}

export interface ProjectConfig {
  brand: BrandConfig;
  defaults: ProjectDefaults;
  channels: ChannelConfig[];
  platforms: string[];
  cors_origins: string[];
  public_signup: boolean;
  /** List this project's hosted signup page on the instance home page (`/`). Off unless the owner opts in. */
  list_on_home: boolean;
  confirmation: ConfirmationPolicy;
  daily_share: number | null;
  /** Also offered in `List-Unsubscribe`, after the person's own link. Null: only the link. */
  unsubscribe_mailto: string | null;
  prompt_policy: PromptPolicy;
  turnstile?: TurnstileConfig;
  rate_limits?: RateLimitConfig;
  attack_mode?: AttackModeConfig;
  security?: SecurityConfig;
  sequences?: SequencesConfig;
  send_window?: SendWindowConfig;
}

export interface ConfigValidationError {
  path: string;
  message: string;
}

export type ValidationResult =
  | { ok: true; value: ProjectConfig }
  | { ok: false; errors: ConfigValidationError[] };

export const PROJECT_SLUG_RE = /^[a-z0-9](?:[a-z0-9-]{0,30}[a-z0-9])?$/;
const ID_SLUG_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const HEX_COLOR_RE = /^#[0-9a-fA-F]{6}$/;
const CONFIRMATION_CHOICES = new Set<ConfirmationChoice>(["inherit", "on", "off"]);

/**
 * Migration 0002 and older versions stored this example address in every project. Nobody reads its mail,
 * so it counts as "no unsubscribe address" wherever a config is read, saved, exported or imported.
 */
const PLACEHOLDER_UNSUBSCRIBE_MAILTO = "unsubscribe@example.com";

export const DEFAULT_PROJECT_CONFIG: ProjectConfig = {
  brand: {
    wordmark: "Bydel",
    accent: "#3a5aff",
    logo_url: null,
    site_url: "https://example.com",
    privacy_url: null,
    footer_address: "Example Ltd, City, Country",
  },
  defaults: {
    sender_id: "default",
    layout_id: "default",
    connection_id: null,
  },
  channels: [
    { id: "stable", label: "Stable releases", includes: [], default: true },
    { id: "beta", label: "Beta and stable", includes: ["stable"], beta: true },
  ],
  platforms: ["linux", "windows", "android"],
  cors_origins: [],
  public_signup: true,
  list_on_home: false,
  confirmation: {
    default: "inherit",
    website: "inherit",
    hosted_page: "inherit",
    app: "inherit",
    api: "inherit",
    attack_fallback: true,
    trust_verified_email: false,
  },
  daily_share: 90,
  unsubscribe_mailto: null,
  prompt_policy: {
    first_ask_after_days: 0,
    reask_after_days: 30,
    max_asks: 2,
  },
};

export function isValidProjectSlug(slug: string): boolean {
  return slug.length >= 2 && slug.length <= 32 && PROJECT_SLUG_RE.test(slug);
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function isValidOrigin(raw: string): boolean {
  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return false;
    return parsed.origin === raw;
  } catch {
    return false;
  }
}

function isSimpleEmail(raw: string): boolean {
  const value = raw.trim().toLowerCase();
  if (!value || value.length > 254) return false;
  const parts = value.split("@");
  if (parts.length !== 2) return false;
  const [local, domain] = parts as [string, string];
  if (!local || !domain || local.length > 64) return false;
  if (!/^[^@\s]+$/.test(local)) return false;
  if (!domain.includes(".") || !/^[a-z0-9.-]+$/.test(domain)) return false;
  if (domain.startsWith(".") || domain.endsWith(".") || domain.includes("..")) return false;
  return (domain.split(".").pop() ?? "").length >= 2;
}

function hasChannelCycle(channels: ChannelConfig[]): string | null {
  const byId = new Map(channels.map((c) => [c.id, c]));
  const state = new Map<string, "visiting" | "visited">();

  const visit = (id: string): boolean => {
    state.set(id, "visiting");
    const ch = byId.get(id);
    if (ch) {
      for (const dep of ch.includes) {
        const s = state.get(dep);
        if (s === "visiting") return true;
        if (!s && visit(dep)) return true;
      }
    }
    state.set(id, "visited");
    return false;
  };

  for (const ch of channels) {
    if (!state.has(ch.id) && visit(ch.id)) return ch.id;
  }
  return null;
}

export function validateProjectConfig(input: unknown): ValidationResult {
  const errors: ConfigValidationError[] = [];
  if (!isPlainObject(input)) {
    return { ok: false, errors: [{ path: "", message: "config must be a JSON object" }] };
  }

  // --- brand --------------------------------------------------------------
  const brandIn = input.brand === undefined ? {} : input.brand;
  const brand: BrandConfig = { ...DEFAULT_PROJECT_CONFIG.brand };
  if (!isPlainObject(brandIn)) {
    errors.push({ path: "brand", message: "brand must be an object" });
  } else {
    if (brandIn.wordmark !== undefined) {
      if (typeof brandIn.wordmark !== "string" || !brandIn.wordmark.trim() || brandIn.wordmark.trim().length > 80) {
        errors.push({ path: "brand.wordmark", message: "must be a non-empty string (max 80 chars)" });
      } else {
        brand.wordmark = brandIn.wordmark.trim();
      }
    }
    if (brandIn.accent !== undefined) {
      if (typeof brandIn.accent !== "string" || !HEX_COLOR_RE.test(brandIn.accent)) {
        errors.push({ path: "brand.accent", message: "must be a 6-digit hex color like #3a5aff" });
      } else {
        brand.accent = brandIn.accent.toLowerCase();
      }
    }
    if (brandIn.logo_url !== undefined) {
      if (brandIn.logo_url === null || brandIn.logo_url === "") {
        brand.logo_url = null;
      } else if (typeof brandIn.logo_url !== "string" || !isHttpUrl(brandIn.logo_url)) {
        errors.push({ path: "brand.logo_url", message: "must be an http(s) URL or null" });
      } else {
        brand.logo_url = brandIn.logo_url;
      }
    }
    if (brandIn.site_url !== undefined) {
      if (typeof brandIn.site_url !== "string" || !isHttpUrl(brandIn.site_url)) {
        errors.push({ path: "brand.site_url", message: "must be a valid http(s) URL" });
      } else {
        brand.site_url = brandIn.site_url;
      }
    }
    if (brandIn.privacy_url !== undefined) {
      if (brandIn.privacy_url === null || brandIn.privacy_url === "") {
        brand.privacy_url = null;
      } else if (typeof brandIn.privacy_url !== "string" || !isHttpUrl(brandIn.privacy_url)) {
        errors.push({ path: "brand.privacy_url", message: "must be an http(s) URL or null" });
      } else {
        brand.privacy_url = brandIn.privacy_url;
      }
    }
    if (brandIn.footer_address !== undefined) {
      if (
        typeof brandIn.footer_address !== "string" ||
        !brandIn.footer_address.trim() ||
        brandIn.footer_address.trim().length > 250
      ) {
        errors.push({ path: "brand.footer_address", message: "must be a non-empty string (max 250 chars)" });
      } else {
        brand.footer_address = brandIn.footer_address.trim();
      }
    }
  }

  // --- defaults -----------------------------------------------------------
  const defaultsIn = input.defaults === undefined ? {} : input.defaults;
  const defaults: ProjectDefaults = { ...DEFAULT_PROJECT_CONFIG.defaults };
  if (!isPlainObject(defaultsIn)) {
    errors.push({ path: "defaults", message: "defaults must be an object" });
  } else {
    if (defaultsIn.sender_id !== undefined) {
      if (defaultsIn.sender_id === "" || defaultsIn.sender_id === null) {
        defaults.sender_id = "";
      } else if (typeof defaultsIn.sender_id !== "string" || !ID_SLUG_RE.test(defaultsIn.sender_id)) {
        errors.push({ path: "defaults.sender_id", message: "must be a valid slug" });
      } else {
        defaults.sender_id = defaultsIn.sender_id;
      }
    }
    if (defaultsIn.layout_id !== undefined) {
      if (typeof defaultsIn.layout_id !== "string" || !ID_SLUG_RE.test(defaultsIn.layout_id)) {
        errors.push({ path: "defaults.layout_id", message: "must be a valid slug" });
      } else {
        defaults.layout_id = defaultsIn.layout_id;
      }
    }
    if (defaultsIn.connection_id !== undefined) {
      if (defaultsIn.connection_id === null || defaultsIn.connection_id === "") {
        defaults.connection_id = null;
      } else if (typeof defaultsIn.connection_id !== "string" || !ID_SLUG_RE.test(defaultsIn.connection_id)) {
        errors.push({ path: "defaults.connection_id", message: "must be a valid slug or null" });
      } else {
        defaults.connection_id = defaultsIn.connection_id;
      }
    }
  }

  // --- channels -----------------------------------------------------------
  let channels: ChannelConfig[] = DEFAULT_PROJECT_CONFIG.channels.map((c) => ({
    ...c,
    includes: [...c.includes],
  }));
  if (input.channels !== undefined) {
    if (!Array.isArray(input.channels)) {
      errors.push({ path: "channels", message: "channels must be an array" });
    } else {
      channels = [];
      const seenIds = new Set<string>();
      let defaultCount = 0;
      let betaCount = 0;

      input.channels.forEach((raw, idx) => {
        const p = `channels[${idx}]`;
        if (!isPlainObject(raw)) {
          errors.push({ path: p, message: "channel entry must be an object" });
          return;
        }
        const id = typeof raw.id === "string" ? raw.id.trim() : "";
        if (!ID_SLUG_RE.test(id)) {
          errors.push({ path: `${p}.id`, message: "must be a lowercase slug (a-z, 0-9, -, _)" });
        } else if (seenIds.has(id)) {
          errors.push({ path: `${p}.id`, message: `duplicate channel id '${id}'` });
        } else {
          seenIds.add(id);
        }

        const label = typeof raw.label === "string" ? raw.label.trim() : "";
        if (!label || label.length > 80) {
          errors.push({ path: `${p}.label`, message: "must be a non-empty string (max 80 chars)" });
        }

        const includes: string[] = [];
        if (raw.includes !== undefined) {
          if (!Array.isArray(raw.includes)) {
            errors.push({ path: `${p}.includes`, message: "includes must be an array of channel ids" });
          } else {
            raw.includes.forEach((inc, j) => {
              if (typeof inc !== "string" || !ID_SLUG_RE.test(inc)) {
                errors.push({ path: `${p}.includes[${j}]`, message: "must be a valid channel id" });
              } else {
                includes.push(inc);
              }
            });
          }
        }

        const ch: ChannelConfig = { id, label, includes };
        if (raw.default !== undefined) {
          if (typeof raw.default !== "boolean") {
            errors.push({ path: `${p}.default`, message: "must be a boolean" });
          } else if (raw.default) {
            ch.default = true;
            defaultCount += 1;
            if (defaultCount > 1) {
              errors.push({ path: `${p}.default`, message: "at most one channel may be marked default" });
            }
          }
        }
        if (raw.beta !== undefined) {
          if (typeof raw.beta !== "boolean") {
            errors.push({ path: `${p}.beta`, message: "must be a boolean" });
          } else if (raw.beta) {
            ch.beta = true;
            betaCount += 1;
            if (betaCount > 1) {
              errors.push({ path: `${p}.beta`, message: "at most one channel may be marked beta" });
            }
          }
        }
        channels.push(ch);
      });

      // Validate includes references and cycles once all channel ids are collected.
      const validIds = new Set(channels.map((c) => c.id));
      channels.forEach((ch, idx) => {
        ch.includes.forEach((inc, j) => {
          if (inc === ch.id) {
            errors.push({ path: `channels[${idx}].includes[${j}]`, message: "channel cannot include itself" });
          } else if (!validIds.has(inc)) {
            errors.push({
              path: `channels[${idx}].includes[${j}]`,
              message: `unknown channel '${inc}'`,
            });
          }
        });
      });

      const cycleId = hasChannelCycle(channels);
      if (cycleId) {
        errors.push({ path: "channels", message: `channel includes cycle involving '${cycleId}'` });
      }
    }
  }

  // --- platforms ----------------------------------------------------------
  let platforms: string[] = [...DEFAULT_PROJECT_CONFIG.platforms];
  if (input.platforms !== undefined) {
    if (!Array.isArray(input.platforms)) {
      errors.push({ path: "platforms", message: "platforms must be an array" });
    } else {
      platforms = [];
      const seen = new Set<string>();
      input.platforms.forEach((raw, idx) => {
        if (typeof raw !== "string" || !ID_SLUG_RE.test(raw)) {
          errors.push({ path: `platforms[${idx}]`, message: "must be a lowercase slug" });
        } else if (seen.has(raw)) {
          errors.push({ path: `platforms[${idx}]`, message: `duplicate platform '${raw}'` });
        } else {
          seen.add(raw);
          platforms.push(raw);
        }
      });
    }
  }

  // --- cors_origins -------------------------------------------------------
  let corsOrigins: string[] = [...DEFAULT_PROJECT_CONFIG.cors_origins];
  if (input.cors_origins !== undefined) {
    if (!Array.isArray(input.cors_origins)) {
      errors.push({ path: "cors_origins", message: "cors_origins must be an array" });
    } else {
      corsOrigins = [];
      input.cors_origins.forEach((raw, idx) => {
        if (typeof raw !== "string" || !isValidOrigin(raw)) {
          errors.push({
            path: `cors_origins[${idx}]`,
            message: "must be an http(s) origin without path (e.g. https://example.com)",
          });
        } else {
          corsOrigins.push(raw);
        }
      });
    }
  }

  // --- public_signup ------------------------------------------------------
  let publicSignup = DEFAULT_PROJECT_CONFIG.public_signup;
  if (input.public_signup !== undefined) {
    if (typeof input.public_signup !== "boolean") {
      errors.push({ path: "public_signup", message: "must be a boolean" });
    } else {
      publicSignup = input.public_signup;
    }
  }

  // --- list_on_home -------------------------------------------------------
  let listOnHome = DEFAULT_PROJECT_CONFIG.list_on_home;
  if (input.list_on_home !== undefined) {
    if (typeof input.list_on_home !== "boolean") {
      errors.push({ path: "list_on_home", message: "must be a boolean" });
    } else {
      listOnHome = input.list_on_home;
    }
  }

  // --- confirmation -------------------------------------------------------
  const confirmation: ConfirmationPolicy = { ...DEFAULT_PROJECT_CONFIG.confirmation };
  if (input.confirmation !== undefined) {
    if (!isPlainObject(input.confirmation)) {
      errors.push({ path: "confirmation", message: "confirmation must be an object" });
    } else {
      const choiceKeys = ["default", "website", "hosted_page", "app", "api"] as const;
      for (const k of choiceKeys) {
        const val = input.confirmation[k];
        if (val !== undefined) {
          if (typeof val !== "string" || !CONFIRMATION_CHOICES.has(val as ConfirmationChoice)) {
            errors.push({ path: `confirmation.${k}`, message: "must be 'inherit', 'on', or 'off'" });
          } else {
            confirmation[k] = val as ConfirmationChoice;
          }
        }
      }
      if (input.confirmation.attack_fallback !== undefined) {
        if (typeof input.confirmation.attack_fallback !== "boolean") {
          errors.push({ path: "confirmation.attack_fallback", message: "must be a boolean" });
        } else {
          confirmation.attack_fallback = input.confirmation.attack_fallback;
        }
      }
      if (input.confirmation.trust_verified_email !== undefined) {
        if (typeof input.confirmation.trust_verified_email !== "boolean") {
          errors.push({ path: "confirmation.trust_verified_email", message: "must be a boolean" });
        } else {
          confirmation.trust_verified_email = input.confirmation.trust_verified_email;
        }
      }
    }
  }

  // --- daily_share --------------------------------------------------------
  let dailyShare: number | null = DEFAULT_PROJECT_CONFIG.daily_share;
  if (input.daily_share !== undefined) {
    if (input.daily_share === null) {
      dailyShare = null;
    } else if (
      typeof input.daily_share !== "number" ||
      !Number.isInteger(input.daily_share) ||
      input.daily_share < 1 ||
      input.daily_share > 100_000
    ) {
      errors.push({ path: "daily_share", message: "must be an integer between 1 and 100000, or null" });
    } else {
      dailyShare = input.daily_share;
    }
  }

  // --- unsubscribe_mailto -------------------------------------------------
  let unsubscribeMailto: string | null = DEFAULT_PROJECT_CONFIG.unsubscribe_mailto;
  if (input.unsubscribe_mailto !== undefined) {
    if (input.unsubscribe_mailto === null || input.unsubscribe_mailto === "") {
      unsubscribeMailto = null;
    } else if (typeof input.unsubscribe_mailto !== "string" || !isSimpleEmail(input.unsubscribe_mailto)) {
      errors.push({ path: "unsubscribe_mailto", message: "must be a valid email address or null" });
    } else {
      const address = input.unsubscribe_mailto.trim().toLowerCase();
      unsubscribeMailto = address === PLACEHOLDER_UNSUBSCRIBE_MAILTO ? null : address;
    }
  }

  // --- prompt_policy ------------------------------------------------------
  const promptPolicy: PromptPolicy = { ...DEFAULT_PROJECT_CONFIG.prompt_policy };
  if (input.prompt_policy !== undefined) {
    if (!isPlainObject(input.prompt_policy)) {
      errors.push({ path: "prompt_policy", message: "prompt_policy must be an object" });
    } else {
      if (input.prompt_policy.first_ask_after_days !== undefined) {
        const d = input.prompt_policy.first_ask_after_days;
        if (typeof d !== "number" || !Number.isInteger(d) || d < 0 || d > 3650) {
          errors.push({
            path: "prompt_policy.first_ask_after_days",
            message: "must be an integer between 0 and 3650",
          });
        } else {
          promptPolicy.first_ask_after_days = d;
        }
      }
      if (input.prompt_policy.reask_after_days !== undefined) {
        const d = input.prompt_policy.reask_after_days;
        if (typeof d !== "number" || !Number.isInteger(d) || d < 1 || d > 3650) {
          errors.push({ path: "prompt_policy.reask_after_days", message: "must be an integer between 1 and 3650" });
        } else {
          promptPolicy.reask_after_days = d;
        }
      }
      if (input.prompt_policy.max_asks !== undefined) {
        const m = input.prompt_policy.max_asks;
        if (typeof m !== "number" || !Number.isInteger(m) || m < 0 || m > 20) {
          errors.push({ path: "prompt_policy.max_asks", message: "must be an integer between 0 and 20" });
        } else {
          promptPolicy.max_asks = m;
        }
      }
    }
  }

  // --- turnstile (optional) -----------------------------------------------
  let turnstile: TurnstileConfig | undefined;
  if (input.turnstile !== undefined) {
    if (!isPlainObject(input.turnstile)) {
      errors.push({ path: "turnstile", message: "turnstile must be an object" });
    } else {
      if (input.turnstile.secret_key !== undefined) {
        errors.push({
          path: "turnstile.secret_key",
          message: "secret_key must not be stored in public project config",
        });
      }
      const modeRaw = input.turnstile.mode ?? "off";
      if (modeRaw !== "off" && modeRaw !== "suspicious" && modeRaw !== "always") {
        errors.push({ path: "turnstile.mode", message: "must be off, suspicious, or always" });
      }
      const keyRaw = input.turnstile.site_key;
      if (keyRaw !== undefined && keyRaw !== null && (typeof keyRaw !== "string" || keyRaw.length > 200)) {
        errors.push({ path: "turnstile.site_key", message: "must be a string or null" });
      }
      let allowedHostnames: string[] | undefined;
      if (input.turnstile.allowed_hostnames !== undefined) {
        if (!Array.isArray(input.turnstile.allowed_hostnames)) {
          errors.push({ path: "turnstile.allowed_hostnames", message: "must be an array of hostnames" });
        } else {
          const hostRe = /^(?:localhost|(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63})$/;
          const seen = new Set<string>();
          const hosts: string[] = [];
          input.turnstile.allowed_hostnames.forEach((item, idx) => {
            const norm = typeof item === "string" ? item.trim().toLowerCase().replace(/\.+$/, "") : "";
            if (!norm || norm.length > 253 || !hostRe.test(norm)) {
              errors.push({ path: `turnstile.allowed_hostnames[${idx}]`, message: "must be a valid hostname" });
            } else if (!seen.has(norm)) {
              seen.add(norm);
              hosts.push(norm);
            }
          });
          if (hosts.length) allowedHostnames = hosts;
        }
      }
      let minSubmitMs: number | undefined;
      if (input.turnstile.min_submit_ms !== undefined) {
        const ms = input.turnstile.min_submit_ms;
        if (typeof ms !== "number" || !Number.isInteger(ms) || ms < 0 || ms > 60_000) {
          errors.push({ path: "turnstile.min_submit_ms", message: "must be an integer between 0 and 60000" });
        } else {
          minSubmitMs = ms;
        }
      }
      if (modeRaw === "off" || modeRaw === "suspicious" || modeRaw === "always") {
        turnstile = {
          mode: modeRaw,
          site_key: typeof keyRaw === "string" && keyRaw.trim() ? keyRaw.trim() : null,
          ...(allowedHostnames ? { allowed_hostnames: allowedHostnames } : {}),
          ...(minSubmitMs !== undefined ? { min_submit_ms: minSubmitMs } : {}),
        };
      }
    }
  }

  // --- rate_limits (optional, S3) -----------------------------------------
  let rateLimits: RateLimitConfig | undefined;
  if (input.rate_limits !== undefined) {
    if (!isPlainObject(input.rate_limits)) {
      errors.push({ path: "rate_limits", message: "rate_limits must be an object" });
    } else {
      const rl: RateLimitConfig = {
        window_seconds: 600,
        subscribe_per_ip: 10,
        subscribe_with_token_per_ip: 30,
        subscribe_per_project: 300,
      };
      const checkInt = (
        field: keyof RateLimitConfig,
        min: number,
        max: number,
      ) => {
        const val = (input.rate_limits as Record<string, unknown>)[field];
        if (val === undefined) return;
        if (typeof val !== "number" || !Number.isInteger(val) || val < min || val > max) {
          errors.push({ path: `rate_limits.${field}`, message: `must be an integer between ${min} and ${max}` });
        } else {
          rl[field] = val;
        }
      };
      checkInt("window_seconds", 10, 86_400);
      checkInt("subscribe_per_ip", 1, 10_000);
      checkInt("subscribe_with_token_per_ip", 1, 10_000);
      checkInt("subscribe_per_project", 1, 100_000);
      if (rl.subscribe_with_token_per_ip < rl.subscribe_per_ip) {
        errors.push({
          path: "rate_limits.subscribe_with_token_per_ip",
          message: "must be greater than or equal to subscribe_per_ip",
        });
      }
      rateLimits = rl;
    }
  }

  // --- attack_mode (optional, S3) -----------------------------------------
  let attackMode: AttackModeConfig | undefined;
  if (input.attack_mode !== undefined) {
    if (!isPlainObject(input.attack_mode)) {
      errors.push({ path: "attack_mode", message: "attack_mode must be an object" });
    } else {
      const am: AttackModeConfig = {
        enabled: true,
        window_seconds: 60,
        baseline_windows: 15,
        spike_multiplier: 5,
        min_threshold: 20,
        clear_multiplier: 2,
        clear_threshold: 5,
        cooldown_windows: 3,
      };
      const rawAm = input.attack_mode;
      if (rawAm.enabled !== undefined) {
        if (typeof rawAm.enabled !== "boolean") {
          errors.push({ path: "attack_mode.enabled", message: "must be a boolean" });
        } else {
          am.enabled = rawAm.enabled;
        }
      }
      const checkAmInt = (field: Exclude<keyof AttackModeConfig, "enabled">, min: number, max: number) => {
        const val = rawAm[field];
        if (val === undefined) return;
        if (typeof val !== "number" || !Number.isInteger(val) || val < min || val > max) {
          errors.push({ path: `attack_mode.${field}`, message: `must be an integer between ${min} and ${max}` });
        } else {
          am[field] = val;
        }
      };
      checkAmInt("window_seconds", 10, 3600);
      checkAmInt("baseline_windows", 1, 120);
      checkAmInt("spike_multiplier", 2, 100);
      checkAmInt("min_threshold", 2, 100_000);
      checkAmInt("clear_multiplier", 1, 50);
      checkAmInt("clear_threshold", 0, 100_000);
      checkAmInt("cooldown_windows", 1, 60);
      attackMode = am;
    }
  }

  // --- security (optional, S3) --------------------------------------------
  let security: SecurityConfig | undefined;
  if (input.security !== undefined) {
    if (!isPlainObject(input.security)) {
      errors.push({ path: "security", message: "security must be an object" });
    } else {
      const sec: SecurityConfig = {
        block_disposable_domains: null,
        disposable_allow: [],
        disposable_block: [],
      };
      const rawSec = input.security;
      if (rawSec.block_disposable_domains !== undefined && rawSec.block_disposable_domains !== null) {
        if (typeof rawSec.block_disposable_domains !== "boolean") {
          errors.push({ path: "security.block_disposable_domains", message: "must be a boolean or null" });
        } else {
          sec.block_disposable_domains = rawSec.block_disposable_domains;
        }
      }
      const domainRe = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;
      const parseDomainArray = (field: "disposable_allow" | "disposable_block") => {
        const rawList = rawSec[field];
        if (rawList === undefined) return;
        if (!Array.isArray(rawList)) {
          errors.push({ path: `security.${field}`, message: "must be an array of domain names" });
          return;
        }
        const seen = new Set<string>();
        rawList.forEach((item, idx) => {
          const norm = typeof item === "string" ? item.trim().toLowerCase().replace(/\.+$/, "") : "";
          if (!norm || norm.length > 253 || !domainRe.test(norm)) {
            errors.push({ path: `security.${field}[${idx}]`, message: "must be a valid domain name" });
          } else if (!seen.has(norm)) {
            seen.add(norm);
            sec[field].push(norm);
          }
        });
      };
      parseDomainArray("disposable_allow");
      parseDomainArray("disposable_block");
      security = sec;
    }
  }

  let sequences: SequencesConfig | undefined;
  if (input.sequences !== undefined && input.sequences !== null) {
    if (typeof input.sequences !== "object" || Array.isArray(input.sequences)) {
      errors.push({ path: "sequences", message: "must be an object" });
    } else {
      const rawSeq = input.sequences as Record<string, unknown>;
      let dailyCap = 1;
      if (rawSeq.daily_cap_per_subscriber !== undefined) {
        if (
          typeof rawSeq.daily_cap_per_subscriber !== "number" ||
          !Number.isInteger(rawSeq.daily_cap_per_subscriber) ||
          rawSeq.daily_cap_per_subscriber < 0 ||
          rawSeq.daily_cap_per_subscriber > 100
        ) {
          errors.push({
            path: "sequences.daily_cap_per_subscriber",
            message: "must be an integer between 0 and 100",
          });
        } else {
          dailyCap = rawSeq.daily_cap_per_subscriber;
        }
      }
      sequences = { daily_cap_per_subscriber: dailyCap };
    }
  }

  // --- send_window (optional) ---------------------------------------------
  let sendWindow: SendWindowConfig | undefined;
  if (input.send_window !== undefined && input.send_window !== null) {
    if (!isPlainObject(input.send_window)) {
      errors.push({ path: "send_window", message: "send_window must be an object" });
    } else {
      const rawSw = input.send_window;
      let enabled = true;
      if (rawSw.enabled !== undefined) {
        if (typeof rawSw.enabled !== "boolean") {
          errors.push({ path: "send_window.enabled", message: "must be a boolean" });
        } else {
          enabled = rawSw.enabled;
        }
      }

      const dayAliases: Record<string, number> = {
        sun: 0, sunday: 0,
        mon: 1, monday: 1,
        tue: 2, tuesday: 2,
        wed: 3, wednesday: 3,
        thu: 4, thursday: 4,
        fri: 5, friday: 5,
        sat: 6, saturday: 6,
      };
      let days: number[] = enabled ? [] : [1, 2, 3, 4, 5];
      if (rawSw.days === undefined) {
        if (enabled) {
          errors.push({ path: "send_window.days", message: "must be a non-empty array of weekdays (0-6)" });
        }
      } else if (!Array.isArray(rawSw.days)) {
        errors.push({ path: "send_window.days", message: "must be an array of weekdays (0-6)" });
      } else {
        const seenDays = new Set<number>();
        rawSw.days.forEach((d, idx) => {
          let num: number | null = null;
          if (typeof d === "number" && Number.isInteger(d) && d >= 0 && d <= 6) {
            num = d;
          } else if (typeof d === "string") {
            const mapped = dayAliases[d.trim().toLowerCase()];
            if (mapped !== undefined) num = mapped;
          }
          if (num === null) {
            errors.push({ path: `send_window.days[${idx}]`, message: "must be an integer 0..6 (Sun..Sat)" });
          } else {
            seenDays.add(num);
          }
        });
        days = [...seenDays].sort((a, b) => a - b);
        if (enabled && days.length === 0) {
          errors.push({ path: "send_window.days", message: "must include at least one day when enabled" });
        }
      }

      let startHour = 9;
      if (rawSw.start_hour === undefined) {
        if (enabled) {
          errors.push({ path: "send_window.start_hour", message: "must be an integer between 0 and 23" });
        }
      } else if (
        typeof rawSw.start_hour !== "number" ||
        !Number.isInteger(rawSw.start_hour) ||
        rawSw.start_hour < 0 ||
        rawSw.start_hour > 23
      ) {
        errors.push({ path: "send_window.start_hour", message: "must be an integer between 0 and 23" });
      } else {
        startHour = rawSw.start_hour;
      }

      let endHour = 17;
      if (rawSw.end_hour === undefined) {
        if (enabled) {
          errors.push({ path: "send_window.end_hour", message: "must be an integer between 1 and 24" });
        }
      } else if (
        typeof rawSw.end_hour !== "number" ||
        !Number.isInteger(rawSw.end_hour) ||
        rawSw.end_hour < 1 ||
        rawSw.end_hour > 24
      ) {
        errors.push({ path: "send_window.end_hour", message: "must be an integer between 1 and 24" });
      } else {
        endHour = rawSw.end_hour;
      }

      if (endHour <= startHour) {
        errors.push({ path: "send_window.end_hour", message: "must be greater than start_hour" });
      }

      let timezone = "UTC";
      if (rawSw.timezone === undefined) {
        if (enabled) {
          errors.push({ path: "send_window.timezone", message: "must be a named IANA time zone" });
        }
      } else if (typeof rawSw.timezone !== "string" || !isValidIanaTimeZone(rawSw.timezone)) {
        errors.push({ path: "send_window.timezone", message: "must be a valid IANA time zone (e.g. Europe/Berlin)" });
      } else {
        const trimmedTz = rawSw.timezone.trim();
        timezone = trimmedTz.toUpperCase() === "UTC" ? "UTC" : trimmedTz;
      }

      sendWindow = { enabled, days, start_hour: startHour, end_hour: endHour, timezone };
    }
  }

  if (errors.length) return { ok: false, errors };
  return {
    ok: true,
    value: {
      brand,
      defaults,
      channels,
      platforms,
      cors_origins: corsOrigins,
      public_signup: publicSignup,
      list_on_home: listOnHome,
      confirmation,
      daily_share: dailyShare,
      unsubscribe_mailto: unsubscribeMailto,
      prompt_policy: promptPolicy,
      ...(turnstile ? { turnstile } : {}),
      ...(rateLimits ? { rate_limits: rateLimits } : {}),
      ...(attackMode ? { attack_mode: attackMode } : {}),
      ...(security ? { security } : {}),
      ...(sequences ? { sequences } : {}),
      ...(sendWindow ? { send_window: sendWindow } : {}),
    },
  };
}

/** Parse a stored `projects.config` JSON string, falling back to defaults if invalid. */
export function parseProjectConfig(raw: string): ProjectConfig {
  try {
    const parsed = JSON.parse(raw) as unknown;
    const result = validateProjectConfig(parsed);
    if (result.ok) return result.value;
  } catch {
    // Fall back to defaults below.
  }
  return structuredClone(DEFAULT_PROJECT_CONFIG);
}
