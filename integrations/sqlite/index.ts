import { constants as sqlite, Database } from "bun:sqlite";
import { createHash, randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import { constants, copyFile, lstat, mkdir, realpath, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { backup, DatabaseSync } from "node:sqlite";
import { writerId } from "../../src/core/identity";
import { quote } from "../../src/core/paths";
import { Conflict, fileHash } from "../../src/core/store";
import type { Restored, Source } from "../../src/apps";

async function snapshot(source: string, staged: string) {
  const file = await lstat(source);
  // A hard link can have a different name from the active WAL.
  if (!file.isFile() || file.nlink !== 1) throw new Error("Expected a regular SQLite database file without links");
  using db = new DatabaseSync(resolve(source), { readOnly: true });
  let shadow: string | undefined;
  // Pin one committed view across all batches, even if the app keeps writing.
  db.exec("BEGIN");
  try {
    const pages = db.prepare("PRAGMA page_count").get()?.page_count;
    if (!pages) throw new Error("Empty SQLite database");
    await writeFile(staged, "", { flag: "wx", mode: 0o600 });
    if (db.prepare("PRAGMA journal_mode").get()?.journal_mode === "delete") {
      // A rollback journal blocks commits while we read. Clone under the
      // shared lock, then do the slower backup on our private copy. Closing
      // another fd in this process could drop SQLite's POSIX locks.
      shadow = resolve(staged) + "." + randomUUID();
      const flags = process.platform === "darwin" ? ["-c"] : [];
      const copy = Bun.spawnSync(["/bin/cp", ...flags, resolve(source), shadow]);
      if (!copy.success) throw new Error("Cannot stage SQLite database: " + copy.stderr.toString().trim());
      db.exec("ROLLBACK");
    }
    using copy = shadow ? new DatabaseSync(shadow, { readOnly: true }) : null;
    if (await backup(copy ?? db, resolve(staged)) !== pages) throw new Error("Incomplete SQLite backup");
  } catch (error) {
    if ((error as { errcode?: number }).errcode === 14) // SQLITE_CANTOPEN
      throw new Error("Cannot open SQLite database. Check permissions and open WAL databases in the app first.");
    throw error;
  } finally {
    // Closing a connection can defer releasing its lock until statements are collected.
    if (db.isTransaction) db.exec("ROLLBACK");
    if (shadow) await rm(shadow, { force: true });
  }
}

function checkCopy(path: string, staged: boolean) {
  // SQLite can skip CHECK constraints on a read-only handle. Open only
  // our new copy normally, and let SQLite manage its WAL sidecars.
  using db = new Database(resolve(path), { readwrite: true, create: false });
  db.exec("PRAGMA query_only = ON");
  if (staged && db.fileControl(sqlite.SQLITE_FCNTL_PERSIST_WAL, 0) !== 0)
    throw new Error("Cannot close the SQLite backup without sidecars");
  if (db.query("PRAGMA quick_check(1)").values()[0]?.[0] !== "ok")
    throw new Error("SQLite integrity check failed");
}

export async function saveDatabase(sourceFile: string, stagedFile: string) {
  await snapshot(sourceFile, stagedFile);
  checkCopy(stagedFile, true);

  // SQLite stamps the backup writer's library version at offset 96.
  // Ignore those four bytes for change detection across machines only.
  // The checkpoint's integrity hash still covers the entire file.
  const state = createHash("sha256");
  for await (const chunk of createReadStream(stagedFile, { end: 95 })) state.update(chunk);
  for await (const chunk of createReadStream(stagedFile, { start: 100 })) state.update(chunk);
  return state.digest("hex");
}

export async function restoreDatabase(stagedFile: string, targetFile: string) {
  const file = await lstat(stagedFile);
  if (!file.isFile() || !file.size) throw new Error("Expected a SQLite backup");
  await copyFile(stagedFile, targetFile, constants.COPYFILE_EXCL);
  // macOS may require these fresh sidecars for the next read-only backup.
  checkCopy(targetFile, false);
}

export async function restoreSQLite(dir: string, target: string): Promise<Restored> {
  const path = join(target, "database.sqlite");
  await restoreDatabase(join(dir, "database.sqlite"), path);
  return {
    app: "sqlite", value: path,
    instructions: [
      `Restored database: ${quote(path)}`,
      "Point your app at this file. Supply its code, configuration and other data separately.",
    ],
    reopen: () => databaseSource(path),
  };
}

export async function databaseSource(file: string): Promise<Source> {
  const original = await lstat(file, { bigint: true });
  if (!original.isFile() || original.nlink !== 1n)
    throw new Error("Expected a regular SQLite database file without links");
  const path = await realpath(file);
  return {
    paths: [path],
    async writer(expected) {
      const stat = await lstat(path, { bigint: true });
      if (!stat.isFile() || stat.dev !== original.dev || stat.ino !== original.ino)
        throw new Conflict("SQLite database replaced while saving");
      // Device numbers can change on remount. Check them during a save,
      // but keep only the path and inode in the persistent writer binding.
      const state = join(homedir(), ".local/state/jump");
      await mkdir(state, { recursive: true, mode: 0o700 });
      return writerId(join(state, "writer-id"), [path, String(stat.ino)], expected);
    },
    async capture(dir, previous) {
      if (previous && previous.format !== "sqlite-v1") throw new Conflict("Checkpoint belongs to a different app");
      const file = join(dir, "database.sqlite");
      const state = await saveDatabase(path, file);
      if (previous?.database.state === state) return false;
      return { format: "sqlite-v1", saved: new Date().toISOString(), database: { state, hash: await fileHash(file) } };
    },
  };
}
