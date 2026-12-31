"""Optional supervised real-host acceptance. Never started in the automated suite."""

import json
import os
import subprocess
import sys
import tempfile
from pathlib import Path
from uuid import uuid4
from lab_runner import WAIT, origin, request

url = origin(sys.argv[1])
assert os.environ.get("EVALKIT_TEST_STORAGE") and url == "http://127.0.0.1:43176"
project = request(url, "/api/projects", {"name": "Manual " + uuid4().hex[:8]})[
    "project"
]
route = "/api/lab?space=" + project["space"]
pair = request(url, route, dict(type="pair", label="temporary"))
request(
    url,
    route,
    dict(
        type="launch",
        key=uuid4().hex,
        environment="builtin",
        mode="manual",
        scenarios=[WAIT],
        initial="empty",
        advanced=True,
        k=1,
        variable="agent",
        arms=[dict(host="codex", version="Codex desktop session", skill="")],
    ),
)
with tempfile.TemporaryDirectory() as folder:
    cfg = Path(folder) / "host.json"
    cfg.write_text(json.dumps({"hosts": ["codex"], "timeout": 300}))
    env = {k: os.environ[k] for k in ("PATH", "LANG", "TMPDIR") if k in os.environ}
    env.update(
        EVALKIT_SPACE=project["space"], EVALKIT_URL=url, EVALKIT_TOKEN=pair["token"]
    )
    subprocess.run(
        [
            sys.executable,
            "-m",
            "runner",
            "--once",
            "--state",
            folder,
            "--config",
            str(cfg),
        ],
        env=env,
        check=True,
    )
    row = request(url, route)["items"][0]
    print("Summary", row["summary"])
    record = request(url, route + "&id=" + row["id"])
    print("Kinds", [e["kind"] for e in record["events"]])
    assert row["summary"]["calls"] == row["summary"]["saves"] == 1
    assert not row["summary"]["reasons"]
    assert row["summary"]["verdict"] == "pending" or row["summary"]["complete"]
