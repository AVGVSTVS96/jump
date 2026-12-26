import { afterEach, beforeEach, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveTranscript, restoreSession, saveSession, sessionFingerprint } from "../src/integrations/claude";

const id = "087c71bc-e826-4b86-8d6f-70faf5b12767";
const file = id + ".jsonl";
let root: string, transcript: string, saved: string, restored: string;
let parentUuid: string | null = null;
const env = {
  CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR,
  CLAUDE_CODE_PROJECT_DIR_NAME: process.env.CLAUDE_CODE_PROJECT_DIR_NAME,
};
beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), "jump-claude-")));
  process.env.CLAUDE_CONFIG_DIR = join(root, "config");
  delete process.env.CLAUDE_CODE_PROJECT_DIR_NAME;
  transcript = join(root, file);
  saved = join(root, "saved");
  restored = join(root, "restored");
  parentUuid = null;
});
afterEach(() => {
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  return rm(root, { recursive: true, force: true });
});

function turn(type: string, content: unknown, extra: object = {}) {
  const uuid = randomUUID();
  const event = { type, uuid, parentUuid, sessionId: id, message: { role: type, content }, ...extra };
  parentUuid = uuid;
  return JSON.stringify(event) + "\n";
}
const use = { type: "tool_use", id: "1", name: "Bash", input: { command: "secret" } };
const result = { type: "tool_result", tool_use_id: "1" };

test("preserves raw records and sidecars while excluding other sessions", async () => {
  const history = ' { "future": true }\r\n' + turn("assistant", [use])
    + turn("user", [{ ...result, is_error: true }]);
  await writeFile(transcript, history);
  await mkdir(join(root, id, "tool-results"), { recursive: true });
  const binary = join(id, "tool-results/result.bin");
  await writeFile(join(root, binary), Buffer.from([255, 0]));
  const before = await sessionFingerprint(transcript);
  await writeFile(join(root, "neighbor.jsonl"), "private");
  expect(await sessionFingerprint(transcript)).toBe(before);
  expect(await saveSession(transcript, saved)).toEqual({ uncertain: [] });
  await writeFile(join(root, binary), Buffer.from([254, 0]));
  expect(await sessionFingerprint(transcript)).not.toBe(before);
  const path = await restoreSession(saved, restored);
  expect(path).toBe(join(restored, file));
  expect(await readFile(path, "utf8")).toBe(history);
  expect((await stat(path)).mode & 0o777).toBe(0o600);
  expect(await sessionFingerprint(path)).toBe(before);
  expect((await readdir(restored)).sort()).toEqual([id, file]);
  await expect(restoreSession(saved, restored)).rejects.toThrow();
});

test("flags missing results separately per transcript without exposing arguments or custom names", async () => {
  await writeFile(transcript, turn("assistant", [use, { ...use, id: "2", name: "secret" }]));
  await mkdir(join(root, id, "subagents"), { recursive: true });
  await writeFile(join(root, id, "subagents/agent-x.jsonl"),
    turn("user", [result]) + turn("assistant", [{ ...use, name: "Edit" }]));
  expect((await saveSession(transcript, saved)).uncertain).toEqual(["Bash", "unknown tool", "Edit"]);
});

test.each(["end_unknown", "stopped_during_run"])(
  "the interrupted tool remains uncertain after Claude records %s",
  async (toolCallEnded) => {
    const history = turn("assistant", [use])
      + turn("user", [{ ...result, is_error: true }], { toolCallEnded })
      + turn("assistant", [{ type: "text", text: "No response requested." }]);
    await writeFile(transcript, history);
    expect((await saveSession(transcript, saved)).uncertain).toEqual(["Bash"]);
  },
);

test.each([
  { name: "Bash", toolUseResult: { backgroundTaskId: "private" } },
  { name: "Agent", toolUseResult: { status: "async_launched", isAsync: true, agentId: "private" } },
])("a background $name stays uncertain until its own completion notification", async ({ name, toolUseResult }) => {
  const notification = "<task-notification>\n<task-id>private</task-id>\n<tool-use-id>1</tool-use-id>\n"
    + "<status>completed</status>\n</task-notification>";
  const origin = { kind: "task-notification", producer: "session-task" };
  const history = turn("assistant", [{ ...use, name }])
    + turn("user", [result], { toolUseResult })
    + turn("user", notification)
    + turn("user", notification.replace("private", "other"), { origin });
  await writeFile(transcript, history);
  expect((await saveSession(transcript, saved)).uncertain).toEqual([name + " (background)"]);
  await writeFile(transcript, history + turn("user", notification, { origin }));
  expect((await saveSession(transcript, restored)).uncertain).toEqual([]);
});

