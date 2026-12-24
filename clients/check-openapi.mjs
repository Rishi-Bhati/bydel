#!/usr/bin/env node
// Dependency-free consistency checker for clients/openapi.yaml against clients/SPEC.md.
// Validates OpenAPI 3.1 structure, $ref targets, paths, methods, schemas, error codes, and events.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const openapiText = readFileSync(join(HERE, "openapi.yaml"), "utf8");
const specText = readFileSync(join(HERE, "SPEC.md"), "utf8");

// 1. Basic OpenAPI 3.1 header & indentation sanity check
assert.match(openapiText, /^openapi:\s*3\.1\.0$/m, "openapi.yaml must declare openapi: 3.1.0");
assert.ok(!openapiText.includes("\t"), "openapi.yaml must not contain tab characters");

// 2. Verify all v1 endpoints and their HTTP methods exist in both SPEC.md and openapi.yaml
const expectedEndpoints = [
  { path: "/v1/config", method: "get" },
  { path: "/v1/subscribe", method: "post" },
  { path: "/v1/events", method: "post" },
  { path: "/v1/status", method: "post" },
  { path: "/v1/unsubscribe", method: "post" },
];

for (const { path, method } of expectedEndpoints) {
  const pathRe = new RegExp(`^  ${path.replace(/\//g, "\\/")}:\\s*$`, "m");
  assert.match(openapiText, pathRe, `openapi.yaml missing path ${path}`);
  const methodBlockRe = new RegExp(
    `^  ${path.replace(/\//g, "\\/")}:\\n    ${method}:`,
    "m",
  );
  assert.match(openapiText, methodBlockRe, `openapi.yaml missing ${method.toUpperCase()} for ${path}`);
  assert.ok(specText.includes(path), `SPEC.md missing path ${path}`);
}

// 3. Collect all defined component schemas and verify every $ref resolves
const schemaSection = openapiText.split(/^components:\s*\n  schemas:\s*\n/m)[1];
assert.ok(schemaSection, "openapi.yaml missing components.schemas");

const definedSchemas = new Set();
for (const match of schemaSection.matchAll(/^    ([A-Za-z0-9_]+):\s*$/gm)) {
  definedSchemas.add(match[1]);
}
assert.ok(definedSchemas.size >= 15, `Expected >= 15 schemas, found ${definedSchemas.size}`);

const refMatches = [...openapiText.matchAll(/\$ref:\s*"#\/components\/schemas\/([A-Za-z0-9_]+)"/g)];
assert.ok(refMatches.length > 0, "Expected $ref links in openapi.yaml");
for (const [, name] of refMatches) {
  assert.ok(definedSchemas.has(name), `Broken $ref: #/components/schemas/${name}`);
}

// 4. Cross-check every canonical error code between SPEC.md §2.5 and openapi.yaml ErrorCode enum
const expectedErrors = [
  "invalid_body",
  "invalid_email",
  "disposable_email",
  "invalid_install_id",
  "invalid_event",
  "invalid_channel",
  "invalid_topics",
  "invalid_platform",
  "invalid_token",
  "signup_closed",
  "origin_not_allowed",
  "challenge_required",
  "unknown_project",
  "not_found",
  "method_not_allowed",
  "rate_limited",
  "server_error",
  "project_paused",
  "service_unavailable",
];
for (const code of expectedErrors) {
  assert.ok(specText.includes(`\`${code}\``), `SPEC.md missing error code ${code}`);
  assert.match(openapiText, new RegExp(`^        - ${code}$`, "m"), `openapi.yaml ErrorCode missing ${code}`);
}

// 5. Cross-check canonical event names
const expectedEvents = [
  "prompt_shown",
  "prompt_deferred",
  "prompt_never",
  "settings_opened",
  "subscribed",
];
for (const ev of expectedEvents) {
  assert.ok(specText.includes(`\`${ev}\``), `SPEC.md missing event ${ev}`);
  assert.ok(openapiText.includes(`"${ev}"`), `openapi.yaml EventName missing ${ev}`);
}

// 6. Cross-check key request/response fields
for (const field of [
  "prompt_policy",
  "first_ask_after_days",
  "reask_after_days",
  "max_asks",
  "challenge_url",
  "retry_after",
  "hosted_subscribe_url",
  "turnstile_token",
  "attack_mode",
  "build_channel",
  "occurred_at",
  "elapsed_ms",
  "signup_token",
]) {
  assert.ok(specText.includes(field), `SPEC.md missing field ${field}`);
  assert.ok(openapiText.includes(field), `openapi.yaml missing field ${field}`);
}

console.log(
  `OpenAPI check passed: ${expectedEndpoints.length} paths, ${definedSchemas.size} schemas, ${refMatches.length} $refs, ${expectedErrors.length} error codes, ${expectedEvents.length} events verified against SPEC.md.`,
);
