"""Opt-in macOS launchd integration check, temporary plist and scoped mock endpoint only."""

import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
from threading import Event
from types import SimpleNamespace
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from runner.common import LocalService, now, uid
from runner.workbuddy_service import install, paths, launch_config


def main():
    if sys.platform != "darwin" or os.getenv("EVALKIT_LAUNCHD_TEST") != "1":
        print("Set EVALKIT_LAUNCHD_TEST=1 on macOS for the temporary launchd test.")
        return
    token = uid()
    ready = Event()
    received = Event()

    def accept(body):
        if body["type"] == "scope":
            return dict(
                observe=True,
                sessions=True,
                hosts=["workbuddy"],
                tools=["ae-cli"],
                session_epoch="test",
            )
        if body["type"] == "pathStatus" and body["state"] == "active":
            ready.set()
        if body["type"] == "observe" and any(e.get("kind") == "end" for e in body["events"]):
            received.set()
        return {"ok": True}

    with tempfile.TemporaryDirectory() as tmp, LocalService(
        {("POST", "/api/lab?space=local"): (token, accept)}
    ) as mock:
        root = Path(tmp).resolve()
        workspace = root / "wb"
        workspace.mkdir()
        opt = SimpleNamespace(
            workspace=workspace,
            state=root / "state",
            app=root / "fake.app",
            url=mock.url,
            space="local",
            projects=root / "projects",
            remove_agent=False,
        )
        logs = opt.projects / str(workspace).strip("/").replace("/", "-")
        logs.mkdir(parents=True)
        # Keep the plist outside the actual login directory. No reboot persistence.
        with patch("runner.workbuddy_service.Path.home", return_value=root):
            label, plist, secret = paths(opt)
            config = dict(launch_config(opt), StandardErrorPath=str(root / "test.err"))
            with patch("runner.workbuddy_service.launch_config", return_value=config):
                install(opt, token)
            try:
                if not ready.wait(7):
                    diagnostic = subprocess.run(
                        ["/bin/launchctl", "print", f"gui/{os.getuid()}/{label}"],
                        capture_output=True,
                        text=True,
                    )
                    print(
                        [
                            x.strip()
                            for x in diagnostic.stdout.splitlines()
                            if x.strip().startswith(
                                ("state =", "last exit code", "runs =", "last terminating signal")
                            )
                        ][:5]
                    )
                    if (root / "test.err").exists():
                        print((root / "test.err").read_text().replace(token, "[redacted]")[-480:])
                    raise AssertionError("No launchd heartbeat")
                with (logs / "test.jsonl").open("w") as f:
                    for role in ["user", "assistant"]:
                        print(
                            json.dumps(
                                dict(
                                    id=role,
                                    sessionId="test",
                                    cwd=str(workspace),
                                    timestamp=now(),
                                    type="message",
                                    role=role,
                                    content="launchd check",
                                    status="completed",
                                    parentId="user" if role == "assistant" else "",
                                )
                            ),
                            file=f,
                        )
                assert received.wait(12), "No trace events received"
            finally:
                opt.remove_agent = True
                install(opt, "")
            assert not secret.exists() and not plist.exists()
            assert (
                subprocess.run(
                    ["/bin/launchctl", "print", f"gui/{os.getuid()}/{label}"], capture_output=True
                ).returncode
                != 0
            )
            print("Temporary launchd agent started, delivered the synthetic session and unloaded.")


if __name__ == "__main__":
    main()
