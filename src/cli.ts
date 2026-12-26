#!/usr/bin/env -S bun --no-env-file
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { parseArgs } from "node:util";
import { assemble, capture, metadata, restore, tip, verify } from "./checkpoint";
import { resolveTranscript } from "./claude";
import { writerId } from "./identity";
import { claimRemote, destination, download, exportCheckpoint, receive, remoteInfo, remoteTip, send } from "./ssh";
import {
  checkpointAt, checkWriter, Conflict, head, history, IntegrityError, latest, names, prune, publish,
  storePath, takeOver, validateName, type Stored,
} from "./store";

const usage = `Jump · Durable apps that can jump between machines.

  jump keep <name> --claude <id-or-path> [--on host] [--every 30s]
  jump list [--on host]
  jump status <name> [--on host]
  jump history <name> [--on host]
  jump recover <name> --into <new-directory> [--from host] [--take-over | --checkpoint N]
  jump prune <name> --keep N

Keep runs once or periodically in the foreground. Run it from the Git root.
Storage defaults to ~/.local/share/jump on the receiving host. Set JUMP_STORE
to choose a different private directory outside the repo.
Recovery never starts Claude. --take-over transfers the right to save new
checkpoints. It cannot stop processes or external actions on another host.`;

function inside(parent: string, child: string) {
  const path = relative(parent, child);
  return path !== ".." && !path.startsWith(".." + sep);
}

// Resolve existing parent symlinks even when the leaf does not yet exist.
async function physical(path: string): Promise<string> {
  try {
    return await realpath(path);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT" || path === dirname(path)) throw err;
    return join(await physical(dirname(path)), basename(path));
  }
}

async function localStore() {
  const path = process.env.JUMP_STORE ?? join(homedir(), ".local/share/jump");
  if (!path || !path.startsWith("/")) throw new Error("JUMP_STORE must be an absolute path");
  return physical(resolve(path));
}

async function report(name: string, stored: Stored) {
  const meta = await metadata(stored.dir);
  console.log(`${name} · checkpoint ${stored.checkpoint} · ${meta.saved} · writer ${stored.writer.slice(0, 8)}`);
  console.log(stored.hash);
  if (meta.uncertain.length) {
    console.log("Unknown outcome: " + meta.uncertain.join(", "));
    console.log("Check whether these actions completed before retrying.");
  }
}

function interval(value?: string) {
  if (value === undefined) return 0;
  const match = /^([1-9]\d*)(s|m)$/.exec(value);
  const ms = match ? Number(match[1]) * (match[2] === "s" ? 1000 : 60000) : 0;
  if (!ms || ms > 86400000) throw new Error("Use an interval from 1s to 1440m, for example --every 30s");
  return ms;
}

