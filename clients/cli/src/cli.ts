import { readFileSync, writeFileSync } from "node:fs";
import { BydelAdminClient, type JsonObject } from "./client.js";
import {
  clearCredentials,
  defaultCredentialsPath,
  resolveAuth,
  type AdminScope,
} from "./credentials.js";
import { formatKeyValues, formatTable } from "./format.js";
import { loginWithBrowser, loginWithDeviceCode } from "./login.js";

export interface CliIo {
  stdout?: (s: string) => void;
  stderr?: (s: string) => void;
  env?: NodeJS.ProcessEnv;
  fetch?: typeof fetch;
  openBrowser?: (authUrl: string) => void | Promise<void>;
  sleep?: (ms: number) => Promise<void>;
}

interface ParsedArgs {
  positionals: string[];
  flags: Record<string, string | boolean>;
}

export function parseArgs(argv: string[]): ParsedArgs {
  const positionals: string[] = [];
  const flags: Record<string, string | boolean> = {};
  const booleanFlags = new Set([
    "json",
    "no-browser",
    "browser",
    "apply",
    "dry-run",
    "help",
    "h",
    "version",
    "v",
    "allow-admin",
    "read-only",
    "insecure",
    "allow-empty",
    "consented",
    "consent",
  ]);

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === "--") {
      positionals.push(...argv.slice(i + 1));
      break;
    }
    if (arg.startsWith("--")) {
      const eq = arg.indexOf("=");
      if (eq >= 0) {
        flags[arg.slice(2, eq)] = arg.slice(eq + 1);
      } else {
        const key = arg.slice(2);
        if (booleanFlags.has(key)) {
          flags[key] = true;
        } else {
          const next = argv[i + 1];
          if (next !== undefined && !next.startsWith("--")) {
            flags[key] = next;
            i += 1;
          } else {
            flags[key] = true;
          }
        }
      }
    } else if (arg === "-h") {
      flags.help = true;
    } else if (arg === "-p" && argv[i + 1] !== undefined) {
      flags.project = argv[i + 1]!;
      i += 1;
    } else {
      positionals.push(arg);
    }
  }
  return { positionals, flags };
}

function strFlag(flags: Record<string, string | boolean>, key: string): string | undefined {
  const v = flags[key];
  return typeof v === "string" ? v : undefined;
}

function boolFlag(flags: Record<string, string | boolean>, key: string): boolean {
  return flags[key] === true || flags[key] === "true" || flags[key] === "1";
}

function requireProject(flags: Record<string, string | boolean>): string {
  const p = strFlag(flags, "project") || "default";
  return p;
}

const HELP_TEXT = `bydel — CLI for self-hosted Bydel instances

Usage:
  bydel <command> [subcommand] [options]

Auth:
  bydel login <url> [--no-browser] [--label <name>] [--scope read|draft|admin] [--project <id>]
  bydel logout
  bydel whoami
  bydel tokens [list | create --label <name> [--scope read|draft|admin] [--project <id>] | revoke <id>]

Resources:
  bydel projects [list | get <id> | create <id> --name <name> [--preset newsletter|release|empty] | archive <id>]
  bydel connections [list | get <id> | test <id> | default <id> | delete <id>]
  bydel senders [list | create <id> --label <l> --from-name <n> --from-address <a> | check <id> | delete <id>] [-p <project>]
  bydel categories [list | create <id> --type topic|transactional|important --label <l> | delete <id>] [-p <project>]
  bydel subscribers [list [--status <status>] [--search <q>] [--limit <n>] | add <email> --consented [--name <n>] [--status <status>] [--channel stable|beta] | remove <id>] [-p <project>]
  bydel campaigns [list | get <id> | draft --subject <s> (--from-file <post> | --body <md> | --body-file <path>) [--category <c>] [--source-url <url>] [--idempotency-key <k>] | preview <id> | test <id> --to <email> | queue <id> [--allow-empty] | cancel <id>] [-p <project>]
  bydel sequences [list | get <id> | create --name <n> [--trigger confirmed|channel_changed|topic_on|platform_seen|manual] (--steps-file <file.json> | --subject <s> (--body <md> | --body-file <path>) [--category <c>] [--delay <min>]) | activate <id> | pause <id> | resume <id> | test-run <id> --to <email>] [-p <project>]
  bydel email overview|problems|logs [-p <project>] [--period 24h|7d|30d|90d] [--state <s>] [--limit <n>]
  bydel config export [-p <project>] [--out <file>]
  bydel config import <file> [--apply]

Global options:
  --json           Machine-readable JSON output
  --url <url>      Override BYDEL_URL / saved URL
  --token <token>  Override BYDEL_TOKEN / saved token (discouraged: visible in process lists; prefer BYDEL_TOKEN or bydel login)
  --insecure       Allow plaintext http:// to non-loopback hosts
  -p, --project    Target project id (default: default)
`;

