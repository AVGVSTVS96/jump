import { $ } from "bun";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";

const git = ["git", "-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false", "--no-replace-objects"];

// Never inherit a caller's GIT_DIR, index or object store.
function shell(root: string, extra = {}) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("GIT_")));
  return new $.Shell().cwd(root).env({ ...env, GIT_NO_LAZY_FETCH: "1", GIT_OPTIONAL_LOCKS: "0", ...extra });
}

// Honor the user's ignore rules at the source only. A clean temporary repo
// also prevents local filters or global URL/config overrides from leaking in.
const isolated = { GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" };

// The working tree is a record of actual bytes, even for CRLF or filtered files.
async function rawFiles(gitDir: string) {
  const info = join(gitDir, "info");
  await mkdir(info, { recursive: true });
  const path = join(info, "attributes");
  await writeFile(path, "* -text -crlf -filter -ident -working-tree-encoding\n");
  return path;
}

function objectId(id: unknown): id is string {
  return typeof id === "string" && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(id);
}

function supportedRef(ref: unknown) {
  return typeof ref === "string" && (ref === "HEAD" || ref.startsWith("refs/heads/"));
}

// Git can exit successfully after skipping unreadable files or ignore rules.
async function checkedScan(command: $.ShellPromise) {
  const result = await command.quiet();
  if (result.stderr.length) throw new Error("Git reported problems reading workspace files or ignore rules. Check permissions.");
  return result.stdout;
}

// Git descends into a nested checkout when the outer index already tracks
// a file there. It also treats a bare repository as ordinary files.
function checkDirectories(root: string, flags: string, others: Buffer) {
  const seen = new Set<string>();
  function check(path: string) {
    for (let dir = dirname(path); dir !== "." && !seen.has(dir); dir = dirname(dir)) {
      seen.add(dir);
      const parent = join(root, dir);
      if (existsSync(join(parent, ".git")) ||
          (existsSync(join(parent, "HEAD")) && existsSync(join(parent, "objects")) && existsSync(join(parent, "refs"))))
        throw new Error("Submodules and nested Git repositories are unsupported");
    }
  }
  for (const entry of flags.split("\0")) check(entry.slice(2));
  for (const file of others.toString().split("\0")) check(file);
}

// The first save writes base.pack. Pass the returned commit to reuse it.
// A matching prior workspace.json digest leaves the output directory empty.
export async function saveWorkspace(root: string, dir: string, baseHead: string | null = null, previousStateHash?: string) {
  if (baseHead != null && !objectId(baseHead)) throw new Error("Invalid Git base commit");
  const source = shell(root);
  const paths = ["--path-format=absolute", "--git-path", "objects", "--absolute-git-dir", "--show-toplevel"];
  const details = await source`${git} rev-parse --show-prefix --is-inside-work-tree --is-shallow-repository --show-object-format ${paths}`.quiet().nothrow();
  const [prefix, inside, shallow, format, objects, gitDir, top] = details.stdout.toString().split("\n");
  if (details.exitCode || prefix || inside !== "true" || shallow !== "false" || !gitDir || !top)
    throw new Error("Expected the root of a non-shallow Git working tree");
  if (gitDir.startsWith(top + "/") && gitDir !== join(top, ".git"))
    throw new Error("Move the separate Git directory outside the workspace before capturing");

  // Only the source ignore scan needs user overrides such as core.excludesFile.
  const config = Object.fromEntries(Object.entries(process.env).filter(([k]) => k.startsWith("GIT_CONFIG_")));
  const scan = shell(root, { ...config, GIT_DIR: gitDir, GIT_WORK_TREE: top });

  const pending = ["MERGE_HEAD", "CHERRY_PICK_HEAD", "REVERT_HEAD", "rebase-apply",
    "rebase-merge", "sequencer", "BISECT_START", "index.lock"];

  await mkdir(dir, { mode: 0o700 });
  const scratch = await mkdtemp(join(resolve(dir), ".git-"));
  try {
    await shell(root, isolated)`${git} init -q --template= --bare --object-format=${format} ${scratch}`.quiet();
    await rawFiles(scratch);
    const temp = shell(root, {
      ...isolated,
      GIT_DIR: scratch,
      GIT_WORK_TREE: resolve(root),
      GIT_ALTERNATE_OBJECT_DIRECTORIES: JSON.stringify(objects),
    });

    async function capture() {
      if ((await readdir(gitDir)).some(name => pending.includes(name)))
        throw new Error("Finish the in-progress Git operation before capturing");
      const revision = await source`${git} rev-parse HEAD --symbolic-full-name HEAD`.quiet().nothrow();
      const [head, ref] = revision.stdout.toString().trim().split("\n");
      if (revision.exitCode || !objectId(head) || !ref)
        throw new Error("Git HEAD must point to a commit. Make an initial commit before capturing.");
      if (!supportedRef(ref)) throw new Error("Expected a local Git branch or detached HEAD");
      const staged = (await source`${git} ls-files --stage -z`.quiet()).stdout;
      const others = await checkedScan(scan`${git} ls-files --others --exclude-standard -z`);
      if (/(^|\0)160000 /.test(staged.toString()) || others.includes("/\0"))
        throw new Error("Submodules and nested Git repositories are unsupported");
      const flags = await source`${git} ls-files -t -z`.text();
      if (/(^|\0)S /.test(flags)) throw new Error("Sparse checkouts are unsupported");
      if (/(^|\0)M /.test(flags)) throw new Error("Resolve unmerged Git index entries before capturing");
      checkDirectories(root, flags, others);

      // Rebuild the index from scratch on both passes, with no shared stat cache.
      await temp`${git} read-tree --empty`.quiet();
      await temp`${git} update-index -z --index-info < ${staged}`.quiet();
      const index = (await temp`${git} write-tree`.text()).trim();
      // ls-files represents intent-to-add as a staged empty file. Verify that
      // our staged tree actually agrees with what Git would commit.
      const check = shell(root, { GIT_ALTERNATE_OBJECT_DIRECTORIES: JSON.stringify(join(scratch, "objects")) });
      if (await check`${git} diff-index --cached --ita-invisible-in-index --name-only -z ${index} --`.text())
        throw new Error("Index changed during capture or contains intent-to-add entries");
      await checkedScan(temp`${git} add -u`);
      if (others.length) await checkedScan(temp`${git} update-index --add -z --stdin < ${others}`);
      const work = (await temp`${git} write-tree`.text()).trim();
      return { head, ref, index, work };
    }

    function pack(name: string, roots: string[]) {
      const revs = roots.join("\n") + "\n";
      return temp`printf %s ${revs} | ${git} pack-objects --stdout --revs > ${resolve(dir, name)}`.quiet();
    }

    const state = await capture();
    if (baseHead && baseHead !== state.head) {
      const ancestor = await temp`${git} merge-base --is-ancestor ${baseHead} ${state.head}`.quiet().nothrow();
      if (ancestor.exitCode !== 0) baseHead = null;
    }
    const base = baseHead ?? state.head;
    const metadata = JSON.stringify({ ...state, baseHead: base });
    const unchanged = baseHead && previousStateHash &&
      createHash("sha256").update(metadata).digest("hex") === previousStateHash;
    if (!unchanged) {
      if (!baseHead) await pack("base.pack", [base]);
      // The index and worktree are explicit tree roots. Excluding the
      // commit alone can still pack every unchanged file in those trees.
      await pack("workspace.pack", [state.head, state.index, state.work, `^${base}`, `^${base}^{tree}`]);
    }
    if (JSON.stringify(state) !== JSON.stringify(await capture()))
      throw new Error("Workspace changed during capture. Pause edits and retry.");
    if (!unchanged) await writeFile(join(dir, "workspace.json"), metadata);
    return base;
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}

export async function restoreWorkspace(dir: string, root: string, basePack?: string) {
  const { head, ref, index, work, baseHead } = JSON.parse(await readFile(join(dir, "workspace.json"), "utf8"));
  if (![head, index, work, baseHead].every(objectId) || !supportedRef(ref))
    throw new Error("Invalid Git workspace metadata");

  await mkdir(root, { mode: 0o700 });
  const repo = shell(root, isolated);
  const format = head.length === 64 ? "sha256" : "sha1";
  await repo`${git} init -q --template= --object-format=${format}`.quiet();
  await repo`${git} index-pack --stdin < ${basePack ?? resolve(dir, "base.pack")}`.quiet();
  if ((await repo`${git} cat-file -e ${baseHead}^{commit}`.quiet().nothrow()).exitCode !== 0)
    throw new Error("Workspace base pack does not contain the expected commit");
  await repo`${git} index-pack --stdin < ${resolve(dir, "workspace.pack")}`.quiet();
  // read-tree can silently overwrite one of two case variants on macOS.
  if ((await repo`${git} config --bool --default=false --get core.ignorecase`.text()).trim() === "true") {
    const paths = (await repo`${git} ls-tree -rtz --name-only ${work}`.text()).split("\0");
    if (new Set(paths.map(p => p.normalize().toLowerCase())).size !== paths.length)
      throw new Error("Workspace has conflicting paths on this case-insensitive filesystem");
  }
  if (ref !== "HEAD") await repo`${git} symbolic-ref HEAD ${ref}`.quiet();
  await repo`${git} update-ref ${ref === "HEAD" ? ["--no-deref"] : []} HEAD ${head}`.quiet();

  // Check out all files, then put just the staged version back into the index.
  const attrs = await rawFiles(join(root, ".git"));
  await repo`${git} read-tree --reset -u ${work}`.quiet();
  await rm(attrs);
  await repo`${git} read-tree ${index}`.quiet();
}
