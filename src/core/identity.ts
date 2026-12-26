import { createHash, randomUUID } from "node:crypto";
import { link, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { inside, physical } from "./paths";
import { Conflict } from "./store";

// Keep a stable binding across remounts, where the device number can change.
export async function localWriter(path: string, inode: bigint, expected?: string) {
  const dir = join(homedir(), ".local/state/jump");
  if (inside(path, await physical(dir))) throw new Error("Keep Jump's writer ID outside the source");
  await mkdir(dir, { recursive: true, mode: 0o700 });
  return writerId(join(dir, "writer-id"), [path, String(inode)], expected);
}

// Keep the identity local. A recovered copy must never inherit it.
export async function writerId(path: string, binding: string[], expected?: string) {
  if (!await Bun.file(path).exists()) {
    if (expected) throw new Conflict("Source replaced or local writer identity removed");
    const id = randomUUID();
    const temp = path + "." + id;
    await writeFile(temp, id, { mode: 0o600, flag: "wx" });
    try {
      await link(temp, path).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== "EEXIST") throw error;
      });
    } finally {
      await rm(temp, { force: true });
    }
  }
  const id = await readFile(path, "utf8");
  if (!/^[a-f0-9-]{36}$/.test(id)) throw new Error("Invalid Jump writer identity");
  const writer = createHash("sha256").update(JSON.stringify([id, ...binding])).digest("hex");
  if (expected && writer !== expected) throw new Conflict("Source replaced while saving");
  return writer;
}
