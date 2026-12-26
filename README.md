<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/jump-dark.svg">
  <img src="docs/jump.svg" width="838" alt="jump">
</picture>

# Durable apps that can jump between machines.

`jump` is a checkpointing primitive. Save work locally or over SSH, then recover it without the original machine.

| Bundled integration | What moves |
| --- | --- |
| [Claude Code](#claude-code) | Conversation, subagent logs, tool results and Git workspace |
| [Codex CLI](#codex-cli) | One standalone thread and its Git workspace |
| [SQLite](#sqlite) | The committed state of a live database, including changes still in the WAL |

Apps can also ship their own [Jump helpers](#other-apps). [nvim-jump](https://github.com/AVGVSTVS96/nvim-jump) moves a draft and its cursor while you're still typing.

```sh
# Mac, at the Git root
jump keep parser --on server \
  --claude "$id" --every 30s

# Linux server, even if the Mac is gone
jump recover parser \
  --into ~/parser --take-over
```

Your checkout is in `~/parser/workspace`, with staged changes, unstaged edits and untracked files intact. Jump prints the resume command and flags tool calls with unknown outcomes. Taking over blocks further saves from the old checkout. It can't stop a disconnected process.

## Install

Build with [Bun](https://bun.sh) 1.4.3 or newer on macOS or Linux. The coding agents need Git. SQLite support is built in. Transfers use OpenSSH, Bash and GNU tar or bsdtar. Choose a different install name if you already use a command called `jump`.

```sh
git clone \
  https://github.com/AVGVSTVS96/jump
cd jump
bun run build
mkdir -p ~/.local/bin
install -m 755 dist/jump \
  ~/.local/bin/jump
```

Put `~/.local/bin` on your PATH. Use the same version on both machines. You can also build the Linux executable on your Mac. For an x86-64 server with glibc, run these from the same checkout.

```sh
bun run build \
  --target=bun-linux-x64 \
  --outfile dist/jump-linux
ssh server 'mkdir -p ~/.local/bin'
scp dist/jump-linux \
  server:.local/bin/jump
jump list --on server
```

For ARM64 Linux use `bun-linux-arm64`. The SSH command checks `~/.local/bin` before the remote shell's PATH. To choose a different executable, set `JUMP_REMOTE_BIN` locally to its absolute path on the receiver.

### Over Tailscale

Use the receiver's [MagicDNS name](https://tailscale.com/docs/features/magicdns) or an SSH alias in place of `server`. Ordinary SSH over your tailnet works. Check that `jump list --on server` runs without a prompt. If you use [Tailscale SSH in check mode](https://tailscale.com/docs/features/tailscale-ssh#configure-tailscale-ssh-with-check-mode), periodic saves can pause for reauthentication.

## Keep

Choose one source per name. Add `--on server` to save there, or omit it to save locally. Add `--every 30s` to repeat in the foreground.

### Claude Code

In a second terminal at the Git root, run [`claude agents --json --cwd "$PWD"`](https://code.claude.com/docs/en/agent-view#list-sessions-as-json). Set `id` to the full `sessionId` for your checkout or the absolute path to its original [transcript](https://code.claude.com/docs/en/sessions#where-transcripts-are-stored).

```sh
jump keep parser --claude "$id" --on server
```

After recovery, use the printed absolute path every time. It selects the restored conversation and [rebuilds the system prompt](https://code.claude.com/docs/en/cli-reference#system-prompt-flags-in-resumed-conversations) on the new machine. Supply any custom prompt again.

### Codex CLI

At the Git root, set `id` to the thread UUID from the [resume command](https://learn.chatgpt.com/docs/developer-commands#codex-resume) Codex prints on exit. You can also use the `thread_id` from `codex exec --json` or an absolute path to the original `rollout-*.jsonl` file under `$CODEX_HOME/sessions` (normally `~/.codex/sessions`).

```sh
jump keep compiler --codex "$id" --on server
```

Jump restores one standalone CLI thread into a separate `CODEX_HOME` under `session/`. Set up your provider and credentials there, then use the printed command to resume. Your other threads, account files and provider configuration stay behind. Forks that rely on a parent log are unsupported.

### SQLite

```sh
jump keep notes --sqlite ./notes.db --on server
# On the server, after stopping the old app
jump recover notes --into ~/notes --take-over
```

Point your app at `~/notes/database.sqlite`. Jump uses [SQLite's online backup API](https://sqlite.org/backup.html) to capture one committed view. Bring the app, configuration, uploads and any other databases separately. Use a regular file without hard links or symlinks. Moving or replacing it changes the writer identity.

Each pass stages and checks the whole database, even when unchanged. For frequent saves on a live database, [WAL mode](https://sqlite.org/wal.html) lets writers continue during the backup. On macOS, a closed WAL database may need to be opened in the app first.

With a rollback journal, Jump holds a shared lock while `/bin/cp` makes a private copy. Writers can stall or get `SQLITE_BUSY` during that copy. Allow space for a second temporary copy on filesystems without cloning. Databases that need custom extensions to pass `quick_check` may fail to save.

### Other apps

Install the app's helper on the machines where you capture or restore. A machine that only stores checkpoints needs Jump alone.

```sh
# Start an unsaved draft with nvim-jump
nvim-jump open ~/draft

# In a second terminal
jump keep draft --source ~/draft \
  --via ~/.local/bin/nvim-jump --on server --every 10s

# On the server, after stopping or isolating the old editor
jump recover draft --into ~/recovered \
  --via ~/.local/bin/nvim-jump --take-over
nvim-jump open ~/recovered/app
```

`--via` runs a trusted local executable by absolute path, with your permissions. Each pass asks the helper for a fresh export. When the files change, Jump sends the full export. Keep the source directory in place. Replacing or moving it changes the writer identity.

Omit `--via` on recovery to inspect the verified files under `payload/` without running a helper. Taking over requires a compatible helper that can restore the app and reproduce the export.

## Check a save

```sh
jump list --on server
jump status parser --on server
jump status parser --on server --json
```

**With `--on server`, checkpoints live on the server only.** While disconnected, you can keep working, but Jump won't save a checkpoint locally. After a crash, you can recover only what reached the other machine.

`status` verifies the latest checkpoint. After a lost reply, compare its digest with the one in the error. Use `--json` for the name, format, checkpoint number, store revision, save time, writer ID, digest and unresolved calls. The save time tells you when the content changed. An unchanged pass sends no snapshot.

The periodic saver retries after connection failures and incomplete captures. A change of ownership or a failed store integrity check stops it.

**Use a private store on a trusted host.** Checkpoints are plaintext. They can contain credentials in database pages, Git history, unignored files, conversation text and tool output. The default store is `~/.local/share/jump` on the receiver. Set `JUMP_STORE` there to choose another absolute path. Only restore checkpoints you trust.

## Recover

```sh
# On the server, inspect a copy
jump recover parser --into ~/review

# Or take over on a new laptop
jump recover parser --from server \
  --into ~/parser --take-over
```

The destination must be new. The bundled integrations restore files and print instructions for resuming. Jump never takes a command to run from a checkpoint.

For a planned move, pause writes and stop the periodic saver. Exit coding agents and their background jobs. Run a final `keep`, confirm it with `status` and shut down the original instance before resuming.

**After a crash, isolate the old instance and check external actions before resuming.** A background job can outlive its parent, and the last checkpoint can't tell you what happened afterward.

`--take-over` transfers the right to publish to this name in this store. A returning machine's next save will be rejected even before the new copy changes anything. Save divergent work under another name. Without `--take-over`, recovery leaves ownership unchanged.

If you take over on the storage server itself, new saves there are local. For protection against losing that machine, save to another host. Each store tracks its own writer.

## History

```sh
jump history parser
jump recover parser \
  --checkpoint 3 --into ~/earlier
jump prune parser --keep 20
```

Run `prune` on the storage host. This example keeps the newest 20 and removes older payloads. Nothing is pruned automatically. Older checkpoints are for inspection or starting a separately named history. A takeover consumes a revision, so checkpoint numbers can skip.

For coding agents, `keep` packs the original Git history once and saves changed Git objects against that base. The session and workspace can change independently. Unchanged components share files through hard links. A changed session is saved in full. Each checkpoint can be restored after earlier ones are pruned. Damage to a shared file can affect multiple checkpoints.

Each save names the revision it started from. The receiver verifies the complete checkpoint in a private directory and publishes it by atomic rename. A takeover first checks that the destination could save the restored files unchanged, then advances the revision with a new writer. A delayed upload from the old writer loses that race. Pruning keeps the small revision records so a number is never reused.

## Git workspaces

Both agent integrations restore the checkout under `workspace/` and the conversation under `session/`. Bring Git remotes, credentials and dependencies separately. Old paths in messages and tool output may be stale.

- Use a non-shallow checkout with a commit. Finish merges, rebases and other Git operations first. Submodules, nested repositories and sparse checkouts are unsupported.
- Jump saves the current branch or detached HEAD and its ancestry, the index, tracked changes and nonignored untracked files. Other branches, tags, stashes, hooks, ignored untracked files and empty directories stay behind.
- Tracked files are saved as they appear on disk, even with `assume-unchanged` or a clean filter that normally encrypts them.
- Jump scans the working tree twice per attempt, including idle passes. This catches many concurrent edits. It can't freeze the app or prove the last conversation turn reached disk.

## Build on jump

Scripts can call `keep` and `recover` to decide when and where to move. [Write a helper](docs/integrations.md) in any language with two operations, `capture` and `restore`. Distribute it with your app. It shares the [checkpoint store](src/core/store.ts) and [SSH transport](src/core/ssh.ts) with the three [bundled integrations](integrations).

A one-shot `keep` exits with 0 on a successful or unchanged save, 3 for a conflict, 4 if Jump can't verify the previous checkpoint, and 1 for other errors. Jump keeps a local writer ID in the checkout's Git directory for coding agents and in `~/.local/state/jump/writer-id` for SQLite and external helpers. Leave those IDs on the original machine.

The receiving filesystem needs hard links and atomic directory rename. A hard kill can leave private staging files. Checksums detect damaged data. They don't authenticate the source.

## Development

```sh
bun install --frozen-lockfile
bun run check
```

The native CLI tests use disposable Git repositories and a local mock model. They don't need API keys. We've tested Claude Code 2.1.354 and Codex CLI 0.177.3 and 0.177.4. Session formats can change between releases.

- [Codex CLI](test/manual/codex_resume.py) · Run `python3 test/manual/codex_resume.py` with Codex, Git, ssh-keygen and Bun. It removes the original session and checkout, resumes the same thread, reads the recovered file and saves the new turn.
- [Claude Code](test/manual/mac-linux.sh) · Run `bash test/manual/mac-linux.sh user@linux-host` from a Mac with Bun. Both hosts need Git, SSH, tar and Python 3. Linux also needs bubblewrap and Claude Code. It checks live saves, interrupted transfers, a returning stale writer and a round trip after pruning.

[MIT](LICENSE)
