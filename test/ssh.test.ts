import { expect, onTestFinished, test } from "bun:test";
import { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const cli = process.env.JUMP_TEST_BIN ?? join(import.meta.dir, "../src/cli.ts");

function fixture() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "jump-ssh-")));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const repo = join(root, "repo");
  const store = join(root, "remote");
  const env = {
    PATH: `${root}:${process.env.PATH}`, HOME: root, TMPDIR: root,
    JUMP_STORE: join(root, "local"), REMOTE_STORE: store, JUMP: cli,
  };

  function run(cwd: string, ...cmd: string[]) {
    const result = Bun.spawnSync(cmd, { cwd, env });
    const output = result.stdout.toString() + result.stderr.toString();
    if (!result.success) throw new Error(output);
    return output;
  }
  // Keep the public SSH command boundary, including a separate receiver
  // process and store. Only the network and authentication are replaced.
  writeFileSync(join(root, "ssh"), `#!/bin/sh
set -eu
while [ "$1" != -- ]; do shift; done
shift
[ "$1" = fixture ] || exit 1
shift
cd "$HOME"
export JUMP_STORE="$REMOTE_STORE"
if [ "$2" = claim ] && [ -f "$HOME/drop-claim" ]; then
  [ -s "$HOME/drop-claim" ] && /bin/sh -c "$*" >/dev/null
  exit 255
fi
exec /bin/sh -c "$*"
`, { mode: 0o700 });
  mkdirSync(join(root, ".local/bin"), { recursive: true });
  writeFileSync(join(root, ".local/bin/jump"), '#!/bin/sh\nexec "$JUMP" "$@"\n', { mode: 0o700 });
  const receiver = (...args: string[]) => {
    const result = Bun.spawnSync([cli, ...args], { cwd: root, env: { ...env, JUMP_STORE: store } });
    if (!result.success) throw new Error(result.stderr.toString());
    return result.stdout.toString();
  };

  function checkout() {
    mkdirSync(repo);
    run(root, "ssh-keygen", "-q", "-t", "ed25519", "-N", "", "-f", "key");
    run(repo, "git", "init", "-q", "--template=");
    writeFileSync(join(repo, "file"), "base");
    run(repo, "git", "add", "file");
    run(repo, "git", "-c", "user.name=Fixture", "-c", "user.email=test@example.org",
      "-c", "gpg.format=ssh", "-c", `user.signingkey=${root}/key`, "commit", "-qS", "-m", "base");
    return repo;
  }
  return { root, store, env, run, receiver, checkout };
}

