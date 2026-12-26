import { createHash } from "node:crypto";
import { constants, createWriteStream } from "node:fs";
import { lstat, mkdir, open, readdir, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { pipeline } from "node:stream/promises";
import { inside, quote } from "../../src/core/paths";
import { lines } from "../../src/agent/jsonl";

export const format = "codex-v1";

export function sessionPaths(transcript: string) {
  return [transcript];
}

const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
const knownTools = new Set(["exec_command", "write_stdin", "apply_patch", "shell", "shell_command"]);

function rollout(path: string) {
  const match = basename(path).match(/^rollout-(\d{4})-(\d\d)-(\d\d)T\d\d-\d\d-\d\d-([a-f0-9-]+)\.jsonl$/);
  if (!match || !uuid.test(match[4])) throw new Error("Expected the original Codex rollout-<timestamp>-<UUID>.jsonl");
  return { day: join(match[1], match[2], match[3]), id: match[4] };
}

export function sessionId(transcript: string) {
  return rollout(transcript).id;
}

export async function resolveTranscript(root: string, value: string) {
  const id = value.toLowerCase();
  if (!uuid.test(id)) return resolve(root, value);
  const workspace = await realpath(root);
  const native = resolve(workspace, process.env.CODEX_HOME || join(homedir(), ".codex"), "sessions");
  const restored = basename(workspace) === "workspace" ? resolve(workspace, "../session/sessions") : undefined;
  const glob = new Bun.Glob(`????/??/??/rollout-*-${id}.jsonl`);
  let match;
  for (const cwd of new Set([native, restored])) {
    if (!cwd) continue;
    try {
      for await (const path of glob.scan({ cwd, absolute: true })) {
        if (match) throw new Error("Ambiguous Codex session UUID. Specify an explicit path.");
        match = path;
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }
  if (!match) throw new Error("No Codex rollout for this UUID. Specify an explicit path.");
  // A restored log still names the previous machine until the first new turn.
  if (!(restored && inside(restored, match)) && !inside(workspace, (await inspect(match)).cwd))
    throw new Error("Codex session belongs to another workspace. Specify an explicit path.");
  return match;
}

async function openRollout(path: string) {
  sessionId(path);
  if (!(await lstat(path)).isFile()) throw new Error("Expected a regular Codex rollout file");
  return open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
}

export async function sessionFingerprint(transcript: string) {
  await using source = await openRollout(transcript);
  const hash = createHash("sha256").update(basename(transcript));
  for await (const chunk of source.createReadStream()) hash.update(chunk);
  return hash.digest("hex");
}

// Only response items carry the model's calls and results. An interrupted
// call can appear as "aborted" to the model after resume without ever finishing.
async function inspect(path: string) {
  const id = sessionId(path);
  const pending = new Map<string, string>();
  let cwd = "";
  let conversation = false;
  let ordinal = 0;
  for await (const line of lines(path)) {
    if (!line.trim()) continue;
    let event;
    try {
      event = JSON.parse(line);
    } catch {
      throw new Error("Malformed or incomplete Codex rollout");
    }
    const item = event?.payload;
    // Codex rejects a damaged header but can silently skip later records
    // that lack timestamps, even when the surrounding JSONL parses.
    if (!item || typeof event.type !== "string" || typeof event.timestamp !== "string")
      throw new Error("Malformed or incomplete Codex rollout");
    if (event.type === "session_meta") {
      if (cwd || item?.id !== id || (item.session_id != null && item.session_id !== id))
        throw new Error("Codex session ID must match the original filename");
      if (![item.timestamp, item.originator, item.cli_version].every(v => typeof v === "string"))
        throw new Error("Incomplete Codex session metadata");
      if (item.history_base) throw new Error("This Codex fork requires a parent rollout. Save a standalone session.");
      if (item.source !== "cli" && item.source !== "exec") throw new Error("Expected a standalone Codex CLI session");
      cwd = item.cwd;
    }
    if (ordinal && event.type === "turn_context") cwd = item.cwd;
    if (typeof cwd !== "string" || !isAbsolute(cwd) || (event.ordinal != null && event.ordinal !== ordinal))
      throw new Error("Missing or incomplete Codex session records");
    ordinal++;
    if (event.type === "event_msg" && item.type === "item_completed") {
      const command = item.item;
      if (command?.type === "CommandExecution" && command.status === "completed" &&
          pending.get(command.id) === "exec_command (background)") pending.delete(command.id);
    }
    if (event.type !== "response_item") continue;
    if (item.type === "message" && (item.role === "user" || item.role === "assistant") &&
        Array.isArray(item.content) && item.content.some((part: { type?: string; text?: unknown }) =>
          (part?.type === "input_text" || part?.type === "output_text") && typeof part.text === "string" &&
          part.text.trim() && !part.text.startsWith("<environment_context>")))
      conversation = true;
    const call = item.call_id;
    if (item.type === "function_call" || item.type === "custom_tool_call") {
      if (typeof call !== "string" || !call) throw new Error("Missing Codex tool call ID");
      pending.set(call, knownTools.has(item.name) ? item.name : "unknown tool");
    } else if (item.type === "function_call_output" || item.type === "custom_tool_call_output") {
      if (typeof item.output === "string" && /^aborted\b/i.test(item.output)) continue;
      if (pending.get(call) === "exec_command" && /^Process running with session ID \d+$/m.test(item.output))
        pending.set(call, "exec_command (background)");
      else if (item.output != null) pending.delete(call);
    }
  }
  if (!conversation) throw new Error("No user or assistant message in Codex rollout");
  return { cwd, uncertain: [...pending.values()] };
}

export async function saveSession(transcript: string, dir: string) {
  await using source = await openRollout(transcript);
  await mkdir(dir, { mode: 0o700 });
  const dest = join(dir, basename(transcript));
  await pipeline(source.createReadStream(), createWriteStream(dest, { flags: "wx", mode: 0o600 }));
  const { uncertain } = await inspect(dest);
  return { uncertain };
}

export async function restoreSession(dir: string, targetDir: string) {
  const files = await readdir(dir);
  if (files.length !== 1) throw new Error("Expected one Codex rollout");
  const { day } = rollout(files[0]);
  const target = resolve(targetDir, "sessions", day);
  await mkdir(targetDir, { mode: 0o700 });
  await mkdir(dirname(target), { recursive: true, mode: 0o700 });
  await saveSession(join(dir, files[0]), target);
  return join(target, files[0]);
}

export function instructions(workspace: string, transcript: string): string[] {
  const home = quote(resolve(workspace, "../session"));
  return [
    "Configure the original model provider and sign in as needed in this separate Codex home.",
    "Use this command each time you resume. Old paths in the conversation may be stale.",
    `CODEX_HOME=${home} codex resume --no-daemon -C ${quote(workspace)} ${sessionId(transcript)}`,
  ];
}
