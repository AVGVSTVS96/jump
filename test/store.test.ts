import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdir, mkdtemp, readdir, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Conflict, latest, prune, publish, takeOver, validateName, type Stored } from "../src/core/store";

let root: string;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "jump-test-"));
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

async function write(dir: string, value: string) {
  await writeFile(join(dir, "checkpoint.json"), value);
}

async function save(value: string, parent = 0, writer = "mac") {
  return (await publish(root, parent, writer, (dir) => write(dir, value)))!;
}

function contents(stored: Stored) {
  return readFile(join(stored.dir, "checkpoint.json"), "utf8");
}

test("failed and abandoned saves leave the previous generation readable", async () => {
  await expect(latest(root)).rejects.toThrow("No checkpoint");
  const old = await save("first");
  expect((await stat(old.dir)).mode & 0o077).toBe(0);
  await expect(publish(root, 1, "mac", async (dir) => {
    expect(await readdir(dir)).toEqual([]);
    await write(dir, "partial");
    expect(await latest(root)).toEqual(old);
    throw new Error("interrupted");
  })).rejects.toThrow("interrupted");
  await mkdir(join(root, ".pending-orphan"));
  expect(await latest(root)).toEqual(old);
  const current = await save("second", 1);
  expect(await latest(root)).toEqual(current);
  expect(await contents(old)).toBe("first");
});

test("a stale publisher cannot replace a concurrent winner or skip to the next slot", async () => {
  await expect(publish(root, 0, "mac", async (dir) => {
    await write(dir, "stale");
    await save("winner");
  })).rejects.toThrow(Conflict);
  await expect(save("delayed", 0)).rejects.toThrow(Conflict);
  await expect(save("future", 2)).rejects.toThrow(Conflict);
  expect(await contents(await latest(root))).toBe("winner");
});

test("takeover invalidates queued and new saves from the previous checkout", async () => {
  const first = await save("one");
  await expect(publish(root, 1, "mac", async (dir) => {
    await write(dir, "late");
    await takeOver(root, first, "linux");
  })).rejects.toThrow(Conflict);
  const current = await latest(root);
  expect(current).toEqual({ ...first, revision: 2, writer: "linux" });
  await expect(save("stale", 2)).rejects.toThrow(Conflict);
  await expect(takeOver(root, first, "stale")).rejects.toThrow(Conflict);
  const next = await save("two", 2, "linux");
  expect(await contents(next)).toBe("two");
  expect(await contents(first)).toBe("one");
});

test("takeover cannot claim a checkpoint superseded during restore", async () => {
  const first = await save("one");
  const second = await save("two", 1);
  await expect(takeOver(root, first, "linux")).rejects.toThrow(Conflict);
  expect(await latest(root)).toEqual(second);
});

test("detects changed bytes and missing files", async () => {
  const saved = await save("abc");
  const path = join(saved.dir, "checkpoint.json");
  await writeFile(path, "xyz");
  await expect(latest(root)).rejects.toThrow("integrity");
  await rm(path);
  await expect(latest(root)).rejects.toThrow("integrity");
});

test("rejects unsafe names and symlinks", async () => {
  for (const name of ["", "..", ".app", "a/b", "a".repeat(65)]) {
    expect(() => validateName(name)).toThrow();
  }
  await expect(publish(root, 0, "mac", async dir => {
    await write(dir, "ok");
    await symlink(root, join(dir, "link"));
  })).rejects.toThrow("Unsupported");
});

test("prune removes a damaged old payload without freeing its revision or trusting its contents", async () => {
  const old = await save("first");
  const current = await save("second", 1);
  await writeFile(join(old.dir, "checkpoint.json"), "damaged");
  await writeFile(join(old.dir, "database.sqlite"), "old data");
  expect(await prune(root, 1)).toEqual(1);
  expect(await readdir(old.dir)).toEqual(["revision.json"]);
  expect(await contents(current)).toEqual("second");
  await expect(save("stale")).rejects.toThrow(Conflict);
});
