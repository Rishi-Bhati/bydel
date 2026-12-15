# Bydel: notes for agents

**Start with `docs/HANDOFF.md`.** It gives the reading order, how to run the code, a code map, how to take
and finish a task, and the current state. (`docs/` is maintainer-local and gitignored; outside contributors
should start with `CONTRIBUTING.md`.) Keep the docs current:

- `docs/HANDOFF.md` when a task starts or lands.
- `docs/roadmap.md` when a task is added, changed or done.
- `docs/decisions.md` (append only) when a decision is made.
- The matching `docs/design/` file in the same change as the code, so it describes what is built.
- `CHANGELOG.md` for anything users would notice.

## Rules

- No Co-Authored-By lines and no AI attribution in commits or pull requests.
- This repo is public. Never commit operator data: account ids, database ids, real domains or hosts, email
  addresses other than `example.com` ones, local paths, or the names of anyone's own projects. Run
  `npm run check` before every commit; it must pass.
- Only `src/data/` may use `env.DB` (rule 5.2, `docs/design/05-isolation.md`). Exceptions in `scripts/rules-allowlist.json` are
  temporary and each names the task that removes it; remove entries as tasks land, never add one without a task.
- Every new public or admin endpoint gets a clash test (two projects, same email, same ids) once the clash
  suite exists (task H13).
- `wrangler.jsonc`, `.dev.vars`, `.env` and `.bydel-data/` are per deployment and gitignored. Change
  `wrangler.example.jsonc` only for things every deployment needs.
- UI changes to the admin need screenshots approved by a maintainer before they merge.
