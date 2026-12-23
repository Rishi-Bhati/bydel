import { afterEach, describe, expect, it, vi } from "vitest";
import { BydelServer, BydelServerError } from "../src/server.js";

const person = { email: "sam@example.com", subscribed: true, topics: ["tips"] };

function client(answer: () => Response | Promise<Response>, extra = {}) {
  const calls: { url: string; init: RequestInit; body: Record<string, unknown> }[] = [];
  const bydel = new BydelServer({
    projectUrl: "https://news.example.com/p/demo/",
    apiKey: "bydel_sk_test",
    fetch: (async (url: string, init: RequestInit) => {
      calls.push({ url, init, body: JSON.parse(String(init.body)) });
      return answer();
    }) as unknown as typeof fetch,
    ...extra,
  });
  return { bydel, calls };
}

afterEach(() => vi.unstubAllGlobals());

describe("BydelServer", () => {
  it("sends each call to its endpoint with the key, and only the fields given", async () => {
    const { bydel, calls } = client(() => Response.json({ ok: true, next: "done", subscriber: person, deleted: true }));
    expect(await bydel.subscribe({ email: person.email, emailVerified: true, consentVersion: "v1" })).toEqual({ next: "done", subscriber: person });
    expect(await bydel.get(person.email)).toEqual(person);
    await bydel.update({ email: person.email, topics: [] });
    await bydel.unsubscribe(person.email);
    await bydel.changeEmail(person.email, "new@example.com");
    expect(await bydel.delete(person.email)).toBe(true);

    const base = "https://news.example.com/p/demo/v1/subscribers";
    expect(calls.map((c) => c.url.slice(base.length))).toEqual(["", "/lookup", "/update", "/unsubscribe", "/change-email", "/delete"]);
    expect(calls[0]!.body).toEqual({ email: person.email, email_verified: true, consent_version: "v1" });
    expect(calls[2]!.body).toEqual({ email: person.email, topics: [] });
    expect(calls[4]!.body).toEqual({ email: person.email, new_email: "new@example.com", email_verified: true });
    for (const c of calls) {
      expect(c.init).toMatchObject({ method: "POST", redirect: "error", headers: { authorization: "Bearer bydel_sk_test" } });
      expect(c.url).not.toContain("sam");
    }
  });

  it("returns null for someone who is not on the list", async () => {
    const { bydel } = client(() => Response.json({ ok: true, subscriber: null }));
    expect(await bydel.get("nobody@example.com")).toBeNull();
  });

  it("throws a typed error for refusals, odd answers, network failures and timeouts", async () => {
    const limited = client(() => Response.json({ ok: false, error: "rate_limited" }, { status: 429, headers: { "retry-after": "12" } }));
    await expect(limited.bydel.get("a@example.com")).rejects.toMatchObject({ code: "rate_limited", status: 429, retryAfter: 12 });
    const html = client(() => new Response("<html>", { status: 502 }));
    await expect(html.bydel.get("a@example.com")).rejects.toMatchObject({ code: "unexpected_response", status: 502 });
    const down = client(() => { throw new TypeError("fetch failed"); });
    await expect(down.bydel.get("a@example.com")).rejects.toBeInstanceOf(BydelServerError);
    await expect(down.bydel.get("a@example.com")).rejects.toMatchObject({ code: "network_error", status: 0 });

    const slow = new BydelServer({
      projectUrl: "https://news.example.com",
      apiKey: "k",
      timeoutMs: 20,
      fetch: ((_: string, init: RequestInit) =>
        new Promise((_ok, no) => init.signal!.addEventListener("abort", () => no(init.signal!.reason)))) as unknown as typeof fetch,
    });
    await expect(slow.get("a@example.com")).rejects.toMatchObject({ code: "timeout" });
  });

  it("refuses to start in a browser or without its settings", () => {
    expect(() => new BydelServer({ projectUrl: "", apiKey: "k" })).toThrow(TypeError);
    expect(() => new BydelServer({ projectUrl: "https://x.example.com", apiKey: "" })).toThrow(TypeError);
    vi.stubGlobal("document", {});
    expect(() => new BydelServer({ projectUrl: "https://x.example.com", apiKey: "k" })).toThrow(/browser/);
  });

  it("knows browser workers from server runtimes", () => {
    const make = () => new BydelServer({ projectUrl: "https://x.example.com", apiKey: "k" });
    vi.stubGlobal("navigator", { userAgent: "Mozilla/5.0 (X11; Linux x86_64) Chrome/140.0" });
    expect(make).toThrow(/browser/);
    for (const userAgent of ["Node.js/22", "Cloudflare-Workers", "Bun/1.2", "Deno/2.1", undefined]) {
      vi.stubGlobal("navigator", { userAgent });
      expect(make).not.toThrow();
    }
  });
});
