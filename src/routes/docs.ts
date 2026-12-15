import type { Env } from "../env";
import { withDocsSecurityHeaders } from "../security-headers";

/** The generated "page not found" page of the docs site (scripts/build-docs.mjs). */
export const DOCS_NOT_FOUND_PATH = "/docs/not-found/";

/**
 * The static /docs site (design 14.8): pages generated from guide/ into public/docs/.
 *
 * On Cloudflare the static assets layer answers existing /docs files itself (with the headers from
 * public/_headers), so the Worker only sees /docs paths that have no file: it answers them with the
 * docs' own 404 page. On the Node runtime every request reaches the Worker, which serves the files
 * from public/ with the same headers. /docs is public by design and holds nothing instance-specific.
 */
export async function handleDocs(request: Request, env: Env, url: URL, canonicalPath: string): Promise<Response> {
  const method = request.method.toUpperCase();
  if (method !== "GET" && method !== "HEAD") {
    return withDocsSecurityHeaders(
      new Response("Method Not Allowed", {
        status: 405,
        headers: { allow: "GET, HEAD", "content-type": "text/plain; charset=utf-8" },
      }),
    );
  }

  const asset = await env.ASSETS.fetch(new Request(new URL(canonicalPath + url.search, url), request));
  if (asset.status !== 404) return withDocsSecurityHeaders(asset);

  const page = await env.ASSETS.fetch(new Request(new URL(DOCS_NOT_FOUND_PATH, url), { method: "GET" }));
  const body = page.ok ? await page.text() : "Not Found";
  return withDocsSecurityHeaders(
    new Response(method === "HEAD" ? null : body, {
      status: 404,
      headers: { "content-type": page.ok ? "text/html; charset=utf-8" : "text/plain; charset=utf-8" },
    }),
  );
}
