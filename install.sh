#!/usr/bin/env bash
# Bydel one-command installer (design/14-self-hosting.md 14.3).
# Safe to re-run: reuses an existing D1 database and keeps existing secrets in .env / .dev.vars.
set -euo pipefail

REPO_URL="${BYDEL_REPO_URL:-https://github.com/Rishi-Bhati/bydel.git}"
WORKER_NAME="bydel"
DB_NAME="bydel"
CUSTOM_DOMAIN=""
UNSENT_SERVICE=""
GIT_REF=""
LOCAL_ONLY=0
SKIP_DEPLOY=0
DRY_RUN=0
ASSUME_YES=0

usage() {
  cat <<'EOF'
Usage: ./install.sh [options]

Options:
  --worker-name <name>     Cloudflare Worker name (default: bydel)
  --db-name <name>         Cloudflare D1 database name (default: bydel)
  --domain <host>          Optional custom domain (e.g. mail.example.com)
  --unsent-service <name>  Optional Unsent Worker name on the same Cloudflare account
  --ref <git-ref>          Git branch, tag, or commit when cloning
  --local-only             Set up local config, .dev.vars, and local D1 only (no Cloudflare API calls)
  --skip-deploy            Provision D1, secrets, and migrations, but do not run wrangler deploy
  --dry-run                Print every step and generated config without modifying files or calling Cloudflare
  --yes, -y                Non-interactive mode; use flags and defaults without prompting
  --help, -h               Show this help message
EOF
}

while [ "$#" -gt 0 ]; do
  case "$1" in
    --worker-name)
      [ "$#" -ge 2 ] || { echo "Missing value for --worker-name" >&2; exit 2; }
      WORKER_NAME="$2"; shift 2 ;;
    --db-name)
      [ "$#" -ge 2 ] || { echo "Missing value for --db-name" >&2; exit 2; }
      DB_NAME="$2"; shift 2 ;;
    --domain)
      [ "$#" -ge 2 ] || { echo "Missing value for --domain" >&2; exit 2; }
      CUSTOM_DOMAIN="$2"; shift 2 ;;
    --unsent-service)
      [ "$#" -ge 2 ] || { echo "Missing value for --unsent-service" >&2; exit 2; }
      UNSENT_SERVICE="$2"; shift 2 ;;
    --ref)
      [ "$#" -ge 2 ] || { echo "Missing value for --ref" >&2; exit 2; }
      GIT_REF="$2"; shift 2 ;;
    --local-only)
      LOCAL_ONLY=1; shift ;;
    --skip-deploy)
      SKIP_DEPLOY=1; shift ;;
    --dry-run)
      DRY_RUN=1; shift ;;
    --yes|-y)
      ASSUME_YES=1; shift ;;
    --help|-h)
      usage; exit 0 ;;
    *)
      echo "Unknown option: $1" >&2
      usage >&2
      exit 2 ;;
  esac
done

log() { printf '[bydel] %s\n' "$*"; }
die() { printf '[bydel] error: %s\n' "$*" >&2; exit 1; }

validate_name() {
  local label="$1" val="$2"
  if ! printf '%s' "$val" | grep -Eq '^[a-z0-9][a-z0-9-]{0,62}$'; then
    die "Invalid $label '$val' (use lowercase letters, numbers, and hyphens)."
  fi
}

validate_domain() {
  local val="$1"
  if [ -n "$val" ] && ! printf '%s' "$val" | grep -Eq '^[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}$'; then
    die "Invalid domain '$val' (expected a bare hostname like mail.example.com)."
  fi
}

prompt_if_interactive() {
  if [ "$ASSUME_YES" -eq 1 ] || [ ! -t 0 ]; then
    return
  fi
  local input=""
  read -r -p "Worker name [$WORKER_NAME]: " input || true
  [ -n "$input" ] && WORKER_NAME="$input"

  read -r -p "D1 database name [$DB_NAME]: " input || true
  [ -n "$input" ] && DB_NAME="$input"

  read -r -p "Custom domain (optional, e.g. mail.example.com) [$CUSTOM_DOMAIN]: " input || true
  [ -n "$input" ] && CUSTOM_DOMAIN="$input"

  if [ -z "$UNSENT_SERVICE" ]; then
    read -r -p "Is Unsent on this Cloudflare account? Worker name (leave blank to skip): " input || true
    [ -n "$input" ] && UNSENT_SERVICE="$input"
  fi
}

rand_hex_32() {
  if command -v openssl >/dev/null 2>&1; then
    openssl rand -hex 32
  else
    node -e 'console.log(require("node:crypto").randomBytes(32).toString("hex"))'
  fi
}

check_node() {
  command -v node >/dev/null 2>&1 || die "Node.js 20+ is required."
  command -v npm >/dev/null 2>&1 || die "npm is required."
  local major
  major="$(node -p 'process.versions.node.split(".")[0]')"
  if [ "$major" -lt 20 ]; then
    die "Node.js 20+ is required (found v$(node -v))."
  fi
}

