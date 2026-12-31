"""Use a loopback-only scripted model with the WorkBuddy bundled engine and a version-only command."""

import json, tempfile, subprocess, os, sys, time, threading, shutil
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from runner.workbuddy import Collector, workbuddy_app, resolve_cli
from runner.common import LocalService, uid
from runner.journal import Journal


class Handler(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def do_POST(self):
        data = json.loads(self.rfile.read(int(self.headers["content-length"])))
        ready = any(m.get("role") == "tool" for m in data.get("messages", []))
        tool = (
            not ready
            and not getattr(self.server, "issued", False)
            and any(t.get("function", {}).get("name") == "Bash" for t in data.get("tools", []))
        )
        if tool:
            self.server.issued = True
        delta = {"role": "assistant", "content": "Probe finished."}
        if tool:
            delta = {
                "role": "assistant",
                "content": "",
                "tool_calls": [
                    {
                        "index": 0,
                        "type": "function",
                        "id": "call_probe_abc",
                        "function": {
                            "name": "Bash",
                            "arguments": json.dumps(
                                {
                                    "command": "ae-cli --version",
                                    "description": "Read the local test version",
                                }
                            ),
                        },
                    }
                ],
            }
        head = dict(id="chatcmpl-probe", model="probe", created=int(time.time()))
        stop = "tool_calls" if tool else "stop"
        stream = data.get("stream")
        if stream:

            def packet(content, finish):
                return (
                    "data: "
                    + json.dumps(
                        dict(
                            **head,
                            object="chat.completion.chunk",
                            choices=[dict(index=0, delta=content, finish_reason=finish)],
                        )
                    )
                    + "\n\n"
                )

            body = (packet(delta, None) + packet({}, stop) + "data: [DONE]\n\n").encode()
        else:
            body = json.dumps(
                dict(
                    **head,
                    object="chat.completion",
                    choices=[dict(index=0, message=delta, finish_reason=stop)],
                )
            ).encode()
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream" if stream else "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)


main = Path(
    "/Applications/WorkBuddy.app/Contents/Resources/app.asar.unpacked/cli/dist/codebuddy-lite-wb.mjs"
)
with tempfile.TemporaryDirectory(prefix="ek-wb-engine-") as tmp, ThreadingHTTPServer(
    ("127.0.0.1", 0), Handler
) as server:
    threading.Thread(target=server.serve_forever, daemon=True).start()
    port = server.server_port
    root = Path(tmp).resolve()
    cwd = root / "测试 workspace"
    cwd.mkdir()
    cli = os.environ.get("EVALKIT_AE_CLI")
    if not cli:
        cli = root / "ae-cli"
        cli.write_text('#!/bin/sh\n[ "$1" = --version ] || exit 42\necho 6.1.55\n')
        cli.chmod(0o700)
    cli = resolve_cli(cli)
    model = dict(
        id="probe",
        name="probe",
        vendor="OpenAI",
        url=f"http://127.0.0.1:{port}/v1/chat/completions",
        apiKey="local-only",
        maxInputTokens=128000,
        maxOutputTokens=2048,
        supportsToolCall=True,
    )
    for sub in [".workbuddy", ".codebuddy"]:
        d = root / sub
        d.mkdir()
        (d / "models.json").write_text(json.dumps(dict(models=[model])))
    env = dict(
        HOME=str(root),
        TMPDIR=str(root),
        PATH=str(Path(shutil.which("node")).parent) + ":/usr/bin:/bin",
        CI="true",
        CODEBUDDY_DISABLE_TELEMETRY="1",
        CODEBUDDY_CONFIG_DIR=str(root / ".workbuddy"),
    )
    policy = '(version 1)(allow default)(deny network-outbound)(allow network-outbound (remote ip "localhost:*"))'
    args = [
        "/usr/bin/sandbox-exec",
        "-p",
        policy,
        shutil.which("node"),
        str(main),
        "--model",
        "probe",
        "--tools",
        "Bash",
        "--allowedTools",
        "Bash(ae-cli --version)",
        "--session-id",
        "session_probe_local",
        "-p",
        "Run ae-cli --version once in the temporary project.",
    ]
    records = []

    def answer(body):
        if body["type"] == "scope":
            return dict(observe=True, hosts=["workbuddy"], tools=["ae-cli"], sessions=True)
        if body["type"] == "observe":
            records.append(body)
        return {"ok": True}

    token = uid()
    _, version = workbuddy_app(Path("/Applications/WorkBuddy.app"))
    with LocalService({("POST", "/api/lab?space=local"): (token, answer)}) as service:
        j = Journal(root / "journal", service.url, "local", token, passive=True)
        c = Collector(j, version, sessions=True, projects=root / ".workbuddy" / "projects")
        with c.proxy(cwd, cli, 65536) as (proxy, path):
            env.update(
                EVALKIT_WB_SESSION=proxy["EVALKIT_WB_SESSION"],
                PATH=str(path.parent) + ":" + env["PATH"],
            )
            result = subprocess.run(
                args, env=env, cwd=cwd, timeout=30, capture_output=True, text=True
            )
            assert result.returncode == 0 and "Probe finished." in result.stdout, (
                result.returncode,
                result.stderr[-180:],
            )
    server.shutdown()
    events = [e for r in records if r.get("session") for e in r["events"]]
    print("Session events", [(e["kind"], e.get("link"), e.get("complete")) for e in events])
    assert c.received.is_set()
    assert len({r["observationId"] for r in records if r.get("session")}) == 1
    cli_events = [e for e in events if e["kind"] == "call"]
    assert (
        len(cli_events) == 1
        and cli_events[0]["exitCode"] == 0
        and cli_events[0]["link"] in ("session+call", "session+request+message+argv")
    )
    assert any(e.get("complete") for e in events)
    assert "call_probe_abc" not in json.dumps(records) and token not in json.dumps(records)
    print(
        "Bundled WorkBuddy engine",
        version,
        "captured",
        "real AE" if os.getenv("EVALKIT_AE_CLI") else "fixture",
        cli_events[0]["output"].get("stdout", "TTY"),
    )
