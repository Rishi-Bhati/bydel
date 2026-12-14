import { describe, expect, it } from "vitest";
import {
  DEFAULT_PROJECT_CONFIG,
  isValidProjectSlug,
  parseProjectConfig,
  validateProjectConfig,
} from "../src/config";

describe("project config validator", () => {
  it("fills sensible defaults for an empty object", () => {
    const res = validateProjectConfig({});
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.value).toEqual(DEFAULT_PROJECT_CONFIG);
  });

  it("accepts a full valid config from 06-schema.md", () => {
    const res = validateProjectConfig({
      brand: {
        wordmark: "Example",
        accent: "#3A5AFF",
        logo_url: "https://example.com/icon.png",
        site_url: "https://example.com",
        privacy_url: "https://example.com/privacy",
        footer_address: "Example Ltd, City, Country",
      },
      defaults: { sender_id: "news", layout_id: "default", connection_id: null },
      channels: [
        { id: "stable", label: "Stable releases", includes: [], default: true },
        { id: "beta", label: "Beta and stable", includes: ["stable"], beta: true },
      ],
      platforms: ["linux", "windows", "android"],
      cors_origins: ["https://example.com"],
      public_signup: true,
      confirmation: {
        default: "inherit",
        website: "on",
        hosted_page: "inherit",
        app: "off",
        api: "inherit",
        attack_fallback: true,
      },
      daily_share: 60,
      unsubscribe_mailto: "unsubscribe@example.com",
      prompt_policy: { reask_after_days: 30, max_asks: 2 },
    });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.value.brand.accent).toBe("#3a5aff");
    expect(res.value.confirmation.app).toBe("off");
    expect(res.value.daily_share).toBe(60);
  });

  it("allows projects with no channels at all", () => {
    const res = validateProjectConfig({ channels: [] });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.value.channels).toEqual([]);
  });

  it("rejects non-object root input", () => {
    const res = validateProjectConfig(["not", "an", "object"]);
    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.errors[0]?.path).toBe("");
  });

  it("reports exact paths for invalid brand, cors, confirmation and policy fields", () => {
    const res = validateProjectConfig({
      brand: {
        wordmark: "   ",
        accent: "blue",
        logo_url: "javascript:alert(1)",
        site_url: "not-a-url",
        footer_address: "",
      },
      cors_origins: ["https://example.com/trailing-path"],
      confirmation: { website: "sometimes", attack_fallback: "yes" },
      daily_share: 0,
      unsubscribe_mailto: "not-an-email",
      prompt_policy: { reask_after_days: 0, max_asks: 99 },
    });
    expect(res.ok).toBe(false);
    if (res.ok) return;
    const paths = res.errors.map((e) => e.path);
    expect(paths).toContain("brand.wordmark");
    expect(paths).toContain("brand.accent");
    expect(paths).toContain("brand.logo_url");
    expect(paths).toContain("brand.site_url");
    expect(paths).toContain("brand.footer_address");
    expect(paths).toContain("cors_origins[0]");
    expect(paths).toContain("confirmation.website");
    expect(paths).toContain("confirmation.attack_fallback");
    expect(paths).toContain("daily_share");
    expect(paths).toContain("unsubscribe_mailto");
    expect(paths).toContain("prompt_policy.reask_after_days");
    expect(paths).toContain("prompt_policy.max_asks");
  });

  it("rejects unknown channel includes, self-include, cycles, and duplicate default/beta flags", () => {
    const res = validateProjectConfig({
      channels: [
        { id: "a", label: "A", includes: ["a", "missing"], default: true, beta: true },
        { id: "b", label: "B", includes: ["c"], default: true, beta: true },
        { id: "c", label: "C", includes: ["b"] },
      ],
    });
    expect(res.ok).toBe(false);
    if (res.ok) return;
    const paths = res.errors.map((e) => e.path);
    expect(paths).toContain("channels[0].includes[0]");
    expect(paths).toContain("channels[0].includes[1]");
    expect(paths).toContain("channels[1].default");
    expect(paths).toContain("channels[1].beta");
    expect(paths).toContain("channels");
  });

  it("validates project slugs strictly", () => {
    expect(isValidProjectSlug("default")).toBe(true);
    expect(isValidProjectSlug("my-app-2")).toBe(true);
    expect(isValidProjectSlug("a")).toBe(false);
    expect(isValidProjectSlug("-bad")).toBe(false);
    expect(isValidProjectSlug("BadSlug")).toBe(false);
    expect(isValidProjectSlug("a".repeat(33))).toBe(false);
  });

  it("falls back to defaults in parseProjectConfig on corrupted JSON", () => {
    const parsed = parseProjectConfig("{broken json");
    expect(parsed).toEqual(DEFAULT_PROJECT_CONFIG);
  });

  it("validates send_window settings and rejects invalid hours, days, or zones", () => {
    const ok = validateProjectConfig({
      send_window: {
        enabled: true,
        days: ["mon", "fri", 3],
        start_hour: 9,
        end_hour: 18,
        timezone: "Europe/Berlin",
      },
    });
    expect(ok.ok).toBe(true);
    if (ok.ok) {
      expect(ok.value.send_window).toEqual({
        enabled: true,
        days: [1, 3, 5],
        start_hour: 9,
        end_hour: 18,
        timezone: "Europe/Berlin",
      });
    }

    const cleared = validateProjectConfig({ send_window: null });
    expect(cleared.ok).toBe(true);
    if (cleared.ok) expect(cleared.value.send_window).toBeUndefined();

    const disabledEmptyDays = validateProjectConfig({
      send_window: {
        enabled: false,
        days: [],
        start_hour: 9,
        end_hour: 17,
        timezone: "UTC",
      },
    });
    expect(disabledEmptyDays.ok).toBe(true);

    const badHours = validateProjectConfig({
      send_window: {
        enabled: true,
        days: [1, 2],
        start_hour: 17,
        end_hour: 9,
        timezone: "UTC",
      },
    });
    expect(badHours.ok).toBe(false);

    const emptyDays = validateProjectConfig({
      send_window: {
        enabled: true,
        days: [],
        start_hour: 9,
        end_hour: 17,
        timezone: "UTC",
      },
    });
    expect(emptyDays.ok).toBe(false);

    for (const tz of ["+02:00", "PST", "Mars/Phobos", ""]) {
      const badTz = validateProjectConfig({
        send_window: {
          enabled: true,
          days: [1],
          start_hour: 9,
          end_hour: 17,
          timezone: tz,
        },
      });
      expect(badTz.ok).toBe(false);
    }
  });
});
