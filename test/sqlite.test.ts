import { afterEach, beforeEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { link, mkdir, mkdtemp, readFile, readdir, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { restoreDatabase, saveDatabase } from "../src/integrations/sqlite";

let root: string, source: string, stage: string, saved: string, restored: string;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "jump-sqlite-"));
  source = join(root, "live ?#.sqlite");
  stage = join(root, "staged ?#");
  await mkdir(stage);
  saved = join(stage, "database.sqlite");
  restored = join(root, "restored.sqlite");
});
afterEach(() => rm(root, { recursive: true, force: true }));

test("saves committed WAL pages while a write is open, then resumes saving from one file", async () => {
  let state: string;
  {
    using app = new Database(source);
    app.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA wal_autocheckpoint = 0;
      CREATE TABLE notes(body TEXT);
      PRAGMA wal_checkpoint(TRUNCATE);
    `);
    const modified = (await stat(source, { bigint: true })).mtimeNs;
    app.exec("INSERT INTO notes(rowid, body) VALUES (81, 'saved'); BEGIN; INSERT INTO notes VALUES ('pending')");
    expect((await stat(source + "-wal")).size).toBeGreaterThan(0);
    state = await saveDatabase(source, saved);
    expect((await stat(source, { bigint: true })).mtimeNs).toBe(modified);
    expect(app.inTransaction).toBe(true);
    app.exec("ROLLBACK");
  }
  await rm(source);
  expect(await readdir(stage)).toEqual(["database.sqlite"]);
  expect((await stat(saved)).mode & 0o777).toBe(0o600);
  const bytes = await readFile(saved);
  expect(state).toBe(createHash("sha256").update(bytes.subarray(0, 96)).update(bytes.subarray(100)).digest("hex"));
  await restoreDatabase(saved, restored);
  expect(await saveDatabase(restored, join(root, "again"))).toBe(state);
  using resumed = new Database(restored);
  expect(resumed.query("PRAGMA journal_mode").values()).toEqual([["wal"]]);
  expect(resumed.query("SELECT rowid, body FROM notes").values()).toEqual([[81, "saved"]]);
  resumed.exec("INSERT INTO notes VALUES ('new')");
  expect(await saveDatabase(restored, join(root, "next"))).not.toBe(state);
  expect(await readFile(saved)).toEqual(bytes);
});

test("preserves a rollback-journal database and never overwrites an existing destination", async () => {
  using db = new Database(source);
  db.exec("PRAGMA journal_mode = DELETE; CREATE TABLE t(value); INSERT INTO t VALUES (x'00ff');");
  db.exec("BEGIN IMMEDIATE; INSERT INTO t VALUES ('pending')");
  await saveDatabase(source, saved);
  expect(db.inTransaction).toBe(true);
  expect(await readdir(stage)).toEqual(["database.sqlite"]);
  expect((await stat(saved)).mode & 0o777).toBe(0o600);
  db.exec("ROLLBACK; DELETE FROM t");
  await expect(saveDatabase(source, saved)).rejects.toThrow();
  db.exec("INSERT INTO t VALUES (1)");
  await restoreDatabase(saved, restored);
  using copy = new Database(restored);
  expect(copy.query("SELECT hex(value) FROM t").values()).toEqual([["00FF"]]);
  copy.exec("DELETE FROM t");
  await expect(restoreDatabase(saved, restored)).rejects.toThrow();
  expect(copy.query("SELECT * FROM t").values()).toEqual([]);
});

test("refuses missing, zero-page, malformed and aliased source files", async () => {
  await expect(saveDatabase(source, saved)).rejects.toThrow();
  expect(await Bun.file(source).exists()).toBe(false);
  await writeFile(source, "");
  await expect(saveDatabase(source, saved)).rejects.toThrow("Empty SQLite");
  await expect(restoreDatabase(source, restored)).rejects.toThrow();
  await writeFile(source, "not a database");
  await expect(saveDatabase(source, saved)).rejects.toThrow();
  await rm(source);
  using db = new Database(source);
  db.exec("CREATE TABLE t(value)");
  const alias = join(root, "alias");
  await symlink(source, alias);
  await expect(saveDatabase(alias, saved)).rejects.toThrow();
  await rm(alias);
  await link(source, alias);
  await expect(saveDatabase(alias, saved)).rejects.toThrow();
  expect(await readdir(stage)).toEqual([]);
});

test("checks both the finished backup and the restored copy before accepting either", async () => {
  using app = new Database(source);
  app.exec(`
    CREATE TABLE t(x INTEGER CHECK(x > 0));
    PRAGMA ignore_check_constraints = ON;
    INSERT INTO t VALUES (-1);
  `);
  await expect(saveDatabase(source, saved)).rejects.toThrow("SQLite integrity check failed");
  await expect(restoreDatabase(saved, restored)).rejects.toThrow("SQLite integrity check failed");
});
