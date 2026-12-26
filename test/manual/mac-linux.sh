#!/usr/bin/env bash
# From macOS: bash test/manual/mac-linux.sh user@linux-host
# Requires Bun on macOS and Git, Python 3 and tar on both hosts. Linux needs bubblewrap and native Claude Code.
set -euo pipefail
umask 077
host=${1:?Supply the SSH destination for a trusted Linux host}
[[ $(uname -s) == Darwin ]]
jump=$(cd "$(dirname "$0")/../.." && pwd -P)
tmp=$(mktemp -d /private/tmp/jump.XXXXXXXX)
remote=
watcher=
cleanup() {
  if [[ -n "$watcher" ]]; then
    kill "$watcher" 2>/dev/null || true
    wait "$watcher" 2>/dev/null || true
  fi
  rm -rf "$tmp"
  if [[ $remote =~ ^/tmp/jump\.[a-zA-Z0-9]{8}$ ]]; then
    ssh "$host" rm -rf -- "$remote"
  fi
}
trap cleanup EXIT
remote=$(ssh "$host" 'test "$(uname -s)" = Linux && mktemp -d /tmp/jump.XXXXXXXX')
[[ $remote =~ ^/tmp/jump\.[a-zA-Z0-9]{8}$ ]]

# Build both executables here. Linux needs no Bun installation.
case $(ssh "$host" uname -m) in
  x86_64) arch=x64 ;;
  aarch64|arm64) arch=arm64 ;;
  *) echo "Unsupported server architecture" >&2; exit 1 ;;
esac
(
  cd "$jump"
  bun run build --outfile "$tmp/mac"
  bun run build --target="bun-linux-$arch" --outfile "$tmp/linux"
)
# Stage only the CLI and mock. Jump itself must deliver the checkpoint.
cat > "$tmp/jump" <<'WRAPPER'
#!/usr/bin/env bash
set -euo pipefail
root=$(cd "$(dirname "$0")" && pwd -P)
export HOME="$root" TMPDIR="$root" JUMP_STORE="$root/store"
if [[ $1 == receive ]]; then
  tee >(wc -c >> "$root/uploads") | "$root/linux" "$@"
else
  exec "$root/linux" "$@"
fi
WRAPPER
cat > "$tmp/truncate" <<'WRAPPER'
#!/usr/bin/env bash
[[ $1 == receive ]] || exec "$(dirname "$0")/jump" "$@"
head -c 512 | "$(dirname "$0")/jump" "$@"
WRAPPER
cat > "$tmp/drop-ack" <<'WRAPPER'
#!/usr/bin/env bash
[[ $1 == receive ]] || exec "$(dirname "$0")/jump" "$@"
"$(dirname "$0")/jump" "$@" >/dev/null || exit 1
exit 255
WRAPPER
chmod 700 "$tmp/jump" "$tmp/truncate" "$tmp/drop-ack"
COPYFILE_DISABLE=1 tar --no-xattrs -cf - -C "$tmp" jump truncate drop-ack linux -C "$jump" test/manual/claude_resume.py |
  ssh "$host" tar -xf - -C "$remote"
export JUMP_REMOTE_BIN="$remote/jump" JUMP_STORE="$tmp/store"

