import { afterEach, beforeEach, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { instructions, resolveTranscript, restoreSession, saveSession, sessionFingerprint } from "../src/integrations/codex";

const id = "01a2b255-f3a5-73e3-a477-c1c5ddd60420";
const timestamp = "2026-12-26T12:31:47.000Z";
const file = `rollout-2026-12-26T07-31-47-${id}.jsonl`;
const day = "sessions/2026/12/26";
const originalHome = process.env.CODEX_HOME;
let root: string, home: string, transcript: string, saved: string;

beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), "jump-codex-")));
  home = process.env.CODEX_HOME = join(root, "codex");
  transcript = join(home, day, file);
  saved = join(root, "saved");
  await mkdir(dirname(transcript), { recursive: true });
});
afterEach(async () => {
  if (originalHome === undefined) delete process.env.CODEX_HOME;
  else process.env.CODEX_HOME = originalHome;
  await rm(root, { recursive: true, force: true });
});

function record(type: string, payload: object, ordinal?: number) {
  return JSON.stringify({ type, payload, ordinal, timestamp }) + "\n";
}
function meta(extra = {}) {
  return record("session_meta", { id, session_id: id, source: "cli", cwd: root, timestamp,
    originator: "codex-tui", cli_version: "0.177.4", ...extra });
}
function message(text = "Remember indigo") {
  return record("response_item", { type: "message", role: "user", content: [{ type: "input_text", text }] });
}
function call(call_id: string, name: string, type = "function_call") {
  return record("response_item", { type, name, call_id, arguments: "secret" });
}
function result(call_id: string, output = "done", type = "function_call_output") {
  return record("response_item", { type, call_id, output });
}

test("copies just the rollout, then resumes by UUID in a private home and saves new turns", async () => {
  const history = meta({ source: "exec" }) + message("📚".repeat(65536)) + record("future_record", { extra: true });
  await writeFile(transcript, history);
  const fingerprint = await sessionFingerprint(transcript);
  await writeFile(join(home, "auth.json"), "private");
  await writeFile(join(home, "state.sqlite"), "unrelated");
  await writeFile(transcript.replace(id, randomUUID()), "other session");
  expect(await resolveTranscript(root, id)).toBe(transcript);
  expect(await saveSession(transcript, saved)).toEqual({ uncertain: [] });
  expect(await readdir(saved)).toEqual([file]);
  const target = join(root, "recovered copy");
  await mkdir(target);
  const restored = await restoreSession(saved, join(target, "session"));
  expect(restored).toBe(join(target, "session", day, file));
  expect((await stat(restored)).mode & 0o777).toBe(0o600);
  expect(await readFile(restored, "utf8")).toBe(history);
  expect(await sessionFingerprint(restored)).toBe(fingerprint);
  const workspace = join(target, "workspace");
  await mkdir(workspace);
  await expect(resolveTranscript(workspace, id)).rejects.toThrow("Ambiguous");
  process.env.CODEX_HOME = join(target, "session");
  expect(await resolveTranscript(workspace, id)).toBe(restored);
  expect(instructions(join(target, "workspace"), restored).at(-1)).toBe(
    `CODEX_HOME='${target}/session' codex resume --no-daemon -C '${target}/workspace' ${id}`);
  await writeFile(restored, history + message("new context"));
  expect(await sessionFingerprint(restored)).not.toBe(fingerprint);
  expect(await readFile(join(saved, file), "utf8")).toBe(history);
  await expect(restoreSession(saved, home)).rejects.toThrow();
  expect(await readFile(join(home, "auth.json"), "utf8")).toBe("private");
});

test("UUID lookup checks the latest cwd and refuses ambiguous sessions", async () => {
  await expect(resolveTranscript(root, id)).rejects.toThrow("No Codex rollout");
  await writeFile(transcript, meta({ cwd: "/elsewhere" }) + message());
  await expect(resolveTranscript(root, id)).rejects.toThrow("another workspace");
  expect(await resolveTranscript(root, transcript)).toBe(transcript);
  await writeFile(transcript, meta({ cwd: "/elsewhere" }) + message() + record("turn_context", { cwd: root }));
  expect(await resolveTranscript(root, id)).toBe(transcript);
  await writeFile(transcript.replace("07-31-47", "07-31-48"), meta() + message());
  await expect(resolveTranscript(root, id)).rejects.toThrow("Ambiguous");
});

test("keeps unresolved, interrupted and custom actions private, even after resume", async () => {
  await writeFile(transcript, meta() + message() + call("1", "exec_command") + result("1") +
    call("2", "exec_command") + result("2", "aborted") + call("3", "private_tool") +
    call("4", "apply_patch", "custom_tool_call") + result("4", "done", "custom_tool_call_output") +
    call("5", "apply_patch", "custom_tool_call") + message("continue"));
  expect(await saveSession(transcript, saved)).toEqual({ uncertain: ["exec_command", "unknown tool", "apply_patch"] });
});

test("a running shell stays uncertain until Codex records that command's completion", async () => {
  const history = meta() + message() + call("1", "exec_command") +
    result("1", "Chunk ID: abc\nProcess running with session ID 123\nOutput:\n");
  await writeFile(transcript, history);
  expect(await saveSession(transcript, saved)).toEqual({ uncertain: ["exec_command (background)"] });
  await writeFile(transcript, history + record("event_msg", {
    type: "item_completed", item: { type: "CommandExecution", id: "1", status: "completed" },
  }));
  expect(await saveSession(transcript, join(root, "after"))).toEqual({ uncertain: [] });
});

test.each([
  [() => meta({ history_base: { thread_id: randomUUID() } }) + message(), /parent rollout/],
  [() => meta({ source: { subagent: {} } }) + message(), /standalone/],
  [() => meta({ id: randomUUID() }) + message(), /session ID/],
  [() => meta({ session_id: randomUUID() }) + message(), /session ID/],
  [() => message(), /incomplete/],
  [() => meta({ originator: undefined }) + message(), /metadata/],
  [() => meta() + message("<environment_context>"), /No user/],
  [() => meta() + message() + message().replace('"timestamp"', '"missing"'), /incomplete/],
  [() => meta() + message() + record("event_msg", {}, 7), /incomplete/],
  [() => meta() + message() + '{"secret":', /^Malformed or incomplete Codex rollout$/],
] as const)("rejects an unusable Codex rollout %#", async (history, error) => {
  await writeFile(transcript, history());
  await expect(saveSession(transcript, saved)).rejects.toThrow(error);
});

test("rejects invalid UTF-8 and symlinked rollouts", async () => {
  const history = Buffer.from(meta() + message());
  history[history.indexOf("indigo")] = 0xff;
  await writeFile(transcript, history);
  await expect(saveSession(transcript, saved)).rejects.toThrow(/utf-8/i);
  const link = join(root, file);
  await symlink(transcript, link);
  await expect(sessionFingerprint(link)).rejects.toThrow("regular");
  await expect(saveSession(link, join(root, "again"))).rejects.toThrow("regular");
});
