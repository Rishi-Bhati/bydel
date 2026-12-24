import { beforeEach, describe, expect, it } from "vitest";
import { SELF, env } from "cloudflare:test";
import { EMBED_V1_JS } from "../embed/v1-bundle";
import { DEFAULT_PROJECT_CONFIG } from "../src/config";
import { scope } from "../src/data";
import { seedClashProjects, setupTestDb } from "./helpers";

async function gzipSize(text: string): Promise<number> {
  const stream = new Blob([text]).stream().pipeThrough(new CompressionStream("gzip"));
  const buf = await new Response(stream).arrayBuffer();
  return buf.byteLength;
}

describe("embed/v1.js script & no-JS data-bydel form flow (C2)", () => {
  beforeEach(async () => {
    await setupTestDb();
  });

  it("stays strictly under 10 KB gzipped and avoids cookies/tracking", async () => {
    const gzBytes = await gzipSize(EMBED_V1_JS);
    expect(gzBytes).toBeGreaterThan(500);
    expect(gzBytes).toBeLessThan(10240);
    expect(EMBED_V1_JS).toContain("__BYDEL_PROJECT_URL__");
    expect(EMBED_V1_JS).not.toContain("document.cookie");
    expect(EMBED_V1_JS).not.toContain("localStorage");
    expect(EMBED_V1_JS).not.toContain("sessionStorage");
  });

  it("serves embed/v1.js on path-prefixed and custom-host URLs with project URL injected", async () => {
    const clash = await seedClashProjects();

    const pathRes = await SELF.fetch(`https://bydel.example.com/p/${clash.projectA}/embed/v1.js`);
    expect(pathRes.status).toBe(200);
    expect(pathRes.headers.get("content-type")).toContain("application/javascript");
    expect(pathRes.headers.get("cache-control")).toBe("public, max-age=300");
    expect(pathRes.headers.get("access-control-allow-origin")).toBe("*");
    expect(pathRes.headers.get("x-content-type-options")).toBe("nosniff");
    const pathJs = await pathRes.text();
    expect(pathJs).toContain(`https://bydel.example.com/p/${clash.projectA}`);
    expect(pathJs).not.toContain("__BYDEL_PROJECT_URL__");

    const hostRes = await SELF.fetch("https://alpha.example.com/embed/v1.js");
    expect(hostRes.status).toBe(200);
    const hostJs = await hostRes.text();
    expect(hostJs).toContain("https://alpha.example.com");
    expect(hostJs).not.toContain(`/p/${clash.projectA}`);

    const headRes = await SELF.fetch(`https://bydel.example.com/p/${clash.projectA}/embed/v1.js`, {
      method: "HEAD",
    });
    expect(headRes.status).toBe(200);
    expect(await headRes.text()).toBe("");

    const postRes = await SELF.fetch(`https://bydel.example.com/p/${clash.projectA}/embed/v1.js`, {
      method: "POST",
    });
    expect(postRes.status).toBe(405);
  });

  it("handles plain HTML data-bydel form POST with JS off (303 redirect to allowed origin or hosted fallback)", async () => {
    const clash = await seedClashProjects();
    const cfgA = {
      ...structuredClone(DEFAULT_PROJECT_CONFIG),
      cors_origins: ["https://site.example.com"],
    };
    await env.DB.prepare("UPDATE projects SET config = ? WHERE id = ?")
      .bind(JSON.stringify(cfgA), clash.projectA)
      .run();

    // Allowed Referer without JS -> 303 redirect back with ?bydel=check_email, subscriber + topics saved
    const formBody = new URLSearchParams({
      email: "plain-nojs@example.com",
      name: "Plain User",
      channel: "beta",
      topics_present: "1",
      topics: "updates",
      source: "website",
      hp: "",
    });
    const okRes = await SELF.fetch(`https://bydel.example.com/p/${clash.projectA}/v1/subscribe`, {
      method: "POST",
      headers: {
        "cf-connecting-ip": "10.20.1.1",
        "content-type": "application/x-www-form-urlencoded",
        accept: "text/html,application/xhtml+xml",
        origin: "https://site.example.com",
        referer: "https://site.example.com/newsletter",
      },
      body: formBody.toString(),
      redirect: "manual",
    });
    expect(okRes.status).toBe(303);
    expect(okRes.headers.get("location")).toBe("https://site.example.com/newsletter?bydel=check_email");

    const dbA = scope(env, clash.projectA);
    const sub = await dbA.subscriberByEmail("plain-nojs@example.com");
    expect(sub?.status).toBe("pending");
    expect(sub?.name).toBe("Plain User");
    expect(sub?.channel).toBe("beta");
    expect(sub?.consent_source).toBe("website");

    // Invalid email on plain POST -> 303 redirect back with ?bydel=invalid_email
    const badRes = await SELF.fetch(`https://bydel.example.com/p/${clash.projectA}/v1/subscribe`, {
      method: "POST",
      headers: {
        "cf-connecting-ip": "10.20.1.1",
        "content-type": "application/x-www-form-urlencoded",
        accept: "text/html",
        origin: "https://site.example.com",
        referer: "https://site.example.com/newsletter",
      },
      body: new URLSearchParams({ email: "not-valid" }).toString(),
      redirect: "manual",
    });
    expect(badRes.status).toBe(303);
    expect(badRes.headers.get("location")).toBe("https://site.example.com/newsletter?bydel=invalid_email");

    // Explicit redirect_to on allowed origin -> 303 redirect
    const redirectToRes = await SELF.fetch(`https://bydel.example.com/p/${clash.projectA}/v1/subscribe`, {
      method: "POST",
      headers: {
        "cf-connecting-ip": "10.20.1.2",
        "content-type": "application/x-www-form-urlencoded",
        accept: "text/html",
        origin: "https://site.example.com",
      },
      body: new URLSearchParams({
        email: "redirect-ok@example.com",
        redirect_to: "https://site.example.com/thanks",
      }).toString(),
      redirect: "manual",
    });
    expect(redirectToRes.status).toBe(303);
    expect(redirectToRes.headers.get("location")).toBe("https://site.example.com/thanks?bydel=check_email");

    // Disallowed redirect_to -> MUST NOT redirect to the evil origin; 303 to the hosted result page
    const evilRes = await SELF.fetch(`https://bydel.example.com/p/${clash.projectA}/v1/subscribe`, {
      method: "POST",
      headers: {
        "cf-connecting-ip": "10.20.1.3",
        "content-type": "application/x-www-form-urlencoded",
        accept: "text/html",
        origin: "https://site.example.com",
      },
      body: new URLSearchParams({
        email: "no-open-redirect@example.com",
        redirect_to: "https://evil.example.com/phish",
      }).toString(),
      redirect: "manual",
    });
    // Post/Redirect/Get: a 303 to the project's own hosted result page, never to the evil origin.
    expect(evilRes.status).toBe(303);
    const evilLocation = evilRes.headers.get("location") ?? "";
    expect(evilLocation).toBe(`https://bydel.example.com/p/${clash.projectA}/subscribe?bydel=check_email`);
    expect(evilLocation).not.toContain("evil.example.com");
    const evilHtml = await (await SELF.fetch(evilLocation)).text();
    expect(evilHtml).toContain("Check your inbox");
    expect(evilHtml).not.toContain("evil.example.com");

    // Honeypot filled on plain POST -> 303 redirect, no subscriber written
    const hpRes = await SELF.fetch(`https://bydel.example.com/p/${clash.projectA}/v1/subscribe`, {
      method: "POST",
      headers: {
        "cf-connecting-ip": "10.20.1.4",
        "content-type": "application/x-www-form-urlencoded",
        accept: "text/html",
        origin: "https://site.example.com",
        referer: "https://site.example.com/newsletter",
      },
      body: new URLSearchParams({
        email: "bot-nojs@example.com",
        hp: "i-am-a-bot",
      }).toString(),
      redirect: "manual",
    });
    expect(hpRes.status).toBe(303);
    expect(hpRes.headers.get("location")).toBe("https://site.example.com/newsletter?bydel=check_email");
    expect(await dbA.subscriberByEmail("bot-nojs@example.com")).toBeNull();
  });

  it("handles multipart/form-data and single opt-in no-JS POST with ?bydel=done", async () => {
    const clash = await seedClashProjects();
    const cfgA = {
      ...structuredClone(DEFAULT_PROJECT_CONFIG),
      cors_origins: ["https://site.example.com"],
      confirmation: { ...DEFAULT_PROJECT_CONFIG.confirmation, website: "off" as const, hosted_page: "off" as const },
    };
    await env.DB.prepare("UPDATE projects SET config = ? WHERE id = ?")
      .bind(JSON.stringify(cfgA), clash.projectA)
      .run();

    const fd = new FormData();
    fd.set("email", "single-nojs@example.com");
    fd.set("name", "Single User");
    fd.set("source", "website");

    const res = await SELF.fetch(`https://bydel.example.com/p/${clash.projectA}/v1/subscribe`, {
      method: "POST",
      headers: {
        "cf-connecting-ip": "10.20.2.1",
        accept: "text/html",
        origin: "https://site.example.com",
        referer: "https://site.example.com/join",
      },
      body: fd,
      redirect: "manual",
    });
    expect(res.status).toBe(303);
    expect(res.headers.get("location")).toBe("https://site.example.com/join?bydel=done");

    const dbA = scope(env, clash.projectA);
    const sub = await dbA.subscriberByEmail("single-nojs@example.com");
    expect(sub?.status).toBe("subscribed");
    expect(sub?.name).toBe("Single User");
  });
});
