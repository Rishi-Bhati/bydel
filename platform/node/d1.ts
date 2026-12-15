// D1-compatible SQLite adapter backed by Node's built-in `node:sqlite` (DatabaseSync).
// Implements prepare/bind/first/all/run/raw/batch/exec with D1 semantics, including
// transactional `batch()` and migration runner over `migrations/*.sql`.

import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync, type SQLInputValue, type StatementSync } from "node:sqlite";

function coerceParam(value: unknown): SQLInputValue {
  if (value === undefined) {
    throw new TypeError("D1_TYPE_ERROR: Type 'undefined' not supported for value 'undefined'.");
  }
  if (value === null) return null;
  if (typeof value === "boolean") return value ? 1 : 0;
  if (typeof value === "number" || typeof value === "string" || typeof value === "bigint") {
    return value;
  }
  if (value instanceof Uint8Array) return value;
  if (ArrayBuffer.isView(value)) {
    return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
  }
  if (value instanceof ArrayBuffer) {
    return new Uint8Array(value);
  }
  throw new TypeError(`D1_TYPE_ERROR: Unsupported binding type '${typeof value}'.`);
}

function toPlainRow<T>(row: unknown): T {
  if (row && typeof row === "object" && Object.getPrototypeOf(row) === null) {
    return { ...(row as Record<string, unknown>) } as T;
  }
  return row as T;
}

function makeMeta(opts: {
  duration: number;
  changes: number;
  lastRowId: number;
  rowsRead: number;
  rowsWritten: number;
}): D1Meta & Record<string, unknown> {
  return {
    duration: opts.duration,
    size_after: 0,
    rows_read: opts.rowsRead,
    rows_written: opts.rowsWritten,
    last_row_id: opts.lastRowId,
    changed_db: opts.changes > 0,
    changes: opts.changes,
  };
}

export const D1_MAX_BOUND_PARAMS = 100;

class NodeD1PreparedStatement implements D1PreparedStatement {
  readonly #db: DatabaseSync;
  readonly #query: string;
  readonly #params: readonly SQLInputValue[];

  constructor(db: DatabaseSync, query: string, params: readonly SQLInputValue[] = []) {
    this.#db = db;
    this.#query = query;
    this.#params = params;
  }

  bind(...values: unknown[]): D1PreparedStatement {
    if (values.length > D1_MAX_BOUND_PARAMS) {
      throw new Error(
        `D1_ERROR: too many SQL variables (${values.length} > ${D1_MAX_BOUND_PARAMS}): SQLITE_ERROR`,
      );
    }
    return new NodeD1PreparedStatement(this.#db, this.#query, values.map(coerceParam));
  }

  #prepare(): StatementSync {
    return this.#db.prepare(this.#query);
  }

