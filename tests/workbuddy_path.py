"""Use a temporary WorkBuddy-style process tree and the actual shim; no external application or account."""

import json
import os
import plistlib
import signal
import subprocess
import sys
import tempfile
from pathlib import Path
import unittest
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))
from runner.common import LocalService, uid
from runner.journal import Journal
from runner.workbuddy import Collector, resolve_cli, SESSION


def app_fixture(root, body):
    app = root / "Test WorkBuddy.app"
    binary = app / "Contents/MacOS/Electron"
    binary.parent.mkdir(parents=True)
    (app / "Contents/Info.plist").write_bytes(
        plistlib.dumps(
            dict(
                CFBundleExecutable="Electron",
                CFBundleName="WorkBuddy",
                CFBundleShortVersionString="5.test",
            )
        )
    )
    binary.write_text("#!" + sys.executable + "\n" + body)
    binary.chmod(0o700)
    return app


class ProxyTest(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        root = self.root = Path(temp.name).resolve()
        self.work = root / "a user's space"
        self.work.mkdir()
        self.cli = root / "ae-cli"
        self.cli.write_text(
            "#!"
            + sys.executable
            + "\n"
            + r"""
import os,json,sys,signal,shutil
from pathlib import Path
assert not any(k.startswith("EVALKIT_") for k in os.environ)
assert Path(shutil.which('ae-cli')).samefile(__file__)
with open(os.path.join(os.path.dirname(__file__),"invoked"),"a") as f: print("run",file=f)
if sys.argv[1]=="sig":
    os.kill(os.getpid(),signal.SIGTERM)
if sys.argv[1]=="--version":
    print("test 6.1.55")
elif sys.argv[1]=="large":
    sys.stdout.buffer.write(b"x"*85000)
else:
    sys.stdout.buffer.write(sys.stdin.buffer.read())
    print(json.dumps({"ok":False,"password":"test-credential","userId":"secret-person"}),file=sys.stderr)
    sys.exit(9)
"""
        )
        self.cli.chmod(0o700)
        self.token = uid()
        self.scope = dict(hosts=["workbuddy"], tools=["ae-cli"], observe=True)
        self.records = []
        self.reject = False
        self.revoke = False
        self.checks = 0

        def request(body):
            if body["type"] == "scope":
                self.checks += 1
                return (
                    dict(self.scope, observe=False)
                    if self.revoke and self.checks >= 3
                    else self.scope
                )
            if body["type"] == "pathStatus":
                return {"ok": True}
            if self.reject:
                raise ValueError("offline")
            self.records.append(body)
            return {"ok": True}

        server = LocalService({("POST", "/api/lab?space=local"): (self.token, request)})
        server.__enter__()
        self.addCleanup(server.__exit__, None, None, None)
        self.journal = Journal(root / "state", server.url, "local", self.token, passive=True)
        mocked = patch.dict(
            os.environ,
            PATH=str(root) + os.pathsep + os.environ["PATH"],
            EVALKIT_TOKEN=self.token,
        )
        mocked.start()
        self.addCleanup(mocked.stop)
        self.original = resolve_cli(None)
        self.assertEqual(self.original, str(self.cli))

    def scoped(self, limit=65536):
        return Collector(self.journal, "5.13").proxy(self.work, self.original, limit)

    def invoke(self, env, *args, cwd=None, data=b""):
        return subprocess.run(
            ["ae-cli", *args],
            env=env,
            cwd=cwd or self.work,
            input=data,
            capture_output=True,
            timeout=12,
        )

    def test_receipt_and_privacy(self):
        previous = os.environ["PATH"]
        with self.scoped() as (env, path):
            self.assertNotIn("EVALKIT_TOKEN", env)
            for item in path.parent.rglob("*"):
                if item.is_dir():
                    continue
                self.assertNotIn(self.token, item.read_text())
            with self.assertRaises(ValueError):
                resolve_cli(str(path))
            result = self.invoke(
                env,
                "sample",
                "--req",
                '{"userId":"secret-person","apiKey":"unsafe-string","days":3}',
                "--token=unsafe-string",
                "$(false)",
                data=b"hello\x00world",
            )
        self.assertEqual(previous, os.environ["PATH"])
        self.assertFalse(path.exists())
        self.assertEqual(result.stdout, b"hello\x00world")
        self.assertIn(b"test-credential", result.stderr)
        self.assertEqual(result.returncode, 9)
        (upload,) = self.records
        call, end = upload["events"]
        self.assertEqual(upload["host"], "workbuddy")
        self.assertFalse(end["complete"])
        self.assertEqual(call["exitCode"], 9)
        self.assertEqual(call["args"]["argv"][-1], "$(false)")
        self.assertEqual(call["args"]["req"]["days"], 3)
        self.assertEqual(call["missing"]["stdout"], "binary")
        for term in (self.token, "test-credential", "unsafe-string", "secret-person"):
            self.assertNotIn(term, json.dumps(upload))

    def test_workspace_session_and_revocation(self):
        inside = self.work / "sub"
        inside.mkdir()
        link = self.work / "external"
        link.symlink_to(self.root)
        with self.scoped() as (env, path):
            for where in (self.root, link):
                self.assertEqual(self.invoke(env, "--version", cwd=where).returncode, 0)
            self.assertEqual(
                self.invoke(dict(env, **{SESSION: "other"}), "--version").returncode, 0
            )
            self.assertEqual(self.invoke(env, "--version", cwd=inside).returncode, 0)
            self.scope["observe"] = False
            self.assertEqual(self.invoke(env, "--version").stdout, b"test 6.1.55\n")
        self.assertEqual(len(self.records), 1)
        self.assertEqual(len((self.root / "invoked").read_text().splitlines()), 5)

    def test_login_path_survives_clean_workbuddy_bootstrap(self):
        import shlex
        import shutil

        source = "export FROM_PROFILE=yes\nexport PATH=" + shlex.quote(str(self.root)) + ":$PATH\n"
        for name, startup in (("zsh", ".zshrc"), ("bash", ".bash_profile")):
            shell = shutil.which(name)
            if not shell:
                continue
            with self.subTest(shell=name), patch.dict(os.environ, SHELL=shell):
                profile = self.work / startup
                profile.write_text(source)
                calls = len(self.records)
                with self.scoped() as (env, path):
                    # WorkBuddy reads the interactive login environment without
                    # passing the launcher's PATH, ZDOTDIR or observation marker.
                    clean = dict(HOME=str(self.work), SHELL=env["SHELL"], TERM="xterm")
                    result = subprocess.run(
                        [env["SHELL"], "-l", "-i", "-c", "echo __ENV_START__ && env"],
                        env=clean,
                        cwd=self.work,
                        capture_output=True,
                        text=True,
                        timeout=10,
                        check=True,
                    )
                    loaded = dict(
                        line.split("=", 1)
                        for line in result.stdout.split("__ENV_START__")[-1].splitlines()
                        if "=" in line
                    )
                    self.assertEqual(loaded["SHELL"], shell)
                    self.assertEqual(loaded["FROM_PROFILE"], "yes")
                    self.assertEqual(
                        loaded["PATH"].split(os.pathsep)[:2], [str(path.parent), str(self.root)]
                    )
                    result = self.invoke({**env, **loaded}, "--version")
                    self.assertEqual(result.returncode, 0, result.stderr)
                    self.assertEqual(result.stdout.strip(), b"test 6.1.55")
                    self.assertEqual(len(self.records), calls + 1)
                self.assertFalse(path.exists())
                self.assertEqual(profile.read_text(), source)
                self.assertEqual(os.environ["SHELL"], shell)

    def test_revoked_in_flight(self):
        self.revoke = True
        with self.scoped() as (env, path):
            self.assertEqual(self.invoke(env, "--version").returncode, 0)
        self.assertFalse(self.records)

    def test_retry_never_reexecutes(self):
        self.reject = True
        with self.scoped() as (env, path):
            self.assertEqual(self.invoke(env, "--version").returncode, 0)
        self.assertFalse(self.records)
        self.reject = False
        with self.scoped() as _:
            pass
        self.assertEqual(len(self.records), 1)
        self.assertEqual((self.root / "invoked").read_text(), "run\n")

    def test_output_and_signal(self):
        with self.scoped(128) as (env, path):
            self.assertEqual(self.invoke(env, "large").stdout, b"x" * 85000)
            self.assertEqual(self.invoke(env, "sig").returncode, -signal.SIGTERM)
        self.assertEqual(len(self.records), 2)
        self.assertEqual(self.records[0]["events"][0]["missing"]["stdout"], "oversize")
        self.assertEqual(self.records[1]["events"][0]["exitCode"], -signal.SIGTERM)

    def test_no_grant_no_session(self):
        self.scope["tools"] = []
        with self.assertRaises(ValueError), self.scoped():
            self.fail("not authorized")


if __name__ == "__main__":
    unittest.main()
