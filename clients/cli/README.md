# `@bydel/cli`

Command-line interface for self-hosted Bydel instances.

## Install

Requires Node.js 20 or newer.

```sh
npm install -g @bydel/cli
```

> Not yet published to npm — build from a local checkout of the Bydel repository:

```sh
npm --prefix clients/cli run build
node clients/cli/dist/src/bin.js --help
```

## Sign in (`bydel login`)

Credentials are stored in `$XDG_CONFIG_HOME/bydel/credentials.json` (default `~/.config/bydel/credentials.json`) with file mode `0600` inside a `0700` directory. You can also authenticate non-interactively with environment variables:

```sh
export BYDEL_URL="https://mail.example.com"
export BYDEL_TOKEN="bydel_at_..."
```

### Browser PKCE flow (default on desktop)

Starts a temporary loopback callback server on `127.0.0.1`, opens the instance's `/admin/cli-auth` page in your browser, and exchanges a one-time PKCE code for a scoped token:

```sh
bydel login https://mail.example.com --label "laptop" --scope draft
bydel login https://mail.example.com --label "acme-bot" --scope draft --project acme
```

### Device-code flow (headless / SSH)

Use `--no-browser` (selected automatically when `SSH_CONNECTION` or `SSH_TTY` is set; override with `--browser`):

```sh
bydel login https://mail.example.com --no-browser --label "ci-runner" --scope read
```

Open the printed verification URL in any browser, sign in as admin, confirm the pre-filled code, label, scope, and project, and approve. The CLI polls until approved and saves the token.

### Sign out

Revokes the current token on the server (when reachable) and removes local credentials:

```sh
bydel logout
```

## Token scopes

Every API token has a scope (`read`, `draft`, or `admin`) and an optional project restriction (`--project <id>`):

| Scope | Permitted actions |
|---|---|
| `read` | `whoami`, `projects list/get`, `connections list/get`, `senders list`, `categories list`, `subscribers list`, `campaigns list/get`, `sequences list/get`, `email overview/problems/logs`, `config export` |
| `draft` | Everything in `read`, plus `senders create/check`, `categories create`, `campaigns draft/preview/test`, `sequences create/test-run`, `config import` (dry-run only) |
| `admin` | Full Admin API access, including `tokens`, `projects create/archive`, `connections default/delete`, `subscribers add/remove`, `campaigns queue/cancel`, `sequences activate/pause/resume`, and `config import --apply` |

## Commands

Every command supports `--json` for machine-readable output, `-p <project>` (or `--project <project>`, default `default`) for project-scoped commands, `--url <url>`, `--token <token>` (prefer `BYDEL_TOKEN` or `bydel login`), and `--insecure` (allow plaintext `http://` on non-loopback hosts).

### Auth & tokens

```sh
bydel whoami
bydel tokens list
bydel tokens create --label "release-ci" --scope draft --project acme
bydel tokens revoke <token-id>
```

### Projects

```sh
bydel projects list
bydel projects get acme
bydel projects create acme --name "Acme Newsletter" --preset newsletter
bydel projects archive acme
```

### Connections

```sh
bydel connections list
bydel connections get outbox-1
bydel connections test outbox-1
bydel connections default outbox-1
bydel connections delete outbox-1
```

### Senders

```sh
bydel senders list -p acme
bydel senders create news --from-address news@example.com --from-name "Acme" --label "Newsletter" -p acme
bydel senders check news -p acme
bydel senders delete news -p acme
```

### Categories

```sh
bydel categories list -p acme
bydel categories create receipts --type transactional --label "Receipts" -p acme
bydel categories delete receipts -p acme
```

### Subscribers

`subscribers list` works with a `read` token. `subscribers add` and `subscribers remove` require an `admin` token. Adding a subscriber requires `--consented` to confirm the person agreed to receive mail from the project.

```sh
bydel subscribers list -p acme --status subscribed --search alice --limit 25
bydel subscribers list -p acme --json
bydel subscribers add alice@example.com --consented --name "Alice" -p acme
bydel subscribers remove <subscriber-id> -p acme
```

### Campaigns

```sh
bydel campaigns list -p acme
bydel campaigns get <campaign-id> -p acme
bydel campaigns draft --subject "Release 1.0" --body "Hello world" -p acme --idempotency-key rel-1-0
bydel campaigns draft --subject "Release 1.0" --from-file release.md --source-url https://example.com/rel-1-0 -p acme
bydel campaigns preview <campaign-id> -p acme
bydel campaigns test <campaign-id> --to operator@example.com -p acme
bydel campaigns queue <campaign-id> -p acme
bydel campaigns queue <campaign-id> --allow-empty -p acme
bydel campaigns cancel <campaign-id> -p acme
```

### Sequences

```sh
bydel sequences list -p acme
bydel sequences get <sequence-id> -p acme
bydel sequences create --name "Welcome" --trigger confirmed --subject "Welcome!" --body "Thanks for joining." -p acme
bydel sequences activate <sequence-id> -p acme
bydel sequences pause <sequence-id> -p acme
bydel sequences resume <sequence-id> -p acme
bydel sequences test-run <sequence-id> --to operator@example.com -p acme
```

### Email dashboard

```sh
bydel email overview -p acme --period 7d
bydel email problems -p acme
bydel email logs -p acme --state bounced --limit 20
```

### Config export & import

`config import` runs a dry run by default; pass `--apply` (requires `admin` scope) to commit changes.

```sh
bydel config export -p acme --out acme-config.json
bydel config import acme-config.json
bydel config import acme-config.json --apply
```