mkdir -p "$tmp/source/repo"
sid=$(cd "$jump/test/manual" && python3 -B - "$tmp/source" <<'PY'
import os, sys
from pathlib import Path
from claude_resume import SID, fixture
source = Path(sys.argv[1])
# An unchanged, incompressible file makes a repeated full upload unmistakable.
(source / "repo" / "seed").write_bytes(os.urandom(1024 * 1024))
fixture(source / f"{SID}.jsonl", source / "repo", "tool")
print(SID)
PY
)
log="$tmp/source/$sid.jsonl"
keep() (
  cd "$tmp/source/repo" || exit 1
  TMPDIR="$tmp" "$tmp/mac" keep demo --claude "$log" --on "$host"
)
(
  cd "$tmp/source/repo"
  export HOME="$tmp/source" TMPDIR="$tmp"
  git init -q -b demo
  echo base > draft
  git add draft seed
  ssh-keygen -q -t ed25519 -N '' -f "$HOME/signing-key"
  git -c user.name=Fixture -c user.email=test@example.org -c gpg.format=ssh \
      -c user.signingkey="$HOME/signing-key" commit -qS -m 'test: seed workspace'
)
# Start with the normal foreground saver. Wait for actual receipts before
# editing or stopping it, so a slow connection cannot change the test.
(
  cd "$tmp/source/repo"
  export TMPDIR="$tmp"
  exec "$tmp/mac" keep demo --claude "$log" --on "$host" --every 2s
) > "$tmp/watch" 2>&1 &
watcher=$!
await_save() {
  local deadline=$((SECONDS + 60))
  until grep -Fq "demo · checkpoint $1 ·" "$tmp/watch"; do
    if ! kill -0 "$watcher" 2>/dev/null || ((SECONDS >= deadline)); then
      cat "$tmp/watch" >&2
      exit 1
    fi
    sleep 0.1
  done
}
await_save 1
echo staged > "$tmp/source/repo/draft"
HOME="$tmp/source" git -C "$tmp/source/repo" add draft
echo unstaged > "$tmp/source/repo/draft"
await_save 2
kill -TERM "$watcher"
wait "$watcher"
watcher=
cat "$tmp/watch"
(
  cd "$tmp/source/repo"
  echo untracked > notes
  # The receiver publishes, but its reply never reaches the sender.
  if JUMP_REMOTE_BIN="$remote/drop-ack" keep 2>&1 | tee "$tmp/unconfirmed"; then
    echo "Missing receipt unexpectedly succeeded" >&2
    exit 1
  fi
  awk '/Delivery unconfirmed/ {print $NF}' "$tmp/unconfirmed" > "$tmp/expected"
  grep -Eq '^[0-9a-f]{64}$' "$tmp/expected"
  # A retry after receipt loss should only read the tip, never upload again.
  keep | tee "$tmp/retry"
  grep -Fq '· unchanged' "$tmp/retry"
  echo "later work" > draft
  if JUMP_REMOTE_BIN="$remote/truncate" keep 2>&1 | tee "$tmp/interrupted"; then
    echo "Truncated transfer unexpectedly succeeded" >&2
    exit 1
  fi
  grep -Fq 'Delivery unconfirmed' "$tmp/interrupted"
  grep -Eq 'Incomplete checkpoint transfer|Checkpoint integrity check failed' "$tmp/interrupted"
  echo "Linux rejected the truncated fourth upload."
)
head_id=$(git -C "$tmp/source/repo" rev-parse HEAD)
digest=$(shasum -a 256 "$log" | cut -d' ' -f1)

# Keep the old checkout offline until we simulate it coming back after takeover.
mv "$tmp/source" "$tmp/offline"
rm -rf "$tmp/store"
"$tmp/mac" status demo --on "$host" | tee "$tmp/status"
grep -Fq 'checkpoint 3 ·' "$tmp/status"
grep -Fxq -f "$tmp/expected" "$tmp/status"
echo "Status confirmed the missing receipt by digest."