async function keep(name: string, value: string, on: string | undefined, every: number) {
  const ssh = on === undefined ? null : destination(on);
  const root = await realpath(".");
  const transcript = await resolveTranscript(root, value);
  const sidecars = await physical(join(dirname(transcript), basename(transcript, ".jsonl")));
  const base = ssh ? await realpath(tmpdir()) : await localStore();
  if (inside(root, base) || inside(sidecars, base) ||
      (!ssh && (inside(base, root) || inside(base, sidecars) || inside(base, await physical(transcript)))))
    throw new Error("Keep JUMP_STORE and temporary storage separate from the workspace and session.");
  const store = storePath(base, name);
  const writer = await writerId(root, transcript);
  async function save() {
    await writerId(root, transcript, writer);
    const previous = ssh ? remoteTip(ssh, name) : await tip(store);
    checkWriter(previous, writer);
    const parent = previous?.revision ?? 0;
    async function snapshot(dir: string) {
      const changed = await capture(dir, root, transcript, previous?.checkpoint);
      await writerId(root, transcript, writer);
      return changed;
    }
    if (ssh) {
      const dir = await mkdtemp(join(base, "jump-send-"));
      try {
        if (!await snapshot(dir)) return false;
        await send(ssh, name, dir, parent, writer);
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    } else {
      const stored = await publish(store, parent, writer, async (dir, current) => {
        if (!await snapshot(dir)) return false;
        await assemble(dir, current);
      });
      if (!stored) return false;
      await report(name, stored);
    }
    return true;
  }
  if (!every) {
    if (!await save()) console.log(`${name} · unchanged`);
    return;
  }
  console.log(`Keeping ${name} every ${every / 1000}s. Press Ctrl-C to stop.`);
  const stop = new AbortController();
  process.once("SIGINT", () => stop.abort());
  process.once("SIGTERM", () => stop.abort());
  let failed = false;
  while (!stop.signal.aborted) {
    try {
      const saved = await save();
      if (!saved && failed) console.log(`${name} · back in sync`);
      failed = false;
    } catch (err) {
      if (stop.signal.aborted) return;
      if (err instanceof Conflict || err instanceof IntegrityError) throw err;
      failed = true;
      console.error(`jump: ${(err as Error).message} Retrying in ${every / 1000}s.`);
    }
    await delay(every, undefined, { signal: stop.signal }).catch(error => {
      if (!stop.signal.aborted) throw error;
    });
  }
}

async function recover(
  name: string, store: string | ReturnType<typeof destination>, current: Stored, target: string, claim: boolean,
) {
  if (typeof store === "string" && inside(dirname(store), await physical(target)))
    throw new Error("Restore outside JUMP_STORE.");
  await verify(current.dir);
  await report(name, current);
  const { workspace, transcript } = await restore(current.dir, target);
  if (claim) {
    // Native Claude files and Git ignore rules can differ on the new host.
    // Prove a first save would be a no-op before revoking the old writer.
    const check = await mkdtemp(join(target, ".check-"));
    try {
      await resolveTranscript(workspace, basename(transcript, ".jsonl"));
      if (await capture(check, workspace, transcript, await metadata(current.dir)))
        throw new Error("Restored data would change on save. Check Git ignore rules and existing Claude files.");
    } catch (error) {
      throw new Error(`${(error as Error).message} Ownership unchanged. Review the copy at ${target}.`);
    } finally {
      await rm(check, { recursive: true, force: true });
    }
    const writer = await writerId(workspace, transcript);
    if (typeof store === "string") await takeOver(store, current, writer);
    else claimRemote(store, name, current, writer);
    console.log(`Writer transferred to this checkout (${writer.slice(0, 8)}).`);
  } else {
    console.log("Restored for review. Checkpoint ownership did not change.");
  }
  console.log("No process started. Isolate the old session and its background tasks before resuming.");
  console.log("Reconnect Git remotes and supply any custom system prompt again.");
  console.log("Old paths in the conversation may be stale. Check session/ for saved tool results.");
  console.log("Use this absolute path whenever you reopen the recovered session.");
  const quote = (s: string) => "'" + s.replaceAll("'", "'\\''") + "'";
  console.log(`cd ${quote(workspace)} && claude --resume ${quote(transcript)} --system-prompt-snapshot off`);
  if (claim) {
    const on = typeof store === "string" ? "" : ` --on ${store.host}`;
    const key = typeof store === "string" ? "JUMP_STORE" : "JUMP_REMOTE_BIN";
    const env = process.env[key] ? `${key}=${quote(process.env[key])} ` : "";
    console.log("To keep saving to the same store, run in a second terminal");
    console.log(`cd ${quote(workspace)} && ${env}jump keep ${name} --claude ${quote(transcript)}${on} --every 30s`);
  }
}

async function main() {
  const { values, positionals } = parseArgs({
    args: process.argv.slice(2),
    allowPositionals: true,
    options: {
      on: { type: "string" }, from: { type: "string" }, every: { type: "string" }, claude: { type: "string" },
      checkpoint: { type: "string" }, keep: { type: "string" },
      into: { type: "string" }, "take-over": { type: "boolean" }, help: { type: "boolean", short: "h" },
    },
  });
  if (values.help || process.argv.length === 2) return console.log(usage);
  const [command, name, ...args] = positionals;
  const { on, claude, into, every, "take-over": claim, checkpoint } = values;
  function only(...options: string[]) {
    if (Object.keys(values).some(key => !options.includes(key))) throw new Error(usage);
  }
  if (command === "list" && name === undefined) {
    only("on");
    if (on !== undefined) return remoteInfo(destination(on), "list");
    const base = await localStore();
    let empty = true;
    for (const entry of await names(base)) {
      try {
        const current = await head(storePath(base, entry));
        if (!current) continue;
        console.log(`${entry}  ${current.checkpoint}  ${(await metadata(current.dir)).saved}`);
      } catch {
        console.log(`${entry}  unreadable manifest`);
      }
      empty = false;
    }
    if (empty) console.log("No checkpoints yet.");
    return;
  }
  if (!name) throw new Error(usage);
  validateName(name);
  if (args.length && !["receive", "claim", "export"].includes(command)) throw new Error(usage);
  if (command === "keep" && claude) {
    only("on", "claude", "every");
    return keep(name, claude, on, interval(every));
  }
  if (command === "status" || command === "history") {
    only("on");
    if (on !== undefined) return remoteInfo(destination(on), command, name);
  }
  if (command === "recover") {
    only("into", "take-over", "checkpoint", "from");
    if (!into || (checkpoint !== undefined && (claim || !/^[1-9]\d*$/.test(checkpoint)))) throw new Error(usage);
    if (values.from === undefined) {
      const store = storePath(await localStore(), name);
      const current = checkpoint ? await checkpointAt(store, Number(checkpoint)) : await latest(store);
      return recover(name, store, current, resolve(into), !!claim);
    }
    const ssh = destination(values.from);
    const dir = await mkdtemp(join(tmpdir(), "jump-fetch-"));
    try {
      const current = await download(ssh, name, dir, checkpoint);
      return await recover(name, ssh, current, resolve(into), !!claim);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }
  const store = storePath(await localStore(), name);
  switch (command) {
    case "tip":
      only();
      return console.log(JSON.stringify(await tip(store)));
    case "receive": {
      only();
      if (args.length !== 3) throw new Error(usage);
      const stored = await receive(store, Number(args[0]), args[1], args[2]);
      if (stored) await report(name, stored);
      return;
    }
    case "export": {
      only();
      if (args.length > 1) throw new Error(usage);
      const stored = args.length ? await checkpointAt(store, Number(args[0])) : await latest(store);
      return exportCheckpoint(store, stored);
    }
    case "claim": {
      only();
      if (args.length !== 3 || !/^[a-f0-9]{64}$/.test(args[2])) throw new Error(usage);
      const current = await latest(store);
      if (String(current.revision) !== args[0] || current.hash !== args[1]) throw new Conflict("Checkpoint changed during recovery");
      await verify(current.dir);
      await takeOver(store, current, args[2]);
      return console.log(args[2]);
    }
    case "history": {
      const ids = await history(store);
      if (!ids.length) throw new Error("No checkpoint found");
      for (const id of ids) {
        try {
          const saved = await checkpointAt(store, id);
          console.log(`${id}  ${(await metadata(saved.dir)).saved}  ${saved.hash.slice(0, 12)}`);
        } catch {
          console.log(`${id}  unreadable manifest`);
        }
      }
      return;
    }
    case "prune": {
      only("keep");
      if (!values.keep || !/^[1-9]\d*$/.test(values.keep)) throw new Error(usage);
      await verify((await latest(store)).dir);
      const count = await prune(store, Number(values.keep));
      console.log(`Removed ${count} old checkpoints for ${name}.`);
      return;
    }
    case "status": {
      const current = await latest(store);
      await verify(current.dir);
      return report(name, current);
    }
    default:
      throw new Error(usage);
  }
}

process.umask(0o077);
main().catch((error) => {
  console.error("jump: " + error.message);
  process.exitCode = error instanceof Conflict ? 3 : error instanceof IntegrityError ? 4 : 1;
});
