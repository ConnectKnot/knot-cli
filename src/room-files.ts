import * as fs from "node:fs";
import * as path from "node:path";
import type { Command } from "commander";

interface Helpers {
  apiOrigin: (endpoint?: string) => string;
  requireToken: (options: { token?: string }) => string;
  printError: (err: unknown) => void;
}
interface Options {
  token?: string;
  endpoint?: string;
  invite?: string;
  out?: string;
  jpeg?: boolean;
  force?: boolean;
}

const TYPES: Record<string, string> = {
  jpg: "image/jpeg", jpeg: "image/jpeg", png: "image/png", heic: "image/heic", heif: "image/heic",
  mp4: "video/mp4", m4v: "video/mp4", mov: "video/quicktime", pdf: "application/pdf",
};
const FINISH_MS = 5 * 60_000;
const TRANSFER_MS = 30 * 60_000;

class KnotFileError extends Error {
  constructor(readonly code: string, message: string, readonly waitSeconds?: number) {
    super(message);
  }
}

/** The last part of a name from the server, with anything that could mean a folder or a device removed. */
export function safeLocalName(name: string): string {
  const last = name.split(/[/\\]/).pop() ?? "";
  // eslint-disable-next-line no-control-regex
  const clean = last.replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2060-\u206f<>:"|?*]/g, "").replace(/^[.\s]+|[.\s]+$/g, "");
  return clean.slice(0, 200) || "room-file";
}

/** File links hold their own permission, so the Knot token is never sent to them. */
function checkLink(raw: string): string {
  const url = new URL(raw);
  const local = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  if (url.protocol !== "https:" && !(local && url.protocol === "http:")) throw new Error("Knot returned a file link that is not secure.");
  return raw;
}

