import { link, lstat, mkdir, readdir, readFile, rename, rm, rmdir, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { restoreSession, saveSession, sessionFingerprint } from "./claude";
import { digest, fileHash, head, IntegrityError, type Stored } from "./store";
import { restoreWorkspace, saveWorkspace } from "./workspace";

interface Component {
  state: string;
  hash: string;
}

interface Checkpoint {
  format: "claude-v1";
  saved: string;
  uncertain: string[];
  base: Component;
  workspace: Component;
  session: Component;
}

export interface Tip {
  revision: number;
  writer: string;
  checkpoint: Checkpoint;
}

export async function metadata(dir: string): Promise<Checkpoint> {
  const meta = JSON.parse(await readFile(join(dir, "checkpoint.json"), "utf8"));
  if (meta.format !== "claude-v1" || !Array.isArray(meta.uncertain) ||
      !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(meta.base?.state) ||
      ![meta.workspace?.state, meta.session?.state, meta.workspace?.hash, meta.session?.hash, meta.base?.hash]
        .every(v => typeof v === "string" && /^[a-f0-9]{64}$/.test(v)))
    throw new Error("Invalid checkpoint format");
  return meta;
}

export async function verify(dir: string) {
  const meta = await metadata(dir);
  const pack = join(dir, "base.pack");
  if (!(await lstat(pack)).isFile() || await fileHash(pack) !== meta.base.hash ||
      await digest(join(dir, "workspace")) !== meta.workspace.hash ||
      await digest(join(dir, "session")) !== meta.session.hash)
    throw new Error("Checkpoint integrity check failed. Save under a new name.");
  return meta;
}

export async function tip(root: string): Promise<Tip | null> {
  try {
    const current = await head(root);
    if (!current) return null;
    const { revision, writer } = current;
    const checkpoint = await verify(current.dir);
    return { revision, writer, checkpoint };
  } catch (error) {
    throw new IntegrityError("Cannot verify the previous checkpoint. " + (error as Error).message);
  }
}

// Build only the pieces that changed. The receiver fills in the rest from
// the expected parent before accepting the manifest as a complete checkpoint.
export async function capture(dir: string, root: string, transcript: string, previous?: Checkpoint) {
  const before = await sessionFingerprint(transcript, root);
  let session = previous?.session;
  let uncertain = previous?.uncertain ?? [];
  if (before !== session?.state) {
    const log = join(dir, "session");
    ({ uncertain } = await saveSession(transcript, log, root));
    if (before !== await sessionFingerprint(join(log, basename(transcript))))
      throw new Error("Session changed during capture. Retry when Claude is idle.");
    session = { state: before, hash: await digest(log) };
  }
  const repo = join(dir, "workspace");
  let workspace = previous?.workspace;
  let base = previous?.base;
  const commit = await saveWorkspace(root, repo, base?.state ?? null, workspace?.state);
  if (before !== await sessionFingerprint(transcript, root))
    throw new Error("Session changed during capture. Retry when Claude is idle.");

  if (!base || commit !== base.state) {
    const pack = join(dir, "base.pack");
    await rename(join(repo, "base.pack"), pack);
    base = { state: commit, hash: await fileHash(pack) };
  }
  const state = join(repo, "workspace.json");
  if (!workspace || await Bun.file(state).exists()) {
    workspace = { state: await fileHash(state), hash: await digest(repo) };
  } else {
    await rmdir(repo);
  }
  if (session === previous?.session && workspace === previous?.workspace) return false;
  const meta: Checkpoint = { format: "claude-v1", saved: new Date().toISOString(), uncertain, base, session, workspace };
  await writeFile(join(dir, "checkpoint.json"), JSON.stringify(meta) + "\n", { mode: 0o600 });
  return true;
}

async function reuse(source: string, dest: string) {
  const stat = await lstat(source);
  if (stat.isFile()) return link(source, dest);
  if (!stat.isDirectory()) throw new Error("Unexpected checkpoint entry");
  await mkdir(dest, { mode: 0o700 });
  for (const name of await readdir(source)) await reuse(join(source, name), join(dest, name));
}

export async function assemble(dir: string, previous: Stored | null) {
  if (previous) {
    const present = await readdir(dir);
    for (const name of ["base.pack", "workspace", "session"]) {
      if (!present.includes(name)) await reuse(join(previous.dir, name), join(dir, name));
    }
  }
  await verify(dir);
}

export async function restore(dir: string, target: string) {
  await mkdir(target, { mode: 0o700 });
  const workspace = join(target, "workspace");
  try {
    await writeFile(join(target, "INCOMPLETE"), "Do not resume this partial restore.\n");
    await restoreWorkspace(join(dir, "workspace"), workspace, join(dir, "base.pack"));
    const transcript = await restoreSession(join(dir, "session"), join(target, "session"));
    await rm(join(target, "INCOMPLETE"));
    return { workspace, transcript };
  } catch (err) {
    await rm(target, { recursive: true, force: true });
    throw err;
  }
}
