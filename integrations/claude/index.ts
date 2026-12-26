import { createHash } from "node:crypto";
import { createWriteStream } from "node:fs";
import { constants, type FileHandle, lstat, mkdir, open, readdir, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { pipeline } from "node:stream/promises";
import { fileHash } from "../../src/core/store";
import { quote } from "../../src/core/paths";
import { lines } from "../../src/agent/jsonl";

export const format = "claude-v1";

export function sessionPaths(transcript: string) {
  return [transcript, join(dirname(transcript), basename(transcript, ".jsonl"))];
}

// Native sidecars can conflict even when an explicit transcript path works.
export async function checkResume(workspace: string, transcript: string) {
  const file = await resolveTranscript(workspace, basename(transcript, ".jsonl"));
  if (await realpath(file) !== await realpath(transcript)) throw new Error("Claude selected a different transcript");
}

type Entry = { name: string; source?: FileHandle; size?: number };
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const knownTools = new Set(["Bash", "Edit", "Write", "Read", "Agent", "Task", "NotebookEdit"]);

async function children(dir: string): Promise<string[]> {
  return readdir(dir).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return [];
    throw error;
  });
}

function restoredSession(root: string) {
  return basename(root) === "workspace" ? join(dirname(root), "session") : undefined;
}

// Claude derives project names from the physical cwd. Use only this workspace
// and UUID, never a working directory or output path found inside a transcript.
async function nativeSession(root: string, id: string) {
  const config = process.env.CLAUDE_CONFIG_DIR;
  const projects = resolve(root, config || join(homedir(), ".claude"), "projects");
  const override = config && process.env.CLAUDE_CODE_PROJECT_DIR_NAME;
  const slug = override && /^[a-zA-Z0-9_-]{1,64}$/.test(override) &&
    !/^(con|prn|aux|nul|com\d|lpt\d)$/i.test(override) ? override : root.replace(/[^a-zA-Z0-9]/g, "-");
  let match;
  for (const name of await children(projects)) {
    // Beyond 200 characters Claude appends a hash. Disambiguate by UUID.
    const candidate = slug.length <= 200 ? name === slug :
      name.startsWith(slug.slice(0, 200) + "-") && /^[a-z0-9]+$/i.test(name.slice(201));
    if (!candidate) continue;
    const dir = join(projects, name);
    if (!(await lstat(dir)).isDirectory()) throw new Error("Expected a Claude project directory");
    const files = await readdir(dir);
    const transcript = files.includes(id + ".jsonl");
    const sidecars = files.includes(id);
    if (!transcript && !sidecars) continue;
    if (match) throw new Error("Ambiguous Claude project for this session UUID. Specify an explicit native path.");
    match = { dir, transcript, sidecars };
  }
  return match;
}

export async function resolveTranscript(root: string, value: string): Promise<string> {
  if (!uuid.test(value)) return resolve(root, value);
  const workspace = await realpath(root);
  const restored = restoredSession(workspace);
  const native = await nativeSession(workspace, value);
  const file = value + ".jsonl";
  if (restored && (await children(restored)).includes(file)) {
    if (!(await lstat(restored)).isDirectory()) throw new Error("Expected a restored Claude session directory");
    if (native?.transcript) throw new Error("Multiple Claude transcripts found. Specify an explicit path.");
    return join(restored, file);
  }
  if (native?.transcript) return join(native.dir, file);
  throw new Error("No Claude transcript with this UUID in the current project. Specify an explicit path.");
}

// Claude stores subagents and large tool results beside the main JSONL.
// Visit exactly this session, in stable order for both hashing and copying.
async function* entries(transcript: string, workspace?: string, destination?: string) {
  const file = basename(transcript);
  const id = basename(file, ".jsonl");
  if (!file.endsWith(".jsonl") || !uuid.test(id))
    throw new Error("Expected the original Claude session file named <UUID>.jsonl");

  const root = dirname(transcript);
  async function* visit(name: string, paths: string[]): AsyncGenerator<Entry> {
    const [path, other] = paths;
    const stats = await Promise.all(paths.map(p => lstat(p)));
    if (stats.every(s => s.isFile()) && name !== id) {
      if (other && await fileHash(path) !== await fileHash(other))
        throw new Error("Conflicting Claude session sidecars");
      await using source = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
      yield { name, source, size: stats[0].size };
    } else if (stats.every(s => s.isDirectory()) && name !== file) {
      yield { name };
      const files = new Map<string, string[]>();
      for (const dir of paths) {
        if (destination && await realpath(dir) === destination)
          throw new Error("Claude session cannot contain its own copy");
        for (const child of await readdir(dir))
          files.set(child, [...(files.get(child) ?? []), join(dir, child)]);
      }
      for (const child of [...files.keys()].sort()) yield* visit(join(name, child), files.get(child)!);
    } else {
      throw new Error("Unexpected file type in Claude session");
    }
  }
  // A case-insensitive lookup alone could pick up a different session's sidecars.
  const siblings = await readdir(root);
  if (!siblings.includes(file)) throw new Error("Claude transcript name must match exactly");
  yield* visit(file, [transcript]);
  const sidecars = siblings.includes(id) ? [join(root, id)] : [];
  // With --resume /.../session/<uuid>.jsonl, Claude appends there but can
  // still put new tool results in its native project directory.
  if (workspace) {
    const physical = await realpath(workspace);
    if (restoredSession(physical) === await realpath(root)) {
      const native = await nativeSession(physical, id);
      if (native?.sidecars) {
        if (native.transcript) throw new Error("Another Claude transcript owns the native session directory");
        sidecars.push(join(native.dir, id));
      }
    }
  }
  if (sidecars.length) yield* visit(id, sidecars);
}

