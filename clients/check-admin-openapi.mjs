#!/usr/bin/env node
// Dependency-free consistency checker for clients/admin-openapi.yaml.
// Validates OpenAPI 3.1 structure, securitySchemes, $ref targets, required admin paths, and scope tags.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const text = readFileSync(join(HERE, "admin-openapi.yaml"), "utf8");

// 1. OpenAPI 3.1 header & no tabs
assert.match(text, /^openapi:\s*3\.1\.0$/m, "admin-openapi.yaml must declare openapi: 3.1.0");
assert.ok(!text.includes("\t"), "admin-openapi.yaml must not contain tab characters");

// 2. Required security schemes
assert.match(text, /^    bearerAuth:\s*$/m, "Missing securitySchemes.bearerAuth");
assert.match(text, /^    cookieAuth:\s*$/m, "Missing securitySchemes.cookieAuth");

// 3. Required Admin API endpoints
const expectedPaths = [
  "/api/admin/login",
  "/api/admin/logout",
  "/api/admin/whoami",
  "/api/admin/tokens",
  "/api/admin/tokens/{id}",
  "/api/admin/cli-auth/approve",
  "/api/admin/cli-auth/exchange",
  "/api/admin/cli-auth/device/start",
  "/api/admin/cli-auth/device/approve",
  "/api/admin/cli-auth/device/deny",
  "/api/admin/cli-auth/device/poll",
  "/api/admin/instance",
  "/api/admin/adapters",
  "/api/admin/connections",
  "/api/admin/connections/{id}",
  "/api/admin/connections/{id}/test",
  "/api/admin/projects",
  "/api/admin/projects/{projectId}",
  "/api/admin/projects/{projectId}/senders",
  "/api/admin/projects/{projectId}/categories",
  "/api/admin/projects/{projectId}/campaigns",
  "/api/admin/projects/{projectId}/campaigns/{id}/preview",
  "/api/admin/projects/{projectId}/campaigns/{id}/test",
  "/api/admin/projects/{projectId}/campaigns/{id}/queue",
  "/api/admin/projects/{projectId}/campaigns/{id}/cancel",
  "/api/admin/projects/{projectId}/sequences",
  "/api/admin/email/overview",
  "/api/admin/email/problems",
  "/api/admin/email/messages",
  "/api/admin/suppressions",
  "/api/admin/suppressions/{email}",
  "/api/admin/config/export",
  "/api/admin/config/import",
  "/api/admin/sessions",
  "/api/admin/logout-all",
  "/api/admin/campaign-drafts",
  "/api/admin/sessions/{id}",
  "/api/admin/connections/{id}/default",
  "/api/admin/connections/{id}/events",
  "/api/admin/history",
  "/api/admin/history/{id}/revert",
  "/api/admin/people/export",
  "/api/admin/people/delete",
  "/api/admin/email/connections",
  "/api/admin/email/domains",
  "/api/admin/email/events",
  "/api/admin/email/messages.csv",
  "/api/admin/projects/{projectId}/overview",
  "/api/admin/projects/{projectId}/senders/{id}",
  "/api/admin/projects/{projectId}/senders/{id}/check",
  "/api/admin/projects/{projectId}/categories/{id}",
  "/api/admin/projects/{projectId}/layouts",
  "/api/admin/projects/{projectId}/templates",
  "/api/admin/projects/{projectId}/templates/{id}/preview",
  "/api/admin/projects/{projectId}/pages",
  "/api/admin/projects/{projectId}/subscribers",
  "/api/admin/projects/{projectId}/subscribers.csv",
  "/api/admin/projects/{projectId}/subscribers/{id}",
  "/api/admin/projects/{projectId}/outbox",
  "/api/admin/projects/{projectId}/send-keys",
  "/api/admin/projects/{projectId}/send-keys/{id}",
  "/api/admin/projects/{projectId}/send-keys/{id}/revoke",
  "/api/admin/projects/{projectId}/sequences/presets",
  "/api/admin/projects/{projectId}/sequences/{id}",
  "/api/admin/projects/{projectId}/sequences/{id}/activate",
  "/api/admin/projects/{projectId}/sequences/{id}/pause",
  "/api/admin/projects/{projectId}/sequences/{id}/test-run",
  "/api/admin/projects/{projectId}/reconfirm",
  "/api/admin/projects/{projectId}/security/attack-mode",
  "/api/admin/projects/{projectId}/history",
];

for (const p of expectedPaths) {
  const escaped = p.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  assert.match(text, new RegExp(`^  ${escaped}:\\s*$`, "m"), `admin-openapi.yaml missing path ${p}`);
}

// 4. Verify all $ref targets resolve
const definedSchemas = new Set();
const schemaSection = text.split(/^  schemas:\s*\n/m)[1] ?? "";
for (const m of schemaSection.matchAll(/^    ([A-Za-z0-9_]+):\s*$/gm)) {
  definedSchemas.add(m[1]);
}
assert.ok(definedSchemas.size >= 10, `Expected >= 10 schemas, found ${definedSchemas.size}`);

const definedParams = new Set();
const paramSection = (text.split(/^  parameters:\s*\n/m)[1] ?? "").split(/^  schemas:\s*\n/m)[0] ?? "";
for (const m of paramSection.matchAll(/^    ([A-Za-z0-9_]+):\s*$/gm)) {
  definedParams.add(m[1]);
}

const schemaRefs = [...text.matchAll(/\$ref:\s*"#\/components\/schemas\/([A-Za-z0-9_]+)"/g)];
assert.ok(schemaRefs.length > 0, "Expected schema $refs");
for (const [, name] of schemaRefs) {
  assert.ok(definedSchemas.has(name), `Broken schema $ref: #/components/schemas/${name}`);
}

const paramRefs = [...text.matchAll(/\$ref:\s*"#\/components\/parameters\/([A-Za-z0-9_]+)"/g)];
assert.ok(paramRefs.length > 0, "Expected parameter $refs");
for (const [, name] of paramRefs) {
  assert.ok(definedParams.has(name), `Broken parameter $ref: #/components/parameters/${name}`);
}

// 5. Verify all x-bydel-scope values are valid
const scopeMatches = [...text.matchAll(/x-bydel-scope:\s*(\S+)/g)];
assert.ok(scopeMatches.length >= 20, "Expected x-bydel-scope annotations on admin operations");
for (const [, sc] of scopeMatches) {
  assert.ok(["read", "draft", "admin"].includes(sc), `Invalid x-bydel-scope: ${sc}`);
}

console.log(
  `Admin OpenAPI check passed: ${expectedPaths.length} paths, ${definedSchemas.size} schemas, ${schemaRefs.length} schema $refs, ${scopeMatches.length} scoped operations verified.`,
);
