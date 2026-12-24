/**
 * Unsubscribe headers for topic and important mail (rule 11.4.2; RFC 2369 and RFC 8058).
 *
 * `List-Unsubscribe` lists the person's own link first, then the project's unsubscribe address if it
 * has one. `List-Unsubscribe-Post` lets a mail app unsubscribe by posting to that link, so it goes out
 * only together with one.
 */
const WEB_LINK_RE = /<https?:\/\/[^<>\s]+>/i;

/** Empty when there is neither a link nor an address: such mail offers no way out and must not be sent. */
export function listUnsubscribeHeaders(link: string | null, mailto: string | null): Record<string, string> {
  const targets = [...(link ? [`<${link}>`] : []), ...(mailto ? [`<mailto:${mailto}>`] : [])];
  if (!targets.length) return {};
  return {
    "List-Unsubscribe": targets.join(", "),
    ...(link ? { "List-Unsubscribe-Post": "List-Unsubscribe=One-Click" } : {}),
  };
}

/** `headers` with both unsubscribe headers in place, or null when nothing can be offered. */
export function withListUnsubscribe(
  headers: Record<string, string> | undefined,
  link: string | null,
  mailto: string | null,
): Record<string, string> | null {
  const rest: Record<string, string> = {};
  let supplied = "";
  for (const [name, value] of Object.entries(headers ?? {})) {
    const lower = name.toLowerCase();
    if (lower === "list-unsubscribe") supplied = value;
    else if (lower !== "list-unsubscribe-post") rest[name] = value;
  }
  if (!supplied) {
    const built = listUnsubscribeHeaders(link, mailto);
    return Object.keys(built).length ? { ...rest, ...built } : null;
  }
  return {
    ...rest,
    "List-Unsubscribe": supplied,
    ...(WEB_LINK_RE.test(supplied) ? { "List-Unsubscribe-Post": "List-Unsubscribe=One-Click" } : {}),
  };
}
