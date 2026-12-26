"""Run python3 test/manual/codex_resume.py with Codex CLI, Git, ssh-keygen and Bun.

Use two disposable Codex homes and a loopback Responses server. No user
configuration, session logs or API keys are passed to either Codex process.
"""
import json
import os
import shutil
import subprocess
import tempfile
import threading
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path

JUMP = Path(__file__).resolve().parents[2] / "src/cli.ts"


class Mock(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def do_POST(self):
        assert self.path == "/v1/responses"
        body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        title = "Generate a concise, single-line task title" in json.dumps(body)
        if not title:
            self.server.turns.append(body["input"])
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream")
        self.end_headers()

        def send(event, **fields):
            data = json.dumps(dict(type=event, **fields))
            self.wfile.write(f"event: {event}\ndata: {data}\n\n".encode())

        n = 0 if title else len(self.server.turns)
        key = str(n)
        send("response.created", response=dict(id="resp_" + key))
        if n == 2:
            item = dict(type="function_call", id="fc_" + key, call_id="call_read",
                        name="exec_command", arguments=json.dumps(dict(cmd="pwd && cat draft", login=False)))
        else:
            item = dict(type="message", role="assistant", id="msg_" + key,
                        content=[dict(type="output_text", text="reply_" + key, annotations=[])])
        send("response.output_item.done", output_index=0, item=item)
        send("response.completed", response=dict(id="resp_" + key, status="completed", output=[item]))


def check(root, server):
    source, dest = root / "source", root / "copy"
    (source / "workspace").mkdir(parents=True)
    env = dict(PATH=os.environ["PATH"], HOME=str(root), JUMP_STORE=str(root / "store"))

    def run(base, *args):
        result = subprocess.run(args, cwd=base / "workspace", stdin=subprocess.DEVNULL,
                                env=dict(env, CODEX_HOME=str(base / "session")), timeout=45,
                                capture_output=True, text=True)
        assert result.returncode == 0, result.stderr + result.stdout
        return result.stdout

    def codex(base, *args):
        home = base / "session"
        home.mkdir(exist_ok=True)
        with (home / "config.toml").open("x") as cfg:
            cfg.write(f'''model = "gpt-5.4"
model_provider = "fixture"
check_for_update_on_startup = false
cli_auth_credentials_store = "file"
[analytics]
enabled = false
[model_providers.fixture]
name = "Fixture"
base_url = "http://127.0.0.1:{server.server_port}/v1"
wire_api = "responses"
requires_openai_auth = false
''')
        output = run(base, "codex", "exec", "--json", "-s", "read-only", "-C", base / "workspace", *args)
        events = list(map(json.loads, output.splitlines()))
        assert events[-1]["type"] == "turn.completed", events
        return events[0]["thread_id"]

    run(source, "git", "init", "-q", "--template=")
    run(source, "ssh-keygen", "-q", "-t", "ed25519", "-N", "", "-f", root / "sign")
    run(source, "git", "-c", "user.name=Fixture", "-c", "user.email=test@example.org",
        "-c", "gpg.format=ssh", "-c", f"user.signingkey={root}/sign", "commit", "-qS",
        "--allow-empty", "-m", "test: seed workspace")
    (source / "workspace/draft").write_text("dirty_edit_879")
    sid = codex(source, "Remember indigo_533")
    run(source, JUMP, "keep", "demo", "--codex", sid)
    shutil.rmtree(source)
    subprocess.run([JUMP, "recover", "demo", "--into", dest, "--take-over"], env=env, check=True)
    assert not (dest / "session/config.toml").exists()
    assert codex(dest, "resume", sid, "Read the draft") == sid
    history = json.dumps(server.turns[1])
    for text in ("indigo_533", "reply_1", "Read the draft", f"<cwd>{dest}/workspace</cwd>"):
        assert text in history, text
    assert any(x.get("call_id") == "call_read" and f"{dest}/workspace\ndirty_edit_879" in x.get("output", "")
               for x in server.turns[-1])
    [log] = (dest / "session").rglob("rollout-*.jsonl")
    assert "reply_3" in log.read_text()
    assert "checkpoint 3" in run(dest, JUMP, "keep", "demo", "--codex", log)
    print("Codex resumed the same thread, read the recovered draft and saved the next turn.")


if __name__ == "__main__":
    with tempfile.TemporaryDirectory(prefix="jump-codex-") as tmp, HTTPServer(("127.0.0.1", 0), Mock) as server:
        server.turns = []
        threading.Thread(target=server.serve_forever, daemon=True).start()
        try:
            check(Path(tmp).resolve(), server)
        finally:
            server.shutdown()
