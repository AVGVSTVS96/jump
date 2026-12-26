import { realpath } from "node:fs/promises";
import { agentSource, restoreAgent } from "./agent";
import { helperSource, restoreApp } from "./helper";
import type { Checkpoint } from "./manifest";
import { databaseSource, restoreSQLite } from "../integrations/sqlite";

export const sourceFlags = ["claude", "codex", "sqlite", "source"] as const;
type SourceFlag = typeof sourceFlags[number];

const labels = {
  "claude-v1": "Claude Code",
  "codex-v1": "Codex CLI",
  "sqlite-v1": "SQLite",
};

export function label(meta: Checkpoint) {
  return meta.format === "app-v1" ? meta.app.format : labels[meta.format];
}

export interface Source {
  paths: string[];
  writer(expected?: string): Promise<string>;
  capture(dir: string, previous?: Checkpoint, signal?: AbortSignal): Promise<Checkpoint | false>;
}

export interface Restored {
  flag: SourceFlag;
  value: string;
  via?: string;
  cwd?: string;
  instructions: string[];
  reopen(): Promise<Source>;
}

export async function openSource(flag: SourceFlag, value: string, via?: string): Promise<Source> {
  if (flag === "source") {
    if (!via) throw new Error("--source requires --via /path/to/helper");
    return helperSource(value, via);
  }
  if (via !== undefined) throw new Error("Use --via with --source only");
  if (flag === "sqlite") return databaseSource(value);
  return agentSource(flag, await realpath("."), value);
}

export function restore(meta: Checkpoint, dir: string, target: string, via?: string) {
  if (meta.format === "app-v1") {
    if (!via) throw new Error("App restore requires --via /path/to/helper");
    return restoreApp(meta, dir, target, via);
  }
  if (via !== undefined) throw new Error("Bundled integrations do not take --via");
  return meta.format === "sqlite-v1" ? restoreSQLite(dir, target) : restoreAgent(meta, dir, target);
}
