import { describe, expect, it } from "vitest";
import { renderMarkdown, renderText } from "../src/markdown";

describe("renderMarkdown", () => {
  it("renders headings with a single valid style attribute (BUG-8)", () => {
    const html = renderMarkdown("# Top\n\n## Heading\n\n### Sub");
    expect(html).not.toContain('style="style=');
    expect(html).toContain(
      '<h2 style="margin:32px 0 12px;font-size:24px;line-height:1.3;color:#141518;font-weight:600">Top</h2>',
    );
    expect(html).toContain(
      '<h3 style="margin:32px 0 12px;font-size:20px;line-height:1.3;color:#141518;font-weight:600">Heading</h3>',
    );
    expect(html).toContain(
      '<h4 style="margin:32px 0 12px;font-size:17px;line-height:1.3;color:#141518;font-weight:600">Sub</h4>',
    );
  });

  it("renders paragraphs, lists, quotes, rules, code and links with valid style attributes", () => {
    const html = renderMarkdown(
      "Hello `code` and [link](https://example.com)\n\n> Quoted\n\n- One\n- Two\n\n---",
    );
    expect(html).not.toContain('style="style=');
    expect(html).toMatch(/<p style="[^"]+">/);
    expect(html).toMatch(/<code style="[^"]+">code<\/code>/);
    expect(html).toMatch(/<a href="https:\/\/example\.com" style="[^"]+">link<\/a>/);
    expect(html).toMatch(/<blockquote style="[^"]+">Quoted<\/blockquote>/);
    expect(html).toMatch(/<ul style="[^"]+"><li style="[^"]+">One<\/li>/);
    expect(html).toMatch(/<hr style="[^"]+" \/>/);
  });

  it("preserves underscores in URLs when rendering plain text (BUG-7)", () => {
    const url = "https://example.com/p/alpha/subscribe/confirm?t=v1.alpha.11111111-1111-4111-8111-111111111111.abc_def_ghi.sig_123_456";
    const text = renderText(`Click _here_ to [Confirm](${url}) or open ${url}`);
    expect(text).toContain(url);
    expect(text).toContain("Click here to Confirm");
  });
});
