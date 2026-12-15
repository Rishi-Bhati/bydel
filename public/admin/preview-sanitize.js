// Email preview hardening (security audit 4, F6). The preview frame is already inert: it is
// sandboxed without allow-scripts and served with EMAIL_PREVIEW_CSP (script-src 'none',
// form-action 'none', base-uri 'none'). This strips active content anyway, as defence in depth, so
// a future CSP or sandbox relaxation cannot silently reopen the preview. No DOM globals are used
// at import time, so tests can run it against any element tree.

// Elements removed with their whole subtree. Lowercase local names: SVG foreignObject and the
// SVG animation elements (which can rewrite href to a javascript: URL) included.
const DROP_TAGS = new Set([
  "script", "noscript", "iframe", "frame", "frameset", "object", "embed", "applet", "portal",
  "form", "base", "meta", "link", "title", "template",
  "foreignobject", "animate", "set", "animatemotion", "animatetransform", "handler", "listener",
]);

// Attributes that hold a URL the browser may load or navigate to.
const URL_ATTRS = new Set([
  "href", "xlink:href", "src", "srcset", "action", "formaction", "poster", "background", "ping",
  "data", "codebase", "cite", "longdesc", "lowsrc", "dynsrc", "manifest", "xml:base",
]);

// Attributes where an inline image is legitimate (data:image/... in <img src>, for example).
const IMAGE_ATTRS = new Set(["src", "srcset", "poster", "background", "lowsrc"]);

// Browsers drop ASCII whitespace and control characters inside a URL scheme ("java\tscript:"),
// so compare against the value with those removed.
// eslint-disable-next-line no-control-regex
const CONTROL_OR_SPACE = /[\u0000- \u007f]+/g;
const UNSAFE_SCHEME = /^(?:javascript|vbscript|livescript|data):/i;
const DATA_IMAGE = /^data:image\/(?:png|gif|jpe?g|webp|avif|bmp);/i;
const UNSAFE_STYLE = /expression\s*\(|(?:javascript|vbscript)\s*:|-moz-binding|behavior\s*:/i;

function isUnsafeUrl(name, value) {
  const compact = String(value || "").replace(CONTROL_OR_SPACE, "");
  if (!UNSAFE_SCHEME.test(compact)) return false;
  return !(IMAGE_ATTRS.has(name) && DATA_IMAGE.test(compact));
}

/**
 * Parse every candidate URL from an HTML `srcset` attribute following the WHATWG srcset
 * parsing rules (preserving interior commas such as `data:image/png;base64,...`).
 */
function parseSrcsetUrls(value) {
  const input = String(value || "");
  const urls = [];
  let pos = 0;
  const len = input.length;
  const isWs = (ch) => ch === " " || ch === "\t" || ch === "\n" || ch === "\f" || ch === "\r";
  while (pos < len) {
    while (pos < len && (isWs(input[pos]) || input[pos] === ",")) pos++;
    if (pos >= len) break;
    const urlStart = pos;
    while (pos < len && !isWs(input[pos])) pos++;
    let url = input.slice(urlStart, pos);
    if (url.endsWith(",")) {
      url = url.replace(/,+$/, "");
      if (url) urls.push(url);
      continue;
    }
    if (url) urls.push(url);
    let inParens = false;
    while (pos < len) {
      const ch = input[pos];
      if (ch === "(") inParens = true;
      else if (ch === ")" && inParens) inParens = false;
      else if (ch === "," && !inParens) {
        pos++;
        break;
      }
      pos++;
    }
  }
  return urls;
}

function isUnsafeUrlAttr(name, value) {
  if (name === "srcset") {
    return parseSrcsetUrls(value).some((candidate) => isUnsafeUrl(name, candidate));
  }
  if (name === "ping") {
    return String(value || "")
      .split(/[ \t\n\f\r]+/)
      .filter(Boolean)
      .some((candidate) => isUnsafeUrl(name, candidate));
  }
  return isUnsafeUrl(name, value);
}

/** Remove active elements and attributes from every element under `root` (root itself kept). */
export function sanitizePreviewTree(root) {
  for (const element of root.querySelectorAll("*")) {
    const tag = String(element.localName || element.tagName || "").toLowerCase();
    if (DROP_TAGS.has(tag)) {
      element.remove();
      continue;
    }
    sanitizePreviewAttributes(element);
  }
}

/** Strip event handlers, srcdoc, unsafe URLs and script-bearing inline styles from one element. */
export function sanitizePreviewAttributes(element) {
  for (const attr of [...element.attributes]) {
    const name = String(attr.name || "").toLowerCase();
    const value = attr.value || "";
    if (name.startsWith("on") || name === "srcdoc" || name === "is") {
      element.removeAttribute(attr.name);
    } else if (URL_ATTRS.has(name) && isUnsafeUrlAttr(name, value)) {
      element.removeAttribute(attr.name);
    } else if (name === "style" && UNSAFE_STYLE.test(value.replace(CONTROL_OR_SPACE, " "))) {
      element.removeAttribute(attr.name);
    } else if (name === "http-equiv") {
      element.removeAttribute(attr.name);
    }
  }
}