test("rejects an incomplete record without quoting it", async () => {
  await writeFile(transcript, turn("assistant", [use]) + '{"secret":');
  await expect(saveSession(transcript, saved)).rejects.toThrow(/^Malformed or incomplete Claude transcript$/);
});

test("rejects malformed UTF-8, even inside an otherwise valid JSON string", async () => {
  const history = Buffer.from(turn("user", "secret"));
  history[history.indexOf("secret")] = 0xff;
  await writeFile(transcript, history);
  await expect(saveSession(transcript, saved)).rejects.toThrow(/utf-8/i);
});

test("refuses to follow links in sidecars", async () => {
  await writeFile(transcript, turn("assistant", [use]));
  await mkdir(join(root, id));
  await symlink(root, join(root, id, "loop"));
  await expect(saveSession(transcript, saved)).rejects.toThrow("Unexpected file type");
});

test.each([
  "{}", '{"type":"summary","summary":"private"}', turn("user", []), turn("assistant", [{}]),
  turn("user", "sidecar only", { isSidechain: true }), turn("assistant", [{ type: "text" }]),
])(
  "rejects a primary transcript without any conversation %#",
  async (history) => {
    await writeFile(transcript, history);
    await expect(saveSession(transcript, saved)).rejects.toThrow("No user or assistant message");
  },
);

test("rejects renamed transcripts before reading an unrelated namesake directory", async () => {
  const renamed = join(root, "projects.jsonl");
  await mkdir(join(root, "projects"));
  await writeFile(join(root, "projects/private"), "private");
  await writeFile(renamed, turn("user", "Hello"));
  await expect(sessionFingerprint(renamed)).rejects.toThrow("UUID");
  await expect(saveSession(renamed, saved)).rejects.toThrow("UUID");
});

test.each([
  { sessionId: undefined }, { sessionId: randomUUID() }, { uuid: undefined },
  { parentUuid: undefined }, { parentUuid: "" }, { uuid: id, parentUuid: id },
])(
  "rejects a transcript that would lose history or continue in another file %#",
  async (metadata) => {
    await writeFile(transcript, turn("user", "Hello", metadata));
    await expect(saveSession(transcript, saved)).rejects.toThrow("resume");
  },
);

test("accepts older session IDs in history and long records across stream boundaries", async () => {
  const history = turn("user", "📚".repeat(65536), { sessionId: randomUUID() })
    + turn("assistant", [use]).trimEnd();
  await writeFile(transcript, history);
  expect((await saveSession(transcript, saved)).uncertain).toEqual(["Bash"]);
  expect(await readFile(join(saved, file), "utf8")).toBe(history);
});

test("only includes the exactly named sidecar directory even on case-insensitive disks", async () => {
  const history = turn("user", "Hello");
  await writeFile(transcript, history);
  await mkdir(join(root, id.toUpperCase()));
  await writeFile(join(root, id.toUpperCase(), "other"), "private");
  await saveSession(transcript, saved);
  expect(await readdir(saved)).toEqual([file]);
  expect(await readFile(join(saved, file), "utf8")).toBe(history);
});

async function layout(folder = "again") {
  const workspace = join(root, folder, "workspace");
  const session = join(root, folder, "session");
  const projects = join(root, "config", "projects");
  await mkdir(workspace, { recursive: true });
  const slug = workspace.replace(/[^A-Za-z0-9]/g, "-");
  return { workspace, session, projects, slug, native: join(projects, slug) };
}

