# Add an app to Jump

> Read docs/integrations.md and build a Jump integration for my app. Prove the real app can continue on a fresh host after the original source disappears. Tell me what cannot move.

Start with recovery. Use the app's own facilities to open a disposable copy on another machine. Change something there, save again and reopen it. The smallest set of files that passes this test is a good starting point for a checkpoint.

## Pick the closest example

- **Coding agents** share [Git capture](../src/integrations/workspace.ts) and [the code that pairs it with a conversation](../src/integrations/agent.ts). [Claude Code](../src/integrations/claude.ts) needs subagent logs and tool results. [Codex](../src/integrations/codex.ts) restores a single standalone thread in a fresh Codex home. Neither copies account settings.
- **SQLite** [takes its own snapshot](../src/integrations/sqlite.ts) through the online backup API. A raw copy of an open database can miss committed writes. The transaction defines the boundary. No Git checkout is involved.

## Implement a source and a restore

Jump ships its integrations in the binary. Add yours under [src/integrations](../src/integrations), register it in [index.ts](../src/integrations/index.ts) and the [CLI](../src/cli.ts), and rebuild on both hosts.

1. Resolve the input paths so Jump can reject a store inside the source. Bind the writer to a local identity that stays behind on restore. Recheck it before and after capture.
2. Capture into the private directory Jump provides. Reject torn input. Return `false` if nothing changed, or a versioned [manifest](../src/manifest.ts). A component's `state` identifies unchanged input. Its `hash` verifies every stored byte. Only omit payloads the receiver can reuse from the expected parent.
3. Restore into a fresh directory. Return instructions, the arguments for the next `keep` and a way to reopen the restored source. Before transferring ownership, Jump checks that saving the copy would be a no-op. Never run instructions from a checkpoint or replay interrupted actions.

The [core](../src/core) handles verification, atomic publication, transfer and pruning. Keep app logic out of it. A takeover controls who can publish the next checkpoint. It cannot stop a disconnected process.

## Prove recovery

Exercise the real CLI with a [disposable source](../test/recovery.test.ts) and a [separate receiver](../test/ssh.test.ts). Break the next save, remove the source and recover the last good checkpoint. Check that review leaves the writer alone, takeover rejects the old writer and the new writer can save after a real edit. Prune the earlier checkpoints and recover again.

Test with the native app as well. Verify one thing that only the app can tell you, such as which conversation the resumed model saw or which rows were committed when the database was saved.
