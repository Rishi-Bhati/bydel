import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type { BydelStorage } from "./types.js";

/** File-backed storage adapter for Electron and Node.js apps. */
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
      writeFileSync(filePath, value, "utf8");
    },
  };
}
