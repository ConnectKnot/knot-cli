import test from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import * as fs from "node:fs";
import * as http from "node:http";
import type { AddressInfo } from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

const bin = fileURLToPath(new URL("../bin/knot.js", import.meta.url));

type RpcCall = { name: string; arguments: Record<string, unknown> };

/** Runs the real CLI against a local mock server, in an empty folder with its own HOME. */
async function runCli(args: string[], reply: object) {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "knot-memory-"));
  const calls: RpcCall[] = [];
  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => (body += chunk));
    req.on("end", () => {
      calls.push(JSON.parse(body).params);
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify({ jsonrpc: "2.0", id: 1, ...reply }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const endpoint = `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`;
  try {
    const result = await new Promise<{ code: number; stdout: string; stderr: string }>((resolve) => {
      execFile(
        process.execPath,
        [bin, ...args, "--token", "test-token", "--endpoint", endpoint],
        { cwd, env: { ...process.env, HOME: cwd, USERPROFILE: cwd } },
        (err, stdout, stderr) => resolve({ code: err ? Number(err.code) : 0, stdout, stderr }),
      );
    });
    const envPath = path.join(cwd, ".env.local");
    return { ...result, calls, env: fs.existsSync(envPath) ? fs.readFileSync(envPath, "utf8") : "" };
  } finally {
    server.close();
    fs.rmSync(cwd, { recursive: true, force: true });
  }
}

const ok = { result: { structuredContent: { ok: true } } };

/** Each command, and the call it must make. */
const COMMANDS: Array<[string[], string, Record<string, unknown>]> = [
  [["find", "pricing", "--project", "Knot", "--all"], "get_relevant_context", { query: "pricing", entity_hint: "Knot", scope: "all" }],
  [["list", "--limit", "50", "--cursor", "50"], "get_shared_understanding", { limit: 50, cursor: "50" }],
  [["recover", "pricing"], "get_context_recovery", { query: "pricing" }],
  [["search", "pricing", "--offset", "100"], "search_context", { query: "pricing", offset: 100 }],
  [["history", "c1", "--shared-knot", "s1"], "get_lineage", { context_id: "c1", shared_knot_id: "s1" }],
  [["history", "--key", "release", "--project", "Knot"], "get_lineage", { subject_key: "release", entity_hint: "Knot" }],
  [["changes", "--since", "2026-01-01T00:00:00Z", "--from", "claude"], "context_diff", { since_timestamp: "2026-01-01T00:00:00.000Z", origin_client_id: "claude" }],
  [["delete", "c1", "c2", "--yes"], "retract_context", { context_ids: ["c1", "c2"] }],
  [["handoff", "create", "claude", "Review it", "--records", "c1,c2"], "create_handoff", { destination_client_id: "claude", task: "Review it", context_refs: ["c1", "c2"] }],
  [["handoff", "pending"], "check_pending_handoffs", {}],
  [["handoff", "list", "--to", "claude", "--status", "working"], "list_handoffs", { destination: "claude", status: "working" }],
  [["handoff", "update", "h1", "completed", "--summary", "Done"], "update_handoff_status", { handoff_id: "h1", status: "completed", resolution_summary: "Done" }],
  [["activity", "report", "Ship", "Tests pass", "--thread", "t1"], "report_active_state", { task_summary: "Ship", activity_summary: "Tests pass", thread_key: "t1" }],
  [["activity", "list"], "get_active_state", {}],
  [["share", "Knot", "--email", "a@example.test", "--link", "--confirm", "--keep-scope"], "knot_share_project",
    { entity_hint: "Knot", invite_emails: ["a@example.test"], create_link: true, confirm_convert: true, set_active_scope: false }],
  [["members", "--shared-knot", "s1"], "knot_list_members", { shared_knot_id: "s1" }],
  [["updates", "--seen", "n1"], "knot_list_shared_updates", { seen_notice_ids: ["n1"] }],
  [["rename", "Old", "New"], "knot_rename_project", { entity_hint: "Old", new_name: "New" }],
  [["scope", "list"], "knot_list_scopes", {}],
  [["scope", "use", "Team"], "knot_set_active_scope", { workspace_name: "Team" }],
  [["scope", "use", "--personal"], "knot_set_active_scope", { personal: true }],
  [["source", "status", "d1"], "get_ingest_drop_status", { drop_id: "d1" }],
  [["source", "delete", "r1", "--yes"], "purge_ingest_receipt", { receipt_id: "r1" }],
  [["tool", "list_context", '{"offset":100}'], "list_context", { offset: 100 }],
];

test("each command makes one call with the right arguments", async () => {
  for (let i = 0; i < COMMANDS.length; i += 6) {
    await Promise.all(COMMANDS.slice(i, i + 6).map(async ([args, name, expected]) => {
      const res = await runCli(args, ok);
      assert.equal(res.code, 0, `${args.join(" ")}: ${res.stderr}`);
      assert.deepEqual(res.calls, [{ name, arguments: expected }], args.join(" "));
    }));
  }
});

test("save sends the stated relation and its own key", async () => {
  const res = await runCli(["save", "Use Postgres", "--kind", "decision", "--project", "Knot", "--key", "database", "--why", "Scale", "--replaces", "c1", "--strict"], ok);
  const { idempotency_key, ...rest } = res.calls[0]!.arguments;
  assert.match(String(idempotency_key), /^cli:/);
  assert.deepEqual(rest, {
    statement: "Use Postgres", kind: "decision", entity_hint: "Knot", subject_key: "database", rationale: "Scale",
    supersedes_context_id: "c1", reconcile_mode: "strict_clarification",
  });
});

test("save exits with code 1 when Knot asks instead of saving", async () => {
  const res = await runCli(["save", "Use MySQL"], { result: { structuredContent: { status: "needs_clarification" } } });
  assert.equal(res.code, 1);
  assert.match(res.stdout, /needs_clarification/);
});

test("permanent deletion needs --yes and makes no call without it", async () => {
  for (const args of [["delete", "c1"], ["source", "delete", "r1"]]) {
    const res = await runCli(args, ok);
    assert.equal(res.code, 1);
    assert.equal(res.calls.length, 0);
    assert.match(res.stderr, /Nothing was deleted/);
  }
});

test("bad input is refused before any call", async () => {
  for (const args of [["history"], ["share"], ["scope", "use"], ["scope", "use", "Team", "--personal"], ["changes", "--since", "soon"], ["tool", "list_context", "[1]"], ["list", "--limit", "x"]]) {
    const res = await runCli(args, ok);
    assert.equal(res.code, 1, args.join(" "));
    assert.equal(res.calls.length, 0, args.join(" "));
  }
});

test("every tool Knot lists has a command", (t) => {
  const manifest = new URL("../../../server.json", import.meta.url);
  if (!fs.existsSync(manifest)) return t.skip("server.json is only in the main repository");
  const findTools = (value: unknown): string[] => {
    if (!value || typeof value !== "object") return [];
    const tools = (value as { tools?: unknown }).tools;
    if (Array.isArray(tools)) return tools.map((tool) => (typeof tool === "string" ? tool : tool.name));
    return Object.values(value).map(findTools).find((found) => found.length) ?? [];
  };
  const covered = new Set([
    ...COMMANDS.map(([, name]) => name),
    "propose_context", // save
    "create_ingest_drop", "ingest_url", // drop, ingest
    "get_knot_connection_status", // whoami
    "batch_propose_context", // seed, sync
    "knot_room_create", "knot_room_read", "knot_room_post", "knot_room_wait", "knot_room_control",
    "sync_context_snapshot", "get_context", "propose_board_card", // tool
  ]);
  const listed = findTools(JSON.parse(fs.readFileSync(manifest, "utf8")));
  assert.ok(listed.length > 0);
  assert.deepEqual(listed.filter((name) => !covered.has(name)), []);
});
