// Static asset fetcher implementing Cloudflare Workers' `ASSETS` Fetcher interface
// over the local `public/` directory with Wrangler-compatible routing and headers.

import { readFileSync, realpathSync, statSync } from "node:fs";
import path from "node:path";
import { canonicalizePathname } from "../../src/http";

const MIME_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".htm": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".avif": "image/avif",
  ".ico": "image/x-icon",
  ".woff2": "font/woff2",
  ".woff": "font/woff",
  ".ttf": "font/ttf",
  ".otf": "font/otf",
  ".txt": "text/plain; charset=utf-8",
  ".xml": "application/xml; charset=utf-8",
  ".map": "application/json; charset=utf-8",
};

function contentTypeFor(filePath: string): string {
  const ext = path.extname(filePath).toLowerCase();
  return MIME_TYPES[ext] ?? "application/octet-stream";
}

function cacheControlFor(urlPath: string): string {
  if (urlPath.startsWith("/fonts/")) {
    return "public, max-age=31536000, immutable";
  }
  return "public, max-age=0, must-revalidate";
}

function safeResolve(rootDir: string, urlPath: string): string | null {
  const canon = canonicalizePathname(urlPath);
  if (!canon.ok || !canon.isCanonical) return null;
  let decoded: string;
  try {
    decoded = decodeURIComponent(canon.canonical);
  } catch {
    return null;
  }
  if (decoded.includes("\0")) return null;
  const normalized = path.posix.normalize(decoded);
  if (!normalized.startsWith("/")) return null;
  const rel = normalized.slice(1);
  // Like Cloudflare static assets: never serve control files (_headers, _redirects), dotfiles,
  // or files/directories starting with an underscore.
  if (rel.split("/").some((segment) => segment.startsWith(".") || segment.startsWith("_"))) {
    return null;
  }
  const resolved = path.resolve(rootDir, rel);
  const rootWithSep = rootDir.endsWith(path.sep) ? rootDir : `${rootDir}${path.sep}`;
  if (resolved !== rootDir && !resolved.startsWith(rootWithSep)) {
    return null;
  }
  return resolved;
}

function statOrNull(filePath: string) {
  try {
    return statSync(filePath);
  } catch {
    return null;
  }
}

function realpathInsideRoot(target: string, realRoot: string, realRootWithSep: string): string | null {
  let realTarget: string;
  try {
    realTarget = realpathSync(target);
  } catch {
    return null;
  }
  if (realTarget !== realRoot && !realTarget.startsWith(realRootWithSep)) {
    return null;
  }
  return realTarget;
}

export function createAssetsFetcher(publicDir: string): Fetcher {
  const rootDir = path.resolve(publicDir);
  let realRoot: string;
  try {
    realRoot = realpathSync(rootDir);
  } catch {
    realRoot = rootDir;
  }
  const realRootWithSep = realRoot.endsWith(path.sep) ? realRoot : `${realRoot}${path.sep}`;

  const assetFetch = async (
    input: RequestInfo | URL,
    init?: RequestInit,
  ): Promise<Response> => {
    const req = input instanceof Request ? input : new Request(input, init);
    const method = req.method.toUpperCase();
    if (method !== "GET" && method !== "HEAD") {
      return new Response("Not Found", { status: 404 });
    }

    const url = new URL(req.url);
    const resolved = safeResolve(rootDir, url.pathname);
    if (!resolved) {
      return new Response("Not Found", { status: 404 });
    }

    let targetFile = resolved;
    let realTarget = realpathInsideRoot(targetFile, realRoot, realRootWithSep);
    if (!realTarget) {
      return new Response("Not Found", { status: 404 });
    }
    let st = statOrNull(realTarget);

    if (st?.isDirectory()) {
      // Wrangler assets: `/dir` -> 307 `/dir/`, `/dir/` -> `/dir/index.html`.
      const indexFile = path.join(realTarget, "index.html");
      const realIndex = realpathInsideRoot(indexFile, realRoot, realRootWithSep);
      if (!realIndex) {
        return new Response("Not Found", { status: 404 });
      }
      const indexStat = statOrNull(realIndex);
      if (!indexStat?.isFile()) {
        return new Response("Not Found", { status: 404 });
      }
      if (!url.pathname.endsWith("/")) {
        const normalizedPath = path.posix.normalize(url.pathname).replace(/^\/+/, "/");
        const safeLocationPath = normalizedPath.endsWith("/") ? normalizedPath : `${normalizedPath}/`;
        return new Response(null, {
          status: 307,
          headers: { location: safeLocationPath + url.search },
        });
      }
      targetFile = realIndex;
      realTarget = realIndex;
      st = indexStat;
    }

    if (!st?.isFile()) {
      return new Response("Not Found", { status: 404 });
    }

    const etag = `W/"${st.size.toString(16)}-${Math.floor(st.mtimeMs).toString(16)}"`;
    const headers = new Headers({
      "content-type": contentTypeFor(realTarget),
      "content-length": String(st.size),
      "cache-control": cacheControlFor(url.pathname),
      etag,
    });

    const ifNoneMatch = req.headers.get("if-none-match");
    if (ifNoneMatch && ifNoneMatch.split(",").some((t) => t.trim() === etag)) {
      return new Response(null, { status: 304, headers });
    }

    if (method === "HEAD") {
      return new Response(null, { status: 200, headers });
    }

    const body = readFileSync(realTarget);
    return new Response(body, { status: 200, headers });
  };

  return {
    fetch: assetFetch as unknown as Fetcher["fetch"],
  } as Fetcher;
}