run_wrangler() {
  if [ -x "./node_modules/.bin/wrangler" ]; then
    ./node_modules/.bin/wrangler "$@"
  elif command -v wrangler >/dev/null 2>&1; then
    wrangler "$@"
  else
    npx --yes wrangler "$@"
  fi
}

ensure_repo() {
  if [ -f "wrangler.example.jsonc" ] && [ -f "package.json" ]; then
    return
  fi
  if [ "$DRY_RUN" -eq 1 ]; then
    log "[dry-run] Would clone $REPO_URL (ref: ${GIT_REF:-default}) into ./bydel"
    return
  fi
  command -v git >/dev/null 2>&1 || die "git is required when running outside a Bydel checkout."
  if [ ! -d "bydel/.git" ]; then
    log "Cloning Bydel into ./bydel..."
    git clone "$REPO_URL" bydel
  fi
  cd bydel
  if [ -n "$GIT_REF" ]; then
    log "Checking out ref $GIT_REF..."
    git fetch --tags origin
    git checkout "$GIT_REF"
  fi
}

read_existing_secret() {
  local file="$1" key="$2"
  if [ -f "$file" ]; then
    grep -E "^${key}=" "$file" | head -n 1 | cut -d= -f2- || true
  fi
}

write_secrets_file() {
  local file="$1"
  local s_session s_manage s_enc
  s_session="$(read_existing_secret "$file" SESSION_SECRET)"
  s_manage="$(read_existing_secret "$file" MANAGE_SECRET)"
  s_enc="$(read_existing_secret "$file" SECRETS_KEY)"

  [ -n "$s_session" ] || s_session="$(rand_hex_32)"
  [ -n "$s_manage" ] || s_manage="$(rand_hex_32)"
  [ -n "$s_enc" ] || s_enc="$(rand_hex_32)"

  SESSION_SECRET_VAL="$s_session"
  MANAGE_SECRET_VAL="$s_manage"
  SECRETS_KEY_VAL="$s_enc"

  if [ "$DRY_RUN" -eq 1 ]; then
    log "[dry-run] Would write CSPRNG secrets (SESSION_SECRET, MANAGE_SECRET, SECRETS_KEY) to $file (chmod 600)"
    return
  fi

  umask 077
  {
    printf 'SESSION_SECRET=%s\n' "$s_session"
    printf 'MANAGE_SECRET=%s\n' "$s_manage"
    printf 'SECRETS_KEY=%s\n' "$s_enc"
    if [ "$LOCAL_ONLY" -eq 1 ]; then
      printf 'MAIL_MODE=outbox\n'
      printf 'SITE_ORIGIN=http://127.0.0.1:8787\n'
    fi
  } > "$file"
  chmod 600 "$file"
  log "Saved secrets to $file (mode 600)."
}

write_wrangler_config() {
  local db_id="$1"
  local site_origin="http://127.0.0.1:8787"
  local env_name="development"
  if [ "$LOCAL_ONLY" -eq 0 ]; then
    env_name="production"
    if [ -n "$CUSTOM_DOMAIN" ]; then
      site_origin="https://${CUSTOM_DOMAIN}"
    else
      site_origin="https://example.com"
    fi
  fi

  if [ "$DRY_RUN" -eq 1 ]; then
    log "[dry-run] Would write wrangler.jsonc:"
    log "  name=$WORKER_NAME db_name=$DB_NAME db_id=$db_id domain=${CUSTOM_DOMAIN:-none} unsent=${UNSENT_SERVICE:-none} site_origin=$site_origin"
    return
  fi

  node - "$WORKER_NAME" "$DB_NAME" "$db_id" "$CUSTOM_DOMAIN" "$UNSENT_SERVICE" "$site_origin" "$env_name" <<'NODE'
const fs = require("node:fs");
const [workerName, dbName, dbId, domain, unsentService, siteOrigin, envName] = process.argv.slice(2);
const cfg = {
  $schema: "node_modules/wrangler/config-schema.json",
  name: workerName,
  main: "src/index.ts",
  compatibility_date: "2026-12-01",
  workers_dev: domain ? false : true,
  observability: { enabled: true, head_sampling_rate: 1 },
  assets: { directory: "./public", binding: "ASSETS" },
  d1_databases: [
    {
      binding: "DB",
      database_name: dbName,
      database_id: dbId,
      migrations_dir: "migrations",
    },
  ],
  triggers: { crons: ["*/5 * * * *"] },
  vars: {
    MAIL_MODE: "outbox",
    MAIL_FROM: "Bydel <news@example.com>",
    MAIL_REPLY_TO: "hello@example.com",
    MAIL_FOOTER_ADDRESS: "Example Ltd, City, Country",
    DAILY_SEND_LIMIT: "90",
    PUBLIC_SIGNUP: "on",
    SITE_ORIGIN: siteOrigin,
    ENVIRONMENT: envName,
  },
};
if (domain) {
  cfg.routes = [{ pattern: domain, custom_domain: true }];
}
if (unsentService) {
  cfg.services = [{ binding: "UNSENT", service: unsentService }];
}
fs.writeFileSync("wrangler.jsonc", JSON.stringify(cfg, null, 2) + "\n", "utf8");
NODE
  log "Generated wrangler.jsonc."
}

