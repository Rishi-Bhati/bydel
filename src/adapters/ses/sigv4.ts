// A small AWS Signature Version 4 signer on `crypto.subtle`. No dependencies.
// Spec: https://docs.aws.amazon.com/IAM/latest/UserGuide/reference_sigv.html
// It signs one request with the `Authorization` header (not a presigned URL) and, like every AWS service
// except S3, URI-encodes each path segment twice.

export interface SigV4Credentials {
  accessKeyId: string;
  secretAccessKey: string;
  /** For temporary credentials; sent as `x-amz-security-token` and signed. */
  sessionToken?: string;
}

export interface SigV4Input {
  method: string;
  /** Absolute URL exactly as it will be sent (path segments already percent-encoded). */
  url: string;
  /** Extra headers to send and sign (for example `content-type`). `host` and `x-amz-date` are added here. */
  headers?: Record<string, string>;
  body?: string | Uint8Array;
  region: string;
  service: string;
  credentials: SigV4Credentials;
  /** Defaults to now. */
  date?: Date;
  /** Also send and sign `x-amz-content-sha256` (S3 needs it; SES does not). */
  includeContentSha256?: boolean;
}

export interface SigV4Output {
  /** Headers to put on the request. `host` is left out: fetch sets it from the URL. */
  headers: Record<string, string>;
  /** Intermediate values, exposed for tests and debugging. They never contain the secret. */
  canonicalRequest: string;
  stringToSign: string;
  signedHeaders: string;
  signature: string;
  amzDate: string;
}

const encoder = new TextEncoder();

function toBytes(data: string | Uint8Array): Uint8Array {
  return typeof data === "string" ? encoder.encode(data) : data;
}

export function toHex(buf: ArrayBuffer | Uint8Array): string {
  const bytes = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
  let out = "";
  for (const b of bytes) out += b.toString(16).padStart(2, "0");
  return out;
}

export async function sha256Hex(data: string | Uint8Array): Promise<string> {
  return toHex(await crypto.subtle.digest("SHA-256", toBytes(data)));
}

async function hmac(key: Uint8Array, data: string): Promise<Uint8Array> {
  const k = await crypto.subtle.importKey("raw", key, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return new Uint8Array(await crypto.subtle.sign("HMAC", k, encoder.encode(data)));
}

/** The derived signing key for one date, region and service. */
export async function deriveSigningKey(secretAccessKey: string, dateStamp: string, region: string, service: string): Promise<Uint8Array> {
  const kDate = await hmac(encoder.encode("AWS4" + secretAccessKey), dateStamp);
  const kRegion = await hmac(kDate, region);
  const kService = await hmac(kRegion, service);
  return hmac(kService, "aws4_request");
}

/** RFC 3986 encoding as SigV4 wants it: everything except `A-Z a-z 0-9 - _ . ~` becomes %XX (upper case). */
export function uriEncode(value: string): string {
  let out = "";
  for (const byte of encoder.encode(value)) {
    const c = String.fromCharCode(byte);
    out += /[A-Za-z0-9\-_.~]/.test(c) ? c : "%" + byte.toString(16).toUpperCase().padStart(2, "0");
  }
  return out;
}

/** `20150830T123600Z` and `20150830`. */
export function amzDateParts(date: Date): { amzDate: string; dateStamp: string } {
  const iso = date.toISOString().replace(/[-:]/g, "").replace(/\.\d{3}/, "");
  return { amzDate: iso, dateStamp: iso.slice(0, 8) };
}

/** Collapse a path the way AWS does (resolve `.` and `..`, keep a trailing slash), then encode each segment again. */
function canonicalUri(pathname: string): string {
  const out: string[] = [];
  for (const seg of pathname.split("/")) {
    if (seg === "" || seg === ".") continue;
    if (seg === "..") out.pop();
    else out.push(seg);
  }
  let path = "/" + out.map(uriEncode).join("/");
  if (pathname.endsWith("/") && path !== "/") path += "/";
  return path;
}

function decodeQueryPart(part: string): string {
  const spaced = part.replace(/\+/g, " ");
  try {
    return decodeURIComponent(spaced);
  } catch {
    return spaced;
  }
}

function canonicalQuery(search: string): string {
  const raw = search.startsWith("?") ? search.slice(1) : search;
  if (!raw) return "";
  const pairs = raw.split("&").filter((p) => p !== "").map((p) => {
    const i = p.indexOf("=");
    const name = decodeQueryPart(i === -1 ? p : p.slice(0, i));
    const value = i === -1 ? "" : decodeQueryPart(p.slice(i + 1));
    return [uriEncode(name), uriEncode(value)] as const;
  });
  pairs.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0));
  return pairs.map(([k, v]) => `${k}=${v}`).join("&");
}

/** Sign one request. Returns the headers to send plus the intermediate values. */
export async function signRequest(input: SigV4Input): Promise<SigV4Output> {
  const url = new URL(input.url);
  const { amzDate, dateStamp } = amzDateParts(input.date ?? new Date());
  const payload = input.body === undefined ? "" : input.body;
  const payloadHash = await sha256Hex(payload);

  const toSign: Record<string, string> = {};
  for (const [k, v] of Object.entries(input.headers ?? {})) toSign[k.toLowerCase()] = v;
  toSign["host"] = url.host;
  toSign["x-amz-date"] = amzDate;
  if (input.credentials.sessionToken) toSign["x-amz-security-token"] = input.credentials.sessionToken;
  if (input.includeContentSha256) toSign["x-amz-content-sha256"] = payloadHash;

  const names = Object.keys(toSign).sort();
  const canonicalHeaders = names.map((n) => `${n}:${toSign[n]!.trim().replace(/\s+/g, " ")}\n`).join("");
  const signedHeaders = names.join(";");

  const canonicalRequest = [
    input.method.toUpperCase(),
    canonicalUri(url.pathname),
    canonicalQuery(url.search),
    canonicalHeaders,
    signedHeaders,
    payloadHash,
  ].join("\n");

  const scope = `${dateStamp}/${input.region}/${input.service}/aws4_request`;
  const stringToSign = ["AWS4-HMAC-SHA256", amzDate, scope, await sha256Hex(canonicalRequest)].join("\n");
  const key = await deriveSigningKey(input.credentials.secretAccessKey, dateStamp, input.region, input.service);
  const signature = toHex(await hmac(key, stringToSign));

  const headers: Record<string, string> = {};
  for (const n of names) if (n !== "host") headers[n] = toSign[n]!;
  headers["authorization"] =
    `AWS4-HMAC-SHA256 Credential=${input.credentials.accessKeyId}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`;

  return { headers, canonicalRequest, stringToSign, signedHeaders, signature, amzDate };
}
