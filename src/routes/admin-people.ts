/**
 * Instance-level Admin API for one person across every project (design/13-admin.md):
 *   GET  /api/admin/people/export?email=...      -> JSON document grouped by project
 *   POST /api/admin/people/delete {email, confirm} -> erases the address, keeps only a keyed hash
 *
 * All database access lives in `src/data/people.ts` (isolation rule 5.2); this file only
 * validates input and shapes the response.
 */
import type { Env } from "../env";
import { normalizeEmail, peopleAcrossProjects } from "../data";
import { fail, json, readJson } from "../http";
import { redactEmailBodyTokens, shouldRedactEmailTokens, type AdminPrincipal } from "../admin-scopes";

export async function handlePeopleAdmin(
  request: Request,
  env: Env,
  url: URL,
  rest: string,
  method: string,
  principal?: AdminPrincipal,
): Promise<Response | null> {
  if (rest === "/people/export") {
    if (method !== "GET") return fail("method_not_allowed", 405, { allow: "GET" });
    const email = normalizeEmail(url.searchParams.get("email"));
    if (!email) return fail("invalid_email", 400);
    const document = await peopleAcrossProjects(env).export(email);
    const redact = principal ? shouldRedactEmailTokens(principal) : false;
    const projects = redact
      ? document.projects.map((p) => ({
          ...p,
          outbox: p.outbox.map((row) => ({
            ...row,
            headers: redactEmailBodyTokens(row.headers),
            html: redactEmailBodyTokens(row.html),
            text: redactEmailBodyTokens(row.text),
          })),
        }))
      : document.projects;
    return json({ ok: true, format: "bydel-person-export-v1", ...document, projects });
  }

  if (rest === "/people/delete") {
    if (method !== "POST") return fail("method_not_allowed", 405, { allow: "POST" });
    const body = await readJson(request);
    if (!body) return fail("invalid_body");
    const email = normalizeEmail(body.email);
    if (!email) return fail("invalid_email", 400);
    const confirm = normalizeEmail(body.confirm);
    if (confirm !== email) {
      return fail("confirmation_mismatch", 400, {
        message: "confirm must repeat the same email address",
      });
    }

    const result = await peopleAcrossProjects(env).erase(email);
    return json({ ok: true, deleted: true, ...result });
  }

  return null;
}
