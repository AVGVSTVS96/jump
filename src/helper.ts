import { access, chmod, constants, copyFile, lstat, mkdir, mkdtemp, readdir, realpath } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join } from "node:path";
import type { Restored, Source } from "./apps";
import { localWriter } from "./core/identity";
import { discardScratch, inside, localStore, quote } from "./core/paths";
import { Conflict, digest } from "./core/store";
import { sameApp, validateExport, type AppCheckpoint } from "./manifest";

async function program(via: string, data: string) {
  if (!isAbsolute(via)) throw new Error("Use --via with an absolute path to a trusted helper");
  const path = await realpath(via);
  const link = join(await realpath(dirname(via)), basename(via));
  const store = await localStore();
  if ([path, link].some(file => inside(data, file) || inside(store, file)))
    throw new Error("Choose a helper outside the app data and Jump store");
  if (!(await lstat(path)).isFile()) throw new Error("Expected a helper executable");
  await access(path, constants.X_OK);
  // Preserve the command name for symlinked installs and multicall binaries.
  return via;
}

// The helper can consume its input or export hard links. Never share an
// inode with the store. Significant permissions belong in the app's data.
async function copyTree(from: string, to: string) {
  if (!(await lstat(from)).isDirectory()) throw new Error("Expected a payload directory");
  await mkdir(to, { mode: 0o700 });
  for (const entry of await readdir(from, { withFileTypes: true })) {
    const src = join(from, entry.name), dst = join(to, entry.name);
    if (entry.isDirectory()) await copyTree(src, dst);
    else if (entry.isFile()) {
      await copyFile(src, dst, constants.COPYFILE_EXCL);
      await chmod(dst, 0o600);
    } else throw new Error("Export only ordinary files and directories");
  }
}

async function invoke(
  helper: string, input: string, output: string, { format, signal }: { format?: string; signal?: AbortSignal },
) {
  const action = format ? "restore" : "capture";
  const child = Bun.spawn([helper, action, input, output], {
    stdin: "ignore", stdout: format ? "ignore" : "pipe", stderr: "inherit",
    env: { ...process.env, JUMP_FORMAT: format }, signal,
    maxBuffer: 16 * 1024,
  });
  const code = await child.exited;
  if (code !== 0 || signal?.aborted) {
    await child.stdout?.cancel();
    throw new Error(`Helper ${action} failed (${child.signalCode ?? code})`);
  }
  if (child.stdout) return Bun.readableStreamToArrayBuffer(child.stdout);
}

export async function helperSource(value: string, via: string): Promise<Source> {
  const path = await realpath(value);
  const helper = await program(via, path);
  const original = await lstat(path, { bigint: true });
  if (!original.isDirectory()) throw new Error("--source must be a directory");
  if (inside(path, await realpath(tmpdir()))) throw new Error("Keep temporary storage outside the source");
  return {
    paths: [path],
    async writer(expected) {
      const now = await lstat(path, { bigint: true });
      if (!now.isDirectory() || now.ino !== original.ino || now.dev !== original.dev)
        throw new Conflict("App directory replaced while saving");
      return localWriter(path, original.ino, expected);
    },
    async capture(dir, previous, signal) {
      if (previous && previous.format !== "app-v1") throw new Conflict("Checkpoint belongs to a different app");
      const temp = await mkdtemp(join(tmpdir(), "jump-capture-"));
      try {
        const response = await invoke(helper, path, temp, { signal });
        let app: unknown;
        try { app = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(response)); }
        catch { throw new Error("Expected one JSON object from capture"); }
        validateExport(app);
        if (previous && !sameApp(previous.app, app))
          throw new Conflict("App format or subject changed. Save under a new name.");
        if (!(await readdir(temp)).length) throw new Error("The helper returned an empty export");
        const hash = await digest(temp);
        if (previous && hash === previous.hash) {
          if (JSON.stringify(app.uncertain) === JSON.stringify(previous.app.uncertain)) return false;
          // Only the warnings changed. The receiver can reuse the verified payload.
        } else {
          const payload = join(dir, "payload");
          await copyTree(temp, payload);
          if (await digest(payload) !== hash) throw new Error("App export changed while copying. Retry capture.");
        }
        return { format: "app-v1", saved: new Date().toISOString(), app, hash };
      } finally { await discardScratch(temp); }
    },
  };
}

export async function extract(meta: AppCheckpoint, dir: string, to: string) {
  await copyTree(join(dir, "payload"), to);
  if (await digest(to) !== meta.hash) throw new Error("Checkpoint integrity check failed during restore");
}

export async function restoreApp(meta: AppCheckpoint, dir: string, target: string, via: string): Promise<Restored> {
  const helper = await program(via, await realpath(target));
  const path = join(target, "app");
  const temp = await mkdtemp(join(tmpdir(), "jump-restore-"));
  try {
    const input = join(temp, "payload");
    await extract(meta, dir, input);
    await mkdir(path, { mode: 0o700 });
    await invoke(helper, input, path, { format: meta.app.format });
    if (!(await lstat(path)).isDirectory()) throw new Error("The helper must restore into the supplied directory");
  } finally { await discardScratch(temp); }
  return {
    flag: "source", value: path, via: helper,
    instructions: [`Restored app in ${quote(path)}`],
    reopen: () => helperSource(path, helper),
  };
}
