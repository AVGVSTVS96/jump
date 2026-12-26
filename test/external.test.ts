import { expect, onTestFinished, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const cli = process.env.JUMP_TEST_BIN ?? join(import.meta.dir, "../src/cli.ts");

function capture(details: object = {}, copy = "ln") {
  return `${copy} "$2/note" "$3/export"
echo '${JSON.stringify({ format: "notes-v1", ...details })}'`;
}

function script(path: string, body: string) {
  writeFileSync(path, "#!/bin/sh\nset -eu\n" + body + "\n", { mode: 0o700 });
}

function fixture() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "jump-app-")));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const source = join(root, "notes");
  mkdirSync(source);
  writeFileSync(join(source, "note"), "first");
  const via = join(root, "notes helper");
  const store = join(root, "store");
  const env = { PATH: `${root}:${process.env.PATH}`, HOME: root, TMPDIR: root, JUMP_STORE: store, JUMP: cli };
  function install(save = capture(), load = 'mv "$2/export" "$3/note"') {
    script(via, `case "$1" in
  capture) ${save} ;;
  restore) [ "$JUMP_FORMAT" = notes-v1 ]
    ${load} ;;
  *) exit 2 ;;
esac`);
  }
  function run(...args: string[]) {
    const result = Bun.spawnSync([cli, ...args], { cwd: root, env });
    if (!result.success) throw new Error(result.stderr.toString());
    return result.stdout.toString();
  }
  const keep = (dir = source, ...args: string[]) => run("keep", "draft", "--source", dir, "--via", via, ...args);
  const status = (...args: string[]) => JSON.parse(run("status", "draft", "--json", ...args));
  return { root, store, source, via, env, install, run, keep, status };
}

test("SSH allows raw recovery without a helper and blocks takeover when an attachment is missing", () => {
  const { root, source, via, install, run, keep, status } = fixture();
  mkdirSync(join(root, "remote/.local/bin"), { recursive: true });
  script(join(root, "remote/.local/bin/jump"), 'exec "$JUMP" "$@"');
  script(join(root, "ssh"), `while [ "$1" != -- ]; do shift; done
[ "$2" = fixture ]
shift 2
cd "$HOME/remote"
export HOME="$PWD" JUMP_STORE="$PWD/store"
exec /bin/sh -c "$*"`);
  const recover = (dir: string, ...args: string[]) =>
    run("recover", "draft", "--from", "fixture", "--into", dir, ...args);
  const remoteStatus = () => status("--on", "fixture");
  // A matching format name on PATH must never select an executable.
  script(join(root, "notes-v1"), 'touch "$TMPDIR/auto-run"');
  writeFileSync(join(source, "photo"), "portrait");
  const notes = `if [ -f "$2/photo" ]; then cp "$2/photo" "$3/photo"; fi
${capture()}`;
  install(notes);
  keep(source, "--on", "fixture");
  rmSync(via);
  const first = remoteStatus();
  expect(first).toMatchObject({ format: "app-v1", app: "notes-v1", revision: 1, uncertain: null });
  recover("raw");
  expect(readFileSync(join(root, "raw/payload/export"), "utf8")).toBe("first");
  expect(() => recover("blocked", "--take-over")).toThrow("--via");
  expect(existsSync(join(root, "blocked"))).toBe(false);
  expect(existsSync(join(root, "auto-run"))).toBe(false);

  install(notes); // Restore only the note.
  expect(() => recover("lossy", "--via", via, "--take-over")).toThrow("different export");
  expect(remoteStatus()).toEqual(first);
  install(notes, 'mv "$2/export" "$3/note" && mv "$2/photo" "$3/photo"');
  const next = join(root, "new copy/app");
  const report = recover("new copy", "--via", via, "--take-over");
  expect(report).toContain(`--source '${next}' --via '${via}' --on fixture`);
  expect(remoteStatus().writer).not.toBe(first.writer);
  expect(() => keep(source, "--on", "fixture")).toThrow("Another writer owns");
  expect(keep(next, "--on", "fixture")).toContain("unchanged");
  writeFileSync(join(next, "note"), "continued");
  expect(keep(next, "--on", "fixture")).toContain("checkpoint 3");
  recover("again", "--via", via);
  expect(readFileSync(join(root, "again/app/note"), "utf8")).toBe("continued");
  expect(readFileSync(join(root, "again/app/photo"), "utf8")).toBe("portrait");
}, 30_000);

test("a symlinked helper receives its selected name and keeps it in the next command", () => {
  const { root, source, via, install, run } = fixture();
  const alias = join(root, "jump-notes");
  symlinkSync(via, alias);
  const check = '[ "$0" = "$HOME/jump-notes" ]\n';
  install(check + capture(), check + 'mv "$2/export" "$3/note"');
  run("keep", "draft", "--source", source, "--via", alias);
  const report = run("recover", "draft", "--into", "copy", "--via", alias, "--take-over");
  expect(report).toContain(`--via '${alias}'`);
});