test("SSH round trip, ownership transfer, component reuse and history after damage", () => {
  const { root, store, env, run, receiver, checkout } = fixture();
  const repo = checkout();
  expect(run(root, cli, "list", "--on", "fixture")).toContain("No checkpoints yet");

  const sessionId = randomUUID();
  const filename = sessionId + ".jsonl";
  const log = join(root, filename);
  const first = randomUUID();
  const prompt = JSON.stringify({ type: "user", sessionId, uuid: first, parentUuid: null,
    message: { role: "user", content: "Hello." } }) + "\n";
  const reply = JSON.stringify({ type: "assistant", sessionId, uuid: randomUUID(), parentUuid: first,
    message: { role: "assistant", content: "Hello again." } }) + "\n";
  writeFileSync(log, prompt);
  const keep = (cwd = repo, file = log) => run(cwd, cli, "keep", "demo", "--on", "fixture", "--claude", file);
  expect(keep()).toContain("checkpoint 1");
  expect(run(root, cli, "list", "--on", "fixture")).toMatch(/^demo  1  /);
  expect(keep()).toContain("unchanged");
  writeFileSync(join(repo, "file"), "edit");
  writeFileSync(join(repo, "notes.private"), "source notes");
  expect(keep()).toContain("checkpoint 2");
  writeFileSync(log, prompt + reply);
  expect(keep()).toContain("checkpoint 3");
  const saved = (n: number, file: string) => join(store, "demo", String(n), file);
  const inode = (n: number, file: string) => statSync(saved(n, file)).ino;
  expect(inode(1, "base.pack")).toBe(inode(3, "base.pack"));
  expect(inode(1, "session/" + filename)).toBe(inode(2, "session/" + filename));
  expect(inode(2, "workspace/workspace.pack")).toBe(inode(3, "workspace/workspace.pack"));
  const fetch = (name: string, ...args: string[]) =>
    run(root, cli, "recover", "demo", "--from", "fixture", "--into", join(root, name), ...args);
  expect(fetch("review")).toContain("for review");
  expect(() => keep(join(root, "review/workspace"), sessionId)).toThrow("Another writer owns");
  expect(() => fetch("blocked", "--checkpoint", "1", "--take-over")).toThrow();
  expect(existsSync(join(root, "blocked"))).toBe(false);
  const slug = join(realpathSync(root), "collision/workspace").replace(/[^a-zA-Z0-9]/g, "-");
  const native = join(root, ".claude/projects", slug);
  mkdirSync(native, { recursive: true });
  writeFileSync(join(native, filename), prompt);
  expect(() => fetch("collision", "--take-over")).toThrow("Multiple Claude transcripts");
  expect(keep()).toContain("unchanged");
  const ignore = join(root, ".config/git");
  mkdirSync(ignore, { recursive: true });
  writeFileSync(join(ignore, "ignore"), "*.private\n");
  expect(() => fetch("other-ignores", "--take-over")).toThrow("ignore rules");
  rmSync(join(ignore, "ignore"));
  expect(keep()).toContain("unchanged");
  // The claim commits but its reply disappears. Only an exact match on
  // writer, revision and payload should let Jump print a continuation.
  writeFileSync(join(root, "drop-claim"), "");
  expect(() => fetch("never-received", "--take-over")).toThrow("Takeover unconfirmed");
  expect(keep()).toContain("unchanged");
  writeFileSync(join(root, "drop-claim"), "committed");
  expect(fetch("continued", "--take-over")).toContain("--on fixture");
  const next = join(root, "continued/workspace");
  expect(() => keep()).toThrow("Another writer owns");
  expect(() => keep(next, log)).toThrow("Another writer owns");
  writeFileSync(join(next, "file"), "new");
  expect(keep(next, sessionId)).toContain("checkpoint 5");
  expect(existsSync(env.JUMP_STORE)).toBe(false);
  expect(receiver("prune", "demo", "--keep", "2")).toContain("Removed 2");
  expect(receiver("history", "demo").trim().split("\n").map(x => x.split(" ")[0])).toEqual(["5", "3"]);
  expect(fetch("current")).toContain("checkpoint 5");
  expect(readFileSync(join(root, "current/session", filename), "utf8")).toBe(prompt + reply);
  writeFileSync(saved(5, "workspace/workspace.pack"), "damaged");
  expect(() => keep(next, sessionId)).toThrow("integrity");
  const watcher = Bun.spawnSync([cli, "keep", "demo", "--on", "fixture", "--claude", sessionId, "--every", "1s"],
    { cwd: next, env, timeout: 5000, killSignal: "SIGKILL" });
  expect(watcher.exitCode).toBe(4);
  expect(watcher.stderr.toString()).not.toContain("Retrying");
  expect(() => fetch("damaged")).toThrow("integrity");
  expect(existsSync(join(root, "damaged"))).toBe(false);
  expect(fetch("earlier", "--checkpoint", "3")).toContain("checkpoint 3");
  expect(readFileSync(join(root, "earlier/workspace/file"), "utf8")).toBe("edit");
  expect(() => receiver("prune", "demo", "--keep", "1")).toThrow("integrity");
}, 30_000);

