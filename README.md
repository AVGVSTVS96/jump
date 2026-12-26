# Jump

**Durable apps that can jump between machines.**

Jump saves a Claude Code conversation and its Git workspace together. If your laptop dies halfway through an edit, you can pick up on another machine with the conversation, staged changes, working files and untracked notes from the last successful save.

```sh
# On the Mac, from the root of the repo
jump keep parser --claude "$session" --on server --every 30s

# On the Linux server, even if the Mac is gone
jump recover parser --into ~/parser --take-over
```

Jump prints the command to resume Claude. It also flags actions whose outcome is unclear. You decide when it's safe to continue.

**Early release.** Claude Code in a Git working tree is the first supported app. Jump restores application state. It can't move a live process, finish an interrupted shell command or stop a disconnected machine.

## Install

Build with [Bun](https://bun.sh) 1.4 or newer. The standalone executable needs Git. Transfers use OpenSSH, Bash and GNU tar or bsdtar. Choose a different install name if you already use a command called `jump`.

```sh
git clone https://github.com/AVGVSTVS96/jump.git
cd jump
bun run build
mkdir -p ~/.local/bin
install -m 755 dist/jump ~/.local/bin/jump
```

Put `~/.local/bin` on your PATH. Use the same version on both machines. You can build for a Linux server on the Mac too. For an x86-64 server with glibc, run these from the Jump checkout.

```sh
bun run build --target=bun-linux-x64 --outfile dist/jump-linux
ssh server 'mkdir -p ~/.local/bin'
scp dist/jump-linux server:.local/bin/jump
jump list --on server
```

For ARM64 Linux use `bun-linux-arm64`. Jump checks `~/.local/bin` before the remote shell's PATH. To choose a different executable, set `JUMP_REMOTE_BIN` locally to its absolute path on the receiver.

## Keep a session

Run [`claude agents --json --cwd "$PWD"`](https://code.claude.com/docs/en/agent-view#list-sessions-as-json) and find the full `sessionId` for the checkout. Set `session` to that UUID or the absolute path to its original [transcript](https://code.claude.com/docs/en/sessions#where-transcripts-are-stored). Run Jump in a separate terminal at the Git root.

```sh
jump keep parser --claude "$session" --on server
jump status parser --on server
```

Omit `--on server` for a local save. For protection against losing the machine, save to another host with noninteractive SSH access. The store defaults to `~/.local/share/jump` on the receiving machine. Set `JUMP_STORE` there to choose another absolute path.

**Use a private store on a trusted host.** Checkpoints are plaintext. They can include credentials from Git history, unignored files, conversation text and tool output. Tracked files are saved as they appear on disk, even with `assume-unchanged` or a clean filter that normally encrypts them. Only restore checkpoints you trust.

Add `--every 30s` for repeated saves in the foreground. An unchanged pass sends no snapshot. An unstable workspace, partial transcript or failed connection leaves the previous checkpoint available. Jump retries after the interval. A change of ownership or a failed integrity check stops the saver. Check `status` for the time of the last changed checkpoint. If a reply was lost, compare the digest in the error with the one shown by `status`.

For a planned move, stop Claude and any background jobs, stop the periodic saver, then run one final `keep` and check `status`.

## Recover

```sh
# Find a session by name on the server
jump list --on server

# Inspect the latest save on the storage host
jump recover parser --into ~/review

# Or take over from a replacement laptop
jump recover parser --from server --into ~/parser --take-over
```

The destination must be new. Jump restores the Git checkout under `workspace/` and the conversation and saved tool results under `session/`. It never launches Claude or replays tools.

`--take-over` transfers the right to publish to this name in this store. A returning Mac's next save will be rejected, even before the new checkout changes anything. Jump binds the writer to the checkout and transcript path using a local ID in the Git directory. To preserve divergent work, save it under another name. Leave off `--take-over` to inspect a copy without changing the writer.

**A disconnected process may still be working.** Isolate the old machine and check external actions before resuming. A background job can outlive Claude. Even a clean transcript says nothing about actions after the checkpoint.

Use the printed absolute-path resume command every time. It [rebuilds the system prompt](https://code.claude.com/docs/en/cli-reference#system-prompt-flags-in-resumed-conversations) on the destination. Supply any custom prompt again. Past messages may still mention old paths. Bring your own Git remotes, credentials and dependencies. Tested with foreground Claude Code 2.1.354 on macOS and Linux.

## History

```sh
jump history parser
jump recover parser --checkpoint 3 --into ~/earlier
jump prune parser --keep 20
```

Run `prune` on the storage host. This example keeps the newest 20 and removes older payloads. Nothing is pruned automatically. Older checkpoints are for inspection or starting a separately named history. A takeover consumes a revision, so checkpoint numbers can skip.

Jump packs the original Git history once and saves changed Git objects against that base. The session and workspace can change independently. Unchanged components share files through hard links. A changed session is saved in full. Each checkpoint can be restored after earlier ones are pruned. Damage to a shared file can affect multiple checkpoints.

Each save names the revision it started from. The receiver verifies the complete checkpoint in a private directory and publishes it by atomic rename. A takeover first checks that the destination could save the restored files unchanged, then advances the revision with a new writer. A delayed upload from the old writer loses that race. Pruning keeps the small revision records so a number is never reused.

## What gets saved

- Start with a non-shallow Git checkout with a commit. Finish merges, rebases and other Git operations first. Submodules, nested repositories and sparse checkouts are unsupported.
- Jump preserves the current branch or detached HEAD and its ancestry, the index, tracked changes, and nonignored untracked files. Other branches, tags, stashes, hooks, ignored untracked files and empty directories stay behind.
- Jump scans the working tree twice per save attempt, including idle passes. Allow a longer interval for large repos. These checks can catch edits during a save. They can't freeze an active app or prove the last conversation turn reached disk. Your loss window extends back to the latest successful checkpoint.
- Use a local filesystem with hard links and atomic directory rename on the receiving host. A hard kill can leave private staging files. Checksums detect damaged data. They don't authenticate the source.

## Another app

An integration needs a way to save consistent state and a way to resume it on a fresh machine. The same store and ownership rules apply. The [integration guide](docs/integrations.md) walks through the Claude implementation and includes a starting prompt for a Codex adapter.

## Development

```sh
bun install --frozen-lockfile
bun run check
```

The [two-machine test](test/manual/mac-linux.sh) uses a disposable signed repository, a synthetic conversation, real SSH and native Claude Code with a loopback mock model. It exercises periodic saves, lost replies, truncated uploads, a returning stale writer, a round trip and recovery after pruning. Run `bash test/manual/mac-linux.sh user@linux-host` on macOS. The Mac builds both binaries with Bun. Both hosts need Git, SSH, tar and Python 3. Linux also needs bubblewrap and Claude Code.

[MIT](LICENSE)
