/** A database that runs a hook before every statement, to test what happens when something else gets in between. */
import { env } from "cloudflare:test";
import { handlePublic } from "../src/routes/public";
import { resolveProject } from "../src/resolve";
import type { Env } from "../src/env";
import { jsonPost, type ClashContext } from "./clash-helpers";
import { freshIp, type SignUpReply } from "./public-signups";

/** Gets the SQL of the statement, or of the first one of a batch, and then the SQL of the whole batch. */
type Hook = (sql: string, batch?: string) => Promise<void>;
const INNER = Symbol("statement");
const SQL = Symbol("sql");

export function hookedDb(before: Hook, afterBatch: (batch: string) => Promise<void> = async () => {}): D1Database {
  const wrap = (sql: string, statement: D1PreparedStatement): D1PreparedStatement => {
    const run =
      (name: "first" | "run" | "all" | "raw") =>
      async (...args: unknown[]) => {
        await before(sql);
        return (statement[name] as (...a: unknown[]) => Promise<unknown>).apply(statement, args);
      };
    return {
      [INNER]: statement,
      [SQL]: sql,
      bind: (...values: unknown[]) => wrap(sql, statement.bind(...values)),
      first: run("first"),
      run: run("run"),
      all: run("all"),
      raw: run("raw"),
    } as unknown as D1PreparedStatement;
  };
  return {
    prepare: (sql: string) => wrap(sql, env.DB.prepare(sql)),
    batch: async (statements: D1PreparedStatement[]) => {
      const wrapped = statements as unknown as { [INNER]: D1PreparedStatement; [SQL]: string }[];
      const all = wrapped.map((s) => s[SQL]).join(";\n");
      await before(wrapped[0]?.[SQL] ?? "", all);
      const results = await env.DB.batch(wrapped.map((s) => s[INNER]));
      await afterBatch(all);
      return results;
    },
    exec: (sql: string) => env.DB.exec(sql),
  } as unknown as D1Database;
}

/** Sign up on project A with `before` called ahead of every statement of the request itself. */
export async function signUpHooked(
  ctx: ClashContext,
  body: { email: string; install_id?: string; [key: string]: unknown },
  before: Hook,
  opts: { environment?: string | null; execCtx?: ExecutionContext } = {},
): Promise<SignUpReply["body"]> {
  const url = new URL(`https://example.com/p/${ctx.fixture.projectA}/v1/subscribe`);
  const resolved = await resolveProject(env as unknown as Env, url);
  if (!resolved.ok) throw new Error("project did not resolve");
  const live = { ...env, DB: hookedDb(before) } as unknown as Record<string, unknown>;
  if (opts.environment === null) delete live.ENVIRONMENT;
  else if (opts.environment !== undefined) live.ENVIRONMENT = opts.environment;
  const request = new Request(url, jsonPost({ source: "app", ...body }, freshIp()));
  const res = await handlePublic(request, live as unknown as Env, url, resolved, opts.execCtx);
  if (res.status !== 200) throw new Error(`sign-up answered ${res.status}: ${await res.text()}`);
  return res.json();
}

/** Collects `waitUntil` work; `begun` says whether any was handed over yet. */
export function backgroundWork(): { execCtx: ExecutionContext; begun: () => boolean; done: () => Promise<void> } {
  const work: Promise<unknown>[] = [];
  return {
    execCtx: {
      waitUntil: (p: Promise<unknown>) => void work.push(p),
      passThroughOnException() {},
    } as unknown as ExecutionContext,
    begun: () => work.length > 0,
    done: async () => {
      for (let i = 0; i < work.length; i += 1) await work[i];
    },
  };
}
