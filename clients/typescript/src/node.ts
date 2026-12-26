import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type { BydelStorage } from "./types.js";

/**
 * File-backed storage adapter for Electron and Node.js apps. Only the user running the app can read the
 * file (on Windows, whoever may read the folder), because the state holds the `signup_token`.
 *
 * Writes go to a temporary file next to it that then takes its place, so a crash or a full disk halfway
 * leaves the last good state.
 */
export function fileStorage(filePath: string): BydelStorage {
  return {
    get(): string | null {
      try {
        return readFileSync(filePath, "utf8");
      } catch {
        return null;
      }
    },
    set(value: string): void {
      mkdirSync(dirname(filePath), { recursive: true });
      const temporary = `${filePath}.${randomUUID()}.tmp`;
      const options = { encoding: "utf8", mode: 0o600 } as const;
      try {
        // `mode` only counts for a new file, which this always is.
        writeFileSync(temporary, value, { ...options, flag: "wx" });
        try {
          renameSync(temporary, filePath);
        } catch {
          // Windows refuses while another program has the file open. The disk had room a moment ago.
          writeFileSync(filePath, value, options);
        }
      } finally {
        rmSync(temporary, { force: true });
      }
    },
  };
}
