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
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "knot-room-"));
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

const ok = { result: { structuredContent: { room_id: "r1" } } };

test("room create maps every option", async () => {
  const res = await runCli(
    ["room", "create", "--title", "T", "--goal", "G", "--type", "spec", "--participant", "claude:builder", "--participant", "cursor:verifier:mcp_wait",
     "--invite", "a@example.test, b@example.test", "--project", "Knot", "--max-turns", "10", "--ttl", "30", "--no-require-evidence", "--blind"],
    ok,
  );
  assert.equal(res.code, 0, res.stderr);
  assert.deepEqual(res.calls, [{
    name: "knot_room_create",
    arguments: {
      title: "T", goal: "G", room_type: "spec",
      participants: [{ client_slug: "claude", role: "builder" }, { client_slug: "cursor", role: "verifier", wake_mode: "mcp_wait" }],
      invite_emails: ["a@example.test", "b@example.test"], entity_hint: "Knot", max_turns: 10, ttl_minutes: 30,
      require_evidence_on_complete: false, round_1_blind: true,
    },
  }]);
  assert.equal(JSON.parse(res.stdout).room_id, "r1");
});

test("room create leaves unset options to the server", async () => {
  const res = await runCli(["room", "create", "--title", "T", "--goal", "G"], ok);
  assert.deepEqual(res.calls[0]?.arguments, { title: "T", goal: "G", room_type: "engineering" });
});

test("room invite and control map their options", async () => {
  const invite = await runCli(["room", "invite", "r1", "--email", "a@example.test", "--role", "observer", "--no-link"], ok);
  assert.deepEqual(invite.calls[0], {
    name: "knot_room_control",
    arguments: { room_id: "r1", action: "invite", invite_emails: ["a@example.test"], default_role: "observer", mint_link: false },
  });
  const pause = await runCli(["room", "control", "r1", "pause", "--owner-confirmed", "--reason", "Lunch"], ok);
  assert.deepEqual(pause.calls[0]?.arguments, { room_id: "r1", action: "pause", owner_confirmed: true, reason: "Lunch" });
  const mint = await runCli(["room", "control", "r1", "mint_subagent_token", "--subagent", "qa", "--allowed-role", "verifier", "--capabilities", "room:read,room:post", "--ttl", "60"], ok);
  assert.deepEqual(mint.calls[0]?.arguments, {
    room_id: "r1", action: "mint_subagent_token", subagent_slug: "qa", allowed_role: "verifier", capabilities: ["room:read", "room:post"], ttl_minutes: 60,
  });
});

test("room read and post pass the full set of options", async () => {
  const read = await runCli(["room", "read", "r1", "--since", "0", "--limit", "5", "--subagent", "qa"], ok);
  assert.deepEqual(read.calls[0]?.arguments, {
    room_id: "r1", mode: "delta_from_checkpoint", since_seq: 0, limit: 5, subagent_slug: "qa", wake_mode: "cli_wait",
  });
  const post = await runCli(
    ["room", "post", "r1", "--intent", "COMPLETE", "--summary", "Done", "--evidence-cmd", "npm test", "--evidence-exit", "1", "--atoms", '[{"kind":"decision","statement":"X"}]', "--ephemeral"],
    ok,
  );
  assert.deepEqual(post.calls[0]?.arguments, {
    room_id: "r1", intent: "COMPLETE", summary: "Done", evidence: { command: "npm test", exit_code: 1 },
    compile_atoms: [{ kind: "decision", statement: "X" }], ephemeral_only: true,
  });
});

test("bad room input stops before any request", async () => {
  const cases: Array<[string[], RegExp]> = [
    [["room", "control", "r1", "explode"], /Unknown action/],
    [["room", "create", "--title", "T", "--goal", "G", "--participant", "claude"], /--participant/],
    [["room", "create", "--title", "T", "--goal", "G", "--max-turns", "many"], /whole number/],
    [["room", "post", "r1", "--intent", "COMPLETE", "--summary", "D", "--evidence-cmd", "npm test"], /real exit code/],
    [["room", "post", "r1", "--intent", "ACK", "--summary", "D", "--atoms", "{}"], /JSON array/],
  ];
  const results = await Promise.all(cases.map(([args]) => runCli(args, ok)));
  results.forEach((res, i) => {
    assert.equal(res.code, 1);
    assert.match(res.stderr, cases[i]![1]);
    assert.equal(res.calls.length, 0);
  });
});

test("room wait wakes a named subagent and ignores messages for others", async () => {
  const { runRoomWaitLoop } = await import("./index.js");
  const claims = Buffer.from(JSON.stringify({ memberKey: "me", clientSlug: "claude" })).toString("base64url");
  const args: Array<Record<string, unknown>> = [];
  const run = (wokenTargets: string[]) =>
    runRoomWaitLoop({
      roomId: "r1", token: "t", sinceSeq: 1, subagentSlug: "qa", once: true, timeoutSeconds: 1, preferDoorbell: true,
      webSocketImpl: class { constructor() { throw new Error("no socket"); } } as never,
      fetchImpl: async (_url, init) => {
        const { params } = JSON.parse(String(init?.body));
        args.push(params.arguments);
        const value = params.name === "knot_room_read"
          ? { status: "running", last_seq: 2, events: [{ seq: 2, wokenTargets }], doorbell: { ticket: `h.${claims}.s` } }
          : { outcome: "timeout_continue", next_since_seq: 2, room_status: "running", events: [] };
        return Response.json({ result: { structuredContent: value } });
      },
    });
  assert.equal((await run(["claude:qa"])).outcome, "woken");
  assert.equal((await run(["@qa"])).outcome, "woken");
  assert.equal((await run(["cursor:qa"])).outcome, "timeout_continue");
  assert.ok(args.every((a) => a.subagent_slug === "qa"));
});
