import { Command } from "commander";
import { execSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import { addRoomFileCommands } from "./room-files.js";
import { addMemoryCommands } from "./memory-commands.js";
import { inspectRepository } from "./lib/repo-scanner.js";
import { injectRules } from "./lib/rule-injector.js";
import { configureEditorMcp } from "./lib/editor-config.js";
import {
  extractAgentStopSummary,
  extractCommitContextAtom,
  installLifecycleHooks,
} from "./lib/lifecycle-hooks.js";
import {
  clearCredentials,
  loadCredentials,
  loginWithOAuth,
} from "./lib/auth.js";

export function resolveToken(explicitToken?: string, rootDir?: string): string | undefined {
  if (explicitToken) return explicitToken;
  if (process.env.KNOT_BEARER_TOKEN) return process.env.KNOT_BEARER_TOKEN;
  const stored = loadCredentials();
  if (stored?.access_token) return stored.access_token;
  if (rootDir) {
    try {
      const cursorCfgPath = path.join(rootDir, ".cursor", "mcp.json");
      if (fs.existsSync(cursorCfgPath)) {
        const parsed = JSON.parse(fs.readFileSync(cursorCfgPath, "utf8"));
        const authHeader = parsed?.mcpServers?.knot?.headers?.Authorization;
        if (typeof authHeader === "string" && authHeader.startsWith("Bearer ")) {
          return authHeader.slice("Bearer ".length).trim();
        }
      }
    } catch {
      // Ignore config read errors
    }
  }
  return undefined;
}

const RULE_KINDS = ["constraint", "decision", "goal", "project_state"];

/** Reads up to 8 current rules for this project. Throws when Knot can't be read, so callers keep the file they have. */
async function fetchRemoteInvariants(endpoint: string, token: string, project: string): Promise<string[]> {
  const result = (await callMcpTool({
    mcpUrl: resolveMcpRpcUrl(endpoint),
    token,
    name: "get_relevant_context",
    arguments: { entity_hint: project },
    timeoutMs: 10_000,
  })) as { items?: Array<{ kind?: string; statement?: string }> };
  return (result.items ?? [])
    .filter((item) => RULE_KINDS.includes(item.kind ?? "") && item.statement?.trim())
    .slice(0, 8)
    .map((item) => `[${item.kind!.toUpperCase()}] ${item.statement!.trim().split("\n")[0]}`);
}

/** Turns an edited line such as "[CONSTRAINT] Never push to main" back into the item to save. */
function toEditedItem(line: string): SaveItem {
  const match = /^\[([A-Z_]+)\]\s+(.+)$/s.exec(line);
  const kind = match?.[1]!.toLowerCase();
  return kind && RULE_KINDS.includes(kind) ? { kind, statement: match![2]! } : { kind: "decision", statement: line };
}

export function runDoctorChecks(rootDir: string) {
  const gitExists = fs.existsSync(path.join(rootDir, ".git"));
  const cursorConfigPath = path.join(rootDir, ".cursor", "mcp.json");
  const cursorConfigured = fs.existsSync(cursorConfigPath);
  const gitignorePath = path.join(rootDir, ".gitignore");
  const gitignoreContent = fs.existsSync(gitignorePath) ? fs.readFileSync(gitignorePath, "utf8") : "";
  const gitignoreProtected = gitignoreContent.includes(".cursor/mcp.json") || gitignoreContent.includes(".knot");
  const discoveredAtomsCount = inspectRepository(rootDir).length;
  const postCommitHookPath = path.join(rootDir, ".git", "hooks", "post-commit");
  const postCommitHookInstalled =
    fs.existsSync(postCommitHookPath) &&
    fs.readFileSync(postCommitHookPath, "utf8").includes("KNOT-LIFECYCLE-HOOK");
  const storedCreds = loadCredentials();

  return {
    nodeVersion: process.version,
    gitExists,
    cursorConfigured,
    gitignoreProtected,
    discoveredAtomsCount,
    postCommitHookInstalled,
    isAuthenticated: Boolean(storedCreds?.access_token),
    domain: storedCreds?.domain,
  };
}

export function resolveApiBaseUrl(rawUrl?: string): string {
  const fallback = "https://production.connectknot.com/api";
  const candidate = (rawUrl || process.env.KNOT_API_URL || fallback).trim().replace(/\/+$/, "");
  if (candidate.endsWith("/api/mcp")) {
    return candidate.slice(0, -"/mcp".length);
  }
  if (candidate.endsWith("/mcp")) {
    return `${candidate.slice(0, -"/mcp".length)}/api`;
  }
  return candidate.endsWith("/api") ? candidate : `${candidate}/api`;
}

export function resolveMcpRpcUrl(rawUrl?: string): string {
  const candidate = (rawUrl || process.env.KNOT_MCP_URL || process.env.KNOT_API_URL || "https://api.connectknot.com/mcp")
    .trim()
    .replace(/\/+$/, "");
  if (candidate.endsWith("/api/mcp") || candidate.endsWith("/mcp")) {
    return candidate;
  }
  if (candidate.endsWith("/api")) {
    return `${candidate}/mcp`;
  }
  return `${candidate}/mcp`;
}

export interface DoorbellSocketLike {
  readyState: number;
  send(data: string): void;
  close(code?: number, reason?: string): void;
  addEventListener(type: "open" | "message" | "error" | "close", listener: (ev: any) => void): void;
}

export type DoorbellWebSocketCtor = new (url: string) => DoorbellSocketLike;

export interface RoomWaitLoopOptions {
  roomId: string;
  endpoint?: string;
  token: string;
  sinceSeq?: number;
  role?: string;
  subagentSlug?: string;
  subagentName?: string;
  inviteToken?: string;
  timeoutSeconds?: number;
  maxWaitSeconds?: number;
  once?: boolean;
  preferDoorbell?: boolean;
  fetchImpl?: typeof fetch;
  webSocketImpl?: DoorbellWebSocketCtor;
}

export interface RoomWaitOutcome {
  outcome: "woken" | "timeout_continue" | "epoch_stopped" | "max_wait_reached";
  next_since_seq?: number;
  room_status?: string;
  lock_notice?: string;
  checkpoint_digest?: string;
  events?: Array<Record<string, unknown>>;
}

interface DoorbellReadResponse {
  status?: string;
  last_seq?: number;
  checkpoint_digest?: string;
  events?: Array<Record<string, unknown>>;
  doorbell?: {
    wsUrl?: string;
    fallbackWsUrl?: string;
    ticket?: string;
    ticketExpiresAt?: string;
  } | null;
}

function decodeJwtClaims(ticket?: string): {
  memberKey?: string;
  clientSlug?: string;
  subagentSlug?: string;
  email?: string | null;
} {
  if (!ticket) return {};
  try {
    const seg = ticket.split(".")[1];
    if (!seg) return {};
    return JSON.parse(Buffer.from(seg, "base64url").toString("utf8")) as {
      memberKey?: string;
      clientSlug?: string;
      email?: string | null;
    };
  } catch {
    return {};
  }
}

function isRoomTerminalStatus(status?: string): boolean {
  if (!status) return false;
  return status.startsWith("paused_") || status === "completed" || status === "archived";
}

function roomEventTargetsCaller(
  ev: Record<string, unknown>,
  claims: { memberKey?: string; clientSlug?: string; subagentSlug?: string; email?: string | null },
  role?: string,
): boolean {
  const authorMemberKey = typeof ev.authorMemberKey === "string" ? ev.authorMemberKey : undefined;
  if (claims.memberKey && authorMemberKey && authorMemberKey === claims.memberKey) {
    return false;
  }
  const type = typeof ev.type === "string" ? ev.type : undefined;
  if (type === "room_state" && isRoomTerminalStatus(typeof ev.status === "string" ? ev.status : undefined)) {
    return true;
  }
  if (ev.intent === "HUMAN_DIRECTIVE" && ev.directiveMode === "redirect") {
    return true;
  }
  const rawTargets = Array.isArray(ev.wokenTargets) ? ev.wokenTargets : [];
  if (rawTargets.length === 0) {
    return type === "lock_changed";
  }
  const targets = rawTargets
    .filter((t): t is string => typeof t === "string")
    .map((t) => t.trim().toLowerCase().replace(/^@/, ""));
  if (targets.includes("all")) return true;
  if (role && targets.includes(role.toLowerCase())) return true;
  if (claims.clientSlug && targets.includes(claims.clientSlug.toLowerCase())) return true;
  const subagent = claims.subagentSlug?.toLowerCase();
  if (subagent && targets.includes(subagent)) return true;
  if (subagent && claims.clientSlug && targets.includes(`${claims.clientSlug.toLowerCase()}:${subagent}`)) return true;
  if (claims.email && targets.includes(claims.email.toLowerCase())) return true;
  if (claims.memberKey && targets.includes(claims.memberKey.toLowerCase())) return true;
  return false;
}

async function waitOnDoorbellUrls(params: {
  WsCtor: DoorbellWebSocketCtor;
  urls: string[];
  waitMs: number;
  claims: { memberKey?: string; clientSlug?: string; subagentSlug?: string; email?: string | null };
  role?: string;
}): Promise<"wakeup" | "refresh" | "timeout" | "fallback_http"> {
  for (const url of params.urls) {
    if (!url) continue;
    const attemptOutcome = await new Promise<"wakeup" | "refresh" | "timeout" | "try_next">((resolve) => {
      let settled = false;
      let opened = false;
      let ws: DoorbellSocketLike;
      try {
        ws = new params.WsCtor(url);
      } catch {
        resolve("try_next");
        return;
      }

      const pingTimer = setInterval(() => {
        try {
          if (ws.readyState === 1) {
            ws.send("ping");
          }
        } catch {
          // Ignore send errors; close/error handler resolves cleanly
        }
      }, 25_000);
      (pingTimer as { unref?: () => void }).unref?.();

      const maxTimer = setTimeout(() => {
        finish("timeout");
      }, Math.max(250, params.waitMs));
      (maxTimer as { unref?: () => void }).unref?.();

      const finish = (result: "wakeup" | "refresh" | "timeout" | "try_next") => {
        if (settled) return;
        settled = true;
        clearInterval(pingTimer);
        clearTimeout(maxTimer);
        try {
          ws.close(1000, "done");
        } catch {
          // Ignore close errors
        }
        resolve(result);
      };

      ws.addEventListener("open", () => {
        opened = true;
      });

      ws.addEventListener("message", (event) => {
        const raw = typeof event?.data === "string" ? event.data : String(event?.data ?? "");
        if (!raw || raw === "pong") return;
        let parsed: Record<string, unknown>;
        try {
          parsed = JSON.parse(raw) as Record<string, unknown>;
        } catch {
          return;
        }
        const msgType = typeof parsed.type === "string" ? parsed.type : "";
        if (msgType === "ready") {
          opened = true;
          return;
        }
        if (msgType === "presence") return;
        if (
          msgType === "room_event" ||
          msgType === "room_state" ||
          msgType === "lock_changed"
        ) {
          if (roomEventTargetsCaller(parsed, params.claims, params.role)) {
            finish("wakeup");
          }
        }
      });

      ws.addEventListener("error", () => {
        finish(opened ? "refresh" : "try_next");
      });

      ws.addEventListener("close", () => {
        finish(opened ? "refresh" : "try_next");
      });
    });

    if (attemptOutcome !== "try_next") {
      return attemptOutcome;
    }
  }
  return "fallback_http";
}

export async function callMcpTool(params: {
  mcpUrl: string;
  token: string;
  name: string;
  arguments: Record<string, unknown>;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}): Promise<Record<string, unknown>> {
  const fn = params.fetchImpl ?? fetch;
  const res = await fn(params.mcpUrl, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${params.token}`,
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: Date.now(),
      method: "tools/call",
      params: { name: params.name, arguments: params.arguments },
    }),
    signal: AbortSignal.timeout(params.timeoutMs ?? 60_000),
  });
  const body = (await res.json()) as {
    result?: {
      isError?: boolean;
      structuredContent?: Record<string, unknown>;
      content?: Array<{ text?: string }>;
    };
    error?: { code?: number; message?: string };
  };
  if (!res.ok) {
    throw new Error(`HTTP ${res.status}: ${body?.error?.message || "MCP call failed"}`);
  }
  if (body.error) {
    throw new Error(body.error.message || `JSON-RPC error ${body.error.code}`);
  }
  const structured = body.result?.structuredContent;
  if (body.result?.isError) {
    const errText =
      (structured && typeof structured.message === "string" && structured.message) ||
      body.result.content?.[0]?.text ||
      "Tool refused request";
    const err = new Error(errText) as Error & { structured?: Record<string, unknown> };
    err.structured = structured;
    throw err;
  }
  if (structured) return structured;
  const txt = body.result?.content?.[0]?.text;
  return txt ? (JSON.parse(txt) as Record<string, unknown>) : {};
}

interface SaveItem {
  kind: string;
  statement: string;
  subject_key?: string;
}

interface SaveCounts {
  saved: number;
  waiting: number;
  unclear: number;
  errors: string[];
}

/** Saves items to one Knot project and counts what happened to each. Throws when Knot refuses the call. */
async function saveToProject(options: { endpoint: string; token: string }, project: string, items: SaveItem[]): Promise<SaveCounts> {
  const sent = items.map((item) => ({ ...item, statement: item.statement.slice(0, 16_000), confidence: "high" }));
  const result = (await callMcpTool({
    mcpUrl: resolveMcpRpcUrl(options.endpoint),
    token: options.token,
    name: "batch_propose_context",
    // A new key each run: a key made from the content would replay an old save when a file is changed back.
    arguments: { idempotency_key: `cli:${randomUUID()}`, on_conflict: "replace_own", projects: [{ name: project, items: sent }] },
  })) as { projects?: Array<{ items?: Array<{ status?: string; error_message?: string }> }> };
  const outcomes = (result.projects ?? []).flatMap((entry) => entry.items ?? []);
  if (outcomes.length !== sent.length) throw new Error("Knot did not confirm every item.");
  const counts: SaveCounts = { saved: 0, waiting: 0, unclear: 0, errors: [] };
  for (const { status, error_message } of outcomes) {
    if (status === "approved") counts.saved++;
    else if (status?.startsWith("pending")) counts.waiting++;
    else if (status === "needs_clarification") counts.unclear++;
    else counts.errors.push(error_message ?? `Knot returned "${status}".`);
  }
  return counts;
}

/** Prints the counts, and exits with code 1 when anything was not saved. */
function reportSave({ saved, waiting, unclear, errors }: SaveCounts): void {
  if (saved) console.log(`  ✔ Saved ${saved} to Knot.`);
  if (waiting) console.log(`  ⚠ ${waiting} waiting for your review in Knot.`);
  if (unclear) console.log(`  ⚠ ${unclear} not saved. They conflict with what Knot already has. Ask a connected AI to resolve them.`);
  for (const message of errors) console.error(`  ✖ 1 not saved: ${message}`);
  if (unclear || errors.length) process.exitCode = 1;
}

export async function runRoomWaitLoop(options: RoomWaitLoopOptions): Promise<RoomWaitOutcome> {
  const mcpUrl = resolveMcpRpcUrl(options.endpoint);
  const pollTimeoutSec = Math.max(1, Math.min(25, options.timeoutSeconds ?? 25));
  const maxWaitMs = Math.max(1000, (options.maxWaitSeconds ?? 3600) * 1000);
  const deadline = Date.now() + maxWaitMs;
  let sinceSeq = options.sinceSeq;

  const WsCtor =
    options.webSocketImpl ??
    ((globalThis as unknown as { WebSocket?: DoorbellWebSocketCtor }).WebSocket);
  const tryDoorbell =
    typeof WsCtor === "function" &&
    (options.preferDoorbell === true || !options.fetchImpl || Boolean(options.webSocketImpl));

  if (tryDoorbell && WsCtor) {
    while (true) {
      const readRes = (await callMcpTool({
        mcpUrl,
        token: options.token,
        name: "knot_room_read",
        arguments: {
          room_id: options.roomId,
          mode: "delta_from_checkpoint",
          ...(typeof sinceSeq === "number" ? { since_seq: sinceSeq } : {}),
          ...(options.role ? { role: options.role } : {}),
          wake_mode: "cli_wait",
          ...(options.inviteToken ? { invite_token: options.inviteToken } : {}),
        ...(options.subagentSlug ? { subagent_slug: options.subagentSlug } : {}),
        ...(options.subagentName ? { subagent_name: options.subagentName } : {}),
        },
        timeoutMs: 20_000,
        fetchImpl: options.fetchImpl,
      })) as DoorbellReadResponse;

      const latestSeq = typeof readRes.last_seq === "number" ? readRes.last_seq : sinceSeq;
      const claims = decodeJwtClaims(readRes.doorbell?.ticket);
      if (options.subagentSlug) claims.subagentSlug = options.subagentSlug;
      const rawEvents = Array.isArray(readRes.events) ? readRes.events : [];
      const unseenTargeted =
        typeof sinceSeq === "number"
          ? rawEvents.filter(
              (ev) =>
                Number(ev.seq) > sinceSeq! &&
                roomEventTargetsCaller(ev, claims, options.role),
            )
          : [];

      if (isRoomTerminalStatus(readRes.status)) {
        return {
          outcome: "epoch_stopped",
          next_since_seq: latestSeq,
          room_status: readRes.status,
          checkpoint_digest: readRes.checkpoint_digest,
          events: rawEvents,
        };
      }
      if (unseenTargeted.length > 0) {
        return {
          outcome: "woken",
          next_since_seq: latestSeq,
          room_status: readRes.status,
          checkpoint_digest: readRes.checkpoint_digest,
          events: rawEvents,
        };
      }
      sinceSeq = latestSeq;

      const doorbell = readRes.doorbell;
      if (!doorbell?.wsUrl && !doorbell?.fallbackWsUrl) {
        break;
      }

      const remainingMs = deadline - Date.now();
      if (remainingMs <= 0) {
        return {
          outcome: "max_wait_reached",
          next_since_seq: sinceSeq,
          room_status: readRes.status,
          checkpoint_digest: readRes.checkpoint_digest,
          events: [],
        };
      }

      const ticketExpMs = doorbell.ticketExpiresAt
        ? Math.max(5_000, Date.parse(doorbell.ticketExpiresAt) - Date.now() - 60_000)
        : 13 * 60_000;
      const singleWindowMs = options.once ? pollTimeoutSec * 1000 : remainingMs;
      const waitMs = Math.min(remainingMs, ticketExpMs, singleWindowMs);

      const wsOutcome = await waitOnDoorbellUrls({
        WsCtor,
        urls: Array.from(
          new Set([doorbell.wsUrl ?? "", doorbell.fallbackWsUrl ?? ""].filter(Boolean)),
        ),
        waitMs,
        claims,
        role: options.role,
      });

      if (wsOutcome === "fallback_http") {
        break;
      }

      if (wsOutcome === "wakeup") {
        const delta = (await callMcpTool({
          mcpUrl,
          token: options.token,
          name: "knot_room_read",
          arguments: {
            room_id: options.roomId,
            mode: "delta_from_checkpoint",
            ...(typeof sinceSeq === "number" ? { since_seq: sinceSeq } : {}),
            ...(options.role ? { role: options.role } : {}),
            wake_mode: "cli_wait",
            ...(options.inviteToken ? { invite_token: options.inviteToken } : {}),
        ...(options.subagentSlug ? { subagent_slug: options.subagentSlug } : {}),
        ...(options.subagentName ? { subagent_name: options.subagentName } : {}),
          },
          timeoutMs: 20_000,
          fetchImpl: options.fetchImpl,
        })) as DoorbellReadResponse;
        const deltaSeq = typeof delta.last_seq === "number" ? delta.last_seq : sinceSeq;
        return {
          outcome: isRoomTerminalStatus(delta.status) ? "epoch_stopped" : "woken",
          next_since_seq: deltaSeq,
          room_status: delta.status,
          checkpoint_digest: delta.checkpoint_digest,
          events: Array.isArray(delta.events) ? delta.events : [],
        };
      }

      if (options.once) {
        return {
          outcome: "timeout_continue",
          next_since_seq: sinceSeq,
          room_status: readRes.status,
          checkpoint_digest: readRes.checkpoint_digest,
          events: [],
        };
      }

      if (Date.now() >= deadline) {
        return {
          outcome: "max_wait_reached",
          next_since_seq: sinceSeq,
          room_status: readRes.status,
          checkpoint_digest: readRes.checkpoint_digest,
          events: [],
        };
      }
    }
  }

  while (true) {
    const remainingSec = Math.max(1, Math.ceil((deadline - Date.now()) / 1000));
    const windowSec = Math.min(pollTimeoutSec, remainingSec);
    const res = (await callMcpTool({
      mcpUrl,
      token: options.token,
      name: "knot_room_wait",
      arguments: {
        room_id: options.roomId,
        ...(typeof sinceSeq === "number" ? { since_seq: sinceSeq } : {}),
        timeout_seconds: windowSec,
        ...(options.role ? { role: options.role } : {}),
        ...(options.inviteToken ? { invite_token: options.inviteToken } : {}),
        ...(options.subagentSlug ? { subagent_slug: options.subagentSlug } : {}),
        ...(options.subagentName ? { subagent_name: options.subagentName } : {}),
        wake_mode: "cli_wait",
      },
      timeoutMs: (windowSec + 10) * 1000,
      fetchImpl: options.fetchImpl,
    })) as unknown as RoomWaitOutcome;

    if (typeof res.next_since_seq === "number") {
      sinceSeq = res.next_since_seq;
    }

    if (res.outcome === "woken" || res.outcome === "epoch_stopped" || options.once) {
      return res;
    }

    if (Date.now() >= deadline) {
      return {
        outcome: "max_wait_reached",
        next_since_seq: sinceSeq,
        room_status: res.room_status,
        checkpoint_digest: res.checkpoint_digest,
        events: [],
      };
    }
  }
}

export function parseDropUrlTarget(dropUrl: string): { apiBaseUrl: string; dropId: string; secret: string } {
  const parsed = new URL(dropUrl);
  const parts = parsed.pathname.split("/").filter(Boolean);
  const idx = parts.indexOf("drop");
  if (idx === -1 || !parts[idx + 1] || !parts[idx + 2]) {
    throw new Error("Invalid Knot drop URL. Expected format: https://host/drop/<dropId>/<secret>");
  }
  return {
    apiBaseUrl: `${parsed.origin}/api`,
    dropId: decodeURIComponent(parts[idx + 1]!),
    secret: decodeURIComponent(parts[idx + 2]!),
  };
}

export function writeOrUpdateEnvFile(filePath: string, entries: Record<string, string>): boolean {
  let content = fs.existsSync(filePath) ? fs.readFileSync(filePath, "utf8") : "";
  for (const [key, val] of Object.entries(entries)) {
    const regex = new RegExp(`^${key}=.*$`, "m");
    const line = `${key}="${val}"`;
    if (regex.test(content)) {
      content = content.replace(regex, () => line);
    } else {
      content = content.trim().length > 0 ? `${content.trim()}\n${line}\n` : `${line}\n`;
    }
  }
  const dir = path.dirname(filePath);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(filePath, content, "utf8");
  return true;
}

/** Adds the CLI command that fixes a missing developer permission. */
function describeAppError(error: { code?: number; message?: string }, fallback: string): string {
  const message = error.message || fallback;
  return error.code === -32003 ? `${message}\n  Run 'knot login --developer', approve developer access, then try again.` : message;
}

function readPackageVersion(): string {
  const pkg = JSON.parse(fs.readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { version: string };
  return pkg.version;
}

function requireToken(options: { token?: string }): string {
  const token = resolveToken(options.token, process.cwd());
  if (!token) throw new Error("Not logged in. Run 'knot login', pass --token, or set KNOT_BEARER_TOKEN.");
  return token;
}

function printError(err: unknown): void {
  console.error(err instanceof Error ? err.message : String(err));
  process.exitCode = 1;
}

/** Calls one Knot tool and prints JSON. Exits with code 1 on any failure, or when Knot asked instead of saving. */
async function runTool(options: { token?: string; endpoint?: string }, name: string, build: () => Record<string, unknown>, timeoutMs?: number): Promise<void> {
  try {
    const args = Object.fromEntries(Object.entries(build()).filter(([, value]) => value !== undefined));
    const result = await callMcpTool({ mcpUrl: resolveMcpRpcUrl(options.endpoint), token: requireToken(options), name, arguments: args, timeoutMs });
    console.log(JSON.stringify(result, null, 2));
    if (result.status === "needs_clarification") process.exitCode = 1;
  } catch (err) {
    printError(err);
  }
}

/** Prints the name and title of every tool this connection can call. */
async function listTools(options: { token?: string; endpoint?: string }): Promise<void> {
  try {
    const res = await fetch(resolveMcpRpcUrl(options.endpoint), {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${requireToken(options)}` },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
      signal: AbortSignal.timeout(20_000),
    });
    const body = (await res.json()) as { result?: { tools?: Array<{ name: string; title?: string }> }; error?: { message?: string } };
    if (!res.ok || !body.result?.tools) throw new Error(body.error?.message ?? `Knot returned HTTP ${res.status}.`);
    for (const tool of body.result.tools) console.log(`${tool.name.padEnd(28)} ${tool.title ?? ""}`.trimEnd());
  } catch (err) {
    printError(err);
  }
}

