import { realpath } from "node:fs/promises";
import { agentSource, restoreAgent } from "./agent";
import type { Checkpoint } from "./manifest";
import { databaseSource, restoreSQLite } from "../integrations/sqlite";

export const apps = ["claude", "codex", "sqlite"] as const;
export type App = typeof apps[number];

export const labels = {
  "claude-v1": "Claude Code",
  "codex-v1": "Codex CLI",
  "sqlite-v1": "SQLite",
} satisfies Record<Checkpoint["format"], string>;

export interface Source {
  paths: string[];
  writer(expected?: string): Promise<string>;
  capture(dir: string, previous?: Checkpoint): Promise<Checkpoint | false>;
}

export interface Restored {
  app: App;
  value: string;
  cwd?: string;
  instructions: string[];
  reopen(): Promise<Source>;
}

export async function openSource(app: App, value: string): Promise<Source> {
  if (app === "sqlite") return databaseSource(value);
  return agentSource(app, await realpath("."), value);
}

export function restore(meta: Checkpoint, dir: string, target: string) {
  return meta.format === "sqlite-v1" ? restoreSQLite(dir, target) : restoreAgent(meta, dir, target);
}
