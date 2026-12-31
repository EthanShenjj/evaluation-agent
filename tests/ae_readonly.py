"""Optional local AE CLI smoke test. No login, business calls, remote hosts, or writes."""

import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
from uuid import uuid4
from lab_runner import origin, request

url = origin(sys.argv[1])
assert os.environ.get("EVALKIT_TEST_STORAGE") and url == "http://127.0.0.1:43176"
root = Path(os.environ["EVAL_DATA_DIR"])
program = os.getenv("EVALKIT_AE_CLI") or shutil.which("ae-cli")
assert program and Path(program).is_absolute()
space = request(url, "/api/projects", dict(name="AE CLI " + uuid4().hex[:10]))[
    "project"
]["space"]
route = "/api/lab?space=" + space
token = request(url, route, dict(type="pair", label="Read-only adapter"))["token"]
request(
    url, route, dict(type="configure", observe=True, hosts=["direct"], tools=["ae-cli"])
)
with tempfile.TemporaryDirectory(dir=root) as sandbox:
    cfg = Path(sandbox) / "capture.json"
    flags = [
        ["--version"],
        ["--no-update-check", "engage-flow", "flow", "save", "--help"],
    ]
    cfg.write_text(
        json.dumps(
            {
                "observe": dict(
                    enabled=True,
                    workspace=str(Path.cwd()),
                    space=space,
                    host="direct",
                    version="cli-preflight",
                    environment="enterprise",
                    tools=["ae-cli"],
                ),
                "capture": {
                    "ae-cli": dict(
                        program=program, tool="ae-cli", allowArgs=flags, maxBytes=0
                    )
                },
            }
        )
    )
    env = dict(
        PATH=os.environ["PATH"],
        HOME=sandbox,
        EVALKIT_SPACE=space,
        EVALKIT_URL=url,
        EVALKIT_TOKEN=token,
    )
    for options in flags:
        r = subprocess.run(
            [
                sys.executable,
                "-m",
                "runner.capture",
                "--state",
                sandbox,
                "--config",
                str(cfg),
                "--",
                "ae-cli",
                *options,
            ],
            env=env,
            timeout=20,
            capture_output=True,
            text=True,
            check=True,
        )
        assert r.stdout.strip() and token not in r.stdout
        print("CLI", r.stdout.splitlines()[0])
    items = request(url, route)["items"]
    assert len(items) == 2
    for task in items:
        evidence = request(url, route + "&id=" + task["id"])["events"]
        receipt = next(e for e in evidence if e["kind"] == "call")
        assert receipt["exitCode"] == 0 and receipt["name"] == "ae-cli"
        assert task["summary"]["verdict"] == "pending"
        assert token not in json.dumps(evidence)
    print("Local AE CLI passed: version and command help. No business access.")

    # Check the actual AE executable through the same temporary PATH used by
    # the macOS launcher. No GUI startup or command that accesses business data.
    if sys.platform == "darwin" and Path("/Applications/WorkBuddy.app").is_dir():
        request(
            url,
            route,
            dict(type="configure", observe=True, hosts=["workbuddy"], tools=["ae-cli"]),
        )
        workspace = Path(sandbox) / "isolated-workspace"
        workspace.mkdir()
        command = [
            sys.executable,
            "-m",
            "runner.workbuddy",
            "--workspace",
            str(workspace),
            "--state",
            sandbox,
            "--ae-cli",
            program,
            "--check",
        ]
        result = subprocess.run(
            command, env=env, timeout=25, capture_output=True, text=True
        )
        assert result.returncode == 0, (result.stdout, result.stderr)
        all_rows = request(url, route)["items"]
        (probe,) = [r for r in all_rows if r["spec"].get("cohort") == "PATH 自检"]
        assert probe["summary"]["cli"]["verdict"] == "pass"
        assert probe["summary"]["verdict"] == "pending"
        assert probe["spec"]["host"] == "workbuddy"
        print("WorkBuddy PATH real CLI version probe passed", probe["spec"]["version"])