  /** Internal synchronous execution used by `all()`, `run()`, and transactional `batch()`. */
  _executeSync<T = Record<string, unknown>>(): D1Result<T> {
    const start = performance.now();
    const stmt = this.#prepare();
    const hasColumns = stmt.columns().length > 0;

    if (hasColumns) {
      const rawRows = stmt.all(...this.#params);
      const results = rawRows.map((r) => toPlainRow<T>(r));
      const duration = performance.now() - start;
      return {
        results,
        success: true,
        meta: makeMeta({
          duration,
          changes: 0,
          lastRowId: 0,
          rowsRead: results.length,
          rowsWritten: 0,
        }),
      };
    }

    const res = stmt.run(...this.#params);
    const changes = Number(res.changes ?? 0);
    const lastRowId = Number(res.lastInsertRowid ?? 0);
    const duration = performance.now() - start;
    return {
      results: [] as T[],
      success: true,
      meta: makeMeta({
        duration,
        changes,
        lastRowId,
        rowsRead: 0,
        rowsWritten: changes,
      }),
    };
  }

  async first<T = unknown>(colName: string): Promise<T | null>;
  async first<T = Record<string, unknown>>(): Promise<T | null>;
  async first<T = unknown>(colName?: string): Promise<T | null> {
    const stmt = this.#prepare();
    const row = stmt.get(...this.#params) as Record<string, unknown> | undefined;
    if (row === undefined) return null;
    const plain = toPlainRow<Record<string, unknown>>(row);
    if (colName !== undefined) {
      if (!(colName in plain)) {
        throw new Error(`D1_COLUMN_NOTFOUND: Column '${colName}' not found.`);
      }
      return plain[colName] as T;
    }
    return plain as T;
  }

  async run<T = Record<string, unknown>>(): Promise<D1Result<T>> {
    return this._executeSync<T>();
  }

  async all<T = Record<string, unknown>>(): Promise<D1Result<T>> {
    return this._executeSync<T>();
  }

  async raw<T = unknown[]>(options: { columnNames: true }): Promise<[string[], ...T[]]>;
  async raw<T = unknown[]>(options?: { columnNames?: false }): Promise<T[]>;
  async raw<T = unknown[]>(options?: { columnNames?: boolean }): Promise<T[] | [string[], ...T[]]> {
    const stmt = this.#prepare();
    const cols = stmt.columns();
    if (cols.length === 0) {
      stmt.run(...this.#params);
      return options?.columnNames ? ([[]] as unknown as [string[], ...T[]]) : [];
    }
    stmt.setReturnArrays(true);
    const rows = stmt.all(...this.#params) as T[];
    if (options?.columnNames) {
      const names = cols.map((c) => c.name);
      return [names, ...rows];
    }
    return rows;
  }
}

export class NodeD1Database implements D1Database {
  readonly #db: DatabaseSync;
  #inTransaction = false;

  constructor(db: DatabaseSync) {
    this.#db = db;
  }

  get sqlite(): DatabaseSync {
    return this.#db;
  }

  prepare(query: string): D1PreparedStatement {
    return new NodeD1PreparedStatement(this.#db, query);
  }

  async batch<T = unknown>(statements: D1PreparedStatement[]): Promise<D1Result<T>[]> {
    if (statements.length === 0) return [];

    const nested = this.#inTransaction;
    const savepoint = nested ? `sp_${Math.random().toString(36).slice(2, 10)}` : "";

    if (nested) {
      this.#db.exec(`SAVEPOINT ${savepoint};`);
    } else {
      this.#db.exec("BEGIN IMMEDIATE;");
      this.#inTransaction = true;
    }

    try {
      const out: D1Result<T>[] = [];
      for (const stmt of statements) {
        if (!(stmt instanceof NodeD1PreparedStatement)) {
          throw new TypeError("D1_ERROR: Statement did not originate from this NodeD1Database.");
        }
        out.push(stmt._executeSync<T>());
      }
      if (nested) {
        this.#db.exec(`RELEASE SAVEPOINT ${savepoint};`);
      } else {
        this.#db.exec("COMMIT;");
        this.#inTransaction = false;
      }
      return out;
    } catch (err) {
      try {
        if (nested) {
          this.#db.exec(`ROLLBACK TO SAVEPOINT ${savepoint};`);
          this.#db.exec(`RELEASE SAVEPOINT ${savepoint};`);
        } else {
          this.#db.exec("ROLLBACK;");
        }
      } finally {
        if (!nested) this.#inTransaction = false;
      }
      throw err;
    }
  }

  async exec(query: string): Promise<D1ExecResult> {
    const start = performance.now();
    this.#db.exec(query);
    const count = query
      .split(";")
      .map((s) => s.trim())
      .filter((s) => s.length > 0 && !s.startsWith("--")).length;
    return {
      count: Math.max(count, 1),
      duration: performance.now() - start,
    };
  }

  withSession(_constraintOrBookmark?: string): D1DatabaseSession {
    const self = this;
    return {
      prepare: (q: string) => self.prepare(q),
      batch: <T = unknown>(stmts: D1PreparedStatement[]) => self.batch<T>(stmts),
      getBookmark: () => null,
    };
  }

  async dump(): Promise<ArrayBuffer> {
    throw new Error("D1 dump() is not supported in NodeD1Database; copy the SQLite file directly.");
  }

  close(): void {
    this.#db.close();
  }
}

export interface MigrationResult {
  applied: string[];
  skipped: string[];
}

/**
 * Directories shared by unrelated local users. Tightening one of these to 0700 would break
 * the machine (for example a database placed directly in `/tmp`), so they are left alone.
 */
function isSharedSystemDirectory(dir: string): boolean {
  const resolved = path.resolve(dir);
  const shared = new Set(["/", "/tmp", "/var/tmp", "/dev/shm", path.resolve(os.tmpdir())]);
  return shared.has(resolved);
}

/**
 * Open a SQLite database file (or `:memory:`) with D1-compatible pragmas.
 * Creates parent directories automatically for file-backed paths, with mode 0700, and
 * tightens an existing parent directory that other local users could enumerate.
 */
export function openSqliteDatabase(dbPath: string): NodeD1Database {
  const isFile = dbPath !== ":memory:";
  const resolvedPath = isFile ? path.resolve(dbPath) : dbPath;
  if (isFile) {
    const dir = path.dirname(resolvedPath);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    if (!isSharedSystemDirectory(dir)) {
      try {
        chmodSync(dir, 0o700);
      } catch {
        // Non-POSIX filesystems, or a directory owned by someone else, may not support chmod.
      }
    }
  }
  const sqlite = new DatabaseSync(dbPath);
  if (isFile) {
    sqlite.exec("PRAGMA journal_mode = WAL;");
    sqlite.exec("PRAGMA synchronous = NORMAL;");
    for (const candidate of [resolvedPath, `${resolvedPath}-wal`, `${resolvedPath}-shm`]) {
      if (existsSync(candidate)) {
        try {
          chmodSync(candidate, 0o600);
        } catch {
          // Non-POSIX filesystems may not support chmod.
        }
      }
    }
  }
  sqlite.exec("PRAGMA busy_timeout = 5000;");
  sqlite.exec("PRAGMA foreign_keys = ON;");
  return new NodeD1Database(sqlite);
}

/**
 * Apply pending SQL migrations from `migrationsDir` in lexicographical order,
 * tracking applied filenames in `d1_migrations` (matching wrangler D1).
 */
export function applyMigrations(db: NodeD1Database, migrationsDir: string): MigrationResult {
  const sqlite = db.sqlite;
  sqlite.exec(`
    CREATE TABLE IF NOT EXISTS d1_migrations (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT UNIQUE NOT NULL,
      applied_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
  `);

  const appliedRows = sqlite
    .prepare("SELECT name FROM d1_migrations")
    .all() as Array<{ name: string }>;
  const alreadyApplied = new Set(appliedRows.map((r) => r.name));

  const files = readdirSync(migrationsDir)
    .filter((f) => f.endsWith(".sql"))
    .sort((a, b) => a.localeCompare(b));

  const applied: string[] = [];
  const skipped: string[] = [];

  const pending = files.filter((f) => {
    if (alreadyApplied.has(f)) {
      skipped.push(f);
      return false;
    }
    return true;
  });

  if (pending.length === 0) {
    return { applied, skipped };
  }

  // Match D1 migration behavior: disable FK checks during schema rebuilds (0002/0003),
  // then re-enable immediately after.
  sqlite.exec("PRAGMA foreign_keys = OFF;");
  try {
    const insertMigration = sqlite.prepare("INSERT INTO d1_migrations (name) VALUES (?)");
    for (const file of pending) {
      const sql = readFileSync(path.join(migrationsDir, file), "utf8");
      sqlite.exec("BEGIN IMMEDIATE;");
      try {
        sqlite.exec(sql);
        insertMigration.run(file);
        sqlite.exec("COMMIT;");
        applied.push(file);
      } catch (err) {
        sqlite.exec("ROLLBACK;");
        throw new Error(
          `Migration ${file} failed: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
  } finally {
    sqlite.exec("PRAGMA foreign_keys = ON;");
  }

  return { applied, skipped };
}
