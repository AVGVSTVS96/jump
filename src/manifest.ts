// The format fixes every payload name. Never build a path from manifest data.
interface Component {
  state: string;
  hash: string;
}

export interface AgentCheckpoint {
  format: "claude-v1" | "codex-v1";
  saved: string;
  uncertain: string[];
  base: Component;
  workspace: Component;
  session: Component;
}

export interface SQLiteCheckpoint {
  format: "sqlite-v1";
  saved: string;
  database: Component;
}

export type Checkpoint = AgentCheckpoint | SQLiteCheckpoint;

interface Payload {
  name: string;
  hash: string;
  directory?: boolean;
}

function valid(c: Component, state = /^[a-f0-9]{64}$/) {
  return typeof c?.state === "string" && state.test(c.state) &&
    typeof c.hash === "string" && /^[a-f0-9]{64}$/.test(c.hash);
}

export function payloads(meta: Checkpoint): Payload[] {
  if (typeof meta?.saved !== "string" || !Number.isFinite(Date.parse(meta.saved)))
    throw new Error("Invalid checkpoint time");
  switch (meta.format) {
    case "claude-v1":
    case "codex-v1":
      if (Array.isArray(meta.uncertain) && meta.uncertain.every(x => typeof x === "string") &&
          valid(meta.base, /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/) && valid(meta.workspace) && valid(meta.session))
        return [
          { name: "base.pack", hash: meta.base.hash },
          { name: "workspace", hash: meta.workspace.hash, directory: true },
          { name: "session", hash: meta.session.hash, directory: true },
        ];
      break;
    case "sqlite-v1":
      if (valid(meta.database) && !("uncertain" in meta))
        return [{ name: "database.sqlite", hash: meta.database.hash }];
  }
  throw new Error("Invalid checkpoint format");
}