test("a second jump includes old sidecars and only the resumed UUID's new tool results", async () => {
  const { workspace, session, native } = await layout("again 🌱");
  const results = join(id, "tool-results");
  await writeFile(transcript, turn("user", "First turn", { cwd: join(root, "elsewhere") }));
  await mkdir(join(root, results), { recursive: true });
  await writeFile(join(root, results, "old"), "first");
  await saveSession(transcript, saved);
  const resumed = await restoreSession(saved, session);
  const before = await sessionFingerprint(resumed, workspace);

  await mkdir(join(native, results), { recursive: true });
  await writeFile(join(native, results, "old"), "first");
  await writeFile(join(native, results, "new"), "second");
  await mkdir(join(native, "neighbor"));
  await writeFile(join(native, "neighbor/private"), "private");
  await writeFile(join(native, randomUUID() + ".jsonl"), "private");
  expect(await resolveTranscript(workspace, id)).toBe(resumed);
  expect(await sessionFingerprint(resumed)).toBe(before);
  expect(await sessionFingerprint(transcript, workspace)).toBe(before);
  const live = await sessionFingerprint(resumed, workspace);
  expect(live).not.toBe(before);
  await saveSession(resumed, restored, workspace);
  expect(await sessionFingerprint(join(restored, file))).toBe(live);
  expect((await readdir(restored)).sort()).toEqual([id, file]);
  expect((await readdir(join(restored, results))).sort()).toEqual(["new", "old"]);
  expect(await readFile(join(restored, results, "new"), "utf8")).toBe("second");
  await writeFile(join(native, results, "new"), "changed during capture");
  expect(await sessionFingerprint(resumed, workspace)).not.toBe(live);
});

test("refuses conflicting sidecars and links from the native project", async () => {
  const { workspace, session, native } = await layout();
  for (const dir of [session, native]) await mkdir(join(dir, id), { recursive: true });
  const resumed = join(session, file);
  await writeFile(resumed, turn("user", "Hello"));
  await writeFile(join(session, id, "result"), "one");
  await writeFile(join(native, id, "result"), "two");
  await expect(sessionFingerprint(resumed, workspace)).rejects.toThrow("Conflicting");
  await expect(saveSession(resumed, saved, workspace)).rejects.toThrow("Conflicting");
  await rm(join(native, id, "result"));
  await symlink(root, join(native, id, "other"));
  await expect(saveSession(resumed, restored, workspace)).rejects.toThrow("Unexpected file type");
});

test("two transcripts with the same UUID prohibit implicit selection and sidecar merging", async () => {
  const { workspace, session, native } = await layout();
  for (const dir of [session, native]) {
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, file), turn("user", "Hello"));
  }
  await expect(resolveTranscript(workspace, id)).rejects.toThrow("explicit path");
  expect(await resolveTranscript(workspace, join(native, file))).toBe(join(native, file));
  expect(await resolveTranscript(workspace, join("../session", file))).toBe(join(session, file));
  expect(await sessionFingerprint(join(session, file), workspace)).toBe(await sessionFingerprint(join(session, file)));
  await mkdir(join(native, id));
  await expect(sessionFingerprint(join(session, file), workspace)).rejects.toThrow("Another Claude transcript");
});

test("UUID lookup refuses symlinked sibling sessions and native projects", async () => {
  const { workspace, session, projects, native } = await layout();
  await writeFile(transcript, turn("user", "private"));
  await symlink(root, session);
  await expect(resolveTranscript(workspace, id)).rejects.toThrow("session directory");
  await rm(session);
  await mkdir(projects, { recursive: true });
  await symlink(root, native);
  await expect(resolveTranscript(workspace, id)).rejects.toThrow("project directory");
});

test.each(["custom_1", "COM1", "../elsewhere"])("resolves Claude project override %s safely", async (name) => {
  const { workspace, projects, native } = await layout();
  process.env.CLAUDE_CODE_PROJECT_DIR_NAME = name;
  const project = name === "custom_1" ? join(projects, name) : native;
  await mkdir(project, { recursive: true });
  await writeFile(join(project, file), turn("user", "Hello"));
  expect(await resolveTranscript(workspace, id)).toBe(join(project, file));
  await expect(resolveTranscript(workspace, randomUUID())).rejects.toThrow("explicit path");
});

test("long project prefixes must identify a single matching UUID", async () => {
  const { workspace, projects, slug } = await layout("x".repeat(200));
  const first = join(projects, slug.slice(0, 200) + "-abc12");
  const second = join(projects, slug.slice(0, 200) + "-def34");
  await mkdir(first, { recursive: true });
  await mkdir(second);
  await writeFile(join(first, file), turn("user", "Hello"));
  await writeFile(join(second, randomUUID() + ".jsonl"), "private");
  expect(await resolveTranscript(workspace, id)).toBe(join(first, file));
  await writeFile(join(second, file), turn("user", "Other session"));
  await expect(resolveTranscript(workspace, id)).rejects.toThrow("Ambiguous");
  expect(await resolveTranscript(workspace, join(first, file))).toBe(join(first, file));
});