export function addRoomFileCommands(room: Command, { apiOrigin, requireToken, printError }: Helpers): void {
  async function call<T>(options: Options, route: string, body: Record<string, unknown>, timeoutMs = 20_000): Promise<T> {
    const invite = options.invite?.trim() || process.env.KNOT_ROOM_INVITE?.trim();
    let res: Response;
    try {
      res = await fetch(`${apiOrigin(options.endpoint)}${route}`, {
        method: "POST",
        redirect: "error",
        headers: { Authorization: `Bearer ${requireToken(options)}`, "Content-Type": "application/json" },
        body: JSON.stringify({ ...body, ...(invite ? { invite_token: invite } : {}) }),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (err) {
      if (err instanceof Error && err.message.startsWith("Not logged in")) throw err;
      throw new KnotFileError("transport_error", "Knot could not be reached. Check your connection, then try again.");
    }
    const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    if (!res.ok) {
      const message = [data.message, data.next_step].filter((t) => typeof t === "string").join(" ") || `Knot returned HTTP ${res.status}.`;
      throw new KnotFileError(String(data.reason ?? data.error ?? "request_failed"), message, typeof data.retry_after_seconds === "number" ? data.retry_after_seconds : undefined);
    }
    return data as T;
  }

  async function callGet<T>(options: Options, route: string, timeoutMs = 20_000): Promise<T> {
    let res: Response;
    try {
      res = await fetch(`${apiOrigin(options.endpoint)}${route}`, {
        method: "GET",
        redirect: "error",
        headers: { Authorization: `Bearer ${requireToken(options)}` },
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (err) {
      if (err instanceof Error && err.message.startsWith("Not logged in")) throw err;
      throw new KnotFileError("transport_error", "Knot could not be reached. Check your connection, then try again.");
    }
    const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    if (!res.ok) {
      const message = [data.message, data.next_step].filter((t) => typeof t === "string").join(" ") || `Knot returned HTTP ${res.status}.`;
      throw new KnotFileError(String(data.reason ?? data.error ?? "request_failed"), message, typeof data.retry_after_seconds === "number" ? data.retry_after_seconds : undefined);
    }
    return data as T;
  }

  async function finish(options: Options, fileId: string): Promise<unknown> {
    const deadline = Date.now() + FINISH_MS;
    for (;;) {
      try {
        return (await call<{ file: unknown }>(options, `/api/room-files/${encodeURIComponent(fileId)}/complete`, {}, FINISH_MS)).file;
      } catch (err) {
        // Finishing twice is safe: Knot checks a file once and answers with the same file.
        const again = err instanceof KnotFileError && ["ROOM_FILE_CHECKING", "ROOM_FILE_BUSY", "transport_error"].includes(err.code);
        if (!again || Date.now() > deadline) throw err;
        await new Promise((resolve) => setTimeout(resolve, (err.waitSeconds ?? 3) * 1000));
      }
    }
  }

  room
    .command("attach <roomId> <paths...>")
    .alias("upload")
    .description("Add one or more JPEG, PNG, HEIC, MP4, MOV or PDF files to a Knot Room")
    .option("--invite <token>", "Invite token (kri_...) for guests")
    .option("--endpoint <url>", "Knot API or MCP endpoint URL")
    .option("--token <token>", "Knot Bearer Token")
    .action(async (roomId: string, files: string[], options: Options) => {
      try {
        const sources = files.map((file) => {
          const source = path.resolve(file);
          if (!fs.existsSync(source) || !fs.statSync(source).isFile()) throw new Error(`${file} is not a file.`);
          return source;
        });
        const uploaded: unknown[] = [];
        for (const source of sources) {
          const name = path.basename(source);
          const data = await fs.openAsBlob(source);
          const started = await call<{ file_id: string; upload: { url: string; headers: Record<string, string> } }>(
            options, `/api/rooms/${encodeURIComponent(roomId)}/files`,
            { name, mime_type: TYPES[name.split(".").pop()?.toLowerCase() ?? ""] ?? "", size_bytes: data.size },
          );
          try {
            const sent = await fetch(checkLink(started.upload.url), {
              method: "PUT", redirect: "error", headers: started.upload.headers, body: data, signal: AbortSignal.timeout(TRANSFER_MS),
            }).catch(() => null);
            if (!sent?.ok) {
              const statusNote = sent ? ` (HTTP ${sent.status})` : "";
              throw new Error(`The file could not be uploaded${statusNote}. Run the command again.`);
            }
            uploaded.push(await finish(options, started.file_id));
          } catch (err) {
            await call(options, `/api/room-files/${encodeURIComponent(started.file_id)}/delete`, {}).catch(() => {});
            throw err;
          }
        }
        if (uploaded.length === 1) {
          console.log(JSON.stringify(uploaded[0], null, 2));
        } else {
          console.log(JSON.stringify({ room_id: roomId, uploaded: uploaded.length, files: uploaded }, null, 2));
        }
      } catch (err) {
        printError(err);
      }
    });

  room
    .command("files <roomId>")
    .description("List files attached to a Knot Room")
    .option("--invite <token>", "Invite token (kri_...) for guests")
    .option("--endpoint <url>", "Knot API or MCP endpoint URL")
    .option("--token <token>", "Knot Bearer Token")
    .action(async (roomId: string, options: Options) => {
      try {
        const invite = options.invite?.trim() || process.env.KNOT_ROOM_INVITE?.trim();
        const qs = new URLSearchParams({ limit: "1" });
        if (invite) qs.set("invite", invite);
        const body = await callGet<{ room?: { files?: unknown[]; filesTotal?: number; files_total?: number } }>(
          options,
          `/api/rooms/${encodeURIComponent(roomId)}?${qs.toString()}`,
        );
        const roomFiles = Array.isArray(body.room?.files) ? body.room.files : [];
        const total = body.room?.filesTotal ?? body.room?.files_total ?? roomFiles.length;
        console.log(JSON.stringify({ room_id: roomId, total, files: roomFiles }, null, 2));
      } catch (err) {
        printError(err);
      }
    });

  room
    .command("delete-file <fileId>")
    .description("Delete a file from a Knot Room")
    .option("--invite <token>", "Invite token (kri_...) for guests")
    .option("--endpoint <url>", "Knot API or MCP endpoint URL")
    .option("--token <token>", "Knot Bearer Token")
    .action(async (fileId: string, options: Options) => {
      try {
        await call(options, `/api/room-files/${encodeURIComponent(fileId)}/delete`, {});
        console.log(JSON.stringify({ file_id: fileId, deleted: true }, null, 2));
      } catch (err) {
        printError(err);
      }
    });

  room
    .command("download <fileId>")
    .description("Save a file from a Knot Room to this computer")
    .option("--out <path>", "File or folder to save to. Defaults to this folder")
    .option("--jpeg", "Save the JPEG copy of a photo")
    .option("--force", "Replace a file that already exists")
    .option("--invite <token>", "Invite token (kri_...) for guests")
    .option("--endpoint <url>", "Knot API or MCP endpoint URL")
    .option("--token <token>", "Knot Bearer Token")
    .action(async (fileId: string, options: Options) => {
      try {
        const link = await call<{ name: string; mime_type: string; size_bytes: number; url: string }>(
          options, `/api/room-files/${encodeURIComponent(fileId)}/link`, { variant: options.jpeg ? "jpeg" : "original" },
        );
        const out = path.resolve(options.out ?? ".");
        const target = fs.existsSync(out) && fs.statSync(out).isDirectory() ? path.join(out, safeLocalName(link.name)) : out;
        const taken = `${target} already exists. Pass --out <path> to choose another name, or --force to replace it.`;
        if (!options.force && fs.existsSync(target)) throw new Error(taken);

        const got = await fetch(checkLink(link.url), { redirect: "error", signal: AbortSignal.timeout(TRANSFER_MS) }).catch(() => null);
        const data = got?.ok ? await got.blob() : null;
        if (!data || data.size !== link.size_bytes) throw new Error("The file could not be downloaded. Run the command again.");

        // Saves next to its final place first, so a failed save never leaves half a file.
        const holding = fs.mkdtempSync(path.join(path.dirname(target), ".knot-download-"));
        try {
          const part = path.join(holding, "file");
          fs.writeFileSync(part, Buffer.from(await data.arrayBuffer()));
          if (options.force) fs.renameSync(part, target);
          else fs.copyFileSync(part, target, fs.constants.COPYFILE_EXCL);
        } catch (err) {
          throw (err as NodeJS.ErrnoException).code === "EEXIST" ? new Error(taken) : err;
        } finally {
          fs.rmSync(holding, { recursive: true, force: true });
        }
        console.log(JSON.stringify({ saved_to: target, type: link.mime_type, size_bytes: link.size_bytes }, null, 2));
      } catch (err) {
        printError(err);
      }
    });
}
