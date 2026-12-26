#!/usr/bin/env -S bun --no-env-file
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { parseArgs } from "node:util";
import { assemble, manifest, restoreInto, tip, verify, writeManifest } from "./core/checkpoint";
import { inside, localStore, physical, quote } from "./core/paths";
import { claimRemote, destination, download, exportCheckpoint, receive, remoteInfo, remoteTip, send } from "./core/ssh";
import {
  checkpointAt, checkWriter, Conflict, head, history, IntegrityError, latest, names, prune, publish,
  storePath, takeOver, validateName, type Stored,
} from "./core/store";
import { label, openSource, restore, sourceFlags, type Source } from "./apps";
import { extract } from "./helper";
import type { Checkpoint } from "./manifest";

const usage = `jump · Durable apps that can jump between machines.

  jump keep <name> --claude <id-or-path> [--on host] [--every 30s]
  jump keep <name> --codex <id-or-path>  [--on host] [--every 30s]
  jump keep <name> --sqlite <file>       [--on host] [--every 30s]
  jump keep <name> --source <dir> --via <program> [--on host] [--every 30s]
  jump list [--on host]
  jump status <name> [--on host] [--json]
  jump history <name> [--on host]
  jump recover <name> --into <new-directory> [--from host] [--via <program>] [--take-over | --checkpoint N]
  jump prune <name> --keep N

Keep runs once or periodically in the foreground.
For Claude Code and Codex, run it from the Git root.
Use --via with the absolute path to a trusted local helper. Omit it when
recovering an external app to inspect its raw export without running code.
Storage defaults to ~/.local/share/jump on the receiving host. Set JUMP_STORE
to choose a different private directory outside the source.
--take-over transfers the right to save new checkpoints. It cannot stop
processes or external actions on another host.`;

