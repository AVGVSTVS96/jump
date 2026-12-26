import { $ } from "bun";
import { expect, onTestFinished, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { appendFile, mkdir, mkdtemp, open, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const cli = join(import.meta.dir, "../src/cli.ts");

test.each(["0s", "1", "1.5s", "1441m"])("rejects --every %s before starting a watcher", (interval) => {
  const result = Bun.spawnSync([cli, "keep", "demo", "--claude", "demo.jsonl", "--every", interval], {
    env: { PATH: process.env.PATH, JUMP_STORE: "" },
  });
  expect(result.exitCode).toBe(1);
  expect(result.stderr.toString()).toContain("interval");
});

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "jump-watch-"));
  onTestFinished(() => rm(root, { recursive: true, force: true }));
  const cwd = join(root, "repo");
  const env = { HOME: root, PATH: `${root}:${process.env.PATH}`, JUMP_STORE: join(root, "store") };
  await mkdir(cwd);
  const run = new $.Shell().cwd(cwd).env(env);
  const key = join(root, "fixture-key");
  await run`ssh-keygen -q -t ed25519 -N "" -f ${key}`;
  await run`git init -q --template=`;
  await writeFile(join(cwd, "draft"), "base");
  await run`git add draft`;
  await run`git -c user.name=Fixture -c user.email=test@example.org -c gpg.format=ssh -c user.signingkey=${key} commit -qS -m "test: seed workspace"`;

  const sessionId = randomUUID();
  const filename = sessionId + ".jsonl";
  const transcript = join(root, filename);
  const first = randomUUID();
  const prompt = JSON.stringify({
    type: "user", sessionId, cwd, uuid: first, parentUuid: null,
    message: { role: "user", content: "Revise the draft." },
  }) + "\n";
  const reply = JSON.stringify({
    type: "assistant", sessionId, cwd, uuid: randomUUID(), parentUuid: first,
    message: { role: "assistant", content: [{ type: "text", text: "Here is a revision." }] },
  }) + "\n";
  await writeFile(transcript, prompt);

  const log = join(root, "watch.log");
  async function start(every = "1s") {
    await using output = await open(log, "wx");
    return Bun.spawn([cli, "keep", "demo", "--claude", transcript, "--every", every], {
      cwd, env, stdout: output.fd, stderr: output.fd, timeout: 25_000, killSignal: "SIGKILL",
    });
  }
  async function waitFor(watcher: Bun.Subprocess, message: string) {
    while (watcher.exitCode === null && !watcher.signalCode && !(await readFile(log, "utf8")).includes(message))
      await Bun.sleep(25);
    expect(await readFile(log, "utf8")).toContain(message);
  }
  return { root, cwd, run, filename, transcript, prompt, reply, log, start, waitFor };
}

test("foreground keep retries torn records, skips unchanged content and exits on takeover", async () => {
  const { root, cwd, run, filename, transcript, prompt, reply, log, start, waitFor } = await fixture();
  await using watcher = await start();
  await waitFor(watcher, "checkpoint 1");
  const initial = await run`${cli} status demo`.text();
  await appendFile(transcript, reply.slice(0, -2));
  await waitFor(watcher, "Retrying in 1s");
  expect(await readFile(log, "utf8")).toContain("incomplete Claude transcript");
  expect(await run`${cli} status demo`.text()).toBe(initial);

  // Rolling back the partial append forces a successful but unchanged retry.
  await writeFile(transcript, prompt);
  await waitFor(watcher, "back in sync");
  expect(await run`${cli} status demo`.text()).toBe(initial);

  await appendFile(transcript, reply);
  await waitFor(watcher, "checkpoint 2");
  await writeFile(join(cwd, "draft"), "revised");
  await waitFor(watcher, "checkpoint 3");

  const dest = join(root, "recovered");
  await run`${cli} recover demo --into ${dest} --take-over`.quiet();
  expect(await watcher.exited).toBe(3);
  expect(await readFile(log, "utf8")).toContain("Another writer owns");
  expect(await readFile(join(dest, "session", filename), "utf8")).toBe(prompt + reply);
  expect(await readFile(join(dest, "workspace/draft"), "utf8")).toBe("revised");
}, 30_000);

