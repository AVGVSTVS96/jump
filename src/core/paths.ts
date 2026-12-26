import { realpath } from "node:fs/promises";
import { basename, dirname, join, relative, sep } from "node:path";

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

export const quote = (s: string) => "'" + s.replaceAll("'", "'\\''") + "'";