ensure_d1_database() {
  if [ "$DRY_RUN" -eq 1 ]; then
    log "[dry-run] Would check existing D1 databases for '$DB_NAME' or run: wrangler d1 create $DB_NAME"
    RESOLVED_DB_ID="00000000-0000-0000-0000-000000000000"
    return
  fi
  if [ "$LOCAL_ONLY" -eq 1 ]; then
    RESOLVED_DB_ID="00000000-0000-0000-0000-000000000000"
    return
  fi

  local list_json existing_id
  list_json="$(run_wrangler d1 list --json 2>/dev/null || echo '[]')"
  existing_id="$(printf '%s' "$list_json" | node -e '
    const fs = require("node:fs");
    const name = process.argv[1];
    try {
      const rows = JSON.parse(fs.readFileSync(0, "utf8"));
      const hit = Array.isArray(rows) ? rows.find((r) => r && r.name === name) : null;
      if (hit && hit.uuid) console.log(hit.uuid);
    } catch {}
  ' "$DB_NAME")"

  if [ -n "$existing_id" ]; then
    log "Reusing existing D1 database '$DB_NAME'."
    RESOLVED_DB_ID="$existing_id"
    return
  fi

  log "Creating D1 database '$DB_NAME'..."
  local create_out
  create_out="$(run_wrangler d1 create "$DB_NAME")"
  RESOLVED_DB_ID="$(printf '%s' "$create_out" | grep -Eo '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}' | head -n 1 || true)"
  [ -n "$RESOLVED_DB_ID" ] || die "Could not parse database_id from wrangler d1 create output."
}

upload_worker_secrets() {
  if [ "$DRY_RUN" -eq 1 ]; then
    log "[dry-run] Would upload Worker secrets SESSION_SECRET, MANAGE_SECRET, SECRETS_KEY via wrangler secret put"
    return
  fi
  log "Uploading Worker secrets..."
  printf '%s' "$SESSION_SECRET_VAL" | run_wrangler secret put SESSION_SECRET >/dev/null
  printf '%s' "$MANAGE_SECRET_VAL" | run_wrangler secret put MANAGE_SECRET >/dev/null
  printf '%s' "$SECRETS_KEY_VAL" | run_wrangler secret put SECRETS_KEY >/dev/null
}

main() {
  check_node
  prompt_if_interactive
  validate_name "worker name" "$WORKER_NAME"
  validate_name "D1 database name" "$DB_NAME"
  validate_domain "$CUSTOM_DOMAIN"
  if [ -n "$UNSENT_SERVICE" ]; then
    validate_name "Unsent Worker name" "$UNSENT_SERVICE"
  fi

  ensure_repo

  if [ ! -d "node_modules" ]; then
    if [ "$DRY_RUN" -eq 1 ]; then
      log "[dry-run] Would run: npm install"
    else
      log "Installing dependencies..."
      npm install
    fi
  fi

  if [ "$LOCAL_ONLY" -eq 1 ]; then
    write_secrets_file ".dev.vars"
    write_wrangler_config "00000000-0000-0000-0000-000000000000"
    if [ "$DRY_RUN" -eq 1 ]; then
      log "[dry-run] Would apply local D1 migrations: npm run migrate:local"
    else
      log "Applying local D1 migrations..."
      npm run migrate:local
    fi
    log "Local setup complete. Start Bydel with: npm run dev"
    log "Open http://127.0.0.1:8787/setup and sign in with the default password 'bydel' to set your own."
    return
  fi

  if [ "$DRY_RUN" -eq 1 ]; then
    log "[dry-run] Would verify Cloudflare authentication: wrangler whoami (or wrangler login)"
  else
    if ! run_wrangler whoami >/dev/null 2>&1; then
      log "Not logged in to Cloudflare; starting wrangler login..."
      run_wrangler login
    fi
  fi

  ensure_d1_database
  write_wrangler_config "$RESOLVED_DB_ID"
  write_secrets_file ".env"

  if [ "$DRY_RUN" -eq 1 ]; then
    log "[dry-run] Would apply remote D1 migrations: wrangler d1 migrations apply DB --remote"
  else
    log "Applying remote D1 migrations..."
    run_wrangler d1 migrations apply DB --remote
  fi

  upload_worker_secrets

  if [ "$SKIP_DEPLOY" -eq 1 ]; then
    log "Skipping deploy (--skip-deploy). Run 'npm run deploy' when ready."
  elif [ "$DRY_RUN" -eq 1 ]; then
    log "[dry-run] Would deploy Worker: wrangler deploy"
  else
    log "Deploying Bydel to Cloudflare Workers..."
    run_wrangler deploy
  fi

  local base_url="<your-worker-url>"
  if [ -n "$CUSTOM_DOMAIN" ]; then
    base_url="https://${CUSTOM_DOMAIN}"
  fi
  log ""
  log "Bydel is ready."
  log "  Setup: ${base_url}/setup"
  log "  Admin: ${base_url}/admin"
  log "Sign in now with the default password 'bydel' and set your own, then finish setup at /setup."
}

main
