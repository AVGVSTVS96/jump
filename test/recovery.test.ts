import { randomUUID } from "node:crypto";
import { expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const cli = join(import.meta.dir, "../src/cli.ts");

test("after source loss, recover the last saved work and flag an unfinished tool without replay", () => {
  const root = mkdtempSync(join(tmpdir(), "jump-"));
  const source = join(root, "source");
  const repo = join(source, "repo");
  const sessionId = randomUUID();
  const filename = sessionId + ".jsonl";
  const log = join(source, filename);
  const destination = join(root, "restored");
  const marker = join(root, "executed");
  const env = {
    HOME: root,
    PATH: `${root}:${process.env.PATH}`,
    JUMP_STORE: join(root, "store"),
  };

  function run(cwd: string, ...cmd: string[]) {
    const result = Bun.spawnSync({ cmd, cwd, env });
    const output = result.stdout.toString() + result.stderr.toString();
    if (!result.success) throw new Error(`${cmd.join(" ")} failed\n${output}`);
    return output;
  }

  try {
    mkdirSync(repo, { recursive: true });
    writeFileSync(join(root, "claude"), '#!/bin/sh\ntouch "$HOME/executed"\n', { mode: 0o700 });
    run(root, "ssh-keygen", "-q", "-t", "ed25519", "-N", "", "-f", "fixture-key");
    run(repo, "git", "init", "-q");
    const draft = join(repo, "draft");
    writeFileSync(draft, "base");
    writeFileSync(join(repo, "obsolete"), "remove me");
    run(repo, "git", "add", ".");
    run(repo, "git", "-c", "user.name=Fixture", "-c", "user.email=test@example.org",
      "-c", "gpg.format=ssh", "-c", `user.signingkey=${root}/fixture-key`, "commit", "-qS", "-m", "base");
    const head = run(repo, "git", "rev-parse", "HEAD");

    writeFileSync(draft, "staged");
    run(repo, "git", "add", "draft");
    writeFileSync(draft, "unstaged");
    rmSync(join(repo, "obsolete"));
    writeFileSync(join(repo, "notes"), "untracked");
    const changes = run(repo, "git", "status", "--porcelain");
    const first = randomUUID();
    const transcript = [
      { type: "user", sessionId, uuid: first, parentUuid: null, message: { role: "user", content: "The release is named Rowan." } },
      { type: "assistant", sessionId, uuid: randomUUID(), parentUuid: first, message: { role: "assistant", content: [
        { type: "tool_use", id: "pending", name: "Bash", input: { command: `touch "${marker}"` } },
      ] } },
    ].map(event => JSON.stringify(event)).join("\n") + "\n";
    writeFileSync(log, transcript);
    const keep = () => run(repo, process.execPath, cli, "keep", "demo", "--claude", log);
    keep();

    writeFileSync(draft, "lost after checkpoint");
    writeFileSync(log, transcript + '{"type":"user","message":');
    expect(keep).toThrow(/incomplete Claude transcript/);
    rmSync(source, { recursive: true });
    const status = run(root, process.execPath, cli, "status", "demo");
    const recover = () => run(root, process.execPath, cli, "recover", "demo", "--into", destination);
    const recovery = recover();
    for (const report of [status, recovery]) {
      expect(report).toContain("Unknown outcome: Bash");
      expect(report).not.toContain(marker);
    }
    expect(existsSync(marker)).toBe(false);
    expect(readFileSync(join(destination, "session", filename), "utf8")).toBe(transcript);
    const restored = join(destination, "workspace");
    expect(run(restored, "git", "rev-parse", "HEAD")).toBe(head);
    expect(run(restored, "git", "status", "--porcelain")).toBe(changes);
    expect(run(restored, "git", "show", ":draft")).toBe("staged");
    expect(readFileSync(join(restored, "draft"), "utf8")).toBe("unstaged");
    expect(existsSync(join(restored, "obsolete"))).toBe(false);
    expect(readFileSync(join(restored, "notes"), "utf8")).toBe("untracked");

    writeFileSync(join(restored, "draft"), "new work");
    expect(recover).toThrow();
    expect(readFileSync(join(restored, "draft"), "utf8")).toBe("new work");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
