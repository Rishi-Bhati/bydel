// Helpers for reading and updating the per-deployment wrangler.jsonc (JSONC with comments and
// trailing commas) without depending on an external parser.
//
// The one key we manage is `assets.run_worker_first`: /admin/*, /setup/* and /docs/* must reach
// the Worker so its security headers and the /setup gate apply (design 14.3, 14.8, 17.6).

/** Routes that must always be answered by the Worker before the static assets layer. */
export const REQUIRED_RUN_WORKER_FIRST = ["/admin", "/admin/*", "/setup", "/setup/*", "/docs", "/docs/*"];

/** Remove // and /* *\/ comments and trailing commas so JSON.parse can read a wrangler.jsonc. */
export function parseJsonc(text) {
  let out = "";
  let inString = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inString) {
      out += ch;
      if (ch === "\\") {
        out += text[++i] ?? "";
        continue;
      }
      if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') {
      inString = true;
      out += ch;
      continue;
    }
    if (ch === "/" && text[i + 1] === "/") {
      while (i < text.length && text[i] !== "\n") i++;
      if (i < text.length) out += "\n";
      continue;
    }
    if (ch === "/" && text[i + 1] === "*") {
      i += 2;
      while (i < text.length && !(text[i] === "*" && text[i + 1] === "/")) i++;
      i += 1;
      continue;
    }
    out += ch;
  }
  // Drop trailing commas before } or ] (outside of strings).
  let cleaned = "";
  inString = false;
  for (let i = 0; i < out.length; i++) {
    const ch = out[i];
    if (inString) {
      cleaned += ch;
      if (ch === "\\") {
        cleaned += out[++i] ?? "";
        continue;
      }
      if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') {
      inString = true;
      cleaned += ch;
      continue;
    }
    if (ch === ",") {
      let j = i + 1;
      while (j < out.length && /\s/.test(out[j])) j++;
      if (out[j] === "}" || out[j] === "]") continue;
    }
    cleaned += ch;
  }
  return JSON.parse(cleaned);
}

export function hasRequiredRunWorkerFirst(config) {
  const rwf = config?.assets?.run_worker_first;
  if (rwf === true) return true;
  if (!Array.isArray(rwf)) return false;
  return REQUIRED_RUN_WORKER_FIRST.every((pattern) => rwf.includes(pattern));
}

/** Index of the brace that closes the `{` at `openIndex`, skipping strings and comments. */
function matchingBrace(text, openIndex) {
  let depth = 0;
  let inString = false;
  for (let i = openIndex; i < text.length; i++) {
    const ch = text[i];
    if (inString) {
      if (ch === "\\") {
        i++;
        continue;
      }
      if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') {
      inString = true;
      continue;
    }
    if (ch === "/" && text[i + 1] === "/") {
      while (i < text.length && text[i] !== "\n") i++;
      continue;
    }
    if (ch === "/" && text[i + 1] === "*") {
      i += 2;
      while (i < text.length && !(text[i] === "*" && text[i + 1] === "/")) i++;
      i++;
      continue;
    }
    if (ch === "{") depth++;
    if (ch === "}") {
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
}

/** Index of the bracket that closes the `[` at `openIndex`, skipping strings and comments. */
function matchingBracket(text, openIndex) {
  let depth = 0;
  let inString = false;
  for (let i = openIndex; i < text.length; i++) {
    const ch = text[i];
    if (inString) {
      if (ch === "\\") {
        i++;
        continue;
      }
      if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') {
      inString = true;
      continue;
    }
    if (ch === "/" && text[i + 1] === "/") {
      while (i < text.length && text[i] !== "\n") i++;
      continue;
    }
    if (ch === "/" && text[i + 1] === "*") {
      i += 2;
      while (i < text.length && !(text[i] === "*" && text[i + 1] === "/")) i++;
      i++;
      continue;
    }
    if (ch === "[") depth++;
    if (ch === "]") {
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
}

function lineIndentAt(text, index) {
  const lineStart = text.lastIndexOf("\n", index - 1) + 1;
  return /^[ \t]*/.exec(text.slice(lineStart, index))?.[0] ?? "";
}

/**
 * Return wrangler.jsonc text with `assets.run_worker_first` present and containing every
 * required route. Throws if the config cannot be updated safely.
 */
export function ensureRunWorkerFirst(text) {
  let config;
  try {
    config = parseJsonc(text);
  } catch (err) {
    throw new Error(`wrangler.jsonc is not valid JSONC: ${err instanceof Error ? err.message : String(err)}`);
  }
  if (hasRequiredRunWorkerFirst(config)) return { text, changed: false };

  const assetsMatch = /"assets"\s*:\s*\{/.exec(text);
  if (!assetsMatch) {
    throw new Error('wrangler.jsonc has no "assets" object; add assets.binding "ASSETS" and assets.run_worker_first manually');
  }
  const openBrace = text.indexOf("{", assetsMatch.index + assetsMatch[0].length - 1);
  const closeBrace = matchingBrace(text, openBrace);
  if (closeBrace < 0) throw new Error("Could not find the end of the assets object in wrangler.jsonc");

  const body = text.slice(openBrace + 1, closeBrace);
  const rwfKeyMatch = /"run_worker_first"\s*:\s*/.exec(body);
  let next;
  if (rwfKeyMatch) {
    const valueStart = openBrace + 1 + rwfKeyMatch.index + rwfKeyMatch[0].length;
    const valueFirst = text[valueStart];
    if (valueFirst === "t") {
      // Already `true`: every request goes through the Worker.
      return { text, changed: false };
    }
    if (valueFirst !== "[") {
      throw new Error("assets.run_worker_first in wrangler.jsonc must be true or an array of routes");
    }
    const closeBracket = matchingBracket(text, valueStart);
    if (closeBracket < 0) throw new Error("Could not find the end of assets.run_worker_first in wrangler.jsonc");
    const rawArray = text.slice(valueStart, closeBracket + 1);
    let existing;
    try {
      existing = parseJsonc(rawArray);
    } catch {
      throw new Error("Could not parse assets.run_worker_first in wrangler.jsonc");
    }
    const merged = [...existing];
    for (const pattern of REQUIRED_RUN_WORKER_FIRST) {
      if (!merged.includes(pattern)) merged.push(pattern);
    }
    next = text.slice(0, valueStart) + JSON.stringify(merged) + text.slice(closeBracket + 1);
  } else {
    const closeIndent = lineIndentAt(text, closeBrace);
    const before = text.slice(0, closeBrace);
    const trimmedBefore = before.replace(/\s+$/, "");
    const separator = trimmedBefore.endsWith("{") ? "" : ",";
    next =
      trimmedBefore +
      separator +
      `\n${closeIndent}  "run_worker_first": ${JSON.stringify(REQUIRED_RUN_WORKER_FIRST)}\n${closeIndent}` +
      text.slice(closeBrace);
  }

  let verified;
  try {
    verified = parseJsonc(next);
  } catch (err) {
    throw new Error(`Updated wrangler.jsonc did not parse: ${err instanceof Error ? err.message : String(err)}`);
  }
  if (!hasRequiredRunWorkerFirst(verified)) {
    throw new Error("Could not add assets.run_worker_first to wrangler.jsonc automatically");
  }
  return { text: next, changed: true };
}