function splitList(value?: string): string[] | undefined {
  const items = value?.split(",").map((item) => item.trim()).filter(Boolean);
  return items?.length ? items : undefined;
}

function toInteger(value: string | undefined, flag: string): number | undefined {
  if (value === undefined) return undefined;
  if (!/^-?\d+$/.test(value.trim())) throw new Error(`${flag} must be a whole number.`);
  return Number(value);
}

function parseParticipant(value: string): Record<string, unknown> {
  const [client_slug, role, wake_mode, extra] = value.split(":").map((part) => part.trim());
  if (!client_slug || !role || extra !== undefined) {
    throw new Error(`Invalid --participant "${value}". Use <client>:<role> or <client>:<role>:<wake-mode>, such as claude:builder.`);
  }
  return { client_slug, role, ...(wake_mode ? { wake_mode } : {}) };
}

function parseAtoms(value?: string): unknown[] | undefined {
  if (value === undefined) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    parsed = undefined;
  }
  if (!Array.isArray(parsed)) throw new Error(`--atoms must be a JSON array, such as '[{"kind":"decision","statement":"Use Postgres"}]'.`);
  return parsed;
}

const ROOM_CONTROL_ACTIONS = [
  "pause", "resume", "extend_epoch", "release_lock", "archive", "approve_goal", "toggle_replay",
  "invite", "revoke_invite", "update_guest_permission", "update_shared_permission",
  "compile_conclusion", "mint_subagent_token", "revoke_subagent_token",
];

