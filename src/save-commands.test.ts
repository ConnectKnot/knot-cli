import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as http from "node:http";
import type { AddressInfo } from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { injectRules } from "./lib/rule-injector.js";

const bin = fileURLToPath(new URL("../bin/knot.js", import.meta.url));
type Call = { name: string; arguments: any };

/** Runs the real CLI in its own project folder and HOME, against a mock Knot. */
async function inProject(
  reply: (call: Call) => object,
  run: (ctx: { dir: string; calls: Call[]; knot: (...args: string[]) => Promise<{ code: number | null; out: string }> }) => Promise<void>,
) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "knot-save-"));
  const calls: Call[] = [];
  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => (body += chunk));
    req.on("end", () => {
      const call = JSON.parse(body).params as Call;
      calls.push(call);
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify({ jsonrpc: "2.0", id: 1, ...reply(call) }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const endpoint = `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`;
  const knot = (...args: string[]) =>
    new Promise<{ code: number | null; out: string }>((resolve) => {
      const child = spawn(process.execPath, [bin, ...args, "--token", "t", "--endpoint", endpoint], {
        cwd: dir,
        env: { ...process.env, HOME: dir, USERPROFILE: dir },
      });
      let out = "";
      child.stdout.on("data", (d) => (out += d));
      child.stderr.on("data", (d) => (out += d));
      child.on("close", (code) => resolve({ code, out }));
    });
  try {
    await run({ dir, calls, knot });
  } finally {
    server.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

const each = (status: string) => (call: Call) => ({
  result: { structuredContent: { projects: (call.arguments.projects ?? []).map((p: any) => ({ items: p.items.map(() => ({ status })) })) } },
});
const refusals = {
  "a JSON-RPC error": { error: { code: -32602, message: "Invalid arguments" } },
  "a tool refusal": { result: { isError: true, structuredContent: { message: "Not allowed" }, content: [{ type: "text", text: "Not allowed" }] } },
};

test("seed saves every item under the project, with stable record keys", async () => {
  await inProject(each("approved"), async ({ dir, calls, knot }) => {
    fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({ name: "demo" }));
    fs.writeFileSync(path.join(dir, "AGENTS.md"), "- Always run the tests\n- Never push to main\n");
    const first = await knot("seed", "--push");
    assert.equal(first.code, 0, first.out);
    assert.match(first.out, /Saved 3 to Knot/);
    await knot("seed", "--push");
    const [a, b] = calls;
    assert.equal(a!.name, "batch_propose_context");
    assert.equal(a!.arguments.projects[0].name, path.basename(dir));
    const items = a!.arguments.projects[0].items;
    assert.equal(items[0].subject_key, "repo:package.json");
    const ruleKeys = items.slice(1).map((i: any) => i.subject_key);
    assert.ok(ruleKeys.every((key: string) => /^repo:AGENTS\.md:[0-9a-f]{12}$/.test(key)));
    assert.equal(new Set(ruleKeys).size, 2, "each rule has its own key");
    assert.deepEqual(b!.arguments.projects, a!.arguments.projects, "the same records, with the same keys");
    assert.notEqual(a!.arguments.idempotency_key, b!.arguments.idempotency_key, "changing a file back is not a replay");
  });
});

for (const [name, reply] of Object.entries(refusals)) {
  test(`seed and sync report ${name} sent with HTTP 200`, async () => {
    await inProject((call) => (call.name === "batch_propose_context" ? reply : { result: { structuredContent: { items: [] } } }), async ({ dir, knot }) => {
      fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({ name: "demo" }));
      const seed = await knot("seed", "--push");
      assert.equal(seed.code, 1);
      assert.match(seed.out, /Invalid arguments|Not allowed/);
      assert.doesNotMatch(seed.out, /Saved/);

      const rules = path.join(dir, ".cursorrules");
      injectRules({ filePath: rules, invariants: ["Use Postgres for orders"] });
      const edited = fs.readFileSync(rules, "utf8").replace("Use Postgres for orders", "Use MySQL for orders");
      fs.writeFileSync(rules, edited);
      const sync = await knot("sync");
      assert.equal(sync.code, 1);
      assert.match(sync.out, /Run 'knot sync' again/);
      assert.equal(fs.readFileSync(rules, "utf8"), edited, "the edit is still there to retry");
    });
  });
}

for (const status of ["needs_clarification", "error"]) {
  test(`seed says an item with status ${status} was not saved, and exits 1`, async () => {
    await inProject(each(status), async ({ dir, knot }) => {
      fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({ name: "demo" }));
      const res = await knot("seed", "--push");
      assert.equal(res.code, 1);
      assert.match(res.out, /1 not saved/);
      assert.doesNotMatch(res.out, /waiting for your review/);
    });
  });
}

test("sync sends a local edit and then updates the file", async () => {
  await inProject(each("approved"), async ({ dir, calls, knot }) => {
    const rules = path.join(dir, ".cursorrules");
    injectRules({ filePath: rules, invariants: ["Use Postgres for orders"] });
    fs.writeFileSync(rules, fs.readFileSync(rules, "utf8").replace("Use Postgres for orders", "Use MySQL for orders"));
    const res = await knot("sync");
    assert.equal(res.code, 0, res.out);
    const save = calls.find((c) => c.name === "batch_propose_context");
    assert.deepEqual(save?.arguments.projects[0].items.map((i: any) => i.statement), ["Use MySQL for orders"]);
  });
});

test("sync writes the project's rules from Knot, with valid arguments", async () => {
  const items = [
    { kind: "decision", statement: "Deploys happen only on weekdays" },
    { kind: "constraint", statement: "Never push to main\nSecond line" },
    { kind: "preference", statement: "Likes short summaries" },
  ];
  await inProject(() => ({ result: { structuredContent: { items } } }), async ({ dir, calls, knot }) => {
    const res = await knot("sync");
    assert.equal(res.code, 0, res.out);
    assert.deepEqual(calls[0], { name: "get_relevant_context", arguments: { entity_hint: path.basename(dir) } });
    const text = fs.readFileSync(path.join(dir, ".cursorrules"), "utf8");
    assert.match(text, /- \[DECISION\] Deploys happen only on weekdays <!--/);
    assert.match(text, /- \[CONSTRAINT\] Never push to main <!--/);
    assert.doesNotMatch(text, /Second line|short summaries/);
  });
});

test("an edited line keeps its kind", async () => {
  await inProject(each("approved"), async ({ dir, calls, knot }) => {
    const rules = path.join(dir, ".cursorrules");
    injectRules({ filePath: rules, invariants: ["[CONSTRAINT] Never push to main"] });
    fs.writeFileSync(rules, fs.readFileSync(rules, "utf8").replace("push to main", "push to main or staging"));
    await knot("sync");
    const sent = calls.find((c) => c.name === "batch_propose_context")?.arguments.projects[0].items[0];
    assert.deepEqual([sent.kind, sent.statement], ["constraint", "Never push to main or staging"]);
  });
});

for (const command of [["sync"], ["watch", "--once"]]) {
  test(`${command.join(" ")} leaves the file alone when Knot can't be read`, async () => {
    await inProject(() => refusals["a JSON-RPC error"], async ({ dir, knot }) => {
      const rules = path.join(dir, ".cursorrules");
      injectRules({ filePath: rules, invariants: ["Use Postgres for orders"] });
      const before = fs.readFileSync(rules, "utf8");
      const res = await knot(...command);
      assert.equal(res.code, 1, res.out);
      assert.match(res.out, /Could not read from Knot/);
      assert.equal(fs.readFileSync(rules, "utf8"), before);
    });
  });
}

test("login --no-browser prints the sign-in link", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "knot-login-"));
  const child = spawn(process.execPath, [bin, "login", "--no-browser", "--port", "0", "--domain", "127.0.0.1:9"], {
    cwd: dir,
    env: { ...process.env, HOME: dir, USERPROFILE: dir },
  });
  try {
    const out = await new Promise<string>((resolve, reject) => {
      let all = "";
      const timer = setTimeout(() => reject(new Error(`No link printed: ${all}`)), 10_000);
      child.stdout.on("data", (d) => {
        all += d;
        if (/oauth\/authorize\?\S+state=\S+\n/.test(all)) { clearTimeout(timer); resolve(all); }
      });
    });
    assert.match(out, /https:\/\/127\.0\.0\.1:9\/api\/oauth\/authorize\?response_type=code/);
  } finally {
    child.kill();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
