import { createHash, randomUUID } from "node:crypto";
import { link, readFile, rm, writeFile } from "node:fs/promises";
import { Conflict } from "./store";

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
