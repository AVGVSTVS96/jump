import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { lstat, mkdir, mkdtemp, open, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";

const validName = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;

export function validateName(name: string): void {
  if (!validName.test(name)) throw new Error("Invalid checkpoint name");
}

export class Conflict extends Error {}
export class IntegrityError extends Error {}

export async function names(base: string) {
  const entries = await readdir(base, { withFileTypes: true }).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return [];
    throw error;
  });
  return entries.filter(e => e.isDirectory() && validName.test(e.name)).map(e => e.name).sort();
}

export interface Revision {
  revision: number;
  checkpoint: number;
  writer: string;
  hash: string;
}

export interface Stored extends Revision {
  dir: string;
}

export function storePath(base: string, name: string): string {
  validateName(name);
  return join(base, name);
}

export async function fileHash(path: string): Promise<string> {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest("hex");
}

// Frame names and child hashes unambiguously, including empty directories.
export async function digest(dir: string): Promise<string> {
  const hash = createHash("sha256");
  const entries = await readdir(dir, { withFileTypes: true });
  entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  for (const entry of entries) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) hash.update(JSON.stringify(["dir", entry.name, await digest(path)]));
    else if (entry.isFile()) hash.update(JSON.stringify(["file", entry.name, await fileHash(path)]));
    else throw new Error("Unsupported checkpoint entry");
  }
  return hash.digest("hex");
}

async function revisions(root: string) {
  const names = await readdir(root).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return [];
    throw error;
  });
  return names.filter(name => /^[1-9]\d*$/.test(name)).map(Number).sort((a, b) => b - a);
}

async function revisionAt(root: string, revision: number): Promise<Stored> {
  const path = join(root, String(revision), "revision.json");
  return readRevision(path, undefined, revision);
}

export async function readRevision(path: string, downloaded?: string, revision?: number): Promise<Stored> {
  const record: Revision = JSON.parse(await readFile(path, "utf8"));
  if ((revision !== undefined && record.revision !== revision) ||
      !Number.isSafeInteger(record.revision) || !Number.isSafeInteger(record.checkpoint) ||
      record.checkpoint < 1 || record.checkpoint > record.revision || !/^[a-f0-9]{64}$/.test(record.hash))
    throw new Error("Invalid store revision");
  const dir = downloaded ?? join(dirname(dirname(path)), String(record.checkpoint));
  const hash = await fileHash(join(dir, "checkpoint.json")).catch((err: NodeJS.ErrnoException) => {
    if (err.code === "ENOENT") throw new Error("Checkpoint integrity check failed. Missing manifest.");
    throw err;
  });
  if (hash !== record.hash) throw new Error("Checkpoint integrity check failed");
  return { ...record, dir };
}

export async function head(root: string): Promise<Stored | null> {
  const [revision] = await revisions(root);
  return revision ? revisionAt(root, revision) : null;
}

export async function history(root: string) {
  const checkpoints = [];
  for (const id of await revisions(root)) {
    if (await Bun.file(join(root, String(id), "checkpoint.json")).exists()) checkpoints.push(id);
  }
  return checkpoints;
}

export async function checkpointAt(root: string, id: number): Promise<Stored> {
  if (!Number.isSafeInteger(id) || id < 1 || !await Bun.file(join(root, String(id), "checkpoint.json")).exists())
    throw new Error("No such checkpoint. See jump history for available checkpoints.");
  const stored = await revisionAt(root, id);
  if (stored.checkpoint !== id) throw new Error("Invalid checkpoint number");
  return stored;
}

// Never free a numbered slot. An upload delayed since that revision must
// still lose the rename race even years after the payload was pruned.
export async function prune(root: string, keep: number) {
  if (!Number.isSafeInteger(keep) || keep < 1) throw new Error("Keep at least one checkpoint");
  const ids = (await history(root)).slice(keep);
  for (const id of ids) {
    // Delete only the numbered slot. An unreadable old manifest must
    // neither block pruning nor choose a different directory to delete.
    const dir = join(root, String(id));
    if (!(await lstat(dir)).isDirectory()) throw new Error("Invalid checkpoint directory");
    // Keep the manifest visible to history() until the last payload is gone.
    // An interrupted prune can then finish on the next run.
    for (const file of await readdir(dir)) {
      if (file !== "revision.json" && file !== "checkpoint.json")
        await rm(join(dir, file), { recursive: true, force: true });
    }
    await rm(join(dir, "checkpoint.json"), { force: true });
  }
  return ids.length;
}

export async function latest(root: string): Promise<Stored> {
  const current = await head(root);
  if (!current) throw new Error("No checkpoint found");
  return current;
}

export function checkWriter(current: Pick<Revision, "writer"> | null, writer: string) {
  if (current && current.writer !== writer)
    throw new Conflict("Another writer owns this name or the source changed. Save your work under a new name.");
}

async function sync(path: string) {
  const file = await open(path, "r");
  try { await file.sync(); } finally { await file.close(); }
}

async function syncTree(dir: string) {
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) await syncTree(path);
    else if (entry.isFile()) await sync(path);
    else throw new Error("Unsupported checkpoint entry");
  }
  await sync(dir);
}

// Saves and takeovers compete for exactly the same slot. Only a complete,
// nonempty directory is visible, and rename cannot replace another winner.
async function append(root: string, revision: number, prepare: (dir: string) => Promise<Revision | null>) {
  await mkdir(root, { recursive: true, mode: 0o700 });
  const dir = await mkdtemp(join(root, ".pending-"));
  const target = join(root, String(revision));
  try {
    const record = await prepare(dir);
    if (!record) return null;
    await writeFile(join(dir, "revision.json"), JSON.stringify(record) + "\n", { flag: "wx", mode: 0o600 });
    await syncTree(dir);
    await rename(dir, target).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOTEMPTY" || error.code === "EEXIST")
        throw new Conflict("Another writer published a checkpoint. Check status before retrying.");
      throw error;
    });
    await sync(root);
    return { ...record, dir: join(root, String(record.checkpoint)) };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

export async function publish(
  root: string,
  parent: number,
  writer: string,
  write: (dir: string, previous: Stored | null) => Promise<void | false>,
  expectedHash?: string,
) {
  const current = await head(root);
  checkWriter(current, writer);
  if ((current?.revision ?? 0) !== parent) throw new Conflict("Checkpoint changed during capture");
  const revision = parent + 1;
  return append(root, revision, async (dir) => {
    if (await write(dir, current) === false) return null;
    const hash = await fileHash(join(dir, "checkpoint.json"));
    if (expectedHash !== undefined && hash !== expectedHash) throw new Error("Checkpoint integrity check failed");
    return { revision, checkpoint: revision, writer, hash };
  });
}

export async function takeOver(root: string, current: Stored, writer: string) {
  if (current.writer === writer) throw new Conflict("A takeover needs a distinct writer");
  const revision = current.revision + 1;
  return append(root, revision, async () => ({
    revision, writer, checkpoint: current.checkpoint, hash: current.hash,
  }));
}