ssh "$host" bash -s -- "$remote" "$head_id" "$digest" "$sid" <<'LINUX'
set -euo pipefail
umask 077
cd "$1"
export HOME="$PWD" TMPDIR="$PWD"
mapfile -t sizes < uploads
(( ${#sizes[@]} == 4 && sizes[0] > 1048576 && sizes[1] > 0 && sizes[1] < 131072 &&
   sizes[2] > 0 && sizes[2] < 131072 && sizes[3] == 512 ))
echo "Linux received ${sizes[0]} bytes initially and ${sizes[1]} bytes for the changed draft."
./jump recover demo --take-over --into "$PWD/recovered" 2>&1 | tee report
grep -Fq 'Unknown outcome: Read' report
echo "$3  recovered/session/$4.jsonl" | sha256sum -c -
cd recovered/workspace
[[ $(git rev-parse HEAD) == "$2" && $(git branch --show-current) == demo ]]
[[ $(git show :draft) == staged && $(cat draft) == unstaged ]]
[[ $(cat notes) == untracked && $(git status --porcelain) == $'MM draft\n?? notes' ]]
echo "Verified HEAD, branch, index, working files, transcript and unfinished Read."
LINUX

# Exercise the old writer before Linux makes even one edit.
mv "$tmp/offline" "$tmp/source"
if keep 2>&1 | tee "$tmp/stale"; then
  echo "The old Mac checkout unexpectedly published after takeover" >&2
  exit 1
fi
grep -Fq 'Another checkout owns' "$tmp/stale"
rm -rf "$tmp/source" "$tmp/store"
echo "Rejected the stale Mac writer and removed the Mac fixture."

# Test the explicit next step in a separate network namespace with only loopback.
# No host home directory, inherited credentials, or real API available.
ssh "$host" bash -s -- "$remote" "$sid" <<'LINUX'
set -euo pipefail
umask 077
cd "$1"
export HOME="$PWD" TMPDIR="$PWD"
bwrap --unshare-all --die-with-parent --clearenv --setenv PATH /usr/bin \
  --ro-bind /usr /usr --symlink usr/bin /bin --symlink usr/lib /lib --symlink usr/lib /lib64 \
  --ro-bind "$(command -v claude)" /claude --dev /dev --proc /proc --tmpfs /tmp \
  --bind "$PWD/recovered" /demo --chdir /demo/workspace --setenv HOME /tmp \
  --ro-bind "$PWD/test/manual/claude_resume.py" /mock/claude_resume.py --setenv PYTHONPATH /mock \
  python3 -B - "$2" <<'PY'
import os, socket, subprocess, sys, threading
from pathlib import Path
from claude_resume import HTTPServer, Mock
assert socket.if_nameindex() == [(1, "lo")]
log = Path("/demo/session") / (sys.argv[1] + ".jsonl")
with HTTPServer(("127.0.0.1", 0), Mock) as server:
    server.messages = []
    threading.Thread(target=server.serve_forever, daemon=True).start()
    os.environ.update(ANTHROPIC_API_KEY="synthetic", ANTHROPIC_BASE_URL=f"http://127.0.0.1:{server.server_port}",
                      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC="1")
    subprocess.run(["/claude", "--version"], check=True, stdin=subprocess.DEVNULL)
    reply = subprocess.run(["/claude", "--resume", log, "--system-prompt-snapshot", "off", "-p", "FOLLOWUP"], check=True,
                           timeout=30, text=True, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE)
    assert "MOCK_REPLY" in reply.stdout and "MOCK_REPLY" in log.read_text()
    for token in ("FIRST_USER", "FIRST_REPLY", "UNFINISHED_USER", "Tool call interrupted",
                  "Primary working directory: /demo/workspace", "FOLLOWUP"):
        assert token in server.messages[0], token
    print("Linux Claude resumed the restored conversation and recorded a loopback mock reply.")
PY
cd "$1/recovered/workspace"
log="$1/recovered/session/$2.jsonl"
"$1/jump" keep demo --claude "$log"
"$1/jump" recover demo --into "$1/verified" 2>&1 | tee "$1/verified-report"
grep -Fq 'Unknown outcome: Read' "$1/verified-report"
cmp "$log" "$1/verified/session/$2.jsonl"
grep -Fq 'FOLLOWUP' "$1/verified/session/$2.jsonl"
grep -Fq 'MOCK_REPLY' "$1/verified/session/$2.jsonl"
echo "Linux published and recovered the resumed native conversation."
LINUX

# The old checkout is gone. Pull from the Linux store to a replacement Mac.
"$tmp/mac" list --on "$host" | grep -q '^demo  5  '
"$tmp/mac" history demo --on "$host" | tee "$tmp/history"
grep -Eq '^5  ' "$tmp/history"
"$tmp/mac" recover demo --from "$host" --into "$tmp/earlier" --checkpoint 1
[[ $(cat "$tmp/earlier/workspace/draft") == base ]]
"$tmp/mac" recover demo --from "$host" --into "$tmp/replacement" --take-over
grep -Fq 'MOCK_REPLY' "$tmp/replacement/session/$sid.jsonl"
(
  cd "$tmp/replacement/workspace"
  echo "back on Mac" >> notes
  "$tmp/mac" keep demo --claude "$sid" --on "$host"
)
ssh "$host" bash -s -- "$remote" "$sid" <<'LINUX'
set -euo pipefail
cd "$1/recovered/workspace"
if "$1/jump" keep demo --claude "$1/recovered/session/$2.jsonl" > "$1/stale" 2>&1; then
  echo "Linux unexpectedly published after the return trip" >&2
  exit 1
fi
grep -Fq 'Another checkout owns' "$1/stale"
"$1/jump" prune demo --keep 1
"$1/jump" recover demo --into "$1/after-prune"
grep -Fq 'back on Mac' "$1/after-prune/workspace/notes"
grep -Fq 'MOCK_REPLY' "$1/after-prune/session/$2.jsonl"
echo "Verified the return trip, rejection of the former Linux writer and recovery after pruning."
LINUX
