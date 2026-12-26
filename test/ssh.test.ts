import { expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const cli = process.env.JUMP_TEST_BIN ?? join(import.meta.dir, "../src/cli.ts");

test("SSH round trip, ownership transfer, component reuse and history after damage", () => {
  const root = mkdtempSync(join(tmpdir(), "jump-ssh-"));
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

  try {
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
exec /bin/sh -c "$*"
`, { mode: 0o700 });
    mkdirSync(join(root, ".local/bin"), { recursive: true });
    writeFileSync(join(root, ".local/bin/jump"), '#!/bin/sh\nexec "$JUMP" "$@"\n', { mode: 0o700 });
    expect(run(root, cli, "list", "--on", "fixture")).toContain("No checkpoints yet");
    mkdirSync(repo);
    run(root, "ssh-keygen", "-q", "-t", "ed25519", "-N", "", "-f", "key");
    run(repo, "git", "init", "-q", "--template=");
    writeFileSync(join(repo, "file"), "base");
    run(repo, "git", "add", "file");
    run(repo, "git", "-c", "user.name=Fixture", "-c", "user.email=test@example.org",
      "-c", "gpg.format=ssh", "-c", `user.signingkey=${root}/key`, "commit", "-qS", "-m", "base");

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
    expect(() => keep(join(root, "review/workspace"), sessionId)).toThrow("Another checkout owns");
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
    expect(fetch("continued", "--take-over")).toContain("--on fixture");
    const next = join(root, "continued/workspace");
    expect(() => keep()).toThrow("Another checkout owns");
    expect(() => keep(next, log)).toThrow("Another checkout owns");
    writeFileSync(join(next, "file"), "new");
    expect(keep(next, sessionId)).toContain("checkpoint 5");
    expect(existsSync(env.JUMP_STORE)).toBe(false);
    const receiver = (...args: string[]) => {
      const result = Bun.spawnSync([cli, ...args], { cwd: root, env: { ...env, JUMP_STORE: store } });
      if (!result.success) throw new Error(result.stderr.toString());
      return result.stdout.toString();
    };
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
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}, 30_000);
