import test from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import * as fs from "node:fs";
import * as http from "node:http";
import type { AddressInfo } from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { createProgram, writeOrUpdateEnvFile } from "./index.js";
import { loginScopes } from "./lib/auth.js";

const bin = fileURLToPath(new URL("../bin/knot.js", import.meta.url));
const pkg = JSON.parse(fs.readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { version: string };

type RpcCall = { name: string; arguments: Record<string, unknown> };

/** Runs the real CLI against a local mock server, in an empty folder with its own HOME. */
async function runCli(args: string[], reply: object) {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "knot-app-"));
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

test("every published and new command is registered", () => {
  const names = createProgram().commands.map((c) => c.name());
  for (const name of ["login", "logout", "whoami", "init", "seed", "sync", "doctor", "hook", "app", "watch", "drop", "ingest", "room"]) {
    assert.ok(names.includes(name), `knot ${name} must exist`);
  }
  const app = createProgram().commands.find((c) => c.name() === "app");
  assert.deepEqual(app?.commands.map((c) => c.name()).sort(), ["create", "list", "rotate"]);
});

test("version matches package.json", () => {
  assert.equal(createProgram().version(), pkg.version);
});

test("developer access is requested only when asked for", () => {
  assert.ok(!loginScopes().includes("knot:developer"));
  assert.ok(loginScopes(true).split(" ").includes("knot:developer"));
  assert.ok(loginScopes().split(" ").includes("rooms:read"));
  assert.ok(loginScopes().split(" ").includes("rooms:participate"));
});

test("app create sends one request and writes the env file", async () => {
  const res = await runCli(["app", "create", "--name", "Demo", "--write-env"], {
    result: {
      structuredContent: {
        status: "provisioned",
        product_id: "p1",
        name: "Demo",
        environment: "development",
        client_id: "partner-development:p1",
        secret: "knot_development_example",
        redirect_uris: ["http://localhost:3000/api/auth/callback/knot"],
      },
    },
  });
  assert.equal(res.code, 0, res.stderr);
  assert.deepEqual(res.calls, [
    {
      name: "knot_provision_developer_app",
      arguments: { name: "Demo", redirect_uris: ["http://localhost:3000/api/auth/callback/knot"], environment: "development" },
    },
  ]);
  assert.match(res.env, /NEXT_PUBLIC_KNOT_CLIENT_ID="partner-development:p1"/);
  assert.match(res.env, /KNOT_SECRET="knot_development_example"/);
});

test("app list sends one request", async () => {
  const res = await runCli(["app", "list"], { result: { structuredContent: { apps: [], total: 0 } } });
  assert.equal(res.code, 0, res.stderr);
  assert.deepEqual(res.calls, [{ name: "knot_list_developer_apps", arguments: {} }]);
});

test("app rotate sends one request and updates the secret", async () => {
  const res = await runCli(["app", "rotate", "--product-id", "p1", "--write-env"], {
    result: { structuredContent: { product_id: "p1", client_id: "c1", secret: "knot_development_new", previous_keys_revoked: false } },
  });
  assert.equal(res.code, 0, res.stderr);
  assert.deepEqual(res.calls, [
    { name: "knot_rotate_developer_credential", arguments: { product_id: "p1", revoke_previous: false } },
  ]);
  assert.match(res.env, /KNOT_SECRET="knot_development_new"/);
});

test("a missing developer permission tells the user how to fix it", async () => {
  const res = await runCli(["app", "list"], { error: { code: -32003, message: "Required capability is not granted." } });
  assert.equal(res.code, 1);
  assert.match(res.stderr, /knot login --developer/);
});

test("writeOrUpdateEnvFile updates one key and keeps the rest", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "knot-env-"));
  const file = path.join(dir, ".env.local");
  writeOrUpdateEnvFile(file, { OTHER: "keep", KNOT_SECRET: "one" });
  writeOrUpdateEnvFile(file, { KNOT_SECRET: "two" });
  assert.equal(fs.readFileSync(file, "utf8"), 'OTHER="keep"\nKNOT_SECRET="two"\n');
  fs.rmSync(dir, { recursive: true, force: true });
});
