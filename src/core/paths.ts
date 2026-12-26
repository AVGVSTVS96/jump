import { chmod, lstat, readdir, realpath, rm } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join, relative, resolve, sep } from "node:path";

export function inside(parent: string, child: string) {
  const path = relative(parent, child);
  return path !== ".." && !path.startsWith(".." + sep);
}

// Resolve existing parent symlinks even when the leaf does not yet exist.
export async function physical(path: string): Promise<string> {
  try {
    return await realpath(path);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT" || path === dirname(path)) throw err;
    return join(await physical(dirname(path)), basename(path));
  }
}

export async function localStore() {
  const path = process.env.JUMP_STORE ?? join(homedir(), ".local/share/jump");
  if (!path.startsWith("/")) throw new Error("JUMP_STORE must be an absolute path");
  return physical(resolve(path));
}

// Helpers can copy read-only trees into scratch space. Never change file
// modes here: a file could be hard-linked to the user's original data.
async function unlockDirectories(path: string) {
  if (!(await lstat(path)).isDirectory()) return;
  await chmod(path, 0o700);
  for (const entry of await readdir(path, { withFileTypes: true })) {
    if (entry.isDirectory()) await unlockDirectories(join(path, entry.name));
  }
}

export async function discardScratch(path: string) {
  try { await rm(path, { recursive: true, force: true }); }
  catch (err) {
    if (!["EACCES", "EPERM", "ENOTEMPTY"].includes((err as NodeJS.ErrnoException).code ?? "")) throw err;
    await unlockDirectories(path);
    await rm(path, { recursive: true, force: true });
  }
}

export const quote = (s: string) => "'" + s.replaceAll("'", "'\\''") + "'";