function report(name: string, stored: Stored, meta: Checkpoint, json = false) {
  const { checkpoint, revision, writer, hash } = stored;
  const { saved, format } = meta;
  const uncertain = meta.format === "app-v1" ? meta.app.uncertain ?? null
    : meta.format === "sqlite-v1" ? [] : meta.uncertain;
  const app = meta.format === "app-v1" ? meta.app.format : undefined;
  if (json) return console.log(JSON.stringify({ name, format, app, checkpoint, revision, saved, writer, hash, uncertain }));
  console.log(`${name} · checkpoint ${checkpoint} · ${saved} · writer ${writer.slice(0, 8)} · ${label(meta)}`);
  console.log(hash);
  if (uncertain?.length) {
    console.log("Unknown outcome: " + uncertain.join(", "));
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

async function keep(name: string, source: Source, on: string | undefined, every: number) {
  const ssh = on === undefined ? null : destination(on);
  const base = ssh ? await realpath(tmpdir()) : await localStore();
  if (source.paths.some(path => inside(path, base) || (!ssh && inside(base, path))))
    throw new Error("Keep JUMP_STORE and temporary storage separate from the source.");
  const store = storePath(base, name);
  const writer = await source.writer();
  async function save(signal?: AbortSignal) {
    await source.writer(writer);
    const previous = ssh ? remoteTip(ssh, name) : await tip(store);
    checkWriter(previous, writer);
    const parent = previous?.revision ?? 0;
    async function snapshot(dir: string) {
      const checkpoint = await source.capture(dir, previous?.checkpoint, signal);
      signal?.throwIfAborted();
      await source.writer(writer);
      if (!checkpoint) return false;
      await writeManifest(dir, checkpoint);
      return true;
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
      report(name, stored, (await manifest(stored.dir)).meta);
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
      const saved = await save(stop.signal);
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
  via?: string,
) {
  if (typeof store === "string" && inside(dirname(store), await physical(target)))
    throw new Error("Restore outside JUMP_STORE.");
  const meta = await verify(current.dir);
  report(name, current, meta);
  if (meta.format === "app-v1" && via === undefined) {
    if (claim) throw new Error("Takeover requires --via /path/to/helper");
    const path = join(target, "payload");
    await restoreInto(target, () => extract(meta, current.dir, path));
    console.log(`Raw export in ${quote(path)}. To restore the app, use --via with its local helper.`);
    return;
  }
  const copy = await restoreInto(target, () => restore(meta, current.dir, target, via));
  if (claim) {
    // Prove a first save would be a no-op before revoking the old writer.
    const check = await mkdtemp(join(target, ".check-"));
    let writer: string;
    try {
      const source = await copy.reopen();
      writer = await source.writer();
      if (await source.capture(check, meta))
        throw new Error(copy.via ? "The restored app produced a different export." :
          "Restored data would change on save. Check local files and ignore rules.");
      await source.writer(writer);
    } catch (error) {
      throw new Error(`${(error as Error).message} Ownership unchanged. Review the copy at ${target}.`);
    } finally {
      await rm(check, { recursive: true, force: true });
    }
    if (typeof store === "string") await takeOver(store, current, writer);
    else claimRemote(store, name, current, writer);
    console.log(`Writer transferred to this copy (${writer.slice(0, 8)}).`);
  } else {
    console.log("Restored for review. Checkpoint ownership did not change.");
  }
  console.log("Isolate the old instance and its background tasks before resuming.");
  for (const line of copy.instructions) console.log(line);
  if (claim) {
    const on = typeof store === "string" ? "" : ` --on ${store.host}`;
    const key = typeof store === "string" ? "JUMP_STORE" : "JUMP_REMOTE_BIN";
    const env = process.env[key] ? `${key}=${quote(process.env[key])} ` : "";
    console.log("To keep saving to the same store, run in a second terminal");
    const cd = copy.cwd ? `cd ${quote(copy.cwd)} && ` : "";
    const program = copy.via ? " --via " + quote(copy.via) : "";
    console.log(`${cd}${env}jump keep ${name} --${copy.flag} ${quote(copy.value)}${program}${on} --every 30s`);
  }
}

async function main() {
  const { values, positionals } = parseArgs({
    args: process.argv.slice(2),
    allowPositionals: true,
    options: {
      on: { type: "string" }, from: { type: "string" }, every: { type: "string" },
      claude: { type: "string" }, codex: { type: "string" }, sqlite: { type: "string" },
      via: { type: "string" }, source: { type: "string" },
      checkpoint: { type: "string" }, keep: { type: "string" },
      into: { type: "string" }, "take-over": { type: "boolean" }, json: { type: "boolean" },
      help: { type: "boolean", short: "h" },
    },
  });
  if (values.help || process.argv.length === 2) return console.log(usage);
  const [command, name, ...args] = positionals;
  const { on, into, every, "take-over": claim, checkpoint } = values;
  function only(...options: string[]) {
    for (const key of Object.keys(values)) {
      if (!options.includes(key)) throw new Error(`Unexpected --${key} for ${command}. See jump --help.`);
    }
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
        const { meta } = await manifest(current.dir);
        console.log(`${entry}  ${current.checkpoint}  ${meta.saved}  ${label(meta)}`);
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
  if (command === "keep") {
    only("on", "every", "via", ...sourceFlags);
    const selected = sourceFlags.filter(flag => values[flag] !== undefined);
    const [flag] = selected;
    if (selected.length !== 1 || !values[flag])
      throw new Error(`Choose one source (${sourceFlags.map(f => "--" + f).join(", ")}).`);
    const ms = interval(every);
    return keep(name, await openSource(flag, values[flag], values.via), on, ms);
  }
  if (command === "status" || command === "history") {
    if (command === "status") only("on", "json");
    else only("on");
    if (on !== undefined) return remoteInfo(destination(on), command, name, values.json);
  }
  if (command === "recover") {
    only("into", "take-over", "checkpoint", "from", "via");
    if (!into || (checkpoint !== undefined && (claim || !/^[1-9]\d*$/.test(checkpoint)))) throw new Error(usage);
    if (values.from === undefined) {
      const store = storePath(await localStore(), name);
      const current = checkpoint ? await checkpointAt(store, Number(checkpoint)) : await latest(store);
      return recover(name, store, current, resolve(into), !!claim, values.via);
    }
    const ssh = destination(values.from);
    const dir = await mkdtemp(join(tmpdir(), "jump-fetch-"));
    try {
      const current = await download(ssh, name, dir, checkpoint);
      return await recover(name, ssh, current, resolve(into), !!claim, values.via);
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
      if (stored) report(name, stored, (await manifest(stored.dir)).meta);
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
          console.log(`${id}  ${(await manifest(saved.dir)).meta.saved}  ${saved.hash.slice(0, 12)}`);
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
      return report(name, current, await verify(current.dir), values.json);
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
