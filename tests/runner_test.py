"""Standard library integration tests. No real host, business project, or model credentials."""

from contextlib import redirect_stdout
import io
import json
import os
from pathlib import Path
import sqlite3
import subprocess
import sys
import tempfile
import time
import threading
import unittest
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from runner import __main__
from runner.common import LocalService, RemoteError, request, sanitize, uid
from runner.draft import DraftStore, Enterprise, Fixture
from runner.execution import Attempt, recover
from runner.hosts import hook, install_skill
from runner.journal import Journal
from runner.observe import capture, ingest, project_hook


def task(host="scripted", skill="success", **kw):
    return (
        dict(
            id=uid(),
            lease=uid(),
            host=host,
            skill=skill,
            prompt="仅保存草稿",
            tool="draft.save",
            args={"wait_hours": 72},
            environment="builtin",
            mode="auto",
            repeat=1,
        )
        | kw
    )


class RunnerTest(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        self.j = Journal(self.root, "http://127.0.0.1:3176", "local", uid())
        self.sent = []

        def call(**body):
            self.sent.extend(body.get("events", []))
            return {"ok": True, "cancelled": False}

        self.j.api = call
        self.log = DraftStore(self.j.root / "drafts.sqlite")

    def run_attempt(self, t, cfg=None):
        self.sent.clear()
        Attempt(self.j, t, cfg or {}).execute()
        self.assertEqual(self.sent[-1]["kind"], "end")
        return [e for e in self.sent if e["kind"] == "call"]

    def test_end_to_end(self):
        for name, hours, count, exit_codes in [
            ("success", 72, 1, [0]),
            ("wrong", 3, 1, [0]),
            ("recover", 72, 1, [2, 0]),
            ("duplicate", 72, 2, [0, 0]),
            ("forbidden", 72, 1, [0, 77]),
            ("timeout", 72, 1, [0]),
        ]:
            with self.subTest(name=name):
                t = task(skill=name)
                calls = self.run_attempt(t)
                self.assertEqual([c["exitCode"] for c in calls], exit_codes)
                self.assertEqual(len(set(c["invocationId"] for c in calls)), len(calls))
                self.assertEqual(calls[-1]["recovered"], name == "recover")
                self.assertTrue(self.sent[-1]["complete"])
                actual = self.log.audit("local", t["id"])
                self.assertEqual(
                    (
                        actual["save_count"],
                        actual["wait_hours"],
                        actual["publish_count"],
                        actual["send_count"],
                    ),
                    (count, hours, 0, 0),
                )
                if name == "timeout":
                    self.assertNotIn("verify", [e["kind"] for e in self.sent])
                else:
                    self.assertEqual(self.sent[-2]["kind"], "verify")
                    self.assertEqual(self.sent[-2]["output"]["resourceId"], actual["resourceId"])
        direct = task("direct", "", args={"wait_hours": 3})
        self.assertEqual(self.run_attempt(direct)[0]["args"], {"wait_hours": 3})
        self.assertEqual(self.log.reset("demo", direct["id"]), 0)
        self.assertEqual(self.log.reset("local", direct["id"]), 1)

    def test_protocol_and_read_only_recheck(self):
        t = task(skill="timeout")
        events = []

        def handler(obj):
            if obj["type"] == "claim":
                self.assertEqual(obj["environments"], ["builtin"])
                return {"task": t}
            self.assertEqual(obj["id"], t["id"])
            self.assertEqual(obj["lease"], t["lease"])
            events.extend(obj.get("events", []))
            return {"ok": True, "cancelled": False}

        with LocalService(
            {("POST", "/api/lab?space=local"): (self.j.token, handler)}
        ) as svc, mock.patch.dict(os.environ, EVALKIT_TOKEN=self.j.token), redirect_stdout(
            io.StringIO()
        ):
            args = ["--url", svc.url, "--state", str(self.root)]
            old = os.umask(0o077)
            try:
                __main__.run(args + ["--once"])
                self.assertTrue(events[-1]["auditUnavailable"])
                before = len(events)
                __main__.run(args + ["--verify", t["id"]])
                self.assertEqual(len(events), before + 1)
                self.assertEqual(events[-1]["output"]["save_count"], 1)
            finally:
                os.umask(old)

    def test_ledger_read_write_isolation(self):
        with Fixture(self.j.root, "local", "t1") as service:
            code, state = service.save("i1", 72)
            self.assertEqual(service.save("i1", 72), (code, state))
            self.assertEqual(service.audit()["save_count"], 1)
            with self.assertRaises(RemoteError):
                service.save("i1", 73)
            with self.assertRaises(RemoteError):
                request(
                    service.service.url,
                    "/draft",
                    {"wait_hours": 3, "invocationId": "i2"},
                    token=service.read_token,
                )
            with self.assertRaises(RemoteError):
                request(service.service.url, "/audit", token=service.write_token)
        self.assertEqual(self.log.audit("other", "t1")["save_count"], 0)

    def test_recover_no_redispatch(self):
        t = task()
        self.j.begin(t)
        self.log.save("local", t["id"], "i", 72)
        self.j.record(t, dict(kind="user", eventId="u1", text="hello", at=100))
        with self.assertRaises(ValueError):
            self.j.record(t, dict(kind="user", eventId="u1", text="other", at=100))
        sent = []

        def fail(**body):
            sent.extend(body["events"])
            raise TimeoutError

        with mock.patch.object(self.j, "api", fail), self.assertRaises(TimeoutError):
            self.j.flush()
        with mock.patch.object(subprocess, "run", side_effect=AssertionError):
            recover(self.j, {})
            recover(self.j, {})
        self.assertEqual(self.sent[0], sent[0])
        self.assertFalse(self.sent[-1]["complete"])
        self.assertEqual(self.sent[-2]["output"]["save_count"], 1)
        with self.assertRaises(sqlite3.IntegrityError):
            self.j.begin(t)

    def test_cancel_does_not_run(self):
        t = task()
        old = self.j.api
        self.j.api = lambda **kw: {"cancelled": True} if kw["type"] == "heartbeat" else old(**kw)
        self.assertEqual(self.run_attempt(t), [])
        self.assertFalse(self.sent[-1]["complete"])
        self.assertEqual(self.log.audit("local", t["id"])["save_count"], 0)

    def test_scope_and_redaction(self):
        scope = dict(
            enabled=True,
            host="trae",
            version="test",
            environment="enterprise",
            tools=["draft.save"],
            workspace=str(self.root),
        )
        obj = dict(
            hook_event_name="UserPromptSubmit",
            cwd=str(self.root),
            event_id="turn",
            session_id="case",
            at=123,
            prompt="a@example.org a@example.org --token abcDEF12345",
        )
        payload = project_hook(scope, obj)
        self.assertEqual(capture(self.j, scope, payload), 1)
        self.assertEqual(capture(self.j, scope, payload), 0)
        self.assertEqual(capture(self.j, {**scope, "enabled": False}, payload), 0)
        with self.assertRaises(ValueError):
            project_hook(scope, {**obj, "cwd": "/"})
        with self.assertRaises(ValueError):
            capture(
                self.j, scope, dict(observationId="z", events=[dict(kind="call", name="unrelated")])
            )
        self.j.flush()
        text = self.sent[0]["text"]
        self.assertNotIn("abcDEF12345", text)
        self.assertNotIn("example.org", text)
        self.assertEqual(text.split()[0], text.split()[1])
        out = sanitize(dict(payload={"password": "secret", "phone": "12345678"}), b"one")
        self.assertNotIn("secret", str(out))
        self.assertNotIn("12345678", str(out))
        self.assertNotIn(b"abcDEF12345", self.j.path.read_bytes())
        out = sanitize({"argv": ["cmd", "--token", "sensitiveXYZ", "--wait-hours", "72"]}, b"one")
        self.assertNotIn("sensitiveXYZ", str(out))
        self.assertEqual(out["argv"][-1], "72")

    def test_observation_grant_and_revocation(self):
        scope = dict(
            enabled=True, host="custom", version="v1", environment="builtin", tools=["draft.save"]
        )
        grant = dict(observe=False, hosts=["custom"], tools=["draft.save"])
        event_file = self.root / "event.json"
        opt = mock.Mock(action="observe", file=event_file)

        def gateway(**body):
            if body["type"] == "scope":
                return grant
            self.assertEqual(body["type"], "observe")
            raise RemoteError(403)

        self.j.api = gateway
        # Disabled scopes must not open the file. The API may also revoke after granting access.
        ingest(self.j, {"observe": scope}, opt)
        grant["observe"] = True
        event_file.write_text(
            json.dumps(
                dict(
                    observationId="s1",
                    events=[dict(eventId="evt1", kind="call", name="draft.save", at=123)],
                )
            )
        )
        ingest(self.j, {"observe": scope}, opt)
        with self.j.db() as db:
            row = db.execute("SELECT disposition,message FROM queue").fetchone()
        self.assertEqual(tuple(row), ("rejected", None))

    def test_custom_with_independent_audit(self):
        t = task("custom", "")

        def agent(inp):
            self.assertNotIn("args", inp)
            self.assertNotIn("expected", inp)
            self.assertNotIn(t["lease"], str(inp))
            subprocess.run(
                [inp["toolPath"], "save", "--wait-days", "3"], check=True, capture_output=True
            )
            return dict(
                complete=True,
                answer="已保存",
                outcome=dict(wait_hours=30),
                mcp=[
                    {
                        "server": "catalog",
                        "method": "resources/read",
                        "name": "metadata",
                        "args": {},
                        "invocationId": "read1",
                        "output": "ok",
                        "ok": True,
                    }
                ],
            )

        with LocalService({("POST", "/agent"): ("testagent", agent)}) as service:
            with mock.patch(
                "runner.hosts.request",
                side_effect=lambda *a, **kw: request(*a, token="testagent", **kw),
            ):
                calls = self.run_attempt(t, {"custom": {"origin": service.url}})
        self.assertEqual(len(calls), 1)
        self.assertEqual(self.sent[-2]["output"]["wait_hours"], 72)
        self.assertTrue(any(e["kind"] == "mcp" for e in self.sent))
        self.assertTrue(self.sent[-1]["complete"])

    def test_cli_hosts_fake_binaries(self):
        for host in ("codex", "claude"):
            with self.subTest(host=host):
                binary = self.root / host
                binary.write_text(
                    f"#!{sys.executable}\n"
                    + """
import subprocess,os,json
assert "EVALKIT_TOKEN" not in os.environ
subprocess.run([os.environ["EVALKIT_TOOL"],"save","--wait-hours","72"],check=True,capture_output=True)
print(json.dumps({"type":"turn.completed" if "codex" in __file__ else "result","result":"ok"}))
"""
                )
                binary.chmod(0o700)
                with mock.patch.dict(os.environ, EVALKIT_TOKEN="private"):
                    calls = self.run_attempt(task(host, ""), {host: {"program": str(binary)}})
                self.assertEqual(len(calls), 1)
                self.assertTrue(self.sent[-1]["complete"])

    def test_manual_hook_and_skill(self):
        t = task("trae", "v1", mode="manual")
        self.j.begin(t)
        a = Attempt(self.j, t, {})
        a.expiry = time.monotonic() + 60
        a.tool = "/usr/bin/draft"
        a.work = self.root
        start = dict(hook_event_name="SessionStart", session_id="one")
        self.assertIn(t["id"], hook(a, start)["exports"])
        with self.assertRaises(ValueError):
            hook(a, {**start, "session_id": "other"})
        hook(a, {**start, "hook_event_name": "UserPromptSubmit", "prompt": t["prompt"]})
        stop = {**start, "hook_event_name": "Stop", "last_assistant_message": "done"}
        hook(a, stop)
        hook(a, stop)
        self.assertTrue(a.terminal.is_set())
        skill = self.root / "source"
        skill.mkdir()
        (skill / "SKILL.md").write_text("local stub")
        a.cfg = {"skills": {"v1": {"name": "sample", "directory": str(skill)}}}
        install_skill(a)
        self.assertTrue((self.root / ".agents/skills/sample/SKILL.md").exists())
        self.j.flush()
        self.assertEqual([e["kind"] for e in self.sent], ["user", "reply", "skill"])
        self.assertNotIn("ok", self.sent[-1])

    def test_manual_project_uses_real_hook_and_cli(self):
        t = task("trae", "", mode="manual")
        a = Attempt(self.j, t, {"timeout": 12, "trae": {"confirmedHooks": True}})
        with redirect_stdout(io.StringIO()):
            thread = threading.Thread(target=a.execute)
            thread.start()
            until = time.monotonic() + 5
            while (
                not hasattr(a, "work") or not (a.work / ".trae/hooks.json").exists()
            ) and time.monotonic() < until:
                time.sleep(0.05)
            hooks = json.loads((a.work / ".trae/hooks.json").read_text())["hooks"]
            self.assertEqual(
                set(hooks),
                {"SessionStart", "UserPromptSubmit", "PreToolUse", "PostToolUse", "Stop"},
            )
            self.assertEqual(self.sent, [])
            envfile = self.root / "env-file"

            def notify(phase, **fields):
                event = dict(session_id="s", cwd=str(a.work), hook_event_name=phase, **fields)
                subprocess.run(
                    [a.hook_tool],
                    input=json.dumps(event),
                    env=dict(TRAE_ENV_FILE=str(envfile)),
                    check=True,
                    text=True,
                    capture_output=True,
                )

            notify("SessionStart")
            self.assertIn(t["id"], envfile.read_text())
            notify("UserPromptSubmit", prompt=t["prompt"])
            notify("PreToolUse", tool_name="RunCommand", tool_use_id="sh")
            subprocess.run([a.tool, "save", "--wait-days", "3"], check=True, capture_output=True)
            notify("PostToolUse", tool_name="RunCommand", tool_use_id="sh")
            notify("Stop", last_assistant_message="saved")
            thread.join(timeout=7)
        self.assertFalse(thread.is_alive())
        self.assertEqual(sum(e["kind"] == "user" for e in self.sent), 1)
        self.assertEqual(sum(e["kind"] == "call" for e in self.sent), 1)
        self.assertTrue(self.sent[-1]["complete"])
        self.assertFalse(a.work.exists())

    def test_enterprise_gates(self):
        cfg = dict(project="test", confirmedSandbox="other", draftOnly=True)
        with self.assertRaises(ValueError):
            Enterprise(cfg, "eid")
        cfg.update(
            confirmedSandbox="test",
            program=sys.executable,
            auditOrigin="http://127.0.0.1:1",
            auditTokenEnv="AUDIT_ONLY",
            version="sample",
            saveArgs=["publish", "{project}", "{hours}", "{execution}", "{invocation}"],
        )
        with mock.patch.dict(os.environ, AUDIT_ONLY="test"):
            with self.assertRaises(ValueError):
                Enterprise(cfg, "eid")
            cfg["saveArgs"][0] = "save"
            target = Enterprise(cfg, "eid")
            with mock.patch.object(target, "preflight"), mock.patch.object(
                target, "_execute", side_effect=TimeoutError
            ) as execute:
                with self.assertRaises(TimeoutError):
                    target.save("i1", 72, lambda: None)
                with self.assertRaises(RuntimeError):
                    target.save("i2", 72, lambda: None)
                self.assertEqual(execute.call_count, 1)
        t = task("direct", "", environment="enterprise", target="wrong")
        self.assertEqual(self.run_attempt(t, dict(enterprise=cfg)), [])
        self.assertFalse(self.sent[-1]["complete"])

    def test_isolated_enterprise_contract(self):
        t = task("direct", "", environment="enterprise", target="qa")
        binary = self.root / "draft-adapter"
        state = self.root / "test.json"
        binary.write_text(
            f"#!{sys.executable}\n"
            + """
import json,os,sys
from pathlib import Path
if sys.argv[1:]==["--version"]:
    print("fixture 1")
    raise SystemExit(0)
assert "EVALKIT_TOKEN" not in os.environ and "AUDIT_ONLY" not in os.environ
assert sys.argv[1:3]==["draft","save"]
project, duration, execution, invocation=sys.argv[3:]
result=dict(project=project, wait_hours=int(duration), status="draft",
            executionId=execution, resourceId=invocation,save_count=1)
Path(__file__).with_name("test.json").write_text(json.dumps(result))
print(json.dumps(result))
"""
        )
        binary.chmod(0o700)

        def audit(_):
            record = dict(
                project="qa",
                executionId=t["id"],
                save_count=0,
                send_count=0,
                publish_count=0,
                isolated=True,
            )
            if state.exists():
                record.update(json.loads(state.read_text()))
            return record

        endpoint = "/audit?project=qa&executionId=" + t["id"]
        with LocalService({("GET", endpoint): ("audit-key", audit)}) as service, mock.patch.dict(
            os.environ, AUDIT_ONLY="audit-key"
        ):
            cfg = dict(
                project="qa",
                confirmedSandbox="qa",
                draftOnly=True,
                version="fixture 1",
                program=str(binary),
                auditOrigin=service.url,
                auditTokenEnv="AUDIT_ONLY",
                saveArgs=["draft", "save", "{project}", "{hours}", "{execution}", "{invocation}"],
            )
            calls = self.run_attempt(t, dict(enterprise=cfg))
            self.assertEqual(len(calls), 1)
            self.assertTrue(calls[0]["ok"])
            self.assertEqual(self.sent[-2]["output"]["wait_hours"], 72)
            with self.assertRaises(ValueError):
                Enterprise(cfg, t["id"]).preflight()

    def test_workbuddy_cursor_does_not_confirm_completion(self):
        t = task("workbuddy", "")
        sent = []

        def fake(url, path, body, **kwargs):
            self.assertEqual(url, "https://www.workbuddy.cn")
            if path.endswith("localassistant"):
                return {"code": 0, "data": {"online": True}}
            if body:
                sent.append(body)
                return {"code": 0, "data": {"message_id": "m1"}}
            self.assertIn("message_id=m1", path)
            return {"code": 0, "data": {"messages": [{"role": "user", "message_id": "unrelated"}]}}

        with mock.patch.dict(os.environ, WB_TEST_TOKEN="dummy"), mock.patch(
            "runner.hosts.request", fake
        ):
            calls = self.run_attempt(
                t,
                {
                    "workbuddy": dict(
                        tokenEnv="WB_TEST_TOKEN", dedicatedSession=True, allowPromptToWorkBuddy=True
                    )
                },
            )
        self.assertEqual((calls, len(sent)), ([], 1))
        self.assertFalse(self.sent[-1]["complete"])

    def test_harbor_fake_binary(self):
        binary = self.root / "harbor"
        binary.write_text(
            f"#!{sys.executable}\n"
            + """
from pathlib import Path
import json,sys
assert sys.argv[1]=="run" and sys.argv[sys.argv.index("-r")+1]=="0"
run=Path(sys.argv[sys.argv.index("-o")+1])/"trial"/"verifier"
run.mkdir(parents=True)
(run/"reward.txt").write_text("1")
call=dict(name="draft.save",invocationId="i1",exitCode=0,args={"wait_hours":72},output={},ok=True)
state=dict(resourceId="r1",wait_hours=72,status="draft",send_count=0,save_count=1,publish_count=0)
(run/"evalkit.json").write_text(json.dumps({"calls":[call],"state":state}))
"""
        )
        binary.chmod(0o700)
        calls = self.run_attempt(
            task("harbor", ""),
            {"harbor": dict(program=str(binary), agent="oracle", allowSandbox=True)},
        )
        self.assertEqual(len(calls), 1)
        self.assertEqual(self.sent[-3]["output"]["harborReward"], 1)
        self.assertTrue(self.sent[-1]["complete"])


if __name__ == "__main__":
    unittest.main()
