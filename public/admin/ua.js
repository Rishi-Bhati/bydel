// Bydel admin: turn a raw User-Agent header into a short label for the active sessions list
// ("Chrome on Linux", "curl 8.23", "Python script"). No DOM, so the tests can import it directly.

const version = (m) => (m[2] !== undefined ? `${m[1]}.${m[2]}` : m[1]);

/** Tools and scripts, checked before browsers because some send a Mozilla-style prefix. */
const TOOLS = [
  [/\bbydel(?:-cli)?\/\d/i, () => "Bydel CLI"],
  [/^curl\/(\d+)(?:\.(\d+))?/i, (m) => `curl ${version(m)}`],
  [/^wget\/(\d+)(?:\.(\d+))?/i, (m) => `Wget ${version(m)}`],
  [/^HTTPie\/(\d+)(?:\.(\d+))?/i, (m) => `HTTPie ${version(m)}`],
  [/^PostmanRuntime\//i, () => "Postman"],
  [/^insomnia\//i, () => "Insomnia"],
  [/^(?:python-requests|python-urllib|python-httpx|aiohttp|httpx|urllib3|python)\b/i, () => "Python script"],
  [/^(?:node|undici|node-fetch|axios|got|bun|deno)\b/i, () => "Node.js script"],
  [/^Go-http-client\//i, () => "Go program"],
  [/^(?:okhttp|Java)\//i, () => "Java program"],
  [/^(?:Ruby|Faraday)\b/i, () => "Ruby script"],
];

function browser(ua) {
  if (/\bEdg(?:e|A|iOS)?\//.test(ua)) return "Edge";
  if (/\bOPR\/|\bOpera\b/.test(ua)) return "Opera";
  if (/\bSamsungBrowser\//.test(ua)) return "Samsung Internet";
  if (/\bVivaldi\//.test(ua)) return "Vivaldi";
  if (/\b(?:Firefox|FxiOS)\//.test(ua)) return "Firefox";
  if (/\b(?:Chrome|CriOS|Chromium)\//.test(ua)) return "Chrome";
  if (/\bVersion\/[\d.]+.*\bSafari\//.test(ua) || (/\bAppleWebKit\//.test(ua) && /\b(?:iPhone|iPad|Macintosh)\b/.test(ua))) return "Safari";
  return "";
}

function system(ua) {
  if (/\biPhone\b|\biPod\b/.test(ua)) return "iPhone";
  if (/\biPad\b/.test(ua)) return "iPad";
  if (/\bAndroid\b/.test(ua)) return "Android";
  if (/\bWindows\b/.test(ua)) return "Windows";
  if (/\bCrOS\b/.test(ua)) return "ChromeOS";
  if (/\bMac OS X\b|\bMacintosh\b/.test(ua)) return "macOS";
  if (/\bLinux\b|\bX11\b/.test(ua)) return "Linux";
  return "";
}

/** A short label for a User-Agent string; "Unknown client" when nothing is recognised. */
export function describeUserAgent(raw) {
  const ua = String(raw ?? "").trim();
  if (!ua || ua.toLowerCase() === "unknown") return "Unknown client";
  for (const [re, label] of TOOLS) {
    const m = re.exec(ua);
    if (m) return label(m);
  }
  const b = browser(ua);
  const os = system(ua);
  if (b && os) return `${b} on ${os}`;
  if (b) return b;
  return "Unknown client";
}
