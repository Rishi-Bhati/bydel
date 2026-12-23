import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, rmSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";
import { build } from "esbuild";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, "..");
const DIST = join(ROOT, "dist");
const TSC = resolve(ROOT, "..", "..", "node_modules", ".bin", "tsc");

rmSync(DIST, { recursive: true, force: true });
mkdirSync(DIST, { recursive: true });

// 1. Emit type declarations via tsc
execFileSync(TSC, ["-p", join(ROOT, "tsconfig.json")], { stdio: "inherit" });

// 2. Build ESM and CJS bundles
const targets = [
  {
    entry: join(ROOT, "src", "index.ts"),
    outBase: join(DIST, "index"),
    platform: "neutral",
    target: "es2022",
    external: [],
  },
  {
    entry: join(ROOT, "src", "node.ts"),
    outBase: join(DIST, "node"),
    platform: "node",
    target: "node20",
    external: ["node:*"],
  },
  {
    entry: join(ROOT, "src", "server.ts"),
    outBase: join(DIST, "server"),
    platform: "neutral",
    target: "es2022",
    external: [],
  },
  {
    entry: join(ROOT, "react", "index.ts"),
    outBase: join(DIST, "react", "index"),
    platform: "neutral",
    target: "es2022",
    external: ["react"],
  },
];

for (const t of targets) {
  for (const format of ["esm", "cjs"]) {
    const ext = format === "esm" ? ".mjs" : ".cjs";
    await build({
      entryPoints: [t.entry],
      outfile: `${t.outBase}${ext}`,
      bundle: true,
      minify: true,
      sourcemap: true,
      format,
      platform: t.platform,
      target: t.target,
      external: t.external,
    });
  }
}

for (const file of ["index.mjs", "index.cjs", "node.mjs", "node.cjs", "server.mjs", "server.cjs", "react/index.mjs", "react/index.cjs"]) {
  const buf = readFileSync(join(DIST, file));
  const gz = gzipSync(buf);
  console.log(`${file.padEnd(18)} ${String(buf.length).padStart(6)} B raw  |  ${String(gz.length).padStart(5)} B gzip`);
}
