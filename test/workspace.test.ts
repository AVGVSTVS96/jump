import { $ } from "bun";
import { afterEach, beforeEach, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, writeFileSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readdir, readFile, readlink, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { restoreWorkspace, saveWorkspace } from "../src/integrations/workspace";

let base: string, root: string, snapshot: string, dest: string;
beforeEach(async () => {
  base = await mkdtemp(join(tmpdir(), "jump repo-"));
  root = join(base, "original");
  snapshot = join(base, "saved");
  dest = join(base, "restored");
  await $`git init -q --template= -b topic/demo ${root}`;
  await writeFile(join(root, "code"), "base");
  await writeFile(join(root, "gone"), "base");
  await writeFile(join(root, ".gitignore"), "*.local\n");
  await $`git -C ${root} add .`;
  const key = join(base, "fixture-key");
  await $`ssh-keygen -q -t ed25519 -N "" -f ${key}`;
  await commit("base");
});

async function commit(message: string) {
  const key = join(base, "fixture-key");
  await $`git -C ${root} -c user.name=Test -c user.email=test@example.org -c gpg.format=ssh -c user.signingkey=${key} -c core.hooksPath=/dev/null commit -qS -m ${message}`;
}

afterEach(async () => {
  await rm(base, { recursive: true, force: true });
});

test("preserves independent index and worktree bytes after the original repo is removed", async () => {
  const src = new $.Shell().cwd(root);
  await src`git remote add origin https://example.invalid/private`;
  await mkdir(join(root, ".git", "hooks"));
  await writeFile(join(root, ".git", "hooks", "post-checkout"), "echo source");
  await writeFile(join(root, "code"), "staged");
  await writeFile(join(root, "tracked.local"), "forced");
  await src`git add -f code tracked.local`;
  await writeFile(join(root, "code"), "unstaged");
  await writeFile(join(root, "tracked.local"), "edited");
  await writeFile(join(root, "ignored.local"), "secret");
  await rm(join(root, "gone"));
  const name = "a file\nwith spaces";
  const bytes = Buffer.from([1, 0, 255, 0]);
  await writeFile(join(root, name), bytes, { mode: 0o755 });
  await symlink("code", join(root, "link"));
  const head = await src`git rev-parse HEAD`.text();
  const status = await src`git status --porcelain -z`.text();
  const index = await readFile(join(root, ".git", "index"));
  const objects = await src`git count-objects -v`.text();

  expect(await saveWorkspace(root, snapshot)).toBe(head.trim());
  expect(existsSync(join(snapshot, "base.pack"))).toBe(true);
  expect(await readFile(join(root, ".git", "index"))).toEqual(index);
  expect(await src`git count-objects -v`.text()).toBe(objects);
  await rm(root, { recursive: true });
  await restoreWorkspace(snapshot, dest);

  const dst = new $.Shell().cwd(dest);
  expect(await dst`git rev-parse HEAD`.text()).toBe(head);
  expect(await dst`git branch --show-current`.text()).toBe("topic/demo\n");
  expect(await dst`git status --porcelain -z`.text()).toBe(status);
  expect(await dst`git show :code`.text()).toBe("staged");
  expect(await readFile(join(dest, "code"), "utf8")).toBe("unstaged");
  expect(await readFile(join(dest, "tracked.local"), "utf8")).toBe("edited");
  expect(await readFile(join(dest, name))).toEqual(bytes);
  expect((await stat(join(dest, name))).mode & 0o100).toBeTruthy();
  expect(await readlink(join(dest, "link"))).toBe("code");
  expect(await dst`git remote`.text()).toBe("");
  for (const path of ["ignored.local", ".git/hooks/post-checkout", ".git/objects/info/alternates"])
    expect(await Bun.file(join(dest, path)).exists()).toBe(false);
  await dst`git fsck --full --no-dangling`.quiet();
  await expect(restoreWorkspace(snapshot, dest)).rejects.toThrow();
});

test("only packs changed trees and files against the base, even on the first save", async () => {
  const head = (await $`git -C ${root} rev-parse HEAD`.text()).trim();
  await writeFile(join(root, "code"), "dirty");
  expect(await saveWorkspace(root, snapshot, null)).toBe(head);
  // Git's pack header has a 32-bit object count at byte 8. Only the new
  // root tree and the dirty blob should be present in the snapshot.
  expect((await readFile(join(snapshot, "workspace.pack"))).readUInt32BE(8)).toBe(2);
  const clean = join(base, "clean");
  await writeFile(join(root, "code"), "base");
  expect(await saveWorkspace(root, clean, head)).toBe(head);
  expect(existsSync(join(clean, "base.pack"))).toBe(false);
  expect((await readFile(join(clean, "workspace.pack"))).readUInt32BE(8)).toBe(0);

  await rm(root, { recursive: true });
  await restoreWorkspace(snapshot, dest);
  expect(await readFile(join(dest, "code"), "utf8")).toBe("dirty");
  const restoredClean = join(base, "restored-clean");
  await restoreWorkspace(clean, restoredClean, join(snapshot, "base.pack"));
  expect(await readFile(join(restoredClean, "code"), "utf8")).toBe("base");
  expect(await $`git -C ${restoredClean} status --porcelain`.text()).toBe("");
});

test("the base and any one later snapshot recover new commits and all local edits", async () => {
  const head = await saveWorkspace(root, snapshot, null);
  const src = new $.Shell().cwd(root);
  await writeFile(join(root, "code"), "new commit");
  await src`git add code`;
  await commit("test: change code");
  await writeFile(join(root, "notes"), "untracked");
  const middle = join(base, "middle");
  expect(await saveWorkspace(root, middle, head)).toBe(head);
  await writeFile(join(root, "code"), "staged");
  await src`git add code`;
  await writeFile(join(root, "code"), "unstaged");
  await rm(join(root, "gone"));
  const history = await src`git rev-list HEAD`.text();
  const status = await src`git status --porcelain`.text();
  const last = join(base, "last");
  expect(await saveWorkspace(root, last, head)).toBe(head);
  expect(existsSync(join(last, "base.pack"))).toBe(false);
  await rm(root, { recursive: true });
  await rm(middle, { recursive: true });
  await rm(join(snapshot, "workspace.pack"));
  await rm(join(snapshot, "workspace.json"));
  await restoreWorkspace(last, dest, join(snapshot, "base.pack"));
  const dst = new $.Shell().cwd(dest);
  expect(await dst`git rev-list HEAD`.text()).toBe(history);
  expect(await dst`git status --porcelain`.text()).toBe(status);
  expect(await dst`git show :code`.text()).toBe("staged");
  expect(await readFile(join(dest, "code"), "utf8")).toBe("unstaged");
  expect(await readFile(join(dest, "notes"), "utf8")).toBe("untracked");
  await dst`git fsck --full --no-dangling`.quiet();
});

test("an unchanged workspace skips packing but staging identical working bytes creates a snapshot", async () => {
  await writeFile(join(root, "code"), "dirty");
  const head = await saveWorkspace(root, snapshot, null);
  const metadata = await readFile(join(snapshot, "workspace.json"));
  const hash = createHash("sha256").update(metadata).digest("hex");
  const repeated = join(base, "repeated");
  expect(await saveWorkspace(root, repeated, head, hash)).toBe(head);
  expect(await readdir(repeated)).toEqual([]);

  await $`git -C ${root} add code`;
  const changed = join(base, "changed");
  expect(await saveWorkspace(root, changed, head, hash)).toBe(head);
  await restoreWorkspace(changed, dest, join(snapshot, "base.pack"));
  expect(await $`git -C ${dest} show :code`.text()).toBe("dirty");
});

test("starts a new base after divergence and rejects a mismatched pack on restore", async () => {
  const first = await saveWorkspace(root, snapshot, null);
  await $`git -C ${root} checkout -q --orphan rewritten`;
  await commit("test: replace history");
  const next = join(base, "next");
  const head = await saveWorkspace(root, next, first);
  expect(head).not.toBe(first);
  expect(existsSync(join(next, "base.pack"))).toBe(true);
  await rm(root, { recursive: true });
  await expect(restoreWorkspace(next, join(base, "wrong"), join(snapshot, "base.pack")))
    .rejects.toThrow("expected commit");
  await restoreWorkspace(next, dest);
  expect(await $`git -C ${dest} rev-list HEAD`.text()).toBe(head + "\n");
});

test("retains detached HEAD and file bytes even when attributes normalize text", async () => {
  await $`git -C ${root} checkout -q --detach`;
  await $`git -C ${root} config core.autocrlf true`;
  await $`git -C ${root} config filter.fixture.clean false`;
  await $`git -C ${root} config filter.fixture.required true`;
  await writeFile(join(root, ".gitattributes"), "* text eol=lf filter=fixture\n");
  await writeFile(join(root, "code"), "one\r\ntwo\r\n");
  await saveWorkspace(root, snapshot);
  await restoreWorkspace(snapshot, dest);
  expect(await $`git -C ${dest} branch --show-current`.text()).toBe("");
  expect(await readFile(join(dest, "code"), "utf8")).toBe("one\r\ntwo\r\n");
});

test("rejects nested repositories instead of silently losing their contents", async () => {
  await $`git init -q --template= ${join(root, "nested")}`;
  await expect(saveWorkspace(root, snapshot)).rejects.toThrow("nested");
});

test("rejects a nested checkout even when the outer index already tracks a file there", async () => {
  const nested = join(root, "inner");
  await mkdir(nested);
  await writeFile(join(nested, "tracked"), "outer");
  await $`git -C ${root} add inner/tracked`;
  await $`git init -q --template= ${nested}`;
  await writeFile(join(nested, "private"), "inner only");
  await expect(saveWorkspace(root, snapshot)).rejects.toThrow("nested");
});

test("rejects a bare repository inside the checkout", async () => {
  await $`git init -q --bare --template= ${join(root, "backup.git")}`;
  await expect(saveWorkspace(root, snapshot)).rejects.toThrow("nested");
});

test("rejects a separate Git directory inside the workspace", async () => {
  await $`git -C ${root} init -q --template= --separate-git-dir=.gitdata`;
  await expect(saveWorkspace(root, snapshot)).rejects.toThrow("separate Git directory");
});

test("rejects symbolic HEAD outside the local branch namespace", async () => {
  await $`git -C ${root} update-ref refs/remotes/origin/demo HEAD`;
  await $`git -C ${root} symbolic-ref HEAD refs/remotes/origin/demo`;
  await expect(saveWorkspace(root, snapshot)).rejects.toThrow("local Git branch");
});

test.each(["global", "count"])("respects core.excludesFile from a Git %s override", async (kind) => {
  const rules = join(base, "excludes");
  const config = join(base, "config");
  await writeFile(rules, "private\n");
  await $`git config --file ${config} core.excludesFile ${rules}`;
  await writeFile(join(root, "private"), "ignored");
  await writeFile(join(root, "notes"), "keep");
  const env = kind === "global" ? { GIT_CONFIG_GLOBAL: config } :
    { GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "core.excludesFile", GIT_CONFIG_VALUE_0: rules };
  const previous = Object.fromEntries(Object.keys(env).map(k => [k, process.env[k]]));
  try {
    Object.assign(process.env, env);
    await saveWorkspace(root, snapshot);
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
  await restoreWorkspace(snapshot, dest);
  expect(existsSync(join(dest, "private"))).toBe(false);
  expect(await readFile(join(dest, "notes"), "utf8")).toBe("keep");
});

test.skipIf(process.getuid?.() === 0).each(["directory", "exclude"])("fails when Git cannot read %s", async (kind) => {
  const path = kind === "directory" ? join(root, "folder") : join(root, ".git/info/exclude");
  await mkdir(dirname(path), { recursive: true });
  if (kind === "directory") {
    await mkdir(path);
    await writeFile(join(path, "draft"), "work");
  } else {
    await writeFile(path, "private\n");
    await writeFile(join(root, "private"), "ignored");
  }
  await chmod(path, 0);
  try {
    await expect(saveWorkspace(root, snapshot)).rejects.toThrow("permissions");
  } finally {
    await chmod(path, 0o700);
  }
});

test("explains when a Git working tree or initial commit is missing", async () => {
  await expect(saveWorkspace(base, snapshot)).rejects.toThrow("root of a non-shallow Git working tree");
  await $`git -C ${root} checkout -q --orphan unborn`;
  await expect(saveWorkspace(root, snapshot, null)).rejects.toThrow("initial commit");
  expect(await readdir(snapshot)).toEqual([]);
});

test("rejects intent-to-add instead of staging an empty file", async () => {
  await writeFile(join(root, "draft"), "not staged");
  await $`git -C ${root} add --intent-to-add draft`;
  await expect(saveWorkspace(root, snapshot)).rejects.toThrow("intent-to-add");
});

test("rejects a pending merge even when the index has no conflicts", async () => {
  const head = await $`git -C ${root} rev-parse HEAD`.text();
  await writeFile(join(root, ".git", "MERGE_HEAD"), head);
  await expect(saveWorkspace(root, snapshot)).rejects.toThrow("in-progress Git operation");
});

test("explains unresolved index conflicts even without a pending merge", async () => {
  const oid = (await $`git -C ${root} rev-parse :code`.text()).trim();
  await $`git -C ${root} update-index --force-remove code`;
  const entry = Buffer.from(`100644 ${oid} 2\tcode\n`);
  await $`git -C ${root} update-index --index-info < ${entry}`;
  await expect(saveWorkspace(root, snapshot)).rejects.toThrow("unmerged Git index");
});

test("catches a second edit to an already dirty file during packing", async () => {
  const file = join(root, "code");
  await writeFile(file, "one");
  const timer = setInterval(() => {
    if (existsSync(join(snapshot, "workspace.pack"))) {
      writeFileSync(file, "two");
      clearInterval(timer);
    }
  }, 1);
  try {
    await expect(saveWorkspace(root, snapshot)).rejects.toThrow("Workspace changed");
  } finally {
    clearInterval(timer);
  }
});
