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

# Paired Cloudflare stack mode (design 14.6): deploy Unsent too and wire the two together.
WITH_UNSENT=""
UNSENT_WORKER_NAME="unsent"
UNSENT_DB_NAME="unsent"
UNSENT_DOMAIN=""
UNSENT_REF="main"
UNSENT_URL=""
STACK_SOURCE=""
STACK_WIRED=0
BYDEL_URL=""

usage() {
  cat <<'EOF'
Usage: ./install.sh [options]

Options:
  --worker-name <name>     Cloudflare Worker name (default: bydel)
  --db-name <name>         Cloudflare D1 database name (default: bydel)
  --domain <host>          Optional custom domain (e.g. mail.example.com)
  --unsent-service <name>  Optional Unsent Worker name on the same Cloudflare account
  --with-unsent <path-or-git-url>
                           Paired stack mode: deploy Unsent too and wire it to Bydel
                           (service binding, managed API key, signed webhook, default connection)
  --unsent-worker-name <name>  Unsent Worker name in stack mode (default: unsent)
  --unsent-db-name <name>      Unsent D1 database name in stack mode (default: unsent)
  --unsent-domain <host>       Optional custom domain for Unsent in stack mode
  --unsent-ref <git-ref>       Unsent branch, tag, or commit when cloning (default: main)
  --unsent-url <https-url>     Use this Unsent URL instead of reading it from the deploy output
  --ref <git-ref>              Git branch, tag, or commit when cloning
  --local-only                 Set up local config, .dev.vars, and local D1 only (no Cloudflare API calls)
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
    --with-unsent)
      [ "$#" -ge 2 ] || { echo "Missing value for --with-unsent" >&2; exit 2; }
      WITH_UNSENT="$2"; shift 2 ;;
    --unsent-worker-name)
      [ "$#" -ge 2 ] || { echo "Missing value for --unsent-worker-name" >&2; exit 2; }
      UNSENT_WORKER_NAME="$2"; shift 2 ;;
    --unsent-db-name)
      [ "$#" -ge 2 ] || { echo "Missing value for --unsent-db-name" >&2; exit 2; }
      UNSENT_DB_NAME="$2"; shift 2 ;;
    --unsent-domain)
      [ "$#" -ge 2 ] || { echo "Missing value for --unsent-domain" >&2; exit 2; }
      UNSENT_DOMAIN="$2"; shift 2 ;;
    --unsent-ref)
      [ "$#" -ge 2 ] || { echo "Missing value for --unsent-ref" >&2; exit 2; }
      UNSENT_REF="$2"; shift 2 ;;
    --unsent-url)
      [ "$#" -ge 2 ] || { echo "Missing value for --unsent-url" >&2; exit 2; }
      UNSENT_URL="$2"; shift 2 ;;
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
warn() { printf '[bydel] warning: %s\n' "$*" >&2; }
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

validate_https_url() {
  local label="$1" val="$2"
  if ! printf '%s' "$val" | grep -Eq '^https://[A-Za-z0-9]([A-Za-z0-9.-]*[A-Za-z0-9])?(:[0-9]{1,5})?(/[^[:space:]]*)?$'; then
    die "Invalid $label '$val' (expected an https:// URL)."
  fi
}

stack_enabled() { [ -n "$WITH_UNSENT" ]; }

is_git_source() {
  case "$1" in
    http://*|https://*|git://*|ssh://*|git@*|*.git) return 0 ;;
    *) return 1 ;;
  esac
}

