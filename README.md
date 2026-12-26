<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/jump-dark.svg">
  <img src="docs/jump.svg" width="838" alt="jump">
</picture>

# Durable apps that can jump between machines.

`jump` is a checkpointing primitive. It saves app state over SSH so you can recover without the original machine.

The first [integration](#build-on-jump) pairs your **Claude Code** conversation with its Git workspace, including uncommitted edits.

```sh
# Mac, at the Git root
jump keep parser --on server \
  --claude "$id" --every 30s

# Linux server
jump recover parser \
  --into ~/parser --take-over
```

`$id` is your [Claude Code session ID](#keep-a-session). `recover` flags tool calls with unknown outcomes and prints the command to resume Claude. Taking over blocks new saves from the old checkout. It can't stop a disconnected process.

## Install

Build with [Bun](https://bun.sh) 1.4 or newer. The standalone executable needs Git. Transfers use OpenSSH, Bash and GNU tar or bsdtar. Choose a different install name if you already use a command called `jump`.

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

## Keep a session

In a second terminal at the Git root, run [`claude agents --json --cwd "$PWD"`](https://code.claude.com/docs/en/agent-view#list-sessions-as-json). Set `id` to the full `sessionId` for your checkout or the absolute path to its original [transcript](https://code.claude.com/docs/en/sessions#where-transcripts-are-stored).

```sh
jump keep parser --on server \
  --claude "$id"
jump status parser --on server
```

With `--on server`, checkpoints live on the server only. While disconnected, you can keep working, but Jump won't save a checkpoint locally. Omit `--on server` for a local save.

The store defaults to `~/.local/share/jump` on the receiving machine. Set `JUMP_STORE` there to choose another absolute path.

**Use a private store on a trusted host.** Checkpoints are plaintext. They can include credentials from Git history, unignored files, conversation text and tool output. Tracked files are saved as they appear on disk, even with `assume-unchanged` or a clean filter that normally encrypts them. Only restore checkpoints you trust.

Add `--every 30s` for repeated saves in the foreground. An unchanged pass sends no snapshot. If the workspace changes during capture, the transcript is incomplete or the connection fails, `keep` retries after the interval. A change of ownership or a failed integrity check stops the saver.

Check `status` for the time of the last changed checkpoint. If a reply was lost, compare the digest in the error with the one shown by `status`.

For a planned move, stop Claude and any background jobs, stop the periodic saver, then run one final `keep` and check `status`.

## Recover

```sh
# Find a session on the server
jump list --on server

# On the server, review a copy
jump recover parser --into ~/review

# Or take over on a new laptop
jump recover parser --from server \
  --into ~/parser --take-over
```

The destination must be new. `recover` restores the Git checkout under `workspace/` and the conversation and saved tool results under `session/`. It never launches Claude or replays tools.

`--take-over` transfers the right to publish to this name in this store. A returning Mac's next save will be rejected, even before the new checkout changes anything. A local ID in the Git directory ties that right to the checkout and transcript path. To preserve divergent work, save it under another name. Leave off `--take-over` to inspect a copy without changing the writer.

If you take over on the storage server itself, new saves there are local. For protection against losing that machine, save to a different host. Each store tracks its own writer.

**A disconnected process may still be working.** Isolate the old machine and check external actions before resuming. A background job can outlive Claude. Even a clean transcript says nothing about actions after the checkpoint.

Use the printed absolute-path resume command every time. It [rebuilds the system prompt](https://code.claude.com/docs/en/cli-reference#system-prompt-flags-in-resumed-conversations) on the destination. Supply any custom prompt again. Past messages may still mention old paths. Bring your own Git remotes, credentials and dependencies. Tested with foreground Claude Code 2.1.354 on macOS and Linux.

## History

```sh
jump history parser
jump recover parser \
  --checkpoint 3 --into ~/earlier
jump prune parser --keep 20
```

Run `prune` on the storage host. This example keeps the newest 20 and removes older payloads. Nothing is pruned automatically. Older checkpoints are for inspection or starting a separately named history. A takeover consumes a revision, so checkpoint numbers can skip.

`keep` packs the original Git history once and saves changed Git objects against that base. The session and workspace can change independently. Unchanged components share files through hard links. A changed session is saved in full. Each checkpoint can be restored after earlier ones are pruned. Damage to a shared file can affect multiple checkpoints.

Each save names the revision it started from. The receiver verifies the complete checkpoint in a private directory and publishes it by atomic rename. A takeover first checks that the destination could save the restored files unchanged, then advances the revision with a new writer. A delayed upload from the old writer loses that race. Pruning keeps the small revision records so a number is never reused.

## What gets saved

- Start with a non-shallow Git checkout with a commit. Finish merges, rebases and other Git operations first. Submodules, nested repositories and sparse checkouts are unsupported.
- A checkpoint includes the current branch or detached HEAD and its ancestry, the index, tracked changes, and nonignored untracked files. Other branches, tags, stashes, hooks, ignored untracked files and empty directories stay behind.
- `keep` scans the working tree twice per save attempt, including idle passes. Allow a longer interval for large repos. These checks can catch edits during a save. They can't freeze an active app or prove the last conversation turn reached disk. Your loss window extends back to the latest successful checkpoint.
- Use a local filesystem with hard links and atomic directory rename on the receiving host. A hard kill can leave private staging files. Checksums detect damaged data. They don't authenticate the source.

## Build on jump

Call `keep` and `recover` from a script to decide when and where to move. For example, a shutdown hook can request a final checkpoint. Recovery after a crash depends on the saves that reached the other machine before the crash.

Each integration defines what to save and how to resume. The [checkpoint store](src/store.ts) and [SSH transport](src/ssh.ts) are shared. To add an app, start with the [integration guide](docs/integrations.md) and the [Claude Code implementation](src/claude.ts).

## Development

```sh
bun install --frozen-lockfile
bun run check
```

The [two-machine test](test/manual/mac-linux.sh) uses a disposable signed repository, a synthetic conversation, real SSH and native Claude Code with a loopback mock model. It exercises periodic saves, lost replies, truncated uploads, a returning stale writer, a round trip and recovery after pruning. Run `bash test/manual/mac-linux.sh user@linux-host` on macOS. The Mac builds both binaries with Bun. Both hosts need Git, SSH, tar and Python 3. Linux also needs bubblewrap and Claude Code.

[MIT](LICENSE)
