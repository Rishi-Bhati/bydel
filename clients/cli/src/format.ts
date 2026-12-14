export function formatTable(headers: string[], rows: string[][]): string {
  const widths = headers.map((h, i) =>
    Math.max(h.length, ...rows.map((r) => (r[i] ?? "").length)),
  );
  const line = (cells: string[]) =>
    cells.map((c, i) => c.padEnd(widths[i] ?? 0)).join("  ").trimEnd();
  const sep = widths.map((w) => "-".repeat(w)).join("  ");
  return [line(headers), sep, ...rows.map(line)].join("\n");
}

function formatNested(value: unknown, indent: string): string[] {
  if (value === null || value === undefined) return [`${indent}-`];
  if (Array.isArray(value)) {
    if (value.length === 0) return [`${indent}-`];
    if (value.every((item) => item === null || typeof item !== "object")) {
      return [`${indent}${value.map((x) => (x === null ? "-" : String(x))).join(", ")}`];
    }
    return value.flatMap((item, i) =>
      typeof item === "object" && item !== null
        ? [`${indent}[${i}]`, ...formatNested(item, `${indent}  `)]
        : [`${indent}- ${String(item)}`],
    );
  }
  if (typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>);
    if (entries.length === 0) return [`${indent}-`];
    const lines: string[] = [];
    for (const [k, v] of entries) {
      if (v !== null && typeof v === "object") {
        lines.push(`${indent}${k}:`);
        lines.push(...formatNested(v, `${indent}  `));
      } else {
        lines.push(`${indent}${k}: ${v === null || v === undefined ? "-" : String(v)}`);
      }
    }
    return lines;
  }
  return [`${indent}${String(value)}`];
}

export function formatKeyValues(pairs: [string, unknown][]): string {
  const width = Math.max(...pairs.map(([k]) => k.length));
  const lines: string[] = [];
  for (const [k, v] of pairs) {
    if (v === null || v === undefined) {
      lines.push(`${k.padEnd(width)}  -`);
    } else if (Array.isArray(v)) {
      if (v.length === 0) {
        lines.push(`${k.padEnd(width)}  -`);
      } else if (v.every((item) => item === null || typeof item !== "object")) {
        lines.push(`${k.padEnd(width)}  ${v.map((x) => (x === null ? "-" : String(x))).join(", ")}`);
      } else {
        lines.push(`${k}:`);
        lines.push(...formatNested(v, "  "));
      }
    } else if (typeof v === "object") {
      const entries = Object.entries(v as Record<string, unknown>);
      if (entries.length === 0) {
        lines.push(`${k.padEnd(width)}  -`);
      } else {
        lines.push(`${k}:`);
        lines.push(...formatNested(v, "  "));
      }
    } else {
      lines.push(`${k.padEnd(width)}  ${String(v)}`);
    }
  }
  return lines.join("\n");
}
