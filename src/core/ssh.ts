import { join } from "node:path";
import { assemble, manifest, type Tip } from "./checkpoint";
import { Conflict, fileHash, IntegrityError, publish, readRevision, validateName, type Stored } from "./store";

export function destination(host: string) {
  const bin = process.env.JUMP_REMOTE_BIN;
  // SSH joins the command arguments for the remote login shell.
  if (!/^(?:[\w][\w.-]*@)?[\w][\w.-]*$/.test(host)) throw new Error("Expected an SSH alias or user@host");
  if (bin !== undefined && bin !== "jump" && !/^\/[\w./-]+$/.test(bin))
    throw new Error("Expected an absolute JUMP_REMOTE_BIN path without shell characters");
  const args = ["ssh", "-T", "-o", "BatchMode=yes", "-o", "ConnectTimeout=10",
    "-o", "ServerAliveInterval=15", "-o", "ServerAliveCountMax=3", "--", host,
    bin ?? 'env PATH="$HOME/.local/bin:$PATH" jump'];
  return { host, args };
}

type Destination = ReturnType<typeof destination>;

export function remoteInfo(ssh: Destination, command: "status" | "history" | "list", name?: string, json = false) {
  if (name !== undefined) validateName(name);
  const args = [...ssh.args, command];
  if (name !== undefined) args.push(name);
  if (json) args.push("--json");
  const result = Bun.spawnSync(args, { stdout: "inherit", stderr: "inherit" });
  if (!result.success) throw new Error(`Could not run jump ${command} on ${ssh.host}`);
}

export function remoteTip(ssh: Destination, name: string): Tip | null {
  validateName(name);
  const result = Bun.spawnSync([...ssh.args, "tip", name], { stderr: "inherit" });
  if (result.exitCode === 4) throw new IntegrityError("The receiver could not verify the previous checkpoint");
  if (!result.success) throw new Error("Could not read remote checkpoint");
  const tip = JSON.parse(result.stdout.toString());
  if (tip !== null && (!Number.isSafeInteger(tip?.revision) || tip.revision < 1))
    throw new Error("Invalid remote checkpoint revision");
  return tip;
}

export async function send(ssh: Destination, name: string, dir: string, parent: number, writer: string) {
  validateName(name);
  const hash = await fileHash(join(dir, "checkpoint.json"));
  const result = Bun.spawnSync([
    "bash", "-o", "pipefail", "-c", 'COPYFILE_DISABLE=1 tar --no-xattrs -cf - -C "$1" . | "${@:2}"',
    "jump", dir, ...ssh.args, "receive", name, String(parent), writer, hash,
  ], { stderr: "inherit" });
  const receipt = result.stdout.toString();
  if (result.exitCode === 3) throw new Conflict("Publication conflict. Check the current owner before retrying.");
  if (!result.success || !receipt.split("\n").includes(hash)) {
    throw new Error(`Delivery unconfirmed. Check jump status ${name} --on ${ssh.host} for ${hash}`);
  }
  process.stdout.write(receipt);
}

export function receive(root: string, parent: number, writer: string, hash: string) {
  if (!Number.isSafeInteger(parent) || parent < 0 || ![writer, hash].every(v => /^[a-f0-9]{64}$/.test(v)))
    throw new Error("Invalid checkpoint transfer");
  return publish(root, parent, writer, async (dir, previous) => {
    const result = Bun.spawnSync(["tar", "--no-same-owner", "--no-same-permissions", "-xf", "-", "-C", dir],
      { stdin: "inherit", stderr: "inherit" });
    if (!result.success || !await Bun.file(join(dir, "checkpoint.json")).exists())
      throw new Error("Incomplete checkpoint transfer");
    await assemble(dir, previous);
  }, hash);
}

// Export one immutable payload with the revision that selected it. Taking
// ownership is a separate conditional write, after the restore succeeds.
export async function exportCheckpoint(root: string, current: Stored) {
  const { files } = await manifest(current.dir);
  const result = Bun.spawnSync(["tar", "--no-xattrs", "-cf", "-", "-C", current.dir,
    ...files.map(file => file.name), "checkpoint.json",
    "-C", join(root, String(current.revision)), "revision.json"],
    { stdout: "inherit", stderr: "inherit", env: { ...process.env, COPYFILE_DISABLE: "1" } });
  if (!result.success) throw new Error("Could not export checkpoint");
}

export async function download(ssh: Destination, name: string, dir: string, checkpoint?: string) {
  validateName(name);
  if (checkpoint !== undefined && !/^[1-9]\d*$/.test(checkpoint)) throw new Error("Invalid checkpoint");
  const result = Bun.spawnSync([
    "bash", "-o", "pipefail", "-c", '"${@:2}" | tar --no-same-owner --no-same-permissions -xf - -C "$1"',
    "jump", dir, ...ssh.args, "export", name, ...checkpoint ? [checkpoint] : [],
  ], { stderr: "inherit" });
  if (!result.success) throw new Error("Could not download checkpoint");
  const stored = await readRevision(join(dir, "revision.json"), dir);
  if (checkpoint && String(stored.checkpoint) !== checkpoint) throw new Error("Unexpected checkpoint");
  return stored;
}

export function claimRemote(ssh: Destination, name: string, current: Stored, writer: string) {
  validateName(name);
  const result = Bun.spawnSync([...ssh.args, "claim", name, String(current.revision), current.hash, writer],
    { stderr: "inherit" });
  if (result.exitCode === 3) throw new Conflict("The checkpoint changed during recovery. This copy is for review only.");
  if (result.success && result.stdout.toString().trim() === writer) return;

  // A lost reply can strand a restored copy that already owns the name.
  // Confirm that precise transition without ever repeating the claim.
  const uncertain = new Error(`Takeover unconfirmed. Check jump status ${name} --on ${ssh.host} for writer ${writer.slice(0, 8)}.`);
  let after;
  try { after = remoteTip(ssh, name); } catch { throw uncertain; }
  if (after?.writer !== writer || after.revision !== current.revision + 1 || after.hash !== current.hash)
    throw uncertain;
}
