import { describe, expect, it } from "vitest";
import { detectUnsentFeatures, unsentAdapter } from "../../src/adapters/unsent";
import type { Connection } from "../../src/adapters/types";

const liveEnv = typeof process !== "undefined" ? process.env : undefined;
const liveUrl = liveEnv?.BYDEL_LIVE_UNSENT_URL?.trim();
const liveKey = liveEnv?.BYDEL_LIVE_UNSENT_API_KEY?.trim();
const liveSecret = liveEnv?.BYDEL_LIVE_UNSENT_API_SECRET?.trim();
const liveFrom = liveEnv?.BYDEL_LIVE_UNSENT_FROM?.trim();

const hasLiveConfig = Boolean(liveUrl && liveKey);

describe.skipIf(!hasLiveConfig)("live Unsent", () => {
  function liveConn(): Connection {
    return {
      id: "conn_unsent_live",
      kind: "unsent",
      settings: {
        base_url: liveUrl,
        allow_http_dev: liveUrl?.startsWith("http://") ?? false,
      },
      secrets: {
        api_key: liveKey,
        ...(liveSecret ? { api_secret: liveSecret } : {}),
      },
    };
  }

  it("passes testConnection, detectUnsentFeatures, and queueDepth against the live server", async () => {
    const conn = liveConn();
    const check = await unsentAdapter.testConnection(conn);
    expect(check.ok).toBe(true);

    const detected = await detectUnsentFeatures(conn);
    expect(detected.capabilities.idempotency).toBe(true);
    expect(detected.capabilities.queueDepth).toBe(true);

    const depth = await unsentAdapter.queueDepth!(conn);
    expect(typeof depth).toBe("number");
    expect(depth).toBeGreaterThanOrEqual(0);
  });

  it("checks sender when BYDEL_LIVE_UNSENT_FROM is set", async () => {
    if (!liveFrom) return;
    const res = await unsentAdapter.checkSender(liveConn(), liveFrom);
    expect(res.ok).toBe(true);
  });
});
