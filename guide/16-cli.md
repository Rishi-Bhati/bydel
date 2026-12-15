# Command-line tool

The `bydel` CLI (`@bydel/cli`) lets you manage projects, subscribers, campaigns, sequences, senders, categories, connections, email health and configuration from your terminal or CI scripts. It talks to the Admin API using scoped API tokens.

## Install

Requires Node.js 20 or newer.

```bash
npm install -g @bydel/cli
```

Or run it directly from a local checkout of the Bydel repository:

```bash
npm --prefix clients/cli run build
node clients/cli/dist/src/bin.js --help
```

## Login

Sign in once with `bydel login`. Bydel saves your token in `$XDG_CONFIG_HOME/bydel/credentials.json` (default `~/.config/bydel/credentials.json`) with `0600` file permissions inside a `0700` directory.

### Browser PKCE flow (desktop default)

Starts a temporary local callback on `127.0.0.1`, opens `/admin/cli-auth` in your browser, and exchanges a one-time PKCE code for a scoped token:

```bash
bydel login https://mail.example.com --label "laptop" --scope draft
bydel login https://mail.example.com --label "news-bot" --scope draft --project news
```

### Device-code flow (SSH and headless machines)

Pass `--no-browser` (selected automatically when `SSH_CONNECTION` or `SSH_TTY` is set; force the browser flow with `--browser`):

```bash
bydel login https://mail.example.com --no-browser --label "ci-runner" --scope read
```

Open the printed verification URL in any browser, sign in as admin, check the code, label, scope and project, and approve. The CLI polls until approved and stores the token. (When `--project` is passed, `device/start` checks slug format without revealing whether a project exists before admin sign-in; pending CLI auth and device codes are revoked automatically if the admin password changes or you log out everywhere.)

### Non-interactive authentication (CI)

In CI or scripts, skip `bydel login` and set environment variables instead:

```bash
export BYDEL_URL="https://mail.example.com"
export BYDEL_TOKEN="bydel_at_replace_with_your_token"
```

### Sign out

Revokes the active token on the server (when reachable) and removes the local credential:

```bash
bydel logout
```

## Global flags

Every command accepts:

| Flag | Meaning |
| --- | --- |
| `--json` | Print machine-readable JSON output. |
| `-p <project>`, `--project <project>` | Target project slug (default `default`). |
| `--url <url>` | Override the instance URL. |
| `--token <token>` | Override the token (prefer `BYDEL_TOKEN` or `bydel login`). |
| `--insecure` | Allow plain `http://` on non-loopback hosts (for private test setups only). |

## Token scopes

Pick the lowest scope your task needs:

- **`read`**: inspect projects, connections, senders, categories, subscribers, campaigns, sequences, email dashboard and export config.
- **`draft`**: everything in `read`, plus create senders/categories, draft/preview/test campaigns, create/test-run sequences, and dry-run `config import`.
- **`admin`**: everything, including managing tokens, creating/archiving projects, changing default or deleting connections, adding/removing subscribers, queueing/cancelling campaigns, activating/pausing/resuming sequences, and `config import --apply`.

See [Security](15-security.md#admin-api-tokens) for the full scope rules.

## Commands

### Auth and tokens

```bash
bydel whoami
bydel tokens list
bydel tokens create --label "release-ci" --scope draft --project news
bydel tokens revoke <token-id>
```

### Projects

```bash
bydel projects list
bydel projects get news
bydel projects create news --name "Example Letters" --preset newsletter
bydel projects archive news
```

### Connections

```bash
bydel connections list
bydel connections get outbox-1
bydel connections test outbox-1
bydel connections default outbox-1
bydel connections delete outbox-1
```

### Senders

```bash
bydel senders list -p news
bydel senders create main --from-address news@example.com --from-name "Example Letters" --label "Main" -p news
bydel senders check main -p news
bydel senders delete main -p news
```

### Categories

```bash
bydel categories list -p news
bydel categories create receipts --type transactional --label "Receipts" -p news
bydel categories delete receipts -p news
```

### Subscribers

`subscribers list` works with a `read` token. `subscribers add` and `subscribers remove` require an `admin` token. Adding a subscriber requires `--consented` to confirm the person agreed to receive mail from the project.

```bash
bydel subscribers list -p news --status subscribed --search reader --limit 25
bydel subscribers list -p news --json
bydel subscribers add reader@example.com --consented --name "Sam Reader" -p news
bydel subscribers remove <subscriber-id> -p news
```

### Campaigns

```bash
bydel campaigns list -p news
bydel campaigns get <campaign-id> -p news
bydel campaigns draft --subject "Release 1.0" --body "Hello world" -p news --idempotency-key rel-1-0
bydel campaigns draft --subject "Release 1.0" --from-file release.md --source-url https://example.com/rel-1-0 -p news
bydel campaigns preview <campaign-id> -p news
bydel campaigns test <campaign-id> --to editor@example.com -p news
bydel campaigns queue <campaign-id> -p news
bydel campaigns queue <campaign-id> --allow-empty -p news
bydel campaigns cancel <campaign-id> -p news
```

Drafting from a Markdown file with `--idempotency-key` works well in release pipelines: a CI job with a `draft` token creates the draft safely without being able to send it until a human reviews and queues it.

### Sequences

```bash
bydel sequences list -p news
bydel sequences get <sequence-id> -p news
bydel sequences create --name "Welcome" --trigger confirmed --subject "Welcome!" --body "Thanks for joining." -p news
bydel sequences activate <sequence-id> -p news
bydel sequences pause <sequence-id> -p news
bydel sequences resume <sequence-id> -p news
bydel sequences test-run <sequence-id> --to editor@example.com -p news
```

### Email dashboard

```bash
bydel email overview -p news --period 7d
bydel email problems -p news
bydel email logs -p news --state bounced --limit 20
```

### Config export and import

`config import` runs a dry run by default and prints what would change. Pass `--apply` (requires `admin` scope) to commit the changes. Secrets and subscribers are never included in config exports.

```bash
bydel config export -p news --out news-config.json
bydel config import news-config.json
bydel config import news-config.json --apply
```
