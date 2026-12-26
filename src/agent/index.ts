import { realpath, rename, rmdir } from "node:fs/promises";
import { basename, join } from "node:path";
import { writerId } from "../core/identity";
import { physical } from "../core/paths";
import { Conflict, digest, fileHash } from "../core/store";
import * as claude from "../../integrations/claude";
import * as codex from "../../integrations/codex";
import type { Source, Restored } from "../apps";
import type { AgentCheckpoint } from "../manifest";
import { restoreWorkspace, saveWorkspace } from "./workspace";

const sessions = { claude, codex };
type Session = typeof sessions[keyof typeof sessions];

async function checkoutId(root: string, transcript: string, expected?: string) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_")));
  const git = Bun.spawnSync(["git", "rev-parse", "--show-prefix", "--is-inside-work-tree", "--absolute-git-dir"],
    { cwd: root, env });
  const [prefix, inside, gitDir] = git.stdout.toString().split("\n");
  if (!git.success || prefix || inside !== "true" || !gitDir)
    throw new Error("Run keep from the root of a Git working tree");
  // Preserve the existing claude-v1 writer binding.
  return writerId(join(gitDir, "jump-id"), [await realpath(root), await realpath(transcript)], expected);
}

export async function agentSource(app: keyof typeof sessions, root: string, value: string): Promise<Source> {
  const api = sessions[app];
  const transcript = await api.resolveTranscript(root, value);
  const paths = await Promise.all(api.sessionPaths(transcript).map(physical));
  return {
    paths: [root, ...paths],
    writer: expected => checkoutId(root, transcript, expected),
    async capture(dir, previous) {
      if (previous && previous.format !== api.format) throw new Conflict("Checkpoint belongs to a different app");
      return capture(dir, root, transcript, api, previous);
    },
  };
}

// Compare the conversation on both sides of the Git scan. This catches
// edits during capture without assuming the app has flushed every turn.
async function capture(
  dir: string, root: string, transcript: string, api: Session, previous?: AgentCheckpoint,
): Promise<AgentCheckpoint | false> {
  const before = await api.sessionFingerprint(transcript, root);
  let session = previous?.session;
  let uncertain = previous?.uncertain ?? [];
  if (before !== session?.state) {
    const log = join(dir, "session");
    ({ uncertain } = await api.saveSession(transcript, log, root));
    if (before !== await api.sessionFingerprint(join(log, basename(transcript))))
      throw new Error("Session changed during capture. Retry when the agent is idle.");
    session = { state: before, hash: await digest(log) };
  }
  const repo = join(dir, "workspace");
  let workspace = previous?.workspace;
  let base = previous?.base;
  const commit = await saveWorkspace(root, repo, base?.state ?? null, workspace?.state);
  if (before !== await api.sessionFingerprint(transcript, root))
    throw new Error("Session changed during capture. Retry when the agent is idle.");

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
  return { format: api.format, saved: new Date().toISOString(), uncertain, base, session, workspace };
}

export async function restoreAgent(meta: AgentCheckpoint, dir: string, target: string): Promise<Restored> {
  const app = meta.format === claude.format ? "claude" : "codex";
  const api = sessions[app];
  const workspace = join(target, "workspace");
  await restoreWorkspace(join(dir, "workspace"), workspace, join(dir, "base.pack"));
  const transcript = await api.restoreSession(join(dir, "session"), join(target, "session"));
  return {
    flag: app, cwd: workspace, value: transcript,
    instructions: api.instructions(workspace, transcript),
    async reopen() {
      if ("checkResume" in api) await api.checkResume(workspace, transcript);
      return agentSource(app, workspace, transcript);
    },
  };
}
