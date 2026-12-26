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

// This is the entire response from a helper. Keep the executable local.
export interface ExportInfo {
  format: string;
  subject?: string;
  uncertain?: string[];
}

export interface AppCheckpoint {
  format: "app-v1";
  saved: string;
  app: ExportInfo;
  hash: string;
}

export type Checkpoint = AgentCheckpoint | SQLiteCheckpoint | AppCheckpoint;

const hex = (v: unknown) => typeof v === "string" && /^[a-f0-9]{64}$/.test(v);

export function validateExport(value: unknown): asserts value is ExportInfo {
  const app = value as ExportInfo;
  if (!app || typeof app.format !== "string" || app.format.length > 64 ||
      !/^[a-z][a-z0-9._-]*-v[1-9][0-9]*$/.test(app.format))
    throw new Error("Expected a versioned app format such as notes-v1");
  if (Object.keys(app).some(k => !["format", "subject", "uncertain"].includes(k)))
    throw new Error("Unexpected field in app export");
  if (app.subject !== undefined && !hex(app.subject))
    throw new Error("Expected a SHA-256 digest in lowercase hex for subject");
  if (app.uncertain !== undefined && (!Array.isArray(app.uncertain) || app.uncertain.length > 64 ||
      !app.uncertain.every(x => typeof x === "string" && /^[a-zA-Z0-9_ .-]{1,48}$/.test(x))))
    throw new Error("Expected short action names in uncertain");
}

export function sameApp(a: ExportInfo, b: ExportInfo) {
  return a.format === b.format && a.subject === b.subject;
}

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
    case "app-v1":
      validateExport(meta.app);
      if (hex(meta.hash)) return [{ name: "payload", hash: meta.hash, directory: true }];
      break;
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
