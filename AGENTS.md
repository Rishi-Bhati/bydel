# Herald: notes for agents

Start with `docs/HANDOFF.md` (the state file), then `docs/PLAN.md` (the design and task list). Keep
`docs/HANDOFF.md` current whenever a task starts, finishes or a decision is made.

## Rules

- No Co-Authored-By lines and no AI attribution in commits or pull requests.
- This repo is public. Never commit operator data: account ids, database ids, real domains or hosts, email
  addresses other than `example.com` ones, local paths, or the names of anyone's own projects. Run
  `npm run check` before every commit; it must pass.
- Only `src/data/` may use `env.DB` (rule 5.2 in the plan). Exceptions in `scripts/rules-allowlist.json` are
  temporary and each names the task that removes it; remove entries as tasks land, never add one without a task.
- Every new public or admin endpoint gets a clash test (two projects, same email, same ids) once the clash
  suite exists (task H13).
- `wrangler.jsonc`, `.dev.vars`, `.env` and `.herald-data/` are per deployment and gitignored. Change
  `wrangler.example.jsonc` only for things every deployment needs.
- UI changes to the admin need screenshots approved by a maintainer before they merge.
