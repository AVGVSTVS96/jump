import { link, lstat, mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { payloads, sameApp, type Checkpoint } from "../manifest";
import { discardScratch } from "./paths";
import { digest, fileHash, head, IntegrityError, type Stored } from "./store";

export interface Tip {
  revision: number;
  hash: string;
  writer: string;
  checkpoint: Checkpoint;
}

export async function manifest(dir: string) {
  const meta: Checkpoint = JSON.parse(await readFile(join(dir, "checkpoint.json"), "utf8"));
  return { meta, files: payloads(meta) };
}

export async function verify(dir: string) {
  const checkpoint = await manifest(dir);
  await checkFiles(dir, checkpoint.files);
  return checkpoint.meta;
}

// A transfer can omit unchanged payloads. Only a verified whole checkpoint
// can be published, even if its predecessor is pruned during the transfer.
export async function assemble(dir: string, previous: Stored | null) {
  const { meta, files } = await manifest(dir);
  const present = await readdir(dir);
  for (const name of present) {
    if (name !== "checkpoint.json" && !files.some(file => file.name === name))
      throw new Error("Unexpected checkpoint payload");
  }
  if (previous) {
    const prior = (await manifest(previous.dir)).meta;
    if (prior.format !== meta.format)
      throw new Error("Checkpoint format changed");
    if (prior.format === "app-v1" && meta.format === "app-v1" && !sameApp(prior.app, meta.app))
      throw new Error("Checkpoint belongs to a different app or subject");
    for (const { name } of files) {
      if (!present.includes(name)) await reuse(join(previous.dir, name), join(dir, name));
    }
  }
  await checkFiles(dir, files);
}

async function checkFiles(dir: string, files: ReturnType<typeof payloads>) {
  for (const { name, hash, directory } of files) {
    const path = join(dir, name);
    const stat = await lstat(path);
    const matches = directory
      ? stat.isDirectory() && await digest(path) === hash
      : stat.isFile() && await fileHash(path) === hash;
    if (!matches) throw new Error("Checkpoint integrity check failed. Save under a new name.");
  }
}

export async function tip(root: string): Promise<Tip | null> {
  try {
    const current = await head(root);
    if (!current) return null;
    const { revision, writer, hash } = current;
    const checkpoint = await verify(current.dir);
    return { revision, writer, hash, checkpoint };
  } catch (error) {
    throw new IntegrityError("Cannot verify the previous checkpoint. " + (error as Error).message);
  }
}

// Publish the exact same manifest bytes for local storage and SSH delivery.
export async function writeManifest(dir: string, checkpoint: Checkpoint) {
  payloads(checkpoint);
  await writeFile(join(dir, "checkpoint.json"), JSON.stringify(checkpoint) + "\n", { flag: "wx", mode: 0o600 });
}

async function reuse(source: string, dest: string) {
  const stat = await lstat(source);
  if (stat.isFile()) return link(source, dest);
  if (!stat.isDirectory()) throw new Error("Unexpected checkpoint entry");
  await mkdir(dest, { mode: 0o700 });
  for (const name of await readdir(source)) await reuse(join(source, name), join(dest, name));
}

export async function restoreInto<T>(target: string, restore: () => Promise<T>) {
  await mkdir(target, { mode: 0o700 });
  try {
    await writeFile(join(target, "INCOMPLETE"), "Do not resume this partial restore.\n");
    const result = await restore();
    await rm(join(target, "INCOMPLETE"));
    return result;
  } catch (err) {
    await discardScratch(target);
    throw err;
  }
}
