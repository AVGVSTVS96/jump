# Add an app to Jump

Ship an executable with two operations, `capture` and `restore`. Use any language. Only the machines running those operations need the helper. Jump handles storage, transfer, verification and ownership.

For a working example, [nvim-jump](https://github.com/AVGVSTVS96/nvim-jump) asks a live editor for an unsaved draft and its cursor. To try the interface with a single file, save this script as `note-jump`.

```sh
#!/bin/sh
set -eu
case "$1" in
  capture)
    cp "$2/note.md" "$3/note.md"
    printf '%s\n' '{"format":"note-v1"}'
    ;;
  restore)
    [ "$JUMP_FORMAT" = note-v1 ]
    cp "$2/note.md" "$3/note.md"
    ;;
  *) exit 2 ;;
esac
```

Try a complete move in a fresh directory. This example assumes the note is idle.

```sh
chmod +x note-jump
export JUMP_STORE="$PWD/store"
mkdir original
echo "Pick up here" > original/note.md
jump keep note --source original --via "$PWD/note-jump"
mv original offline
jump recover note --into next --via "$PWD/note-jump" --take-over
cat next/app/note.md
echo "Another line" >> next/app/note.md
jump keep note --source next/app --via "$PWD/note-jump"
```

## The two calls

Jump passes absolute paths as arguments. The output directory starts empty. Write diagnostics to stderr and exit nonzero on failure. The helper runs with the user's permissions and environment. Install it outside the app data and store.

### `capture SOURCE OUTPUT`

Read a consistent view of the app into `OUTPUT`. Use a transaction, an app-native snapshot or a quiet point between writes. Jump repeats this call on every `--every` tick. Bound waits for locks and unresponsive apps. If only the app knows when it's safe to save, call one-shot `keep` at that point.

Write ordinary files and directories. Jump compares names, directory structure and every file's bytes. Encode significant permissions or other metadata in the files themselves. Symlinks and special files are unsupported.

**Export the same bytes on both machines.** A timestamp, a library version in a database header or a different compressor can invalidate a round trip. Prefer a stable representation, omit caches and keep machine-specific settings separate. Test with different versions of the app. Empty exports are rejected.

Print one JSON object to stdout, up to 16 KiB. Only `format` is required.

```json
{"format":"note-v1"}
```

| Field | Meaning |
| --- | --- |
| `format` | A versioned data format such as `note-v1`. Use at most 64 lowercase letters, digits, dots, underscores and hyphens. Start with a letter and end in `-v` followed by a positive integer. |
| `subject` | Optional lowercase SHA-256 hex digest of a stable identifier, such as a thread UUID. Supply it if the source directory could switch to a different conversation or account. It stays the same across moves. |
| `uncertain` | Optional list of action names whose outcomes are unknown. Omit it if the app cannot tell. An empty list means it checked and found none. Use up to 64 labels of 1–48 ASCII letters, digits, spaces, dots, underscores or hyphens. Keep arguments and secrets out of labels. |

Jump computes the digest itself. Changes to warnings also trigger a save. A failed export leaves the previous checkpoint intact. Changing the format or subject, including adding or removing a subject, requires a new checkpoint name.

### `restore PAYLOAD OUTPUT`

Check the stored format in `JUMP_FORMAT`. Validate a private copy of the payload and rebuild the app in `OUTPUT`. Jump ignores stdout on restore. On success that directory becomes `app/` under the recovery destination. Leave it ready for capture. Keep credentials separate and let the user decide when to resume or retry interrupted work.

With `--take-over`, Jump immediately captures the restored app. The format, subject, warnings and exported files must match the original. The store transfers ownership only if that same revision is still current. A failed check leaves the old writer in place. Without the helper, `jump recover` provides a verified copy in `payload/` for inspection.

Support previous formats on restore where practical. If the new helper only writes `note-v2`, recover a `note-v1` checkpoint without taking over, then use a new name for v2.

## Prove recovery

Remove the source from the test. Open the result in the real app, make an edit, save again and recover on a fresh host. Verify something only the app can tell you. A helper that consistently omits a portrait can reproduce its own export perfectly. Open the portrait.

Test a failed capture, an incompatible reader, a returning old writer and a restore after pruning. See the [CLI tests](../test/external.test.ts) and the [bundled integrations](../integrations) for examples.

## Ask a coding agent

> Read https://github.com/AVGVSTVS96/jump/blob/main/docs/integrations.md and build a Jump helper for this app. Prove the app can keep working after the original machine disappears. Tell me what stays behind.