export async function sessionFingerprint(transcript: string, workspace?: string): Promise<string> {
  const hash = createHash("sha256");
  for await (const { name, size, source } of entries(transcript, workspace)) {
    hash.update(JSON.stringify([name, size]));
    if (source) for await (const chunk of source.createReadStream()) hash.update(chunk);
  }
  return hash.digest("hex");
}

function hasText(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

// Inspect the exact bytes we copied. Never log tool arguments.
async function interrupted(path: string, primaryId?: string): Promise<string[]> {
  const pending = new Map<string, { name: string; task?: string }>();
  let sessionId: string | undefined;
  let hasMessage = false;
  let hasRecord = false;
  for await (const line of lines(path)) {
    if (!line.trim()) continue;
    hasRecord = true;
    let event;
    try {
      event = JSON.parse(line);
    } catch {
      throw new Error("Malformed or incomplete Claude transcript");
    }
    if (primaryId && event?.isSidechain) continue;
    // Claude can read a renamed JSONL but writes subsequent turns to <sessionId>.jsonl.
    // Older records may predate a fork. Check the current chain, ignoring metadata.
    const message = event?.type === "user" || event?.type === "assistant";
    if (message || (event?.uuid && (event.type === "attachment" || event.type === "system")))
      sessionId = event.sessionId;
    if (!message) continue;
    const content = event.message?.content;
    const parent = event.parentUuid;
    if (primaryId && (!hasText(event.uuid) || parent === event.uuid || (parent !== null && !hasText(parent)))) {
      throw new Error("Missing Claude message links needed to resume");
    }
    if (hasText(content)) hasMessage = true;
    if (Array.isArray(content) && content.some(block =>
      block?.type === "text" ? hasText(block.text) : hasText(block?.type))) hasMessage = true;

    if (event.type === "user" && event.origin?.kind === "task-notification" &&
        event.origin.producer === "session-task" && typeof content === "string") {
      const task = content.match(/^<task-id>([^<]+)<\/task-id>$/m)?.[1];
      const tool = content.match(/^<tool-use-id>([^<]+)<\/tool-use-id>$/m)?.[1];
      const status = content.match(/^<status>([^<]+)<\/status>$/m)?.[1];
      if (task && tool && pending.get(tool)?.task === task && (status === "completed" || status === "failed"))
        pending.delete(tool);
    }
    if (!Array.isArray(content)) continue;
    for (const block of content) {
      if (event.type === "assistant" && block?.type === "tool_use" && typeof block.id === "string") {
        pending.set(block.id, { name: knownTools.has(block.name) ? block.name : "unknown tool" });
      } else if (event.type === "user" && block?.type === "tool_result") {
        // Both Escape during execution and a synthetic result on resume can
        // look like ordinary errors even if the tool already changed something.
        if (event.toolCallEnded === "end_unknown" || event.toolCallEnded === "stopped_during_run") continue;
        const result = event.toolUseResult;
        const task = result?.backgroundTaskId ?? (result?.status === "async_launched" ? result.agentId : undefined);
        const call = pending.get(block.tool_use_id);
        if (call && typeof task === "string" && task) call.task = task;
        else pending.delete(block.tool_use_id);
      }
    }
  }
  if (!hasRecord) throw new Error("Empty Claude transcript");
  if (primaryId && !hasMessage) throw new Error("No user or assistant message in Claude transcript");
  if (primaryId && sessionId !== primaryId)
    throw new Error("Claude session ID must match the original filename to resume");
  return [...pending.values()].map(({ name, task }) => task ? name + " (background)" : name);
}

export async function saveSession(transcript: string, dir: string, workspace?: string): Promise<{ uncertain: string[] }> {
  const uncertain: string[] = [];
  await mkdir(dir, { mode: 0o700 });
  for await (const { name, source } of entries(transcript, workspace, await realpath(dir))) {
    const dest = join(dir, name);
    if (!source) {
      await mkdir(dest, { mode: 0o700 });
      continue;
    }
    await pipeline(source.createReadStream(), createWriteStream(dest, { mode: 0o600, flags: "wx" }));
    const primary = name === basename(transcript);
    if (primary || (name.endsWith(".jsonl") && name.includes("/subagents/")))
      uncertain.push(...await interrupted(dest, primary ? basename(name, ".jsonl") : undefined));
  }
  return { uncertain };
}

export async function restoreSession(dir: string, targetDir: string): Promise<string> {
  const files = (await readdir(dir)).filter((name) => name.endsWith(".jsonl"));
  if (files.length !== 1) throw new Error("Expected one Claude transcript");
  await saveSession(join(dir, files[0]!), targetDir);
  return resolve(targetDir, files[0]!);
}

export function instructions(workspace: string, transcript: string) {
  return [
    "Reconnect Git remotes and supply any custom system prompt again.",
    "Old paths in the conversation may be stale. Check session/ for saved tool results.",
    "Use this absolute path whenever you reopen the recovered session.",
    `cd ${quote(workspace)} && claude --resume ${quote(transcript)} --system-prompt-snapshot off`,
  ];
}
