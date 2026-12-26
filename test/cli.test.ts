import { createHash } from "node:crypto";
import { test, expect } from "bun:test";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const cli = join(import.meta.dir, "../src/cli.ts");

test("keep requires one source and reports incompatible options", () => {
  for (const options of [[], ["--codex", "one", "--claude", "two"], ["--sqlite", "one", "--codex", "two"]]) {
    const result = Bun.spawnSync([cli, "keep", "demo", ...options]);
    expect(result.exitCode).toBe(1);
    expect(result.stderr.toString()).toContain("Choose one source");
  }
  const bad = Bun.spawnSync([cli, "recover", "demo", "--on", "fixture"]);
  expect(bad.stderr.toString()).toContain("Unexpected --on for recover");
});

test("workspace .env cannot select where Jump sends private data", async () => {
  const dir = await mkdtemp(join(tmpdir(), "jump-env-"));
  try {
    await writeFile(join(dir, ".env"), "JUMP_STORE=unexpected\n");
    const result = Bun.spawnSync([cli, "status", "demo"], { cwd: dir, env: { HOME: dir, PATH: process.env.PATH } });
    expect(result.exitCode).toBe(1);
    expect(result.stderr.toString()).toContain("No checkpoint");
  } finally {
    await rm(dir, { recursive: true });
  }
});

test("a store under the source repo is rejected before capture, including symlink parents", async () => {
  const root = await mkdtemp(join(tmpdir(), "jump-path-"));
  try {
    const cwd = join(root, "repo");
    await mkdir(cwd);
    await symlink(cwd, join(root, "alias"));
    const env = { PATH: process.env.PATH, JUMP_STORE: join(root, "alias/new/store") };
    const result = Bun.spawnSync([cli, "keep", "demo", "--claude", "test.jsonl"], { cwd, env });
    expect(result.exitCode).toBe(1);
    expect(result.stderr.toString()).toContain("separate");
  } finally {
    await rm(root, { recursive: true });
  }
});

test("SSH destinations cannot inject local options or remote commands", () => {
  for (const [host, bin] of [["-V", "jump"], ["host;echo", "jump"], ["server", "/bin/jump;echo"]]) {
    const result = Bun.spawnSync([cli, "status", "demo", "--on=" + host], {
      env: { PATH: process.env.PATH, JUMP_REMOTE_BIN: bin },
    });
    expect(result.exitCode).toBe(1);
    expect(result.stderr.toString()).toContain("Expected an");
  }
});

test("receiver rejects a wrong digest or undeclared file before publication", async () => {
  const root = await mkdtemp(join(tmpdir(), "jump-receive-"));
  try {
    await mkdir(join(root, "workspace"));
    await mkdir(join(root, "session"));
    const hash = createHash("sha256").update("base").digest("hex");
    const component = { state: hash, hash: createHash("sha256").digest("hex") };
    const manifest = JSON.stringify({
      format: "claude-v1", saved: new Date().toISOString(), base: { state: "0".repeat(40), hash }, session: component, workspace: component, uncertain: [],
    });
    await writeFile(join(root, "checkpoint.json"), manifest);
    await writeFile(join(root, "base.pack"), "base");
    const env = { PATH: process.env.PATH, JUMP_STORE: join(root, "store") };
    function reject(digest: string, ...extra: string[]) {
      const tar = Bun.spawnSync(["tar", "--no-xattrs", "-cf", "-", "-C", root,
        "checkpoint.json", "base.pack", "workspace", "session", ...extra]);
      expect(tar.success).toBe(true);
      const result = Bun.spawnSync([cli, "receive", "demo", "0", "1".repeat(64), digest], { env, stdin: tar.stdout });
      expect(result.exitCode).toBe(1);
      return result.stderr.toString();
    }
    expect(reject("0".repeat(64))).toContain("integrity");
    await writeFile(join(root, "private.tmp"), "discard me");
    expect(reject(createHash("sha256").update(manifest).digest("hex"), "private.tmp")).toContain("Unexpected checkpoint payload");
    const status = Bun.spawnSync([cli, "status", "demo"], { env });
    expect(status.stderr.toString()).toContain("No checkpoint");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