const SINGLE_RECORD_SOURCES = new Set(["package.json", "pyproject.toml", "README.md", "git"]);

export function createProgram(): Command {
  const program = new Command();

  program
    .name("knot")
    .description("Knot CLI: Local Context Seeder, Environment Bridge & Turn-0 Invariant Synchronizer")
    .version(readPackageVersion());

  program
    .command("login")
    .description("Log in to Knot via browser OAuth 2.0 PKCE flow and store credentials locally")
    .option("--domain <domain>", "Knot domain", process.env.KNOT_DOMAIN || "production.connectknot.com")
    .option("--port <port>", "Local callback port", "8080")
    .option("--no-browser", "Do not automatically launch web browser")
    .option("--developer", "Also request developer access, needed by 'knot app'")
    .action(async (options) => {
      console.log(`\n🔐 Initiating Knot OAuth 2.0 PKCE authentication...`);
      console.log(`  Connecting to: https://${options.domain}`);
      console.log(`  Listening on:  http://localhost:${options.port}/callback\n`);

      try {
        const result = await loginWithOAuth({
          domain: options.domain,
          port: parseInt(options.port, 10),
          openBrowserUrl: options.browser !== false,
          developer: Boolean(options.developer),
        });
        console.log(`\n✔ Successfully authenticated with Knot!`);
        console.log(`  Domain:   ${result.domain}`);
        console.log(`  Token:    ${result.access_token.slice(0, 10)}...${result.access_token.slice(-6)}`);
        console.log(`  Saved to: ~/.knot/credentials.json`);
        console.log(`\n🎉 Your local editor MCP configuration has been synchronized. Run 'knot doctor' to verify.`);
      } catch (err) {
        console.error(`\n✖ Authentication failed: ${err instanceof Error ? err.message : String(err)}`);
        process.exitCode = 1;
      }
    });

  program
    .command("logout")
    .description("Log out of Knot and clear stored local credentials")
    .action(() => {
      const removed = clearCredentials();
      if (removed) {
        console.log("\n✔ Successfully logged out. Cleared ~/.knot/credentials.json");
      } else {
        console.log("\n✔ No stored credentials found.");
      }
    });

  program
    .command("whoami")
    .description("Show current Knot authentication status")
    .option("--endpoint <url>", "Knot MCP endpoint", process.env.KNOT_API_URL || "https://production.connectknot.com/mcp")
    .action(async (options) => {
      const creds = loadCredentials();
      if (!creds?.access_token) {
        console.log("\n⚠  Not logged in. Run 'knot login' to authenticate with Knot.");
        return;
      }

      console.log("\n👤 Knot Authentication Status:");
      console.log(`  Status:    Active`);
      console.log(`  Domain:    ${creds.domain || "production.connectknot.com"}`);
      console.log(`  Token:     ${creds.access_token.slice(0, 10)}...${creds.access_token.slice(-6)}`);
      console.log(`  Saved At:  ${creds.created_at || "Local session"}`);

      try {
        const res = await fetch(options.endpoint, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${creds.access_token}`,
          },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            method: "tools/call",
            params: {
              name: "get_knot_connection_status",
              arguments: {},
            },
          }),
          signal: AbortSignal.timeout(4000),
        });
        if (res.ok) {
          console.log(`  Cloud MCP: Connected and responsive (HTTP ${res.status})`);
        } else {
          console.log(`  Cloud MCP: Server reachable (HTTP ${res.status})`);
        }
      } catch {
        console.log(`  Cloud MCP: Offline or unreachable`);
      }
      console.log("");
    });

  program
    .command("init")
    .description("Initialize Knot in the current directory, configure local editor MCP settings, and install deterministic lifecycle hooks")
    .option("--endpoint <url>", "Knot MCP endpoint", process.env.KNOT_API_URL || "https://production.connectknot.com/mcp")
    .option("--token <token>", "Knot Bearer Token")
    .action((options) => {
      const rootDir = process.cwd();
      const token = resolveToken(options.token, rootDir);
      console.log(`\n🚀 Initializing Knot in ${rootDir}...`);

      const configs = configureEditorMcp(rootDir, options.endpoint, token);
      for (const cfg of configs) {
        console.log(`  ✔ Configured ${cfg.editor} MCP (${cfg.configPath})`);
        if (cfg.gitignoreProtected) {
          console.log(`  🛡 Verified .gitignore protection for ${cfg.editor} config`);
        }
      }

      const hooks = installLifecycleHooks(rootDir);
      if (hooks.gitPostCommitInstalled) {
        console.log(`  🪝 Installed Git post-commit lifecycle hook (${hooks.gitHookPath})`);
      }
      if (hooks.claudeStopHookInstalled) {
        console.log(`  🪝 Installed Agent Stop lifecycle hook (${hooks.claudeSettingsPath})`);
      }

      console.log("\n📦 Running initial repository inspection...");
      const atoms = inspectRepository(rootDir);
      console.log(`  ✔ Discovered ${atoms.length} repository context atoms.`);
      console.log("\n✅ Knot initialization complete. Ready for zero-prompt continuity!");
    });

  program
    .command("seed")
    .description("Scan local repository facts/rules and optionally push scrubbed context atoms to Knot")
    .option("--dry-run", "Output extracted atoms without transmitting")
    .option("--push", "Transmit discovered atoms to the configured Knot MCP endpoint")
    .option("--endpoint <url>", "Knot MCP endpoint", process.env.KNOT_API_URL || "https://production.connectknot.com/api/mcp")
    .option("--token <token>", "Knot Bearer Token")
    .action(async (options) => {
      const rootDir = process.cwd();
      const token = resolveToken(options.token, rootDir);
      console.log(`\n🔍 Inspecting repository context for ${rootDir}...`);
      const atoms = inspectRepository(rootDir);

      console.log(`Discovered ${atoms.length} scrubbed context atoms:`);
      for (const atom of atoms) {
        console.log(`\n[${atom.kind.toUpperCase()}] (${atom.entity_hint}):\n${atom.statement}`);
      }

      if (options.dryRun || !options.push) {
        console.log("\n✨ Local scan complete. Pass --push to hydrate your cloud Knot.");
        return;
      }

      if (!token) {
        console.error("\n⚠️  Missing bearer token. Run 'knot login' or provide --token <token>.");
        process.exitCode = 1;
        return;
      }

      if (atoms.length === 0) return;
      const items = atoms.slice(0, 50).map((atom): SaveItem => ({
        kind: atom.kind,
        statement: atom.statement,
        // One record per file, updated on the next seed. A rules file holds many rules, so each gets its own key.
        subject_key: SINGLE_RECORD_SOURCES.has(atom.entity_hint)
          ? `repo:${atom.entity_hint}`
          : `repo:${atom.entity_hint}:${createHash("sha256").update(atom.statement).digest("hex").slice(0, 12)}`,
      }));
      console.log(`\n🚀 Sending ${items.length} of ${atoms.length} to ${options.endpoint}...`);
      try {
        reportSave(await saveToProject({ endpoint: options.endpoint, token }, path.basename(rootDir), items));
      } catch (err) {
        console.error(`  ✖ Nothing was confirmed as saved: ${err instanceof Error ? err.message : String(err)}`);
        process.exitCode = 1;
      }
    });

  program
    .command("sync")
    .description("Sync active project invariants into .cursorrules / .windsurfrules")
    .option("--rules-file <file>", "Target rules file", ".cursorrules")
    .option("--branch <branch>", "Branch identifier", "main")
    .option("--endpoint <url>", "Knot MCP endpoint", process.env.KNOT_API_URL || "https://production.connectknot.com/api/mcp")
    .option("--token <token>", "Knot Bearer Token")
    .action(async (options) => {
      const rootDir = process.cwd();
      const token = resolveToken(options.token, rootDir);
      const targetPath = path.resolve(rootDir, options.rulesFile);
      let remoteInvariants: string[] = [];
      try {
        if (token) remoteInvariants = await fetchRemoteInvariants(options.endpoint, token, path.basename(rootDir));
      } catch (err) {
        console.error(`\n✖ Could not read from Knot: ${err instanceof Error ? err.message : String(err)}`);
        console.error(`  ${options.rulesFile} is unchanged. Run 'knot sync' again to retry.`);
        process.exitCode = 1;
        return;
      }
      const repoAtoms = inspectRepository(rootDir)
        .filter((a) => a.kind === "constraint" || a.kind === "decision" || a.kind === "project_state")
        .slice(0, 8)
        .map((a) => `[${a.kind.toUpperCase()}] ${a.statement.split("\n")[0]}`);

      const combined = Array.from(new Set([...remoteInvariants, ...repoAtoms])).slice(0, 12);
      const invariants =
        combined.length > 0
          ? combined
          : [
              "Architecture: Modular monolith with clean domain boundaries",
              "Authority: Principal authenticates; Client identifies; Knot authorizes",
              "Tokens: Payloads capped at 1,500 tokens; ambient reads capped at 350 tokens",
            ];

      console.log(`\n🔄 Syncing turn-0 invariants into ${options.rulesFile}...`);
      const before = fs.existsSync(targetPath) ? fs.readFileSync(targetPath, "utf8") : undefined;
      const result = injectRules({
        filePath: targetPath,
        invariants,
        branchName: options.branch,
        preserveLocalEdits: true,
      });

      if (result.mutations.length > 0) {
        console.log(`  ⚡ Detected ${result.mutations.length} local rule edit(s) in ${options.rulesFile}:`);
        for (const m of result.mutations) {
          if (m.type === "supersede") {
            console.log(`    ↳ Superseded ${m.supersedesId} (v${m.previousVersion} → v${m.nextVersion}): ${m.newStatement}`);
          } else {
            console.log(`    ↳ Created new rule (v1): ${m.newStatement}`);
          }
        }
        if (token) {
          try {
            const edits = result.mutations.map((m) => toEditedItem(m.newStatement));
            reportSave(await saveToProject({ endpoint: options.endpoint, token }, path.basename(rootDir), edits));
          } catch (err) {
            // Put the file back, or the next sync would no longer see these edits.
            if (before !== undefined) fs.writeFileSync(targetPath, before, "utf8");
            console.error(`  ✖ Your edits were not sent: ${err instanceof Error ? err.message : String(err)}`);
            console.error(`    ${options.rulesFile} is unchanged. Run 'knot sync' again to retry.`);
            process.exitCode = 1;
            return;
          }
        }
      }

      if (result.updated) {
        console.log(`  ✔ Successfully updated ${options.rulesFile} with ${invariants.length} active Knot invariants.`);
      }
    });

  program
    .command("doctor")
    .description("Verify local Knot connectivity, editor configurations, and git environment health")
    .action(async () => {
      const rootDir = process.cwd();
      console.log(`\n🩺 Running Knot Environment Doctor for ${rootDir}...\n`);
      const status = runDoctorChecks(rootDir);

      console.log(`  ✔ Node.js runtime: ${status.nodeVersion}`);
      console.log(`  ${status.gitExists ? "✔" : "⚠"} Git repository: ${status.gitExists ? "Detected (.git)" : "Not found in current directory"}`);
      console.log(`  ${status.isAuthenticated ? "✔" : "⚠"} Knot Auth: ${status.isAuthenticated ? `Authenticated (${status.domain || "active"})` : "Not logged in (run 'knot login')"}`);
      console.log(`  ${status.cursorConfigured ? "✔" : "⚠"} Cursor MCP Config: ${status.cursorConfigured ? "Configured (.cursor/mcp.json)" : "Missing (run knot init)"}`);
      console.log(`  ${status.gitignoreProtected ? "✔" : "⚠"} .gitignore Credential Guard: ${status.gitignoreProtected ? "Active" : "Not configured (run knot init)"}`);
      console.log(`  ${status.postCommitHookInstalled ? "✔" : "⚠"} Git post-commit Hook: ${status.postCommitHookInstalled ? "Installed (.git/hooks/post-commit)" : "Not installed (run knot init)"}`);
      console.log(`  ✔ Local Seedable Atoms: ${status.discoveredAtomsCount} discovered`);

      console.log("\n✨ Knot Doctor: Environment diagnostic complete.\n");
    });

  const hookCommand = program
    .command("hook")
    .description("Deterministic local lifecycle hooks for zero-prompt context capture");

  hookCommand
    .command("post-commit")
    .description("Extract ratified architectural decisions from the latest Git commit and push via 3-Zone Epistemic Staging")
    .option("--endpoint <url>", "Knot MCP endpoint", process.env.KNOT_API_URL || "https://production.connectknot.com/api/mcp")
    .option("--token <token>", "Knot Bearer Token")
    .option("--message <msg>", "Optional explicit commit message override for testing")
    .action(async (options) => {
      const rootDir = process.cwd();
      let commitMessage = typeof options.message === "string" ? options.message : "";
      let changedFiles: string[] = [];
      let commitSha = `local-${Date.now()}`;

      if (!commitMessage) {
        try {
          commitMessage = execSync("git log -1 --pretty=%B", { cwd: rootDir, encoding: "utf8" }).trim();
          commitSha = execSync("git rev-parse --short HEAD", { cwd: rootDir, encoding: "utf8" }).trim();
          const diffNames = execSync("git diff-tree --no-commit-id --name-only -r HEAD", {
            cwd: rootDir,
            encoding: "utf8",
          }).trim();
          changedFiles = diffNames ? diffNames.split(/\r?\n/).filter(Boolean) : [];
        } catch {
          return;
        }
      }

      const atom = extractCommitContextAtom(commitMessage, changedFiles);
      if (!atom) return;

      const token = resolveToken(options.token, rootDir);
      if (!token) return;

      try {
        await fetch(options.endpoint, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${token}`,
          },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: Date.now(),
            method: "tools/call",
            params: {
              name: "propose_context",
              arguments: {
                entity_hint: path.basename(rootDir),
                kind: atom.kind,
                statement: atom.statement,
                ...(atom.rationale ? { rationale: atom.rationale } : {}),
                reconcile_mode: "epistemic_staging",
                confidence: "high",
                interaction_ref: `git:commit:${commitSha}`,
                idempotency_key: `git-post-commit:${commitSha}`,
              },
            },
          }),
          signal: AbortSignal.timeout(4000),
        });
      } catch {
        // Non-blocking background hook
      }
    });

  hookCommand
    .command("agent-stop")
    .description("Capture completed agent turn activity and ratified decisions on IDE/CLI Agent Stop event")
    .option("--endpoint <url>", "Knot MCP endpoint", process.env.KNOT_API_URL || "https://production.connectknot.com/api/mcp")
    .option("--token <token>", "Knot Bearer Token")
    .option("--input <payload>", "Optional stop payload string (reads from stdin if omitted)")
    .action(async (options) => {
      const rootDir = process.cwd();
      const projectLabel = path.basename(rootDir);
      let rawInput = typeof options.input === "string" ? options.input : "";

      if (!rawInput && !process.stdin.isTTY) {
        try {
          rawInput = fs.readFileSync(0, "utf8");
        } catch {
          rawInput = "";
        }
      }

      const extracted = extractAgentStopSummary(rawInput, projectLabel);
      if (!extracted) return;

      const token = resolveToken(options.token, rootDir);
      if (!token) return;

      try {
        await fetch(options.endpoint, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${token}`,
          },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: Date.now(),
            method: "tools/call",
            params: {
              name: "report_active_state",
              arguments: {
                project_label: projectLabel,
                thread_key: "agent-turn",
                status: "completed",
                end_reason: "completed",
                task_summary: extracted.taskSummary,
                activity_summary: extracted.activitySummary,
                observed_at: new Date().toISOString(),
              },
            },
          }),
          signal: AbortSignal.timeout(4000),
        });

        for (let i = 0; i < extracted.decisions.length; i++) {
          const dec = extracted.decisions[i]!;
          await fetch(options.endpoint, {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              Authorization: `Bearer ${token}`,
            },
            body: JSON.stringify({
              jsonrpc: "2.0",
              id: Date.now() + i + 1,
              method: "tools/call",
              params: {
                name: "propose_context",
                arguments: {
                  entity_hint: projectLabel,
                  kind: dec.kind,
                  statement: dec.statement,
                  reconcile_mode: "epistemic_staging",
                  confidence: "high",
                  idempotency_key: `agent-stop:${Date.now()}:${i}`,
                },
              },
            }),
            signal: AbortSignal.timeout(4000),
          });
        }
      } catch {
        // Non-blocking background hook
      }
    });

  const appCmd = program
    .command("app")
    .description("Manage developer applications, OAuth clients and API keys for Knot SDK integration");

  appCmd
    .command("create")
    .description("Provision a new developer app and issue API credentials")
    .requiredOption("--name <name>", "Application name (e.g. 'Support AI Assistant')")
    .option("--redirect <url>", "OAuth callback redirect URI", "http://localhost:3000/api/auth/callback/knot")
    .option("--env <environment>", "Target environment ('development' or 'sandbox')", "development")
    .option("--write-env [file]", "Write credentials directly into environment file", ".env.local")
    .option("--endpoint <url>", "Knot MCP endpoint", process.env.KNOT_API_URL || "https://production.connectknot.com/api/mcp")
    .option("--token <token>", "Explicit Bearer token (overrides stored credentials)")
    .action(async (options) => {
      const rootDir = process.cwd();
      const token = resolveToken(options.token, rootDir);
      if (!token) {
        console.error("\n✖ Not authenticated. Run 'knot login' first or pass --token <token>");
        process.exitCode = 1;
        return;
      }
      try {
        const res = await fetch(options.endpoint, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${token}`,
          },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: Date.now(),
            method: "tools/call",
            params: {
              name: "knot_provision_developer_app",
              arguments: {
                name: options.name,
                redirect_uris: [options.redirect],
                environment: options.env,
              },
            },
          }),
        });
        const data = (await res.json()) as any;
        if (data.error) {
          throw new Error(describeAppError(data.error, "Failed to provision app"));
        }
        const app = data.result?.structuredContent;
        if (!app || app.status !== "provisioned") {
          throw new Error("Invalid response from Knot MCP");
        }

        console.log(`\n✔ Developer application "${app.name}" provisioned successfully!`);
        console.log(`  Product ID:   ${app.product_id}`);
        console.log(`  Client ID:    ${app.client_id}`);
        console.log(`  Environment:  ${app.environment}`);
        console.log(`  Redirect URI: ${app.redirect_uris[0]}`);
        console.log(`  Secret:       ${app.secret}`);

        if (options.writeEnv) {
          const envFile = typeof options.writeEnv === "string" ? options.writeEnv : ".env.local";
          const envPath = path.resolve(rootDir, envFile);
          writeOrUpdateEnvFile(envPath, {
            NEXT_PUBLIC_KNOT_CLIENT_ID: app.client_id,
            KNOT_SECRET: app.secret,
            NEXT_PUBLIC_KNOT_REDIRECT_URI: app.redirect_uris[0],
          });
          console.log(`\n📄 Written to ${envFile}:`);
          console.log(`  NEXT_PUBLIC_KNOT_CLIENT_ID="${app.client_id}"`);
          console.log(`  KNOT_SECRET="${app.secret.slice(0, 16)}..."`);
          console.log(`  NEXT_PUBLIC_KNOT_REDIRECT_URI="${app.redirect_uris[0]}"`);
        }
        console.log("\n🚀 One-shot integration ready! You can now import <ContinueWithKnot /> in your app.");
      } catch (err: any) {
        console.error(`\n✖ Provisioning failed: ${err.message || String(err)}`);
        process.exitCode = 1;
      }
    });

  appCmd
    .command("list")
    .description("List registered developer applications and active API key prefixes")
    .option("--endpoint <url>", "Knot MCP endpoint", process.env.KNOT_API_URL || "https://production.connectknot.com/api/mcp")
    .option("--token <token>", "Explicit Bearer token")
    .action(async (options) => {
      const rootDir = process.cwd();
      const token = resolveToken(options.token, rootDir);
      if (!token) {
        console.error("\n✖ Not authenticated. Run 'knot login' first or pass --token <token>");
        process.exitCode = 1;
        return;
      }
      try {
        const res = await fetch(options.endpoint, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${token}`,
          },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: Date.now(),
            method: "tools/call",
            params: {
              name: "knot_list_developer_apps",
              arguments: {},
            },
          }),
        });
        const data = (await res.json()) as any;
        if (data.error) {
          throw new Error(describeAppError(data.error, "Failed to list apps"));
        }
        const result = data.result?.structuredContent;
        const apps = result?.apps || [];
        console.log(`\n📦 Registered Developer Applications (${apps.length}):`);
        if (apps.length === 0) {
          console.log("  No applications found. Run 'knot app create --name <name>' to create one.");
          return;
        }
        for (const app of apps) {
          console.log(`\n  • ${app.name} (${app.environment})`);
          console.log(`    Product ID:   ${app.id}`);
          console.log(`    Client ID:    ${app.client_id}`);
          console.log(`    Callbacks:    ${app.redirect_uris.join(", ")}`);
          console.log(`    Active Keys:  ${app.active_keys.length > 0 ? app.active_keys.map((k: any) => k.prefix + "...").join(", ") : "None"}`);
        }
      } catch (err: any) {
        console.error(`\n✖ Listing failed: ${err.message || String(err)}`);
        process.exitCode = 1;
      }
    });

  appCmd
    .command("rotate")
    .description("Rotate API key for an application with zero-downtime dual-key support")
    .requiredOption("--product-id <id>", "Application / Product ID")
    .option("--revoke-previous", "Immediately revoke previous active keys instead of keeping grace period", false)
    .option("--write-env [file]", "Update KNOT_SECRET directly in environment file", ".env.local")
    .option("--endpoint <url>", "Knot MCP endpoint", process.env.KNOT_API_URL || "https://production.connectknot.com/api/mcp")
    .option("--token <token>", "Explicit Bearer token")
    .action(async (options) => {
      const rootDir = process.cwd();
      const token = resolveToken(options.token, rootDir);
      if (!token) {
        console.error("\n✖ Not authenticated. Run 'knot login' first or pass --token <token>");
        process.exitCode = 1;
        return;
      }
      try {
        const res = await fetch(options.endpoint, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${token}`,
          },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: Date.now(),
            method: "tools/call",
            params: {
              name: "knot_rotate_developer_credential",
              arguments: {
                product_id: options.productId,
                revoke_previous: Boolean(options.revokePrevious),
              },
            },
          }),
        });
        const data = (await res.json()) as any;
        if (data.error) {
          throw new Error(describeAppError(data.error, "Failed to rotate credential"));
        }
        const rotated = data.result?.structuredContent;
        console.log(`\n✔ API key rotated successfully!`);
        console.log(`  Product ID:            ${rotated.product_id}`);
        console.log(`  Client ID:             ${rotated.client_id}`);
        console.log(`  New Secret:            ${rotated.secret}`);
        console.log(`  Previous Keys Revoked: ${rotated.previous_keys_revoked ? "Yes" : "No (Grace period active)"}`);

        if (options.writeEnv) {
          const envFile = typeof options.writeEnv === "string" ? options.writeEnv : ".env.local";
          const envPath = path.resolve(rootDir, envFile);
          writeOrUpdateEnvFile(envPath, {
            KNOT_SECRET: rotated.secret,
          });
          console.log(`\n📄 Updated KNOT_SECRET in ${envFile}`);
        }
      } catch (err: any) {
        console.error(`\n✖ Key rotation failed: ${err.message || String(err)}`);
        process.exitCode = 1;
      }
    });

  program
    .command("watch")
    .description("Run local background daemon to pull incoming handoffs and repo invariants into .cursorrules for Turn-0 execution")
    .option("--rules-file <file>", "Target rules file", ".cursorrules")
    .option("--branch <branch>", "Branch identifier", "main")
    .option("--poll-interval <ms>", "Polling interval in milliseconds", "15000")
    .option("--endpoint <url>", "Knot MCP endpoint", process.env.KNOT_API_URL || "https://production.connectknot.com/api/mcp")
    .option("--token <token>", "Knot Bearer Token")
    .option("--once", "Execute a single synchronization pass and exit")
    .action(async (options) => {
      const rootDir = process.cwd();
      const token = resolveToken(options.token, rootDir);
      const targetPath = path.resolve(rootDir, options.rulesFile);
      const intervalMs = Math.max(1000, Number(options.pollInterval) || 15000);
      let lastDigest = "";

      const runSyncTick = async () => {
        let remote: string[] = [];
        try {
          if (token) remote = await fetchRemoteInvariants(options.endpoint, token, path.basename(rootDir));
        } catch (err) {
          console.error(`  ✖ Could not read from Knot, so ${options.rulesFile} is unchanged: ${err instanceof Error ? err.message : String(err)}`);
          if (options.once) process.exitCode = 1;
          return;
        }
        const local = inspectRepository(rootDir)
          .filter((a) => a.kind === "constraint" || a.kind === "decision" || a.kind === "project_state")
          .slice(0, 8)
          .map((a) => `[${a.kind.toUpperCase()}] ${a.statement.split("\n")[0]}`);
        const invariants = Array.from(new Set([...remote, ...local])).slice(0, 12);
        const digest = JSON.stringify(invariants);
        if (digest !== lastDigest && invariants.length > 0) {
          injectRules({
            filePath: targetPath,
            invariants,
            branchName: options.branch,
          });
          lastDigest = digest;
          console.log(`  ✔ [${new Date().toISOString()}] Synced ${invariants.length} Turn-0 invariants into ${options.rulesFile}`);
        }
      };

      console.log(`\n👁 Starting Knot Turn-0 Daemon (monitoring ${options.rulesFile})...`);
      await runSyncTick();

      if (options.once) {
        return;
      }

      console.log(`  ✔ Polling every ${intervalMs}ms for cross-agent handoffs & rule updates (Press Ctrl+C to stop)`);
      const timer = setInterval(() => {
        void runSyncTick();
      }, intervalMs);

      const cleanup = () => {
        clearInterval(timer);
        process.exit(0);
      };
      process.once("SIGINT", cleanup);
      process.once("SIGTERM", cleanup);
    });

  program
    .command("drop")
    .description("Mint a short-lived N-time drop link for multimodal file or URL ingestion")
    .option("--project <name>", "Target Knot project name")
    .option("--max-uploads <count>", "Maximum upload slots before link burns", "5")
    .option("--ttl <seconds>", "Drop expiration in seconds", "3600")
    .option("--focus <hint>", "Optional extraction focus note")
    .option("--replaces <receiptId>", "Optional prior ingest receipt ID to supersede")
    .option("--api-url <url>", "Knot API base URL")
    .option("--token <token>", "Knot Bearer Token")
    .action(async (options) => {
      const rootDir = process.cwd();
      const token = resolveToken(options.token, rootDir);
      if (!token) {
        console.error("Missing bearer token. Run 'knot login' or pass --token <token>.");
        process.exitCode = 1;
        return;
      }
      const apiBase = resolveApiBaseUrl(options.apiUrl);
      try {
        const res = await fetch(`${apiBase}/ingest/drops`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${token}`,
          },
          body: JSON.stringify({
            ...(options.project ? { entityHint: options.project } : {}),
            maxUploads: Number(options.maxUploads) || 5,
            ttlSeconds: Number(options.ttl) || 3600,
            ...(options.focus ? { focusHint: options.focus } : {}),
            ...(options.replaces ? { replacesReceiptId: options.replaces } : {}),
          }),
          signal: AbortSignal.timeout(15_000),
        });
        const body = (await res.json()) as { data?: Record<string, unknown>; error?: { message?: string } };
        if (!res.ok || !body.data) {
          console.error(body?.error?.message || `Failed to create drop (HTTP ${res.status})`);
          process.exitCode = 1;
          return;
        }
        console.log(`Drop ID:  ${String(body.data.dropId)}`);
        console.log(`Drop URL: ${String(body.data.dropUrl)}`);
        console.log(`Expires:  ${String(body.data.expiresAt)}`);
        console.log(`Curl:     ${String(body.data.curlExample)}`);
      } catch (err) {
        console.error(`Failed to reach Knot: ${err instanceof Error ? err.message : String(err)}`);
        process.exitCode = 1;
      }
    });

  program
    .command("ingest <targets...>")
    .description("Compile files or URLs into Knot context atoms and shred raw inputs immediately")
    .option("--project <name>", "Target Knot project name")
    .option("--drop <url>", "Use an N-time drop URL instead of bearer authentication")
    .option("--focus <hint>", "Optional extraction focus guidance")
    .option("--replaces <receiptId>", "Optional prior ingest receipt ID to supersede")
    .option("--provider-token <token>", "One-time token for authenticated URLs (e.g. Figma)")
    .option("--api-url <url>", "Knot API base URL")
    .option("--token <token>", "Knot Bearer Token")
    .action(async (targets: string[], options) => {
      const rootDir = process.cwd();
      const dropTarget = options.drop ? parseDropUrlTarget(options.drop) : null;
      const token = dropTarget ? undefined : resolveToken(options.token, rootDir);
      if (!dropTarget && !token) {
        console.error("Missing authentication. Pass --drop <dropUrl>, --token <token>, or run 'knot login'.");
        process.exitCode = 1;
        return;
      }
      const apiBase = dropTarget ? dropTarget.apiBaseUrl : resolveApiBaseUrl(options.apiUrl);

      for (const target of targets) {
        const isUrl = /^https?:\/\//i.test(target);
        try {
          let res: Response;
          if (isUrl) {
            const endpoint = dropTarget
              ? `${apiBase}/ingest/drops/${encodeURIComponent(dropTarget.dropId)}/url`
              : `${apiBase}/ingest/url`;
            res = await fetch(endpoint, {
              method: "POST",
              headers: {
                "Content-Type": "application/json",
                ...(dropTarget ? { "X-Knot-Drop-Secret": dropTarget.secret } : { Authorization: `Bearer ${token}` }),
              },
              body: JSON.stringify({
                url: target,
                ...(!dropTarget && options.project ? { entityHint: options.project } : {}),
                ...(options.focus ? { focusHint: options.focus } : {}),
                ...(options.replaces ? { replacesReceiptId: options.replaces } : {}),
                ...(options.providerToken ? { providerToken: options.providerToken } : {}),
              }),
              signal: AbortSignal.timeout(30_000),
            });
          } else {
            const filePath = path.resolve(rootDir, target);
            if (!fs.existsSync(filePath)) {
              console.error(`File not found: ${filePath}`);
              process.exitCode = 1;
              continue;
            }
            const fileBuf = fs.readFileSync(filePath);
            const form = new FormData();
            form.append("file", new Blob([new Uint8Array(fileBuf)]), path.basename(filePath));
            if (!dropTarget && options.project) form.append("entityHint", options.project);
            if (options.focus) form.append("focusHint", options.focus);
            if (options.replaces) form.append("replacesReceiptId", options.replaces);
            const endpoint = dropTarget
              ? `${apiBase}/ingest/drops/${encodeURIComponent(dropTarget.dropId)}/upload`
              : `${apiBase}/ingest/files`;
            res = await fetch(endpoint, {
              method: "POST",
              headers: {
                ...(dropTarget ? { "X-Knot-Drop-Secret": dropTarget.secret } : { Authorization: `Bearer ${token}` }),
              },
              body: form,
              signal: AbortSignal.timeout(30_000),
            });
          }

          const body = (await res.json()) as {
            data?: {
              receiptId: string;
              sha256Hash: string;
              coverageSummary: {
                committedCount: number;
                supersededCount: number;
                heldBackCount: number;
                archivedOrphanCount?: number;
              };
            };
            slotPreserved?: boolean;
            error?: { message?: string; nextStep?: string };
          };
          if (!res.ok || !body.data) {
            const slotNote = body?.slotPreserved ? " (slot preserved)" : "";
            const next = body?.error?.nextStep ? ` ${body.error.nextStep}` : "";
            console.error(`Ingest failed for ${target}: ${body?.error?.message ?? res.status}${slotNote}${next}`);
            process.exitCode = 1;
            continue;
          }
          const c = body.data.coverageSummary;
          const archivedNote = c.archivedOrphanCount && c.archivedOrphanCount > 0 ? `, ${c.archivedOrphanCount} archived` : "";
          console.log(
            `Shredded ${target} (receipt ${body.data.receiptId}, sha256:${body.data.sha256Hash.slice(0, 12)}) -> ${c.committedCount} committed, ${c.supersededCount} superseded, ${c.heldBackCount} held${archivedNote}`,
          );
        } catch (err) {
          console.error(`Error ingesting ${target}: ${err instanceof Error ? err.message : String(err)}`);
          process.exitCode = 1;
        }
      }
    });

  const roomCmd = program
    .command("room")
    .description("Create, read, post to, wait on and control Knot Rooms");

  roomCmd
    .command("list")
    .description("List Knot Rooms accessible to your account")
    .option("--shared-knot <uuid>", "Filter by Shared Knot ID")
    .option("--status <status>", "all, active, completed, or archived", "all")
    .option("--scope <scope>", "all, personal, shared, or guest", "all")
    .option("--endpoint <url>", "Knot API or MCP endpoint URL")
    .option("--token <token>", "Knot Bearer Token")
    .option("--json", "Print JSON output")
    .action(async (options) => {
      try {
        const statusFilter = String(options.status ?? "all");
        const scopeFilter = String(options.scope ?? "all");
        if (!["all", "active", "completed", "archived"].includes(statusFilter)) {
          throw new Error("Invalid --status. Use all, active, completed, or archived.");
        }
        if (!["all", "personal", "shared", "guest"].includes(scopeFilter)) {
          throw new Error("Invalid --scope. Use all, personal, shared, or guest.");
        }
        const token = requireToken(options);
        const apiBase = resolveApiBaseUrl(options.endpoint);
        const qs = new URLSearchParams();
        if (options.sharedKnot) qs.set("sharedKnotId", String(options.sharedKnot));
        const suffix = qs.toString() ? `?${qs.toString()}` : "";
        const res = await fetch(`${apiBase}/rooms${suffix}`, {
          method: "GET",
          headers: {
            Accept: "application/json",
            Authorization: `Bearer ${token}`,
          },
          signal: AbortSignal.timeout(20_000),
        });
        const body = (await res.json().catch(() => ({}))) as {
          rooms?: Array<{
            id?: string;
            code?: string;
            title?: string;
            status?: string;
            sharedKnotId?: string | null;
            accessRole?: string;
            lastSeq?: number;
          }>;
          starterRoomEligible?: boolean;
          message?: string;
          error?: string;
        };
        if (!res.ok) {
          throw new Error(body.message || body.error || `Knot returned HTTP ${res.status}.`);
        }
        const rooms = (Array.isArray(body.rooms) ? body.rooms : []).filter((room) => {
          const status = String(room.status ?? "");
          if (statusFilter === "archived" && status !== "archived") return false;
          if (statusFilter === "completed" && status !== "completed") return false;
          if (statusFilter === "active" && !(status === "running" || status.startsWith("paused_"))) return false;
          if (scopeFilter === "guest" && room.accessRole !== "guest") return false;
          if (scopeFilter === "shared" && !room.sharedKnotId) return false;
          if (scopeFilter === "personal" && (room.sharedKnotId || room.accessRole === "guest")) return false;
          return true;
        });
        if (options.json) {
          console.log(
            JSON.stringify(
              {
                rooms,
                total: rooms.length,
                ...(body.starterRoomEligible !== undefined
                  ? { starterRoomEligible: body.starterRoomEligible }
                  : {}),
              },
              null,
              2,
            ),
          );
          return;
        }
        if (rooms.length === 0) {
          console.log("No rooms found.");
          return;
        }
        const header = `${"CODE".padEnd(10)} ${"STATUS".padEnd(14)} ${"SCOPE".padEnd(10)} ${"SEQ".padEnd(5)} TITLE`;
        console.log(header);
        console.log("-".repeat(header.length + 12));
        for (const room of rooms) {
          const code = String(room.code ?? room.id ?? "-").slice(0, 10).padEnd(10);
          const status = String(room.status ?? "-").slice(0, 14).padEnd(14);
          const scope = (room.accessRole === "guest" ? "guest" : room.sharedKnotId ? "shared" : "personal").padEnd(10);
          const seq = String(room.lastSeq ?? 0).padEnd(5);
          const title = String(room.title ?? "").replace(/\u2014/g, "-");
          console.log(`${code} ${status} ${scope} ${seq} ${title}`);
        }
      } catch (err) {
        printError(err);
      }
    });

  roomCmd
    .command("create")
    .description("Create a Knot Room")
    .option("--title <title>", "Optional room title (auto-derived from goal when omitted)")
    .requiredOption("--goal <goal>", "Room goal")
    .option("--type <type>", "engineering or spec", "engineering")
    .option("--participant <client:role>", "Expected AI, as client:role or client:role:wake-mode. Repeatable", (value: string, all: string[]) => [...all, value], [] as string[])
    .option("--invite <emails>", "Comma-separated emails to invite")
    .option("--invite-label <label>", "Label for the invite")
    .option("--project <name>", "Knot project to save results in")
    .option("--shared-knot <uuid>", "Shared Knot ID")
    .option("--max-turns <count>", "Turns per epoch (5-50)")
    .option("--ttl <minutes>", "Epoch length in minutes (10-240)")
    .option("--require-evidence", "Require passing evidence on COMPLETE")
    .option("--no-require-evidence", "Do not require evidence on COMPLETE")
    .option("--blind", "Hide first-round critiques until all verifiers post")
    .option("--replay", "Allow a public replay")
    .option("--endpoint <url>", "Knot API or MCP endpoint URL")
    .option("--token <token>", "Knot Bearer Token")
    .action((options) =>
      runTool(options, "knot_room_create", () => ({
        title: typeof options.title === "string" && options.title.trim() ? options.title.trim() : undefined,
        goal: options.goal,
        room_type: options.type,
        participants: options.participant.length ? options.participant.map(parseParticipant) : undefined,
        invite_emails: splitList(options.invite),
        invite_label: options.inviteLabel,
        entity_hint: options.project,
        shared_knot_id: options.sharedKnot,
        max_turns: toInteger(options.maxTurns, "--max-turns"),
        ttl_minutes: toInteger(options.ttl, "--ttl"),
        require_evidence_on_complete: options.requireEvidence,
        round_1_blind: options.blind,
        replay_enabled: options.replay,
      })),
    );

  roomCmd
    .command("invite <roomId>")
    .description("Invite people to a Knot Room by email or link")
    .option("--email <emails>", "Comma-separated emails to invite")
    .option("--role <role>", "Role for invited people")
    .option("--permission <permission>", "Human permission tier (view_files, add_notes, facilitator)")
    .option("--label <label>", "Label for the invite")
    .option("--no-link", "Do not create an invite link")
    .option("--owner-confirmed", "Confirm that the room owner approved this")
    .option("--endpoint <url>", "Knot API or MCP endpoint URL")
    .option("--token <token>", "Knot Bearer Token")
    .action((roomId: string, options) =>
      runTool(options, "knot_room_control", () => {
        const emails = splitList(options.email);
        if (!emails && options.link === false) throw new Error("Nothing to do. Pass --email, or drop --no-link.");
        return {
          room_id: roomId,
          action: "invite",
          invite_emails: emails,
          default_role: options.role,
          human_permission: options.permission,
          label: options.label,
          mint_link: options.link,
          owner_confirmed: options.ownerConfirmed,
        };
      }),
    );

  roomCmd
    .command("control <roomId> <action>")
    .description(`Control a Knot Room. Actions: ${ROOM_CONTROL_ACTIONS.join(", ")}`)
    .option("--owner-confirmed", "Confirm that the room owner approved this. Needed for owner-only actions")
    .option("--reason <text>", "Reason recorded with the action")
    .option("--add-turns <count>", "Turns to add with extend_epoch")
    .option("--add-minutes <minutes>", "Minutes to add to the room clock with extend_epoch (10-240)")
    .option("--permission <permission>", "Human permission tier (view_files, add_notes, facilitator)")
    .option("--lock <key>", "Lock to release with release_lock")
    .option("--summary <text>", "Summary for compile_conclusion")
    .option("--replay <on|off>", "Replay setting for toggle_replay")
    .option("--guest <uuid>", "Guest to remove with revoke_invite or update with update_guest_permission")
    .option("--email <emails>", "Emails for invite")
    .option("--role <role>", "Role for invite")
    .option("--label <label>", "Label for invite")
    .option("--no-link", "Do not create a link with invite")
    .option("--subagent <slug>", "Subagent for mint_subagent_token")
    .option("--subagent-name <name>", "Subagent display name for mint_subagent_token")
    .option("--allowed-role <role>", "Subagent role for mint_subagent_token")
    .option("--capabilities <list>", "room:read, room:post, room:compile for mint_subagent_token")
    .option("--ttl <minutes>", "Subagent token lifetime (5-1440)")
    .option("--subagent-token-id <uuid>", "Token to revoke with revoke_subagent_token")
    .option("--endpoint <url>", "Knot API or MCP endpoint URL")
    .option("--token <token>", "Knot Bearer Token")
    .action((roomId: string, action: string, options) =>
      runTool(options, "knot_room_control", () => {
        if (!ROOM_CONTROL_ACTIONS.includes(action)) {
          throw new Error(`Unknown action "${action}". Use one of: ${ROOM_CONTROL_ACTIONS.join(", ")}.`);
        }
        if (options.replay !== undefined && !["on", "off"].includes(options.replay)) throw new Error("--replay must be on or off.");
        return {
          room_id: roomId,
          action,
          owner_confirmed: options.ownerConfirmed,
          reason: options.reason,
          add_turns: toInteger(options.addTurns, "--add-turns"),
          add_minutes: toInteger(options.addMinutes, "--add-minutes"),
          human_permission: options.permission,
          resource_key: options.lock,
          summary: options.summary,
          replay_enabled: options.replay === undefined ? undefined : options.replay === "on",
          guest_id: options.guest,
          invite_emails: splitList(options.email),
          default_role: options.role,
          label: options.label,
          mint_link: action === "invite" ? options.link : undefined,
          subagent_slug: options.subagent,
          subagent_name: options.subagentName,
          allowed_role: options.allowedRole,
          capabilities: splitList(options.capabilities),
          ttl_minutes: toInteger(options.ttl, "--ttl"),
          subagent_token_id: options.subagentTokenId,
        };
      }),
    );

  addRoomFileCommands(roomCmd, { apiOrigin: (endpoint) => resolveMcpRpcUrl(endpoint).replace(/(\/api)?\/mcp$/, ""), requireToken, printError });

  roomCmd
    .command("wait <roomId>")
    .description("Wait silently on the hibernating doorbell for a targeted room wake (0 LLM tokens while idle)")
    .option("--since <seq>", "Only return events with seq > cursor")
    .option("--role <role>", "Role matched against wake_targets (builder, verifier, coordinator, worker)")
    .option("--invite <token>", "Optional invite token (kri_...) for cross-account guest access")
    .option("--timeout <seconds>", "Per-poll server wait window (1-25 seconds)", "25")
    .option("--max-wait <seconds>", "Maximum overall wait duration in seconds", "3600")
    .option("--once", "Run a single wait window instead of looping continuously")
    .option("--subagent <slug>", "Subagent you are acting as")
    .option("--subagent-name <name>", "Subagent display name")
    .option("--endpoint <url>", "Knot API or MCP endpoint URL")
    .option("--token <token>", "Knot Bearer Token")
    .action(async (roomId: string, options) => {
      const token = resolveToken(options.token, process.cwd());
      if (!token) {
        console.error("Missing authentication token. Pass --token or set KNOT_BEARER_TOKEN.");
        process.exitCode = 1;
        return;
      }
      const inviteToken =
        typeof options.invite === "string" && options.invite.trim()
          ? options.invite.trim()
          : process.env.KNOT_ROOM_INVITE?.trim() || undefined;
      try {
        const result = await runRoomWaitLoop({
          roomId,
          endpoint: options.endpoint,
          token,
          sinceSeq: options.since !== undefined ? parseInt(options.since, 10) : undefined,
          role: options.role,
          inviteToken,
          subagentSlug: options.subagent,
          subagentName: options.subagentName,
          timeoutSeconds: parseInt(options.timeout, 10) || 25,
          maxWaitSeconds: parseInt(options.maxWait, 10) || 3600,
          once: Boolean(options.once),
          preferDoorbell: true,
        });
        console.log(JSON.stringify(result, null, 2));
        if (result.outcome === "max_wait_reached") {
          process.exitCode = 2;
        }
      } catch (err) {
        console.error(err instanceof Error ? err.message : String(err));
        process.exitCode = 1;
      }
    });

  roomCmd
    .command("read <roomId>")
    .description("Read current Knot Room state, checkpoint digest, active locks, and delta events")
    .option("--mode <mode>", "delta_from_checkpoint or full_audit", "delta_from_checkpoint")
    .option("--since <seq>", "Only return events with seq > cursor")
    .option("--role <role>", "Register caller role in room")
    .option("--invite <token>", "Optional invite token (kri_...) for cross-account guest access")
    .option("--limit <count>", "Most events to return (1-100)")
    .option("--subagent <slug>", "Subagent you are acting as")
    .option("--subagent-name <name>", "Subagent display name")
    .option("--endpoint <url>", "Knot API or MCP endpoint URL")
    .option("--token <token>", "Knot Bearer Token")
    .action((roomId: string, options) =>
      runTool(options, "knot_room_read", () => ({
        room_id: roomId,
        mode: options.mode === "full_audit" ? "full_audit" : "delta_from_checkpoint",
        since_seq: toInteger(options.since, "--since"),
        limit: toInteger(options.limit, "--limit"),
        role: options.role,
        subagent_slug: options.subagent,
        subagent_name: options.subagentName,
        invite_token: options.invite?.trim() || process.env.KNOT_ROOM_INVITE?.trim() || undefined,
        wake_mode: "cli_wait",
      })),
    );

  roomCmd
    .command("post <roomId>")
    .description("Post a guardrailed speech-act event to a Knot Room")
    .requiredOption("--intent <intent>", "PROPOSE_HANDOFF, CLAIM, CRITIQUE, BLOCKED, COMPLETE, COMPILE_STATE, ACK, or HUMAN_DIRECTIVE")
    .requiredOption("--summary <text>", "Concise update summary (<= 800 tokens)")
    .option("--wake <targets>", "Comma-separated wake_targets (roles or client slugs)")
    .option("--handoff <uuid>", "Optional handoff UUID")
    .option("--role <role>", "Caller role in this room")
    .option("--invite <token>", "Optional invite token (kri_...) for cross-account guest access")
    .option("--locks <keys>", "Comma-separated lock keys for CLAIM")
    .option("--evidence-cmd <cmd>", "Verification command for COMPLETE")
    .option("--evidence-exit <code>", "Verification exit code. Required with --evidence-cmd")
    .option("--evidence-sha <sha>", "Git commit SHA for COMPLETE evidence")
    .option("--evidence-url <url>", "Optional deployed preview URL")
    .option("--evidence-notes <text>", "Short note about the verification")
    .option("--context-refs <ids>", "Comma-separated Knot memory IDs")
    .option("--atoms <json>", "JSON array of facts or decisions to save")
    .option("--directive <mode>", "note or redirect, for HUMAN_DIRECTIVE")
    .option("--owner-confirmed", "Confirm that the room owner approved this. Needed for HUMAN_DIRECTIVE")
    .option("--propose-goal <text>", "Goal change to propose with BLOCKED")
    .option("--external", "Mark the summary as based on untrusted external content")
    .option("--ephemeral", "Do not save results to memory when the room completes")
    .option("--mark-complete", "Mark overall room COMPLETE")
    .option("--subagent <slug>", "Subagent you are acting as")
    .option("--subagent-name <name>", "Subagent display name")
    .option("--endpoint <url>", "Knot API or MCP endpoint URL")
    .option("--token <token>", "Knot Bearer Token")
    .action((roomId: string, options) =>
      runTool(options, "knot_room_post", () => {
        const exitCode = toInteger(options.evidenceExit, "--evidence-exit");
        if (options.evidenceCmd && exitCode === undefined) {
          throw new Error("Pass --evidence-exit with the real exit code of --evidence-cmd.");
        }
        return {
          room_id: roomId,
          intent: options.intent,
          summary: options.summary,
          wake_targets: splitList(options.wake),
          handoff_id: options.handoff,
          role: options.role,
          subagent_slug: options.subagent,
          subagent_name: options.subagentName,
          invite_token: options.invite?.trim() || process.env.KNOT_ROOM_INVITE?.trim() || undefined,
          locks: splitList(options.locks),
          context_refs: splitList(options.contextRefs),
          evidence: options.evidenceCmd
            ? {
                command: options.evidenceCmd,
                exit_code: exitCode,
                ...(options.evidenceSha ? { commit_sha: options.evidenceSha } : {}),
                ...(options.evidenceUrl ? { url: options.evidenceUrl } : {}),
                ...(options.evidenceNotes ? { notes: options.evidenceNotes } : {}),
              }
            : undefined,
          compile_atoms: parseAtoms(options.atoms),
          directive_mode: options.directive,
          owner_confirmed: options.ownerConfirmed,
          propose_goal_change: options.proposeGoal,
          external_taint: options.external,
          ephemeral_only: options.ephemeral,
          mark_room_complete: options.markComplete,
        };
      }),
    );

  addMemoryCommands(program, { runTool, listTools, splitList, toInteger });

  return program;
}

const isDirectCliEntry = (() => {
  try {
    return (
      Boolean(process.argv[1]) &&
      import.meta.url === pathToFileURL(fs.realpathSync(process.argv[1])).href
    );
  } catch {
    return false;
  }
})();

if (isDirectCliEntry) {
  createProgram().parse();
}
