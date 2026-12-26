"""Run python3 test/manual/claude_resume.py on macOS with native Claude Code on PATH.

Tests 2.1.354 headless transcript behavior against a loopback-only mock. Uses
temporary state and fake credentials. Requires sandbox-exec and Python 3.9+.
"""
import json
import re
import shutil
import subprocess
import tempfile
import threading
import uuid
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path

SID = str(uuid.uuid4())
MODEL = "claude-sonnet-4-6"


class Mock(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def do_POST(self):
        request = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        self.server.messages.append(json.dumps(request["messages"]))
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream")
        self.end_headers()

        def send(event, **data):
            payload = json.dumps(dict(type=event, **data))
            self.wfile.write(f"event: {event}\ndata: {payload}\n\n".encode())

        send("message_start", message=dict(id="msg_test", type="message", model=MODEL,
             role="assistant", content=[], stop_reason=None, stop_sequence=None,
             usage=dict(input_tokens=20, output_tokens=1)))
        send("content_block_start", index=0, content_block=dict(type="text", text=""))
        send("content_block_delta", index=0, delta=dict(type="text_delta", text="MOCK_REPLY"))
        send("content_block_stop", index=0)
        send("message_delta", delta=dict(stop_reason="end_turn", stop_sequence=None),
             usage=dict(output_tokens=3))
        send("message_stop")


def fixture(path, source, tail):
    records = []
    def add(role, content, reason="end_turn"):
        uid = str(uuid.uuid4())
        message = dict(role=role, content=content)
        if role == "assistant":
            message.update(id="msg_" + uid, type="message", model=MODEL, stop_reason=reason,
                           stop_sequence=None, usage=dict(input_tokens=1, output_tokens=1))
        records.append(dict(parentUuid=records[-1]["uuid"] if records else None,
                            isSidechain=False, userType="external", cwd=str(source),
                            sessionId=SID, version="2.1.354", type=role, message=message,
                            uuid=uid, timestamp=f"2026-12-24T15:40:0{len(records)}.000Z"))

    add("user", "FIRST_USER")
    add("assistant", [dict(type="text", text="FIRST_REPLY")])
    if tail:
        add("user", "UNFINISHED_USER")
    if tail in ("tool", "result"):
        add("assistant", [dict(type="tool_use", id="toolu_fake", name="Read",
                               input=dict(file_path=str(source / "FAKE")))], "tool_use")
    if tail == "result":
        add("user", [dict(type="tool_result", tool_use_id="toolu_fake", content="UNFINISHED_RESULT")])
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text("".join(json.dumps(r) + "\n" for r in records))


def test(root, server):
    binary = Path(shutil.which("claude")).resolve()
    port = server.server_port
    profile = f"""(version 1)(allow default)(deny network*)
        (allow network-outbound (remote ip "localhost:{port}"))
        (deny file-read* file-write* (subpath {json.dumps(str(Path.home()))}))
        (allow file-read* (literal {json.dumps(str(binary))}))
        (deny mach-lookup (global-name "com.apple.securityd"))"""
    source, dest, home = root / "a", root / "b", root / "home"
    for folder in (source, dest, home):
        folder.mkdir()
    config = root / "config"

    def run(*args):
        server.messages = []
        return subprocess.run(["/usr/bin/sandbox-exec", "-p", profile, binary, *args],
            cwd=dest, stdin=subprocess.DEVNULL, capture_output=True, text=True, timeout=20,
            env=dict(PATH="/usr/bin:/bin", HOME=str(home), USER="fixture", TMPDIR=str(root),
                     CLAUDE_CONFIG_DIR=str(config), CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC="1",
                     ANTHROPIC_API_KEY="synthetic", ANTHROPIC_BASE_URL=f"http://127.0.0.1:{port}"))

    def transcript(folder):
        return config / "projects" / re.sub(r"[^A-Za-z0-9]", "-", str(folder)) / f"{SID}.jsonl"

    version = run("--version")
    version.check_returncode()
    print(version.stdout.strip())
    original = transcript(source)
    fixture(original, source, "")
    missing = run("--resume", SID, "-p", "FOLLOWUP")
    assert missing.returncode and "No conversation found" in missing.stderr and not server.messages
    print("UUID outside project rejected")

    for mode in ("absolute", "copied", "pending", "tool", "result"):
        path = original if mode == "absolute" else transcript(dest)
        fixture(path, source, mode if mode not in ("absolute", "copied") else "")
        reply = run("--resume", path if mode == "absolute" else SID, "-p", "FOLLOWUP")
        assert reply.returncode == 0 and "MOCK_REPLY" in reply.stdout, reply
        assert "MOCK_REPLY" in path.read_text()
        payload = server.messages[0]
        for token in ("FIRST_USER", "FIRST_REPLY", "FOLLOWUP", f"Primary working directory: {dest}"):
            assert token in payload, (mode, token)
        assert ("UNFINISHED_USER" in payload) == (mode in ("pending", "tool", "result")), mode
        assert ("No response requested." in payload) == (mode in ("pending", "tool", "result")), mode
        assert ("Tool call interrupted" in payload) == (mode == "tool")
        assert ("UNFINISHED_RESULT" in payload) == (mode == "result")
        assert (str(source / "FAKE") in payload) == (mode in ("tool", "result"))
        print(mode, "passed")
        path.unlink()


if __name__ == "__main__":
    with tempfile.TemporaryDirectory(dir="/private/tmp", prefix="jump_check-") as tmp, \
            HTTPServer(("127.0.0.1", 0), Mock) as server:
        threading.Thread(target=server.serve_forever, daemon=True).start()
        try:
            test(Path(tmp), server)
        finally:
            server.shutdown()