test("Codex transfers one thread and dirty checkout and can save again after losing the source", () => {
  const { root, run, checkout } = fixture();
  const repo = checkout();
  const id = randomUUID();
  const file = `rollout-2026-12-26T08-30-00-${id}.jsonl`;
  const folder = "sessions/2026/12/26";
  const home = join(root, ".codex");
  const log = join(home, folder, file);
  const timestamp = "2026-12-26T08:30:00.000Z";
  const record = (type: string, payload: object) => JSON.stringify({ type, payload, timestamp }) + "\n";
  const meta = record("session_meta", {
    id, cwd: repo, source: "cli", timestamp, originator: "codex-tui", cli_version: "0.177.4",
  });
  const message = (text: string) => record("response_item", { type: "message", role: "user", content: [{ type: "input_text", text }] });
  const first = meta + message("context only in the conversation") +
    record("response_item", { type: "function_call", name: "exec_command", call_id: "c1", arguments: "REDACTED_FIXTURE_ARGUMENT" });
  mkdirSync(join(home, folder), { recursive: true });
  writeFileSync(log, first);
  writeFileSync(join(home, "auth.json"), "not part of the checkpoint");
  writeFileSync(join(repo, "file"), "unsaved draft");
  const keep = (cwd: string, value: string) => run(cwd, cli, "keep", "demo", "--codex", value, "--on", "fixture");
  expect(keep(repo, id)).toContain("checkpoint 1");
  expect(run(root, cli, "list", "--on", "fixture")).toContain("Codex CLI");
  const status = () => JSON.parse(run(root, cli, "status", "demo", "--on", "fixture", "--json"));
  const original = status();
  expect(original).toEqual({
    name: "demo", format: "codex-v1", checkpoint: 1, revision: 1,
    hash: expect.stringMatching(/^[a-f0-9]{64}$/), writer: expect.stringMatching(/^[a-f0-9]{64}$/),
    saved: expect.any(String), uncertain: ["exec_command"],
  });
  expect(keep(repo, log)).toContain("unchanged");
  writeFileSync(log, first + '{"type":');
  expect(() => keep(repo, log)).toThrow("incomplete Codex");
  rmSync(repo, { recursive: true });
  rmSync(home, { recursive: true });
  const dest = join(root, "new project");
  const report = run(root, cli, "recover", "demo", "--from", "fixture", "--into", dest, "--take-over");
  expect(report).toContain("Unknown outcome: exec_command");
  expect(report).not.toContain("REDACTED_FIXTURE_ARGUMENT");
  const after = status();
  expect(after.writer).not.toBe(original.writer);
  expect(after).toEqual({ ...original, revision: 2, writer: after.writer });
  expect(report).toContain(`CODEX_HOME='${dest}/session' codex resume --no-daemon -C '${dest}/workspace' ${id}`);
  const next = join(dest, "session", folder, file);
  expect(report).toContain(`--codex '${next}' --on fixture`);
  expect(readFileSync(next, "utf8")).toBe(first);
  expect(existsSync(join(dest, "session/auth.json"))).toBe(false);
  expect(readFileSync(join(dest, "workspace/file"), "utf8")).toBe("unsaved draft");
  expect(keep(join(dest, "workspace"), id)).toContain("unchanged");
  writeFileSync(next, first + message("continued"));
  expect(keep(join(dest, "workspace"), next)).toContain("checkpoint 3");
  const review = join(root, "review");
  run(root, cli, "recover", "demo", "--from", "fixture", "--into", review);
  expect(readFileSync(join(review, "session", folder, file), "utf8")).toBe(first + message("continued"));
}, 30_000);

test("SQLite restores committed WAL data without Git and fences the old producer", () => {
  const { root, run, store, receiver } = fixture();
  const source = join(root, "notes #1.db");
  const keep = (file: string) => run(root, cli, "keep", "demo", "--sqlite", file, "--on", "fixture");
  const recover = (name: string, ...args: string[]) =>
    run(root, cli, "recover", "demo", "--from", "fixture", "--into", join(root, name), ...args);
  using db = new Database(source);
  db.exec("PRAGMA journal_mode=WAL; CREATE TABLE notes(text); INSERT INTO notes VALUES('saved'); BEGIN; INSERT INTO notes VALUES('pending')");
  expect(keep(source)).toContain("checkpoint 1");
  expect(run(root, cli, "status", "demo", "--on", "fixture")).toContain("SQLite");
  expect(JSON.parse(receiver("status", "demo", "--json"))).toMatchObject({ format: "sqlite-v1", uncertain: [] });
  expect(keep(source)).toContain("unchanged");
  const report = recover("copy", "--take-over");
  expect(report).not.toContain("Claude");
  expect(report).not.toContain("Git");
  const path = join(root, "copy/database.sqlite");
  expect(report).toContain(`--sqlite '${path}' --on fixture`);
  db.exec("COMMIT");
  expect(() => keep(source)).toThrow("Another writer owns");
  using copy = new Database(path);
  expect(copy.query("SELECT * FROM notes").values()).toEqual([["saved"]]);
  copy.exec("INSERT INTO notes VALUES('after takeover')");
  expect(keep(path)).toContain("checkpoint 3");
  expect(receiver("prune", "demo", "--keep", "1")).toContain("Removed 1");
  expect(existsSync(join(store, "demo/1/database.sqlite"))).toBe(false);
  expect(existsSync(join(store, "demo/1/revision.json"))).toBe(true);
  recover("review");
  using review = new Database(join(root, "review/database.sqlite"));
  expect(review.query("SELECT * FROM notes").values()).toEqual([["saved"], ["after takeover"]]);
  writeFileSync(join(store, "demo/3/database.sqlite"), "damaged");
  expect(() => receiver("status", "demo", "--json")).toThrow("integrity");
  expect(() => recover("damaged")).toThrow("integrity");
  expect(existsSync(join(root, "damaged"))).toBe(false);
}, 30_000);
