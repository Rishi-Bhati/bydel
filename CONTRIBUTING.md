# Contributing

Thanks for helping. Please open an issue before a larger change, so we can agree on the approach first.

- **Sign your commits** with the Developer Certificate of Origin: `git commit -s`. The `Signed-off-by` line
  says you wrote the change, or have the right to submit it, under this project's license (AGPL-3.0-only for
  Bydel; MIT for anything under `clients/`). See https://developercertificate.org/.
- Run `npm run check` before you push. It must pass.
- Never commit deployment data: account or database ids, real domains, addresses, or local paths.
- Admin UI changes need screenshots in the pull request.

## The user guide (`guide/` and `/docs`)

`guide/` holds the user guide as Markdown. GitHub shows it as it is, and every deployment serves the same
pages at `/docs`, generated into `public/docs/` by `npm run build:docs` (`scripts/build-docs.mjs`). After
changing anything in `guide/`, run `npm run build:docs` and commit `public/docs/` with it; `npm run check`
fails if they differ.

- `guide/README.md` is the landing page (`/docs/`). Other pages are `guide/NN-slug.md` (two digits for the
  order, then a lowercase slug) and are served at `/docs/slug/`, so renumbering keeps their URLs.
- Each page starts with one `# Title` line, then a one-paragraph summary.
- Use `##` to `####` headings without skipping a level, paragraphs, **bold**, *italic*, `inline code`,
  fenced code blocks with a language tag, nested lists, pipe tables, blockquotes, horizontal rules, links
  and images. Images live in `guide/images/` (png, jpg, gif, webp or avif) and need alt text.
- Link to other pages as `NN-slug.md` or `NN-slug.md#anchor` (GitHub's heading anchors), to other files in
  the repository with a relative path such as `../clients/cli/` (these become GitHub links on `/docs`), or
  to `https://` and `mailto:` addresses.
- Not allowed, and the build stops with the file and line: raw HTML (put it in `code` instead), `#####`
  headings, setext headings (text underlined with `---`), indented code blocks, task lists, footnotes,
  strikethrough, HTML entities, GitHub alert blocks, reference-style links, and links to pages, anchors,
  images or files that do not exist.
