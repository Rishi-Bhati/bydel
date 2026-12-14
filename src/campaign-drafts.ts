/**
 * Product-updates hook helpers (design/22-cli-and-agents.md 22.5).
 *
 * Campaigns store Markdown, so an approved HTML post is converted before it reaches the campaign.
 * The converter is deliberately small and strips anything it does not understand; the normal Markdown
 * renderer then escapes the result, so raw post HTML can never reach the email.
 */

const ENTITIES: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " ",
};

function decodeEntities(input: string): string {
  return input.replace(/&(#x?[0-9a-f]+|[a-z]+);/gi, (match, name: string) => {
    const key = name.toLowerCase();
    if (key.startsWith("#x")) {
      const code = Number.parseInt(key.slice(2), 16);
      return Number.isFinite(code) && code >= 0 && code <= 0x10ffff ? String.fromCodePoint(code) : match;
    }
    if (key.startsWith("#")) {
      const code = Number.parseInt(key.slice(1), 10);
      return Number.isFinite(code) && code >= 0 && code <= 0x10ffff ? String.fromCodePoint(code) : match;
    }
    return Object.hasOwn(ENTITIES, key) ? ENTITIES[key]! : match;
  });
}

function stripTags(input: string): string {
  return decodeEntities(input.replace(/<[^>]*>/g, "")).replace(/\s+/g, " ").trim();
}

/**
 * Convert a conservative subset of HTML (headings, paragraphs, lists, links, emphasis, code, quotes,
 * rules and line breaks) to the Markdown accepted by `src/markdown.ts`.
 */
export function htmlToMarkdown(html: string): string {
  let text = html.replace(/\r\n?/g, "\n");

  text = text.replace(/<!--[\s\S]*?-->/g, "");
  text = text.replace(/<(script|style|head|title)\b[^>]*>[\s\S]*?<\/\1>/gi, "");

  // Keep link labels and targets before the generic tag strip.
  text = text.replace(
    /<a\b[^>]*\bhref\s*=\s*["']([^"']*)["'][^>]*>([\s\S]*?)<\/a>/gi,
    (_match, href: string, label: string) => `[${stripTags(label)}](${href.trim()})`,
  );

  text = text.replace(/<br\s*\/?>/gi, "\n");
  text = text.replace(/<hr\s*\/?>/gi, "\n\n---\n\n");

  text = text.replace(/<h([1-6])\b[^>]*>/gi, (_match, level: string) => `${"#".repeat(Number(level))} `);
  text = text.replace(/<\/h[1-6]>/gi, "\n\n");

  text = text.replace(/<(strong|b)\b[^>]*>/gi, "**").replace(/<\/(strong|b)>/gi, "**");
  text = text.replace(/<(em|i)\b[^>]*>/gi, "*").replace(/<\/(em|i)>/gi, "*");
  text = text.replace(/<code\b[^>]*>/gi, "`").replace(/<\/code>/gi, "`");

  // Ordered lists keep their numbering; unordered lists use Markdown bullets.
  text = text.replace(/<ol\b[^>]*>([\s\S]*?)<\/ol>/gi, (_match, inner: string) => {
    let n = 0;
    return inner
      .replace(/<li\b[^>]*>/gi, () => `${++n}. `)
      .replace(/<\/li>/gi, "\n");
  });
  text = text.replace(/<li\b[^>]*>/gi, "- ");
  text = text.replace(/<\/li>/gi, "\n");
  text = text.replace(/<\/?(ul|ol)\b[^>]*>/gi, "\n");

  text = text.replace(/<\/(p|div|section|article|blockquote|table|tr)>/gi, "\n\n");
  text = text.replace(/<blockquote\b[^>]*>/gi, "> ");
  text = text.replace(/<[^>]+>/g, "");

  text = decodeEntities(text);
  text = text.replace(/[ \t]+\n/g, "\n");
  text = text.replace(/\n{3,}/g, "\n\n");
  return text.trim();
}
