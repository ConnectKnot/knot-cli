import { randomUUID } from "node:crypto";
import type { Command } from "commander";

type Args = Record<string, unknown>;
interface AuthOptions { token?: string; endpoint?: string }

export interface ToolHelpers {
  runTool(options: AuthOptions, name: string, build: () => Args, timeoutMs?: number): Promise<void>;
  listTools(options: AuthOptions): Promise<void>;
  splitList(value?: string): string[] | undefined;
  toInteger(value: string | undefined, flag: string): number | undefined;
}

function toTimestamp(value: string): string {
  const ago = /^(\d+)([mhd])$/.exec(value.trim());
  const time = ago ? Date.now() - Number(ago[1]) * { m: 60_000, h: 3_600_000, d: 86_400_000 }[ago[2] as "m" | "h" | "d"] : Date.parse(value);
  if (!Number.isFinite(time)) throw new Error("--since must be a time such as 2h, 7d or 2026-12-27T09:00:00Z.");
  return new Date(time).toISOString();
}

function parseArguments(json?: string): Args {
  if (json === undefined) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(json);
  } catch {
    parsed = undefined;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error(`Arguments must be a JSON object, such as '{"query":"pricing"}'.`);
  return parsed as Args;
}

/** Adds the commands for records, handoffs, sharing and activity. Every command prints JSON. */
export function addMemoryCommands(program: Command, { runTool, listTools, splitList, toInteger }: ToolHelpers): void {
  const withAuth = (command: Command) =>
    command.option("--endpoint <url>", "Knot API or MCP endpoint URL").option("--token <token>", "Knot Bearer Token");
  const withKnot = (command: Command) => withAuth(command.option("--shared-knot <uuid>", "Shared Knot ID"));

  // Records

  withKnot(program.command("save <statement>").description("Save one record"))
    .option("--kind <kind>", "fact, decision, constraint, goal, project_state, preference, person or relationship", "fact")
    .option("--project <name>", "Project to save in")
    .option("--key <key>", "Subject key that names this claim")
    .option("--why <text>", "Reason for this record")
    .option("--replaces <id>", "Record this one replaces")
    .option("--coexists", "Keep beside related records")
    .option("--coexists-with <ids>", "Comma-separated records to keep beside this one")
    .option("--new-subject", "Replaces nothing")
    .option("--strict", "Ask instead of deciding")
    .option("--personal", "Save in your personal knot")
    .option("--confirm-shared", "Confirm saving something personal in a shared knot")
    .option("--idempotency-key <key>", "Reuse only to retry the same text")
    .action((statement: string, options) =>
      runTool(options, "propose_context", () => ({
        statement,
        kind: options.kind,
        entity_hint: options.project,
        subject_key: options.key,
        rationale: options.why,
        supersedes_context_id: options.replaces,
        coexists: options.coexists,
        coexists_with_context_ids: splitList(options.coexistsWith),
        new_subject: options.newSubject,
        reconcile_mode: options.strict ? "strict_clarification" : undefined,
        personal: options.personal,
        confirm_shared: options.confirmShared,
        shared_knot_id: options.sharedKnot,
        idempotency_key: options.idempotencyKey ?? `cli:${randomUUID()}`,
      })),
    );

  withKnot(program.command("find [query]").description("Find current records about a topic"))
    .option("--project <name>", "Project to look in")
    .option("--all", "Look in every knot you can read")
    .action((query: string | undefined, options) =>
      runTool(options, "get_relevant_context", () => ({
        query, entity_hint: options.project, scope: options.all ? "all" : undefined, shared_knot_id: options.sharedKnot,
      })),
    );

  withKnot(program.command("list").description("List every current record, a page at a time"))
    .option("--project <name>", "Project to list")
    .option("--limit <count>", "Records per page (1-50)")
    .option("--cursor <cursor>", "Next page")
    .action((options) =>
      runTool(options, "get_shared_understanding", () => ({
        entity_hint: options.project, limit: toInteger(options.limit, "--limit"), cursor: options.cursor, shared_knot_id: options.sharedKnot,
      })),
    );

  withKnot(program.command("recover [query]").description("Read what a new session needs"))
    .option("--project <name>", "Project to recover")
    .option("--limit <count>", "Records per section (1-6)")
    .option("--cursor <cursor>", "Next page")
    .action((query: string | undefined, options) =>
      runTool(options, "get_context_recovery", () => ({
        query, entity_hint: options.project, limit: toInteger(options.limit, "--limit"), cursor: options.cursor, shared_knot_id: options.sharedKnot,
      })),
    );

  withAuth(program.command("search <query>").description("Search by keyword"))
    .option("--all", "Search every knot you can read")
    .option("--offset <count>", "Results to skip")
    .action((query: string, options) =>
      runTool(options, "search_context", () => ({ query, scope: options.all ? "all" : undefined, offset: toInteger(options.offset, "--offset") })),
    );

  withKnot(program.command("history [id]").description("Read every version of a record, in full"))
    .option("--key <key>", "Find the record by subject key")
    .option("--project <name>", "Project the key is in")
    .action((id: string | undefined, options) =>
      runTool(options, "get_lineage", () => {
        if (!id && !options.key) throw new Error("Pass a record ID or --key.");
        return { context_id: id, subject_key: options.key, entity_hint: options.project, shared_knot_id: options.sharedKnot };
      }),
    );

  withAuth(program.command("changes").description("List what changed since a time"))
    .requiredOption("--since <time>", "Such as 2h, 7d or 2026-12-27T09:00:00Z")
    .option("--from <client>", "Only changes by this AI")
    .action((options) =>
      runTool(options, "context_diff", () => ({ since_timestamp: toTimestamp(options.since), origin_client_id: options.from })),
    );

  withKnot(program.command("delete <ids...>").description("Permanently delete records and their earlier versions"))
    .option("--yes", "Confirm. This cannot be undone")
    .option("--reason <text>", "Why they are being deleted")
    .action((ids: string[], options) =>
      runTool(options, "retract_context", () => {
        if (!options.yes) throw new Error(`This permanently deletes ${ids.length === 1 ? "1 record" : `${ids.length} records`} and every earlier version. Nothing was deleted. Add --yes to confirm.`);
        return { context_ids: ids, reason: options.reason, shared_knot_id: options.sharedKnot };
      }),
    );

  // Handoffs and activity

  const handoff = program.command("handoff").description("Pass tasks between your AIs");

  withAuth(handoff.command("create <client> <task>").description("Hand a task to another AI, such as claude or cursor"))
    .option("--records <ids>", "Comma-separated records to attach")
    .action((client: string, task: string, options) =>
      runTool(options, "create_handoff", () => ({ destination_client_id: client, task, context_refs: splitList(options.records) })),
    );

  withAuth(handoff.command("pending").description("List tasks waiting for this connection"))
    .action((options) => runTool(options, "check_pending_handoffs", () => ({})));

  withAuth(handoff.command("list").description("List tasks between all your AIs"))
    .option("--from <client>", "Only tasks from this AI")
    .option("--to <client>", "Only tasks for this AI")
    .option("--status <status>", "proposed, accepted, working, completed, interrupted or rejected")
    .option("--limit <count>", "Most tasks to return (1-100)")
    .action((options) =>
      runTool(options, "list_handoffs", () => ({
        origin: options.from, destination: options.to, status: options.status, limit: toInteger(options.limit, "--limit"),
      })),
    );

  withAuth(handoff.command("update <id> <status>").description("Set a task to accepted, working, completed, interrupted or rejected"))
    .option("--summary <text>", "What was done, or why it stopped")
    .action((id: string, status: string, options) =>
      runTool(options, "update_handoff_status", () => ({ handoff_id: id, status, resolution_summary: options.summary })),
    );

  const activity = program.command("activity").description("Share and read current work");

  withAuth(activity.command("report <task> <update>").description("Report progress on a task"))
    .option("--project <name>", "Project the work is for")
    .option("--thread <key>", "Update this thread instead of starting one")
    .option("--status <status>", "active, paused or completed")
    .action((task: string, update: string, options) =>
      runTool(options, "report_active_state", () => ({
        task_summary: task, activity_summary: update, project_label: options.project, thread_key: options.thread, status: options.status,
      })),
    );

  withAuth(activity.command("list").description("List current work"))
    .option("--project <name>", "Only this project")
    .action((options) => runTool(options, "get_active_state", () => ({ entity_hint: options.project })));

  // Projects and sharing

  withAuth(program.command("share [project]").description("Share a project by email or link"))
    .option("--shared-knot <uuid>", "Invite people to this existing shared knot")
    .option("--email <emails>", "Comma-separated emails to invite")
    .option("--link", "Also create an invite link")
    .option("--confirm", "Confirm that members will see the project's existing records")
    .option("--keep-scope", "Do not switch to the shared knot")
    .action((project: string | undefined, options) =>
      runTool(options, "knot_share_project", () => {
        if (!project && !options.sharedKnot) throw new Error("Pass a project name or --shared-knot.");
        return {
          entity_hint: project,
          shared_knot_id: options.sharedKnot,
          invite_emails: splitList(options.email),
          create_link: options.link,
          confirm_convert: options.confirm,
          set_active_scope: options.keepScope ? false : undefined,
        };
      }),
    );

  withKnot(program.command("members").description("List who is in a shared knot"))
    .action((options) => runTool(options, "knot_list_members", () => ({ shared_knot_id: options.sharedKnot })));

  withKnot(program.command("updates").description("List changes other members made to your records"))
    .option("--seen <ids>", "Comma-separated updates to mark as read")
    .action((options) =>
      runTool(options, "knot_list_shared_updates", () => ({ shared_knot_id: options.sharedKnot, seen_notice_ids: splitList(options.seen) })),
    );

  withAuth(program.command("rename <project> <newName>").description("Rename a project"))
    .action((project: string, newName: string, options) =>
      runTool(options, "knot_rename_project", () => ({ entity_hint: project, new_name: newName })),
    );

  const scope = program.command("scope").description("Choose where this connection reads and saves");

  withAuth(scope.command("list").description("List the knots you can use"))
    .action((options) => runTool(options, "knot_list_scopes", () => ({})));

  withAuth(scope.command("use [name]").description("Switch to a shared knot by name or ID"))
    .option("--personal", "Switch to your personal knot")
    .action((name: string | undefined, options) =>
      runTool(options, "knot_set_active_scope", () => {
        if (Boolean(name) === Boolean(options.personal)) throw new Error("Pass a knot name or ID, or --personal.");
        if (options.personal) return { personal: true };
        return /^[0-9a-f-]{36}$/i.test(name!) ? { workspace_id: name } : { workspace_name: name };
      }),
    );

  // Files and links

  const source = program.command("source").description("Check or remove what came from files and links");

  withKnot(source.command("status <dropId>").description("Check an upload link from knot drop"))
    .action((dropId: string, options) => runTool(options, "get_ingest_drop_status", () => ({ drop_id: dropId, shared_knot_id: options.sharedKnot })));

  withKnot(source.command("delete <receiptId>").description("Permanently delete every record from one file or link"))
    .option("--yes", "Confirm. This cannot be undone")
    .action((receiptId: string, options) =>
      runTool(options, "purge_ingest_receipt", () => {
        if (!options.yes) throw new Error("This permanently deletes every record from this source. Nothing was deleted. Add --yes to confirm.");
        return { receipt_id: receiptId, shared_knot_id: options.sharedKnot };
      }),
    );

  // Everything else

  withAuth(program.command("tool [name] [json]").description("Call any Knot tool, or list them all"))
    .action((name: string | undefined, json: string | undefined, options) =>
      name ? runTool(options, name, () => parseArguments(json), 90_000) : listTools(options),
    );
}