export async function runCli(argv: string[], io: CliIo = {}): Promise<number> {
  const out = io.stdout ?? ((s) => process.stdout.write(`${s}\n`));
  const err = io.stderr ?? ((s) => process.stderr.write(`${s}\n`));
  const env = io.env ?? process.env;
  const { positionals, flags } = parseArgs(argv);
  const asJson = boolFlag(flags, "json");

  const [cmd, sub, arg1] = positionals;

  if (!cmd || boolFlag(flags, "help")) {
    out(HELP_TEXT.trimEnd());
    return 0;
  }

  const print = (data: unknown, human: () => string) => {
    if (asJson) {
      out(JSON.stringify(data, null, 2));
    } else {
      out(human());
    }
  };

  try {
    // --- login ----------------------------------------------------------
    if (cmd === "login") {
      const targetUrl = sub || strFlag(flags, "url") || env.BYDEL_URL;
      if (!targetUrl) {
        throw new Error("Usage: bydel login <url> [--no-browser] [--scope read|draft|admin]");
      }
      const scopeRaw = (strFlag(flags, "scope") ?? "draft") as AdminScope;
      if (scopeRaw !== "read" && scopeRaw !== "draft" && scopeRaw !== "admin") {
        throw new Error("Invalid --scope. Must be read, draft, or admin.");
      }
      const isSsh = Boolean(env.SSH_CONNECTION || env.SSH_TTY);
      const useDevice = boolFlag(flags, "no-browser") || (isSsh && !boolFlag(flags, "browser"));
      const credPath = defaultCredentialsPath(env);
      const loginOpts = {
        url: targetUrl,
        label: strFlag(flags, "label") ?? "bydel CLI",
        scope: scopeRaw,
        project: strFlag(flags, "project"),
        credentialsPath: credPath,
        fetch: io.fetch,
        openBrowser: io.openBrowser,
        write: err,
        sleep: io.sleep,
        insecure: boolFlag(flags, "insecure"),
      };
      const creds = useDevice ? await loginWithDeviceCode(loginOpts) : await loginWithBrowser(loginOpts);
      print(
        { ok: true, url: creds.url, label: creds.label, scope: creds.scope, project_id: creds.project_id },
        () =>
          `Logged in to ${creds.url} (scope: ${creds.scope}${creds.project_id ? `, project: ${creds.project_id}` : ""}).`,
      );
      return 0;
    }

    // --- logout ---------------------------------------------------------
    if (cmd === "logout") {
      const credPath = defaultCredentialsPath(env);
      let serverRevoked = false;
      try {
        const auth = resolveAuth({
          url: strFlag(flags, "url"),
          token: strFlag(flags, "token"),
          env,
          credentialsPath: credPath,
        });
        const client = new BydelAdminClient({
          url: auth.url,
          token: auth.token,
          fetch: io.fetch,
          insecure: boolFlag(flags, "insecure"),
        });
        await client.logout();
        serverRevoked = true;
      } catch {
        // Proceed with local credential removal even if server is unreachable or token already revoked.
      }
      const removedLocal = clearCredentials(credPath);
      print({ ok: true, server_revoked: serverRevoked, local_removed: removedLocal }, () =>
        removedLocal ? "Logged out and removed saved credentials." : "Logged out.",
      );
      return 0;
    }

    // All remaining commands require auth
    const credPath = defaultCredentialsPath(env);
    const auth = resolveAuth({
      url: strFlag(flags, "url"),
      token: strFlag(flags, "token"),
      env,
      credentialsPath: credPath,
    });
    const client = new BydelAdminClient({
      url: auth.url,
      token: auth.token,
      fetch: io.fetch,
      insecure: boolFlag(flags, "insecure"),
    });

    // --- whoami ---------------------------------------------------------
    if (cmd === "whoami") {
      const res = await client.whoami();
      print(res, () => {
        const inst = (res.instance ?? {}) as JsonObject;
        return formatKeyValues([
          ["URL", auth.url],
          ["Source", auth.source],
          ["Auth", res.auth],
          ["Scope", res.scope],
          ["Project", res.project_id ?? "all"],
          ["Label", res.label ?? "-"],
          ["Prefix", res.prefix ?? "-"],
          ["Instance", inst.name ?? "-"],
          ["Schema", inst.schema_version ?? "-"],
        ]);
      });
      return 0;
    }

    // --- tokens ---------------------------------------------------------
    if (cmd === "tokens") {
      const action = sub || "list";
      if (action === "list") {
        const res = await client.listTokens();
        const rows = (res.tokens as JsonObject[]) ?? [];
        print(res, () =>
          rows.length
            ? formatTable(
                ["ID", "PREFIX", "SCOPE", "PROJECT", "LABEL"],
                rows.map((r) => [
                  String(r.id ?? ""),
                  String(r.prefix ?? ""),
                  String(r.scope ?? ""),
                  String(r.project_id ?? "all"),
                  String(r.label ?? ""),
                ]),
              )
            : "No active tokens.",
        );
        return 0;
      }
      if (action === "create") {
        const label = strFlag(flags, "label");
        if (!label) throw new Error("Usage: bydel tokens create --label <name> [--scope read|draft|admin]");
        const expiresInRaw = strFlag(flags, "expires-in");
        const res = await client.createToken({
          label,
          scope: strFlag(flags, "scope") ?? "draft",
          project_id: strFlag(flags, "project") ?? null,
          expires_in: expiresInRaw ? Number.parseInt(expiresInRaw, 10) : null,
        });
        print(res, () => `Created token (save now, shown once):\n${String(res.token ?? "")}`);
        return 0;
      }
      if (action === "revoke") {
        if (!arg1) throw new Error("Usage: bydel tokens revoke <id>");
        const res = await client.revokeToken(arg1);
        print(res, () => `Revoked token ${arg1}.`);
        return 0;
      }
      throw new Error(`Unknown tokens subcommand: ${action}`);
    }

    // --- projects -------------------------------------------------------
    if (cmd === "projects") {
      const action = sub || "list";
      if (action === "list") {
        const res = await client.listProjects();
        const rows = (res.rows as JsonObject[]) ?? [];
        print(res, () =>
          rows.length
            ? formatTable(
                ["ID", "NAME", "STATUS", "SUBSCRIBED"],
                rows.map((r) => {
                  const counts = (r.counts ?? {}) as JsonObject;
                  return [
                    String(r.id ?? ""),
                    String(r.name ?? ""),
                    String(r.status ?? ""),
                    String(counts.subscribed ?? 0),
                  ];
                }),
              )
            : "No projects.",
        );
        return 0;
      }
      if (action === "get") {
        if (!arg1) throw new Error("Usage: bydel projects get <id>");
        const res = await client.getProject(arg1);
        const p = (res.project ?? {}) as JsonObject;
        print(res, () =>
          formatKeyValues([
            ["ID", p.id],
            ["Name", p.name],
            ["Status", p.status],
            ["Confirmation", p.effective_confirmation_summary],
          ]),
        );
        return 0;
      }
      if (action === "create") {
        if (!arg1) throw new Error("Usage: bydel projects create <id> --name <name> [--preset newsletter|release|empty]");
        const name = strFlag(flags, "name") || arg1;
        const res = await client.createProject({
          id: arg1,
          name,
          preset: strFlag(flags, "preset"),
          host: strFlag(flags, "host"),
        });
        print(res, () => `Created project ${arg1}.`);
        return 0;
      }
      if (action === "archive") {
        if (!arg1) throw new Error("Usage: bydel projects archive <id>");
        const res = await client.archiveProject(arg1);
        print(res, () => `Archived project ${arg1}.`);
        return 0;
      }
      throw new Error(`Unknown projects subcommand: ${action}`);
    }

    // --- connections ----------------------------------------------------
    if (cmd === "connections") {
      const action = sub || "list";
      if (action === "list") {
        const res = await client.listConnections();
        const rows = (res.rows as JsonObject[]) ?? [];
        print(res, () =>
          rows.length
            ? formatTable(
                ["ID", "ADAPTER", "LABEL", "DEFAULT", "STATUS"],
                rows.map((r) => [
                  String(r.id ?? ""),
                  String(r.adapter ?? ""),
                  String(r.label ?? ""),
                  r.is_default ? "yes" : "no",
                  String(r.status ?? ""),
                ]),
              )
            : "No connections.",
        );
        return 0;
      }
      if (action === "get") {
        if (!arg1) throw new Error("Usage: bydel connections get <id>");
        const res = await client.getConnection(arg1);
        const c = (res.connection ?? {}) as JsonObject;
        print(res, () =>
          formatKeyValues([
            ["ID", c.id],
            ["Adapter", c.adapter],
            ["Label", c.label],
            ["Default", c.is_default ? "yes" : "no"],
            ["Webhook URL", c.webhook_url],
          ]),
        );
        return 0;
      }
      if (action === "test") {
        if (!arg1) throw new Error("Usage: bydel connections test <id>");
        const res = await client.testConnection(arg1);
        print(res, () => `Connection ${arg1} test: ${res.ok ? "ok" : "failed"}`);
        return 0;
      }
      if (action === "default") {
        if (!arg1) throw new Error("Usage: bydel connections default <id>");
        const res = await client.setDefaultConnection(arg1);
        print(res, () => `Default connection set to ${arg1}.`);
        return 0;
      }
      if (action === "delete") {
        if (!arg1) throw new Error("Usage: bydel connections delete <id>");
        const res = await client.deleteConnection(arg1);
        print(res, () => `Deleted connection ${arg1}.`);
        return 0;
      }
      throw new Error(`Unknown connections subcommand: ${action}`);
    }

    // --- senders --------------------------------------------------------
    if (cmd === "senders") {
      const action = sub || "list";
      const projectId = requireProject(flags);
      if (action === "list") {
        const res = await client.listSenders(projectId);
        const rows = (res.rows as JsonObject[]) ?? [];
        print(res, () =>
          rows.length
            ? formatTable(
                ["ID", "LABEL", "FROM", "CHECK"],
                rows.map((r) => [
                  String(r.id ?? ""),
                  String(r.label ?? ""),
                  `${String(r.from_name ?? "")} <${String(r.from_address ?? "")}>`,
                  String(r.check_status ?? "unchecked"),
                ]),
              )
            : "No senders.",
        );
        return 0;
      }
      if (action === "create") {
        const id = arg1;
        const fromAddress = strFlag(flags, "from-address");
        if (!id || !fromAddress) {
          throw new Error("Usage: bydel senders create <id> --from-address <a> [--from-name <n>] [--label <l>] -p <project>");
        }
        const res = await client.createSender(projectId, {
          id,
          label: strFlag(flags, "label") ?? id,
          from_name: strFlag(flags, "from-name") ?? id,
          from_address: fromAddress,
          reply_to: strFlag(flags, "reply-to"),
        });
        print(res, () => `Created sender ${id} in project ${projectId}.`);
        return 0;
      }
      if (action === "check") {
        if (!arg1) throw new Error("Usage: bydel senders check <id> -p <project>");
        const res = await client.checkSender(projectId, arg1);
        print(res, () => `Sender ${arg1} check: ${res.ok ? "ok" : "failed"}`);
        return 0;
      }
      if (action === "delete") {
        if (!arg1) throw new Error("Usage: bydel senders delete <id> -p <project>");
        const res = await client.deleteSender(projectId, arg1);
        print(res, () => `Deleted sender ${arg1}.`);
        return 0;
      }
      throw new Error(`Unknown senders subcommand: ${action}`);
    }

    // --- categories -----------------------------------------------------
    if (cmd === "categories") {
      const action = sub || "list";
      const projectId = requireProject(flags);
      if (action === "list") {
        const res = await client.listCategories(projectId);
        const rows = (res.rows as JsonObject[]) ?? [];
        print(res, () =>
          rows.length
            ? formatTable(
                ["ID", "TYPE", "LABEL"],
                rows.map((r) => [String(r.id ?? ""), String(r.type ?? ""), String(r.label ?? "")]),
              )
            : "No categories.",
        );
        return 0;
      }
      if (action === "create") {
        if (!arg1) throw new Error("Usage: bydel categories create <id> --type topic|transactional|important --label <l> -p <project>");
        const res = await client.createCategory(projectId, {
          id: arg1,
          type: strFlag(flags, "type") ?? "topic",
          label: strFlag(flags, "label") ?? arg1,
        });
        print(res, () => `Created category ${arg1} in project ${projectId}.`);
        return 0;
      }
      if (action === "delete") {
        if (!arg1) throw new Error("Usage: bydel categories delete <id> -p <project>");
        const res = await client.deleteCategory(projectId, arg1);
        print(res, () => `Deleted category ${arg1}.`);
        return 0;
      }
      throw new Error(`Unknown categories subcommand: ${action}`);
    }

    // --- subscribers ----------------------------------------------------
    if (cmd === "subscribers") {
      const action = sub || "list";
      const projectId = requireProject(flags);
      if (action === "list") {
        const limitRaw = strFlag(flags, "limit");
        let limit: number | undefined;
        if (limitRaw !== undefined) {
          limit = Number.parseInt(limitRaw, 10);
          if (!Number.isInteger(limit) || limit < 1 || limit > 200) {
            throw new Error("Invalid --limit. Must be an integer between 1 and 200.");
          }
        }
        const pageRaw = strFlag(flags, "page");
        let page: number | undefined;
        if (pageRaw !== undefined) {
          page = Number.parseInt(pageRaw, 10);
          if (!Number.isInteger(page) || page < 1) {
            throw new Error("Invalid --page. Must be a positive integer.");
          }
        }
        const res = await client.listSubscribers(projectId, {
          status: strFlag(flags, "status"),
          query: strFlag(flags, "search") ?? strFlag(flags, "q"),
          limit,
          page,
        });
        const rows = (res.rows as JsonObject[]) ?? [];
        print(res, () =>
          rows.length
            ? formatTable(
                ["ID", "EMAIL", "NAME", "STATUS", "CREATED"],
                rows.map((r) => [
                  String(r.id ?? ""),
                  String(r.email ?? ""),
                  String(r.name ?? ""),
                  String(r.status ?? ""),
                  String(r.created_at ?? ""),
                ]),
              )
            : "No subscribers.",
        );
        return 0;
      }
      if (action === "add") {
        if (!arg1) {
          throw new Error(
            "Usage: bydel subscribers add <email> --consented [--name <name>] [--status subscribed|pending|unsubscribed] [--channel stable|beta] -p <project>",
          );
        }
        const hasConsent = boolFlag(flags, "consented") || boolFlag(flags, "consent");
        if (!hasConsent) {
          throw new Error(
            "Confirm consent with --consented (this person agreed to receive mail from this project).",
          );
        }
        const name = strFlag(flags, "name");
        const status = strFlag(flags, "status");
        const channel = strFlag(flags, "channel");
        const res = await client.addSubscriber(projectId, {
          email: arg1,
          ...(name !== undefined ? { name } : {}),
          ...(status !== undefined ? { status } : {}),
          ...(channel !== undefined ? { channel } : {}),
        });
        print(res, () => `Added subscriber ${arg1} (${String(res.id ?? "")}) to project ${projectId}.`);
        return 0;
      }
      if (action === "remove") {
        if (!arg1) throw new Error("Usage: bydel subscribers remove <id> -p <project>");
        const res = await client.removeSubscriber(projectId, arg1);
        print(res, () => `Removed subscriber ${arg1} from project ${projectId}.`);
        return 0;
      }
      throw new Error(`Unknown subscribers subcommand: ${action}`);
    }

    // --- campaigns ------------------------------------------------------
    if (cmd === "campaigns") {
      const action = sub || "list";
      const projectId = requireProject(flags);
      if (action === "list") {
        const res = await client.listCampaigns(projectId);
        const rows = (res.rows as JsonObject[]) ?? [];
        print(res, () =>
          rows.length
            ? formatTable(
                ["ID", "STATUS", "CATEGORY", "SUBJECT"],
                rows.map((r) => [
                  String(r.id ?? ""),
                  String(r.status ?? ""),
                  String(r.category_id ?? ""),
                  String(r.subject ?? ""),
                ]),
              )
            : "No campaigns.",
        );
        return 0;
      }
      if (action === "get") {
        if (!arg1) throw new Error("Usage: bydel campaigns get <id> -p <project>");
        const res = await client.getCampaign(projectId, arg1);
        const c = (res.campaign ?? {}) as JsonObject;
        print(res, () =>
          formatKeyValues([
            ["ID", c.id],
            ["Status", c.status],
            ["Category", c.category_id],
            ["Subject", c.subject],
            ["Sent", `${c.sent_count ?? 0}/${c.total ?? 0}`],
          ]),
        );
        return 0;
      }
      if (action === "draft") {
        const subject = strFlag(flags, "subject");
        if (!subject) {
          throw new Error(
            "Usage: bydel campaigns draft --subject <s> (--from-file <post.md|post.html> | --body <md> | --body-file <path>) [--category <c>] [--source-url <url>] [--idempotency-key <key>] -p <project>",
          );
        }

        const fromFile = strFlag(flags, "from-file");
        const bodyFile = strFlag(flags, "body-file");
        const inlineBody = strFlag(flags, "body");
        const chosen = [fromFile, bodyFile, inlineBody].filter((v) => v !== undefined);
        if (chosen.length !== 1) {
          throw new Error("Pass exactly one of --from-file, --body-file, or --body.");
        }

        const formatFlag = strFlag(flags, "format");
        if (formatFlag !== undefined && formatFlag !== "markdown" && formatFlag !== "html") {
          throw new Error("Invalid --format. Must be markdown or html.");
        }

        let markdown: string | undefined;
        let html: string | undefined;
        if (fromFile !== undefined) {
          const source = readFileSync(fromFile, "utf8");
          const format =
            formatFlag ?? (/\.html?$/i.test(fromFile) ? "html" : "markdown");
          if (format === "html") html = source;
          else markdown = source;
        } else if (bodyFile !== undefined) {
          markdown = readFileSync(bodyFile, "utf8");
        } else {
          markdown = inlineBody;
        }

        const res = await client.draftCampaignFromPost({
          project: projectId,
          category: strFlag(flags, "category"),
          subject,
          ...(markdown !== undefined ? { markdown } : {}),
          ...(html !== undefined ? { html } : {}),
          preview: strFlag(flags, "preview"),
          layout_id: strFlag(flags, "layout"),
          audience: strFlag(flags, "audience"),
          source_url: strFlag(flags, "source-url"),
          idempotency_key: strFlag(flags, "idempotency-key"),
        });
        const c = (res.campaign ?? res) as JsonObject;
        print(res, () =>
          res.created === false
            ? `Campaign ${String(c.id ?? "")} already exists for this idempotency key: ${subject}`
            : `Drafted campaign ${String(c.id ?? "")}: ${subject}`,
        );
        return 0;
      }
      if (action === "preview") {
        if (!arg1) throw new Error("Usage: bydel campaigns preview <id> -p <project>");
        const res = await client.previewCampaign(projectId, arg1);
        print(res, () => String(res.text ?? res.html ?? ""));
        return 0;
      }
      if (action === "test") {
        const to = strFlag(flags, "to");
        if (!arg1 || !to) throw new Error("Usage: bydel campaigns test <id> --to <email> -p <project>");
        const res = await client.testCampaign(projectId, arg1, to);
        print(res, () => `Sent test email for campaign ${arg1} to ${to}.`);
        return 0;
      }
      if (action === "queue") {
        if (!arg1) throw new Error("Usage: bydel campaigns queue <id> -p <project>");
        const res = await client.queueCampaign(projectId, arg1, { allowEmpty: boolFlag(flags, "allow-empty") });
        print(res, () => `Queued campaign ${arg1} (${String(res.total ?? 0)} recipients).`);
        return 0;
      }
      if (action === "cancel") {
        if (!arg1) throw new Error("Usage: bydel campaigns cancel <id> -p <project>");
        const res = await client.cancelCampaign(projectId, arg1);
        print(res, () => `Cancelled campaign ${arg1}.`);
        return 0;
      }
      throw new Error(`Unknown campaigns subcommand: ${action}`);
    }

    // --- sequences ------------------------------------------------------
    if (cmd === "sequences") {
      const action = sub || "list";
      const projectId = requireProject(flags);
      if (action === "list") {
        const res = await client.listSequences(projectId);
        const rows = (res.rows as JsonObject[]) ?? [];
        print(res, () =>
          rows.length
            ? formatTable(
                ["ID", "NAME", "TRIGGER", "STATUS"],
                rows.map((r) => [
                  String(r.id ?? ""),
                  String(r.name ?? ""),
                  String(r.trigger ?? ""),
                  String(r.status ?? ""),
                ]),
              )
            : "No sequences.",
        );
        return 0;
      }
      if (action === "get") {
        if (!arg1) throw new Error("Usage: bydel sequences get <id> -p <project>");
        const res = await client.getSequence(projectId, arg1);
        const s = (res.sequence ?? {}) as JsonObject;
        print(res, () =>
          formatKeyValues([
            ["ID", s.id],
            ["Name", s.name],
            ["Trigger", s.trigger],
            ["Status", s.status],
          ]),
        );
        return 0;
      }
      if (action === "create") {
        const VALID_TRIGGERS = ["confirmed", "channel_changed", "topic_on", "platform_seen", "manual"];
        const name = strFlag(flags, "name");
        const trigger = strFlag(flags, "trigger") ?? "confirmed";
        if (!name) {
          throw new Error(
            "Usage: bydel sequences create --name <n> [--trigger confirmed|channel_changed|topic_on|platform_seen|manual] (--steps-file <file.json> | --subject <s> (--body <md> | --body-file <path>) [--category <c>] [--delay <min>]) -p <project>",
          );
        }
        if (!VALID_TRIGGERS.includes(trigger)) {
          throw new Error(`Invalid --trigger "${trigger}". Valid triggers: ${VALID_TRIGGERS.join(", ")}.`);
        }

        let steps: JsonObject[] = [];
        const stepsFile = strFlag(flags, "steps-file");
        if (stepsFile) {
          const parsedSteps = JSON.parse(readFileSync(stepsFile, "utf8")) as unknown;
          if (!Array.isArray(parsedSteps) || parsedSteps.length === 0) {
            throw new Error("Steps file must contain a non-empty JSON array of sequence steps.");
          }
          steps = parsedSteps as JsonObject[];
        } else {
          const subject = strFlag(flags, "subject");
          const bodyFile = strFlag(flags, "body-file");
          const bodyMd = bodyFile ? readFileSync(bodyFile, "utf8") : strFlag(flags, "body");
          if (subject && bodyMd) {
            const delayRaw = strFlag(flags, "delay");
            const delayMinutes = delayRaw !== undefined ? Number.parseInt(delayRaw, 10) : 0;
            if (!Number.isFinite(delayMinutes) || delayMinutes < 0) {
              throw new Error("--delay must be a non-negative integer (minutes).");
            }
            steps = [
              {
                delay_minutes: delayMinutes,
                category_id: strFlag(flags, "category") ?? "updates",
                subject,
                body_md: bodyMd,
              },
            ];
          }
        }

        if (steps.length === 0) {
          throw new Error(
            "At least one step is required. Pass --subject <s> --body <md> (or --body-file <path>) [--category <c>] [--delay <min>], or --steps-file <steps.json>.",
          );
        }

        const res = await client.createSequence(projectId, {
          name,
          trigger,
          status: strFlag(flags, "status") ?? "draft",
          steps,
        });
        const s = (res.sequence ?? {}) as JsonObject;
        print(res, () => `Created sequence ${String(s.id ?? "")}: ${name} (${steps.length} step${steps.length === 1 ? "" : "s"})`);
        return 0;
      }
      if (action === "activate") {
        if (!arg1) throw new Error("Usage: bydel sequences activate <id> -p <project>");
        const res = await client.activateSequence(projectId, arg1);
        print(res, () => `Activated sequence ${arg1}.`);
        return 0;
      }
      if (action === "pause") {
        if (!arg1) throw new Error("Usage: bydel sequences pause <id> -p <project>");
        const res = await client.pauseSequence(projectId, arg1);
        print(res, () => `Paused sequence ${arg1}.`);
        return 0;
      }
      if (action === "resume") {
        if (!arg1) throw new Error("Usage: bydel sequences resume <id> -p <project>");
        const res = await client.resumeSequence(projectId, arg1);
        print(res, () => `Resumed sequence ${arg1}.`);
        return 0;
      }
      if (action === "test-run") {
        const to = strFlag(flags, "to");
        if (!arg1 || !to) throw new Error("Usage: bydel sequences test-run <id> --to <email> -p <project>");
        const res = await client.testRunSequence(projectId, arg1, to);
        print(res, () => `Test-ran sequence ${arg1} to ${to}.`);
        return 0;
      }
      throw new Error(`Unknown sequences subcommand: ${action}`);
    }

    // --- email dashboard ------------------------------------------------
    if (cmd === "email") {
      const action = sub || "overview";
      const project = strFlag(flags, "project");
      if (action === "overview") {
        const res = await client.emailOverview({ project, period: strFlag(flags, "period") });
        const cur = (res.current ?? {}) as JsonObject;
        print(res, () =>
          formatKeyValues([
            ["Sent", cur.sent ?? 0],
            ["Delivered", cur.delivered ?? 0],
            ["Bounced", cur.bounced ?? 0],
            ["Complained", cur.complained ?? 0],
            ["Failed", cur.failed ?? 0],
          ]),
        );
        return 0;
      }
      if (action === "problems") {
        const res = await client.emailProblems({ project });
        print(res, () => `Active email problems: ${String(res.count ?? 0)}`);
        return 0;
      }
      if (action === "logs") {
        const limitRaw = strFlag(flags, "limit");
        const res = await client.emailLogs({
          project,
          state: strFlag(flags, "state"),
          q: strFlag(flags, "q"),
          limit: limitRaw ? Number.parseInt(limitRaw, 10) : 25,
        });
        const rows = (res.rows as JsonObject[]) ?? [];
        print(res, () =>
          rows.length
            ? formatTable(
                ["ID", "PROJECT", "STATUS", "TO", "SUBJECT"],
                rows.map((r) => [
                  String(r.id ?? "").slice(0, 12),
                  String(r.project_id ?? ""),
                  String(r.status ?? ""),
                  String(r.to_address ?? ""),
                  String(r.subject ?? "").slice(0, 40),
                ]),
              )
            : "No email logs found.",
        );
        return 0;
      }
      throw new Error(`Unknown email subcommand: ${action}`);
    }

    // --- config export / import -----------------------------------------
    if (cmd === "config") {
      const action = sub || "export";
      if (action === "export") {
        const res = await client.exportConfig(strFlag(flags, "project"));
        const outPath = strFlag(flags, "out");
        if (outPath) {
          writeFileSync(outPath, JSON.stringify(res, null, 2) + "\n", "utf8");
          print({ ok: true, file: outPath }, () => `Exported configuration to ${outPath}.`);
        } else {
          out(JSON.stringify(res, null, 2));
        }
        return 0;
      }
      if (action === "import") {
        if (!arg1) throw new Error("Usage: bydel config import <file> [--apply]");
        const payload = JSON.parse(readFileSync(arg1, "utf8")) as JsonObject;
        const dryRun = !boolFlag(flags, "apply");
        const res = await client.importConfig(payload, dryRun);
        print(res, () =>
          dryRun
            ? "Config import dry-run succeeded. Pass --apply to commit changes."
            : "Config import applied.",
        );
        return 0;
      }
      throw new Error(`Unknown config subcommand: ${action}`);
    }

    throw new Error(`Unknown command: ${cmd}. Run \`bydel --help\` for usage.`);
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    if (asJson) {
      out(JSON.stringify({ ok: false, error: message }, null, 2));
    } else {
      err(`Error: ${message}`);
    }
    return 1;
  }
}
