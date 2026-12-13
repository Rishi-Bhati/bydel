// Test helper: build a throwaway self-signed X.509 certificate and sign SNS strings with its key.
// Web APIs only (crypto.subtle), so it runs in Node and in the Workers test pool.

const enc = new TextEncoder();

function lengthBytes(n: number): number[] {
  if (n < 0x80) return [n];
  const bytes: number[] = [];
  for (let v = n; v > 0; v = Math.floor(v / 256)) bytes.unshift(v & 0xff);
  return [0x80 | bytes.length, ...bytes];
}

function der(tag: number, ...parts: Uint8Array[]): Uint8Array {
  const size = parts.reduce((n, p) => n + p.length, 0);
  const head = [tag, ...lengthBytes(size)];
  const out = new Uint8Array(head.length + size);
  out.set(head, 0);
  let pos = head.length;
  for (const p of parts) {
    out.set(p, pos);
    pos += p.length;
  }
  return out;
}

const seq = (...p: Uint8Array[]) => der(0x30, ...p);
const set = (...p: Uint8Array[]) => der(0x31, ...p);
const oid = (...bytes: number[]) => der(0x06, new Uint8Array(bytes));
const utf8 = (s: string) => der(0x0c, enc.encode(s));
const nul = () => new Uint8Array([0x05, 0x00]);

function utcTime(d: Date): Uint8Array {
  const p = (n: number) => String(n).padStart(2, "0");
  const s = `${p(d.getUTCFullYear() % 100)}${p(d.getUTCMonth() + 1)}${p(d.getUTCDate())}${p(d.getUTCHours())}${p(d.getUTCMinutes())}${p(d.getUTCSeconds())}Z`;
  return der(0x17, enc.encode(s));
}

function toBase64(bytes: Uint8Array): string {
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin);
}

export function bytesToBase64(bytes: Uint8Array): string {
  return toBase64(bytes);
}

export interface TestCert {
  pem: string;
  /** PKCS#8 private key, so a test can sign with SHA-1 or SHA-256. */
  pkcs8: Uint8Array;
}

export async function generateTestCert(opts: { notBefore?: Date; notAfter?: Date } = {}): Promise<TestCert> {
  const now = Date.now();
  const notBefore = opts.notBefore ?? new Date(now - 24 * 3600 * 1000);
  const notAfter = opts.notAfter ?? new Date(now + 365 * 24 * 3600 * 1000);
  const keys = (await crypto.subtle.generateKey(
    { name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" },
    true,
    ["sign", "verify"],
  )) as CryptoKeyPair;
  const spki = new Uint8Array((await crypto.subtle.exportKey("spki", keys.publicKey)) as ArrayBuffer);
  const pkcs8 = new Uint8Array((await crypto.subtle.exportKey("pkcs8", keys.privateKey)) as ArrayBuffer);

  const sha256WithRsa = seq(oid(0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x01, 0x0b), nul());
  const name = seq(set(seq(oid(0x55, 0x04, 0x03), utf8("sns.test.example.com"))));
  const tbs = seq(
    der(0xa0, der(0x02, new Uint8Array([2]))), // version v3
    der(0x02, new Uint8Array([1])), // serial
    sha256WithRsa,
    name,
    seq(utcTime(notBefore), utcTime(notAfter)),
    name,
    spki,
  );
  const sig = new Uint8Array(await crypto.subtle.sign("RSASSA-PKCS1-v1_5", keys.privateKey, tbs));
  const cert = seq(tbs, sha256WithRsa, der(0x03, new Uint8Array([0]), sig));
  const b64 = toBase64(cert).replace(/(.{64})/g, "$1\n");
  return { pem: `-----BEGIN CERTIFICATE-----\n${b64}\n-----END CERTIFICATE-----\n`, pkcs8 };
}

/** Sign text the way SNS does: SignatureVersion "1" is SHA1withRSA, "2" is SHA256withRSA. Returns base64. */
export async function signSns(pkcs8: Uint8Array, version: "1" | "2", text: string): Promise<string> {
  const key = await crypto.subtle.importKey("pkcs8", pkcs8, { name: "RSASSA-PKCS1-v1_5", hash: version === "1" ? "SHA-1" : "SHA-256" }, false, ["sign"]);
  return toBase64(new Uint8Array(await crypto.subtle.sign("RSASSA-PKCS1-v1_5", key, enc.encode(text))));
}
