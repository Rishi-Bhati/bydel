import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type { BydelStorage } from "./types.js";

/**
 * File-backed storage adapter for Electron and Node.js apps. Only the user running the app can read the
 * file (on Windows, whoever may read the folder), because the state holds the `signup_token`.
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
      try {
        // `mode` below only counts for a new file; this one may come from an older version.
        chmodSync(filePath, 0o600);
      } catch {
        // No file yet, or a file system without permissions: the state must still be saved.
      }
      writeFileSync(filePath, value, { encoding: "utf8", mode: 0o600 });
    },
  };
}
