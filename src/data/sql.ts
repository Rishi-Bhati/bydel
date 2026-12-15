// Shared D1 SQL parameter-chunking helpers (R5-H1).
//
// Cloudflare D1 enforces a hard limit of 100 bound SQL variables per prepared statement.
// Every dynamic `IN (...)` list in `src/data/` MUST chunk through `chunkForIn()` so the
// total bound parameters (fixed args + IN list items) never exceeds `D1_SAFE_BOUND_PARAMS`.

export const D1_MAX_BOUND_PARAMS = 100;
export const D1_SAFE_BOUND_PARAMS = 90;

/**
 * Split `values` into chunks such that each statement binds at most `maxParams` total
 * parameters when combined with `fixedParams` non-IN bound arguments.
 */
export function chunkForIn<T>(
  values: readonly T[],
  fixedParams = 0,
  maxParams = D1_SAFE_BOUND_PARAMS,
): T[][] {
  if (values.length === 0) return [];
  const limit = Math.min(maxParams, D1_MAX_BOUND_PARAMS);
  const chunkSize = Math.max(1, limit - Math.max(0, fixedParams));
  const chunks: T[][] = [];
  for (let i = 0; i < values.length; i += chunkSize) {
    chunks.push(values.slice(i, i + chunkSize));
  }
  return chunks;
}

/** Build `count` positional SQL `?` placeholders joined by `sep`. */
export function sqlPlaceholders(count: number, sep = ","): string {
  if (count <= 0) return "";
  return Array.from({ length: count }, () => "?").join(sep);
}
