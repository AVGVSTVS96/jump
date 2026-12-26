import { createHash, randomUUID } from "node:crypto";
import { link, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Conflict } from "./store";

// A private checkout ID lives beside the index. Git packs never carry it
// to a new checkout. Binding the session also catches an accidental mix-up.
export async function writerId(root: string, transcript: string, expected?: string) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_")));
  const git = Bun.spawnSync(["git", "rev-parse", "--show-prefix", "--is-inside-work-tree", "--absolute-git-dir"],
    { cwd: root, env });
  const [prefix, inside, gitDir] = git.stdout.toString().split("\n");
  if (!git.success || prefix || inside !== "true" || !gitDir)
    throw new Error("Run keep from the root of a Git working tree");
  const path = join(gitDir, "jump-id");
  if (!await Bun.file(path).exists()) {
    if (expected) throw new Conflict("Checkout replaced while keeping this session");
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
  if (!/^[a-f0-9-]{36}$/.test(id)) throw new Error("Invalid Jump checkout identity");
  const binding = JSON.stringify([id, await realpath(root), await realpath(transcript)]);
  const writer = createHash("sha256").update(binding).digest("hex");
  if (expected && writer !== expected) throw new Conflict("Checkout replaced while keeping this session");
  return writer;
}
