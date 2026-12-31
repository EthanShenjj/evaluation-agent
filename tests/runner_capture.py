"""Exercise the wrapper against temporary executables and a loopback grant server only."""

import json
import os
from pathlib import Path
import pty
import signal
import subprocess
import sys
import tempfile
import unittest

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))
from runner.common import LocalService, uid


class CaptureTest(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name).resolve()
        self.token = uid()
        self.allowed = {"observe": True, "hosts": ["direct"], "tools": ["example.cli"]}
        self.calls = []
        self.uploads = []
        self.reject = False
        self.revoked = False

        def api(body):
            self.calls.append(body["type"])
            if body["type"] == "scope":
                if self.revoked and len(self.calls) > 1:
                    return dict(self.allowed, observe=False)
                return self.allowed
            if self.reject:
                raise ValueError("temporary outage")
            self.uploads.append(body)
            return {"ok": True}

        server = LocalService({("POST", "/api/lab?space=local"): (self.token, api)})
        server.__enter__()
        self.addCleanup(server.__exit__, None, None, None)
        self.env = dict(
            os.environ,
            PYTHONPATH=str(ROOT),
            EVALKIT_TOKEN=self.token,
            EVALKIT_URL=server.url,
            EVALKIT_SPACE="local",
        )
        self.program = self.root / "example cli"
        self.program.write_text(
            f"#!{sys.executable}\n"
            r"""
import os, sys, json, time
assert "EVALKIT_TOKEN" not in os.environ
kind = sys.argv[1]
if kind == "tty":
    print("terminal" if all(os.isatty(i) for i in range(3)) else "not-tty")
elif kind == "wait":
    print("ready", flush=True)
    time.sleep(4)
elif kind == "binary":
    sys.stdout.buffer.write(b"\x00\xff\xfe")
    sys.stderr.buffer.write(b"x" * 1548576)
elif kind == "echo":
    sys.stdout.buffer.write(sys.stdin.buffer.read())
    print(json.dumps(dict(args=sys.argv[2:], password="secret-info")), file=sys.stderr)
    sys.exit(7)
else:
    print(kind)
"""
        )
        self.program.chmod(0o700)
        self.config = self.root / "config.json"
        self.wrapper = [
            sys.executable,
            "-m",
            "runner.capture",
            "--config",
            str(self.config),
            "--",
            "example",
        ]
        self.scope = dict(
            enabled=True,
            workspace=str(self.root),
            host="direct",
            version="v1",
            environment="enterprise",
            target="qa",
            tools=["example.cli"],
        )
        self.spec = dict(
            program=str(self.program), tool="example.cli", maxBytes=4096, recordArgs=True
        )
        self.configure()

    def configure(self):
        self.config.write_text(
            json.dumps({"observe": self.scope, "capture": {"example": self.spec}})
        )

    def invoke(self, *args, data=b""):
        return subprocess.run(
            [*self.wrapper, *args],
            cwd=self.root,
            input=data,
            capture_output=True,
            env=self.env,
            timeout=10,
        )

    def test_clean_io(self):
        process = self.invoke(
            "echo", "$(touch forbidden);", "--token", "token-value-1", data=b"user@work.test\n"
        )
        self.assertEqual(process.returncode, 7)
        self.assertEqual(process.stdout, b"user@work.test\n")
        self.assertIn(b"token-value-1", process.stderr)
        self.assertFalse((self.root / "forbidden").exists())
        self.assertEqual(self.calls, ["scope", "scope", "observe"])
        (body,) = self.uploads
        event, end = body["events"]
        self.assertEqual(event["exitCode"], 7)
        self.assertEqual(event["args"]["argv"][-1], "[redacted]")
        self.assertEqual(event["output"]["stderr"]["password"], "[redacted]")
        self.assertEqual(event["missing"], {"stdin": "never-read"})
        self.assertFalse(end["complete"])
        self.assertNotIn("token-value-1", json.dumps(body))
        self.assertNotIn("user@work", json.dumps(body))
        self.assertNotIn("secret-info", json.dumps(body))

    def test_disabled_passthrough(self):
        for key, bad in [
            ("enabled", False),
            ("workspace", "/"),
            ("sessionEnv", "ABSENT_ID"),
            ("tools", ["other"]),
            ("host", "custom"),
            ("space", "other"),
        ]:
            with self.subTest(key=key):
                previous = self.scope.copy()
                self.scope[key] = bad
                self.configure()
                self.assertEqual(self.invoke("--help").stdout, b"--help\n")
                self.scope = previous
        self.configure()
        self.allowed["observe"] = False
        self.assertEqual(self.invoke("--help").stdout, b"--help\n")
        self.allowed["observe"] = True
        self.env["EVALKIT_TOKEN"] = "revoked"
        self.assertEqual(self.invoke("--help").stdout, b"--help\n")
        self.env.pop("EVALKIT_TOKEN")
        self.assertEqual(self.invoke("--version").stdout, b"--version\n")
        self.assertFalse(self.uploads)

    def test_local_allowlist(self):
        self.spec.update(allowArgs=[["--version"], ["--help"]])
        self.configure()
        self.assertEqual(self.invoke("--help", "extra").returncode, 126)
        self.assertEqual(self.invoke("echo").returncode, 126)
        self.assertFalse(self.calls)
        self.assertEqual(self.invoke("--version").stdout, b"--version\n")
        self.wrapper[-1] = str(self.program)
        self.assertEqual(self.invoke("--version").returncode, 126)

    def test_stream_limits(self):
        p = self.invoke("binary")
        self.assertEqual(p.stdout, b"\x00\xff\xfe")
        self.assertEqual(p.stderr, b"x" * 1548576)
        event = self.uploads[0]["events"][0]
        self.assertEqual(event["output"], {})
        self.assertEqual(event["missing"]["stdout"], "binary")
        self.assertEqual(event["missing"]["stderr"], "oversize")

    def test_tty(self):
        master, slave = pty.openpty()
        try:
            p = subprocess.run(
                [*self.wrapper, "tty"],
                cwd=self.root,
                env=self.env,
                stdin=slave,
                stdout=slave,
                stderr=slave,
                timeout=10,
            )
            self.assertEqual(p.returncode, 0)
            self.assertEqual(os.read(master, 64).strip(), b"terminal")
        finally:
            os.close(master)
            os.close(slave)
        event = self.uploads[0]["events"][0]
        self.assertEqual(event["output"], {})
        self.assertEqual(event["missing"]["stdout"], "tty")
        self.assertEqual(event["missing"]["stderr"], "tty")

    def test_signal(self):
        with subprocess.Popen(
            [*self.wrapper, "wait"],
            cwd=self.root,
            env=self.env,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
        ) as p:
            self.assertEqual(p.stdout.readline(), b"ready\n")
            p.terminate()
            self.assertEqual(p.wait(timeout=6), -signal.SIGTERM)
        self.assertEqual(self.uploads[0]["events"][0]["exitCode"], -signal.SIGTERM)

    def test_default_authorized_capture(self):
        self.spec.pop("maxBytes")
        self.spec.pop("recordArgs")
        self.configure()
        self.invoke("once")
        event = self.uploads[0]["events"][0]
        self.assertEqual(event["args"]["argv"], ["once"])
        self.assertEqual(event["output"]["stdout"], "once\n")
        self.assertEqual(event["missing"], {"stdin": "never-read"})

    def test_session_binding(self):
        self.scope["sessionEnv"] = "TRIAL_SID"
        self.env["TRIAL_SID"] = "session-001"
        self.spec.update(maxBytes=0, recordArgs=False)
        self.configure()
        self.invoke("once")
        self.invoke("twice")
        self.env["TRIAL_SID"] = "session-002"
        self.invoke("third")
        a, b, c = self.uploads
        self.assertEqual(a["observationId"], b["observationId"])
        self.assertNotEqual(a["observationId"], c["observationId"])
        self.assertNotEqual(a["events"][0]["invocationId"], b["events"][0]["invocationId"])
        self.assertEqual(len(a["events"]), 1)
        self.assertEqual(a["events"][0]["missing"]["argv"], "disabled")
        self.assertEqual(a["events"][0]["missing"]["stdout"], "disabled")

    def test_revoked_during_call(self):
        self.revoked = True
        self.assertEqual(self.invoke("--help").stdout, b"--help\n")
        self.assertFalse(self.uploads)

    def test_retry_without_relaunch(self):
        self.reject = True
        self.assertEqual(self.invoke("first").stdout, b"first\n")
        self.reject = False
        self.assertEqual(self.invoke("second").stdout, b"second\n")
        self.assertEqual(
            [u["events"][0]["args"]["argv"] for u in self.uploads], [["first"], ["second"]]
        )


if __name__ == "__main__":
    unittest.main()
