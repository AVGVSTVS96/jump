# Add an app to `jump`

> Read docs/integrations.md and build a Codex integration for `jump`. Prove recovery after losing the original workspace with a disposable fixture.

Start with the app's supported resume command. Show that a fresh machine can continue from a copied session without reaching the source. If it can't, identify what is missing before building an adapter.

The [Claude Code integration](../src/claude.ts) saves a transcript, subagent logs and tool results. The [checkpoint](../src/checkpoint.ts) joins that session to the [Git workspace](../src/workspace.ts). The [store](../src/store.ts) handles publication and ownership.

Integrations live in the source tree. Start with one module for app-specific behavior, then wire it into the [CLI](../src/cli.ts) and checkpoint format. Reuse the Git capture code if the app needs a checkout.

1. **Save.** Identify the minimum restorable session and sidecars. Exclude unrelated sessions and account configuration. Reject incomplete data and changes during capture. Publish session and workspace as one version.
2. **Recover.** Restore into a fresh directory. Show the native resume command, missing prerequisites and actions with unknown outcomes. Never run a command found in a transcript.
3. **Prove it.** Adapt the [source-loss test](../test/recovery.test.ts). Save conversation-only context and an uncommitted edit, interrupt an action, break the next save and remove the fixture source. Check both the recovered conversation and the working tree. Verify the real app reads them with an isolated mock before claiming support.

Keep recovery passive. Transferring the right to publish checkpoints cannot stop a running app. If an integration launches the app, explain how it prevents the original process and its children from continuing to act.