extract_workers_dev_url() {
  local file="$1"
  [ -f "$file" ] || return 1
  grep -Eo 'https://[A-Za-z0-9._-]+\.workers\.dev' "$file" | tail -n 1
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

  if [ -z "$UNSENT_SERVICE" ] && [ -z "$WITH_UNSENT" ]; then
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

  # Keep anything the operator or a stack run added (for example the UNSENT_* handoff values),
  # while never carrying a local-only MAIL_MODE/SITE_ORIGIN into a deployed .env.
  local extra=""
  if [ -f "$file" ]; then
    extra="$(grep -Ev '^(SESSION_SECRET|MANAGE_SECRET|SECRETS_KEY|MAIL_MODE|SITE_ORIGIN)=' "$file" || true)"
  fi

  umask 077
  {
    printf 'SESSION_SECRET=%s\n' "$s_session"
    printf 'MANAGE_SECRET=%s\n' "$s_manage"
    printf 'SECRETS_KEY=%s\n' "$s_enc"
    if [ -n "$extra" ]; then
      printf '%s\n' "$extra"
    fi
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
  compatibility_flags: ["global_fetch_strictly_public"],
  workers_dev: domain ? false : true,
  observability: { enabled: true, head_sampling_rate: 1 },
  assets: {
    directory: "./public",
    binding: "ASSETS",
    run_worker_first: ["/admin", "/admin/*", "/setup", "/setup/*", "/docs", "/docs/*"],
  },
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

# Print the first-run setup code (design 14.3, 17.6). It is derived from SESSION_SECRET and the admin
# session generation in D1; it exists only while no admin password is set.
print_setup_code() {
  local mode="$1"
  if [ "$DRY_RUN" -eq 1 ]; then
    log "[dry-run] Would print the first-run setup code: node scripts/setup-code.mjs${mode:+ --$mode}"
    return
  fi
  local env_file=".env"
  [ "$mode" = "local" ] && env_file=".dev.vars"
  if [ "$mode" = "remote" ]; then
    node scripts/setup-code.mjs --remote --env-file "$env_file" | sed 's/^/[bydel]   /' || \
      warn "Could not read the setup code; run: npm run setup-code:remote"
  else
    node scripts/setup-code.mjs --env-file "$env_file" | sed 's/^/[bydel]   /' || \
      warn "Could not read the setup code; run: npm run setup-code"
  fi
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

# ---------------------------------------------------------------------------
# Paired Cloudflare stack (design 14.6): deploy Unsent first, then wire it to Bydel.
# Unsent is a separate repository with its own MIT license. Nothing from it is copied here:
# the mode runs its own installer, reads its .env, and calls its documented admin API.
# ---------------------------------------------------------------------------

resolve_stack_source() {
  if is_git_source "$WITH_UNSENT"; then
    STACK_SOURCE="${BYDEL_DATA_DIR:-.bydel-data}/stack/unsent-src"
    if [ "$DRY_RUN" -eq 1 ]; then
      log "[dry-run] Would clone Unsent from $WITH_UNSENT (ref: $UNSENT_REF) into $STACK_SOURCE, or reuse that checkout"
      return
    fi
    command -v git >/dev/null 2>&1 || die "git is required to clone Unsent."
    mkdir -p "$(dirname "$STACK_SOURCE")"
    if [ -d "$STACK_SOURCE" ] && [ -f "$STACK_SOURCE/install.sh" ]; then
      log "Reusing the Unsent checkout at $STACK_SOURCE."
      if [ -d "$STACK_SOURCE/.git" ]; then
        git -C "$STACK_SOURCE" pull --ff-only >/dev/null 2>&1 || warn "Could not update $STACK_SOURCE; using it as is."
      fi
    else
      log "Cloning Unsent from $WITH_UNSENT into $STACK_SOURCE..."
      git clone --depth 1 --branch "$UNSENT_REF" -- "$WITH_UNSENT" "$STACK_SOURCE" \
        || die "Could not clone Unsent from $WITH_UNSENT (ref: $UNSENT_REF)."
    fi
    [ -f "$STACK_SOURCE/install.sh" ] || die "The Unsent checkout at $STACK_SOURCE has no install.sh."
    return
  fi

  STACK_SOURCE="$WITH_UNSENT"
  if [ "$DRY_RUN" -eq 1 ]; then
    log "[dry-run] Would use the Unsent checkout at $STACK_SOURCE"
    return
  fi
  [ -d "$STACK_SOURCE" ] || die "Unsent checkout not found at $STACK_SOURCE."
  STACK_SOURCE="$(cd "$STACK_SOURCE" && pwd)"
  [ -f "$STACK_SOURCE/install.sh" ] || die "No install.sh in the Unsent checkout at $STACK_SOURCE."
}

deploy_unsent() {
  local log_dir="${BYDEL_DATA_DIR:-.bydel-data}/stack"
  local log_file="$log_dir/unsent-install.log"

  if [ "$DRY_RUN" -eq 1 ]; then
    log "[dry-run] Stack mode: would deploy Unsent before Bydel."
    log "[dry-run]   (cd $STACK_SOURCE && ./install.sh --yes --worker-name $UNSENT_WORKER_NAME --db-name $UNSENT_DB_NAME${UNSENT_DOMAIN:+ --domain $UNSENT_DOMAIN})"
    log "[dry-run] Would read Unsent's admin credentials from $STACK_SOURCE/.env and its URL from the deploy output"
    if [ -z "$UNSENT_URL" ] && [ -n "$UNSENT_DOMAIN" ]; then
      UNSENT_URL="https://$UNSENT_DOMAIN"
    fi
    return
  fi

  mkdir -p "$log_dir"
  log "Stack mode: deploying Unsent ($UNSENT_WORKER_NAME, D1 $UNSENT_DB_NAME)..."
  if [ -n "$UNSENT_DOMAIN" ]; then
    if ! ( cd "$STACK_SOURCE" && ./install.sh --yes --worker-name "$UNSENT_WORKER_NAME" --db-name "$UNSENT_DB_NAME" --domain "$UNSENT_DOMAIN" ) 2>&1 | tee "$log_file"; then
      die "Unsent's installer failed (log: $log_file)."
    fi
  else
    if ! ( cd "$STACK_SOURCE" && ./install.sh --yes --worker-name "$UNSENT_WORKER_NAME" --db-name "$UNSENT_DB_NAME" ) 2>&1 | tee "$log_file"; then
      die "Unsent's installer failed (log: $log_file)."
    fi
  fi

  if [ -n "$UNSENT_DOMAIN" ]; then
    UNSENT_URL="https://$UNSENT_DOMAIN"
  fi
  if [ -z "$UNSENT_URL" ]; then
    UNSENT_URL="$(extract_workers_dev_url "$log_file" || true)"
  fi
  [ -n "$UNSENT_URL" ] || die "Deployed Unsent but could not read its URL. Re-run with --unsent-url https://<your-unsent-url>."
  validate_https_url "Unsent URL" "$UNSENT_URL"
  log "Unsent is at $UNSENT_URL"
}

bydel_public_url() {
  if [ -n "$CUSTOM_DOMAIN" ]; then
    printf 'https://%s' "$CUSTOM_DOMAIN"
  else
    printf '%s' "$BYDEL_URL"
  fi
}

print_stack_wiring_plan() {
  local bydel_url="$1"
  log "[dry-run] Would wire the pair on the same Cloudflare account:"
  log "[dry-run]   - Bydel service binding: UNSENT -> $UNSENT_WORKER_NAME"
  log "[dry-run]   - Unsent API key: a managed key labeled 'bydel-$WORKER_NAME' (an older one with that label is revoked first)"
  log "[dry-run]   - Unsent webhook: $bydel_url/api/webhooks/unsent-primary for email.sent, failed, bounced, complained and delivered"
  log "[dry-run]   - Bydel connection 'unsent-primary': adapter unsent, binding_name UNSENT, base_url $UNSENT_URL, default connection"
  log "[dry-run]   - Encrypt the key, secret and webhook secret with SECRETS_KEY and save UNSENT_* values in .env (mode 600)"
  log "[dry-run] Licenses stay separate: Unsent is MIT, Bydel is AGPL-3.0-only; no Unsent code is copied into this repository."
}

wire_stack() {
  local connection_id="unsent-primary"
  local bydel_url
  bydel_url="$(bydel_public_url)"

  if [ "$DRY_RUN" -eq 1 ]; then
    if [ -z "$UNSENT_URL" ]; then
      UNSENT_URL="https://<unsent-url>"
    fi
    if [ -z "$bydel_url" ]; then
      bydel_url="https://<bydel-url>"
    fi
    print_stack_wiring_plan "$bydel_url"
    return
  fi

  if [ -z "$bydel_url" ]; then
    die "Could not determine Bydel's public URL, so Unsent cannot be wired. Re-run with --domain <host> after deploying, or run without --with-unsent and create the Unsent connection in the admin."
  fi
  [ -n "$UNSENT_URL" ] || die "UNSENT_URL is not known; pass --unsent-url https://<your-unsent-url>."
  validate_https_url "Bydel URL" "$bydel_url"
  validate_https_url "Unsent URL" "$UNSENT_URL"

  local env_file="$STACK_SOURCE/.env"
  local admin_user="${UNSENT_ADMIN_USERNAME:-}"
  local admin_password="${UNSENT_ADMIN_PASSWORD:-}"
  if [ -z "$admin_user" ]; then
    admin_user="$(read_existing_secret "$env_file" ADMIN_USERNAME)"
  fi
  if [ -z "$admin_user" ]; then
    admin_user="admin"
  fi
  if [ -z "$admin_password" ]; then
    admin_password="$(read_existing_secret "$env_file" ADMIN_PASSWORD)"
  fi
  [ -n "$admin_password" ] || die "No Unsent admin password found in $env_file. Export UNSENT_ADMIN_PASSWORD or run Unsent's installer in $STACK_SOURCE first."

  local sql_file
  sql_file="$(mktemp "${TMPDIR:-/tmp}/bydel-unsent-connection.XXXXXX")"
  trap 'rm -f "$sql_file"' EXIT

  log "Creating a managed Unsent API key and a signed webhook..."
  if ! UNSENT_URL="$UNSENT_URL" \
    BYDEL_URL="$bydel_url" \
    UNSENT_ADMIN_USERNAME="$admin_user" \
    UNSENT_ADMIN_PASSWORD="$admin_password" \
    UNSENT_WORKER="$UNSENT_WORKER_NAME" \
    BYDEL_WORKER="$WORKER_NAME" \
    SECRETS_KEY="$SECRETS_KEY_VAL" \
    UNSENT_CONNECTION_ID="$connection_id" \
    node scripts/stack-unsent.mjs --sql-out "$sql_file" --env-file ".env"; then
    die "Could not wire Unsent and Bydel (see the error above)."
  fi

  log "Saving the Unsent connection in Bydel's D1 database..."
  run_wrangler d1 execute DB --remote --file "$sql_file" >/dev/null \
    || die "Could not run the generated SQL against Bydel's D1 database."
  rm -f "$sql_file"
  trap - EXIT
  STACK_WIRED=1
  log "Bydel connection 'unsent-primary' is ready (default)."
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

  if stack_enabled; then
    [ "$LOCAL_ONLY" -eq 0 ] || die "--local-only sets up a single local instance; --with-unsent deploys a Cloudflare stack. Use one or the other."
    if [ -n "$UNSENT_SERVICE" ] && [ "$UNSENT_SERVICE" != "$UNSENT_WORKER_NAME" ]; then
      die "--with-unsent deploys Unsent itself; use --unsent-worker-name instead of --unsent-service."
    fi
    validate_name "Unsent Worker name" "$UNSENT_WORKER_NAME"
    validate_name "Unsent D1 database name" "$UNSENT_DB_NAME"
    validate_domain "$UNSENT_DOMAIN"
    if [ -z "$UNSENT_REF" ] || printf '%s' "$UNSENT_REF" | grep -Eq '[[:space:]]'; then
      die "Invalid Unsent git ref '$UNSENT_REF'."
    fi
    if [ -n "$UNSENT_URL" ]; then
      validate_https_url "Unsent URL" "$UNSENT_URL"
      UNSENT_URL="${UNSENT_URL%/}"
    fi
    UNSENT_SERVICE="$UNSENT_WORKER_NAME"
  fi

  ensure_repo
  if stack_enabled; then
    resolve_stack_source
  fi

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
    log "Then open http://127.0.0.1:8787/setup and sign in with this one-time setup code:"
    print_setup_code local
    log "Documentation: http://127.0.0.1:8787/docs"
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

  if stack_enabled; then
    deploy_unsent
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
    local log_dir="${BYDEL_DATA_DIR:-.bydel-data}/deploy"
    if stack_enabled; then
      log_dir="${BYDEL_DATA_DIR:-.bydel-data}/stack"
    fi
    local deploy_log="$log_dir/bydel-deploy.log"
    mkdir -p "$log_dir"
    log "Deploying Bydel to Cloudflare Workers..."
    if ! run_wrangler deploy 2>&1 | tee "$deploy_log"; then
      die "Deploy failed (log: $deploy_log)."
    fi
    BYDEL_URL="$(extract_workers_dev_url "$deploy_log" || true)"
  fi

  if [ -n "$CUSTOM_DOMAIN" ]; then
    BYDEL_URL="https://${CUSTOM_DOMAIN}"
  fi

  if stack_enabled; then
    wire_stack
  fi

  local base_url="<your-worker-url>"
  if [ -n "$BYDEL_URL" ]; then
    base_url="$BYDEL_URL"
  elif [ -n "$CUSTOM_DOMAIN" ]; then
    base_url="https://${CUSTOM_DOMAIN}"
  fi
  log ""
  log "Bydel is ready."
  log "  Setup: ${base_url}/setup"
  log "  Admin: ${base_url}/admin"
  log "  Docs:  ${base_url}/docs"
  if [ "$STACK_WIRED" -eq 1 ]; then
    log "  Unsent: ${UNSENT_URL}"
    log "The Unsent connection 'unsent-primary' is already configured and set as default."
  fi
  log "Open ${base_url}/setup now and sign in with this one-time setup code, then choose your admin password:"
  print_setup_code remote
  log "Only someone with this code (derived from SESSION_SECRET in .env) can claim the instance."
}

main