test("only an explicit local helper can act on a source", () => {
  const { root, source, via, store, install, run, keep, status } = fixture();
  const marker = join(root, "called");
  install('touch "$HOME/called"\n' + capture());
  const bundled = join(source, "from-the-data");
  symlinkSync(via, bundled);
  expect(() => run("keep", "draft", "--source", source)).toThrow("--via");
  expect(() => run("keep", "draft", "--source", source, "--via", "./notes helper")).toThrow("absolute");
  expect(() => run("keep", "draft", "--source", source, "--via", bundled)).toThrow("outside");
  mkdirSync(store);
  const link = join(store, "helper");
  symlinkSync(via, link);
  expect(() => run("keep", "draft", "--source", source, "--via", link)).toThrow("outside");
  expect(() => run("keep", "draft", "--sqlite", "file", "--via", via)).toThrow("--source");
  expect(existsSync(marker)).toBe(false);
  keep();
  const first = status();
  install(capture(), 'touch "$3/partial"; exit 1');
  expect(() => run("recover", "draft", "--into", "failed", "--via", via, "--take-over")).toThrow("restore failed");
  expect(existsSync(join(root, "failed"))).toBe(false);
  expect(status()).toEqual(first);
});

test("private staging is removable even when the helper copies read-only directories", () => {
  const { root, via, install, run, keep, status } = fixture();
  const nested = 'mkdir "$3/assets"; cp "$2/note" "$3/assets/note"; chmod 500 "$3/assets"';
  const save = nested + `\necho '{"format":"notes-v1"}'`;
  const restore = 'cp "$2/assets/note" "$3/note"';
  install(save, restore);
  keep();
  const first = status();
  expect(keep()).toContain("unchanged");
  install(save, restore + '\nmkdir "$3/tmp"; touch "$3/tmp/file"; chmod 500 "$3/tmp"; exit 1');
  expect(() => run("recover", "draft", "--into", "bad", "--via", via)).toThrow("restore failed");
  expect(existsSync(join(root, "bad"))).toBe(false);
  expect(status()).toEqual(first);
  expect(readdirSync(root).filter(name => name.startsWith("jump-"))).toEqual([]);
});

test("local saves survive helpers that hard-link live files, consume input or fail after export", () => {
  const { root, source, via, install, run, keep, status } = fixture();
  install();
  keep();
  const first = status();
  // Capture hard-links a live file. Restore moves its input into the app.
  writeFileSync(join(source, "note"), "later");
  run("recover", "draft", "--into", "review", "--via", via);
  expect(readFileSync(join(root, "review/app/note"), "utf8")).toBe("first");
  expect(status()).toEqual(first);
  for (const bad of [
    capture() + "\nexit 1", capture() + "\necho noise", capture({}, "ln -s"), capture({ command: "run" }),
  ]) {
    install(bad);
    expect(() => keep()).toThrow();
    expect(status()).toEqual(first);
  }
}, 15_000);

test("unchanged bytes cannot hide invalid metadata, a changed subject or a new warning", () => {
  const { root, store, install, run, keep, status, via } = fixture();
  const subject = "a".repeat(64);
  function save(details: object) {
    install(capture(details));
    return keep();
  }
  save({ subject, uncertain: [] });
  expect(status().uncertain).toEqual([]);
  // Reject even a purported state digest equal to the stored payload hash.
  const { hash } = JSON.parse(readFileSync(join(store, "draft/1/checkpoint.json"), "utf8"));
  expect(() => save({ subject, uncertain: [], state: hash })).toThrow("Unexpected field");
  for (const id of [undefined, "c".repeat(64)]) {
    expect(() => save({ subject: id, uncertain: [] })).toThrow("subject");
  }
  expect(save({ subject, uncertain: ["send"] })).toContain("checkpoint 2");
  expect(status().uncertain).toEqual(["send"]);
  const report = run("recover", "draft", "--into", "copy", "--via", via, "--take-over");
  expect(report).toContain("Unknown outcome: send");
  const next = join(root, "copy/app");
  expect(keep(next)).toContain("unchanged");
  writeFileSync(join(store, "draft/2/payload/export"), "damaged");
  expect(() => status()).toThrow("integrity");
  expect(() => keep(next)).toThrow("integrity");
}, 15_000);

test("the receiver independently rejects an upload that drops the pinned subject", () => {
  const { root, store, env, install, keep, status } = fixture();
  install(capture({ subject: "a".repeat(64) }));
  keep();
  const first = status();
  const dir = join(store, "draft/1");
  const meta = JSON.parse(readFileSync(join(dir, "checkpoint.json"), "utf8"));
  delete meta.app.subject;
  const body = JSON.stringify(meta);
  writeFileSync(join(root, "checkpoint.json"), body);
  const hash = createHash("sha256").update(body).digest("hex");
  const tar = Bun.spawnSync(["tar", "--no-xattrs", "-cf", "-", "-C", root, "checkpoint.json", "-C", dir, "payload"]);
  expect(tar.success).toBe(true);
  const result = Bun.spawnSync([cli, "receive", "draft", "1", first.writer, hash], { env, stdin: tar.stdout });
  expect(result.success).toBe(false);
  expect(result.stderr.toString()).toContain("different app or subject");
  expect(status()).toEqual(first);
}, 15_000);