test("keep stops before capturing a fresh checkout at the same path", async () => {
  const { root, cwd, run, start, waitFor, log } = await fixture();
  const replacement = join(root, "replacement");
  await run`git clone -q --no-local . ${replacement}`;
  await writeFile(join(replacement, "draft"), "unrelated edits");
  // A capture would retry this lock instead of detecting the lost identity.
  await writeFile(join(replacement, ".git/index.lock"), "");
  await using watcher = await start();
  await waitFor(watcher, "checkpoint 1");
  const initial = await run`${cli} status demo`.text();
  await rename(cwd, join(root, "old"));
  await rename(replacement, cwd);

  expect(await watcher.exited).toBe(3);
  expect(await readFile(log, "utf8")).toContain("Source replaced");
  expect(await Bun.file(join(cwd, ".git/jump-id")).exists()).toBe(false);
  expect(await run`${cli} status demo`.text()).toBe(initial);
}, 30_000);

test("an identity change during packing discards the in-flight save", async () => {
  const { root, cwd, start, log } = await fixture();
  const replacement = randomUUID();
  // Swap the identity inside a real capture without racing the Git subprocess.
  await writeFile(join(root, "git"), `#!/bin/sh
case " $* " in
  *" pack-objects "*) printf %s ${replacement} > "$HOME/repo/.git/jump-id" ;;
esac
exec "${Bun.which("git")}" "$@"
`, { mode: 0o700 });

  await using watcher = await start();
  expect(await watcher.exited).toBe(3);
  expect(await readFile(join(cwd, ".git/jump-id"), "utf8")).toBe(replacement);
  expect(await readFile(log, "utf8")).toContain("Source replaced");
  expect(await readdir(join(root, "store/demo"))).toEqual([]);
}, 30_000);

test.each(["SIGINT", "SIGTERM"] as const)("%s stops keep cleanly between saves", async (signal) => {
  const { root, run, start, waitFor } = await fixture();
  await using watcher = await start("1m");
  await waitFor(watcher, "checkpoint 1");
  watcher.kill(signal);
  expect(await watcher.exited).toBe(0);
  expect(await readdir(join(root, "store/demo"))).toEqual(["1"]);
  expect(await run`${cli} status demo`.text()).toContain("checkpoint 1");
}, 30_000);

test("stopping a periodic save interrupts a blocked helper and discards its export", async () => {
  const root = await mkdtemp(join(tmpdir(), "jump-helper-"));
  onTestFinished(() => rm(root, { recursive: true, force: true }));
  const helper = join(root, "capture");
  await mkdir(join(root, "source"));
  await writeFile(helper, `#!/bin/sh
set -eu
echo draft > "$3/note"
echo '{"format":"draft-v1"}'
touch "$HOME/started"
exec sleep 30
`, { mode: 0o700 });
  const env = { PATH: process.env.PATH, HOME: root, TMPDIR: root, JUMP_STORE: join(root, "store") };
  await using watcher = Bun.spawn([cli, "keep", "demo", "--source", "source", "--via", helper, "--every", "1m"], {
    cwd: root, env, timeout: 8000, killSignal: "SIGKILL",
  });
  const started = Bun.file(join(root, "started"));
  while (watcher.exitCode === null && !watcher.signalCode && !(await started.exists())) await Bun.sleep(20);
  expect(await started.exists()).toBe(true);
  watcher.kill("SIGTERM");
  expect(await watcher.exited).toBe(0);
  expect(await readdir(join(root, "store/demo"))).toEqual([]);
  expect((await readdir(root)).filter(name => name.startsWith("jump-capture-"))).toEqual([]);
}, 12_000);
