import type { Env } from "../env";

/** Wrap `env` with a database that counts queries as D1 does: one per statement run, one per batch. */
export function countQueries(env: Env): { env: Env; used: () => number } {
  let used = 0;
  const inner = new WeakMap<D1PreparedStatement, D1PreparedStatement>();
  const wrap = (statement: D1PreparedStatement): D1PreparedStatement => {
    const run = (name: "first" | "run" | "all" | "raw") => (...args: unknown[]) => {
      used += 1;
      return (statement[name] as (...a: unknown[]) => unknown).apply(statement, args);
    };
    const outer = {
      bind: (...values: unknown[]) => wrap(statement.bind(...values)),
      first: run("first"),
      run: run("run"),
      all: run("all"),
      raw: run("raw"),
    } as unknown as D1PreparedStatement;
    inner.set(outer, statement);
    return outer;
  };
  const db = env.DB;
  const DB = {
    prepare: (sql: string) => wrap(db.prepare(sql)),
    batch: (statements: D1PreparedStatement[]) => {
      used += 1;
      return db.batch(statements.map((s) => inner.get(s) ?? s));
    },
    exec: (sql: string) => db.exec(sql),
  } as unknown as D1Database;
  return { env: { ...env, DB }, used: () => used };
}
