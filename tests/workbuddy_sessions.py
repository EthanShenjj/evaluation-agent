"""Session capture contracts with synthetic records. No access to personal chat files."""

import json
import os
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import patch
import subprocess

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from runner.workbuddy_source import WorkBuddySource, signature, signatures
from runner.sessions import Record, SessionLinker
from runner.common import now
from runner.ae_readback import facts, commit_resource, readback
from runner.journal import Journal
from runner.workbuddy import Collector


class Sessions(unittest.TestCase):
    def setUp(self):
        td = tempfile.TemporaryDirectory()
        self.addCleanup(td.cleanup)
        self.root = Path(td.name).resolve()
        self.work = self.root / "sample folder"
        self.work.mkdir()
        self.dir = self.root / "projects" / str(self.work).strip("/").replace("/", "-")
        self.dir.mkdir(parents=True)
        self.file = self.dir / "s.jsonl"
        self.j = Journal(
            self.root / "state", "http://127.0.0.1:3176", "local", "do-not-leak-test", passive=True
        )
        self.link = SessionLinker(
            self.j, dict(host="workbuddy", version="test", environment="enterprise"), self.work
        )

    def records(self):
        with self.j.db() as c:
            return [
                json.loads(row[0]) for row in c.execute("select message from queue order by seq")
            ]

    def put(self, **kw):
        item = dict(
            type="message",
            role="user",
            sessionId="s",
            id="u",
            timestamp=now(),
            cwd=str(self.work),
            content=[dict(type="input_text", text="go")],
        )
        item.update(kw)
        with self.file.open("ab") as f:
            f.write(json.dumps(item).encode() + b"\n")

    def test_tail_start_partial_rotation_cwd_and_private_text(self):
        self.put(content="history")
        src = WorkBuddySource(self.work, self.root / "projects")
        self.put(cwd=str(self.root), content="outside")
        self.put(sessionId="other", content="other")
        self.put(
            content="<system-reminder>injected</system-reminder>hello aa@bb.com token=private-value"
        )
        self.put(type="reasoning", parentId="u", id="r", content="private-thinking")
        self.put(id="a", parentId="r", role="assistant", content="done", status="completed")
        with self.file.open("ab") as f:
            f.write(b'{"type":"message"')
        for r in src.read():
            self.link.add(r)
        self.assertEqual(list(src.read()), [])
        with self.file.open("ab") as f:
            f.write(b"}\nbad\n")
        self.assertEqual(list(src.read()), [None])
        self.file.rename(self.dir / "archive")
        self.put(id="new")
        self.assertEqual([r.id for r in src.read()], ["new"])
        self.file.unlink()
        self.file.symlink_to(self.dir / "archive")
        self.assertEqual(list(src.read()), [])
        rows = self.records()
        self.assertEqual([r["events"][0]["kind"] for r in rows], ["user", "reply", "end"])
        for field in (
            "history",
            "outside",
            "injected",
            "aa@bb.com",
            "private-value",
            "private-thinking",
            str(self.work),
        ):
            self.assertNotIn(field, json.dumps(rows))

    def test_cross_session_reverse_order_and_many_commands(self):
        def add(s, id, parent, kind, **extra):
            self.link.add(Record(s, id, parent, now(), kind, **extra))

        def cli(s, n, call="shared", req="req"):
            self.link.receipt(
                dict(session=s, call=call, request=req),
                dict(kind="call", eventId=n, at=55, name="ae-cli"),
            )

        cli("a", "exec1")
        cli("a", "no-id", "")
        for s in ("b", "a"):
            add(s, "u", "", "user", text="task " + s)
            add(s, "b", "u", "shell", call="shared", request="req", name="Bash", expected=2)
            add(s, "r", "b", "result", call="shared", ok=True)
            add(s, "a", "r", "reply", text="done", final=True)
        cli("b", "exec2")
        cli("a", "exec3")
        cli("a", "reject", req="wrong")
        rows = self.records()
        tasks = {
            r["events"][0]["text"]: r["observationId"]
            for r in rows
            if r["events"][0]["kind"] == "user"
        }
        linked = {
            r["events"][0]["eventId"]: r["observationId"]
            for r in rows
            if r["events"][0]["kind"] == "call"
        }
        self.assertEqual(
            linked, dict(exec1=tasks["task a"], exec2=tasks["task b"], exec3=tasks["task a"])
        )
        self.assertNotEqual(tasks["task a"], tasks["task b"])
        self.assertEqual(self.link.links, 3)

    def test_message_argv_unique_and_ambiguous(self):
        sig = signature("salt", ["--version"])
        self.assertEqual(signatures("cd demo && ae-cli --version 2>&1 | head", "salt"), (sig,))
        self.assertEqual(signatures("echo ae-cli --version", "salt"), ())
        for sid in ("unique", "duplicate", "wrong"):
            self.link.add(Record(sid, "prompt", "", 1, "user", text="probe"))
            ctx = dict(session=sid, message="m", request="req", signature=sig)
            self.link.receipt(ctx, dict(kind="call", eventId=sid, at=5))
            for call in ["c1", "c2"] if sid == "duplicate" else ["c1"]:
                self.link.add(
                    Record(
                        sid,
                        call,
                        "prompt",
                        2,
                        "shell",
                        call=call,
                        name="Bash",
                        request="diff" if sid == "wrong" else "req",
                        message="m",
                        signatures=(sig,),
                        expected=1,
                    )
                )
                self.link.add(Record(sid, call + "r", call, 6, "result", call=call))
        self.link.resolve_messages()
        linked = [r["events"][0] for r in self.records() if r["events"][0]["kind"] == "call"]
        self.assertEqual(len(linked), 1)
        self.assertEqual(linked[0]["eventId"], "unique")
        self.assertEqual(linked[0]["link"], "session+request+message+argv")
        self.assertNotIn(sig, json.dumps(self.records()))

    def test_clarification_then_new_task_and_branch(self):
        for r in [
            Record("s", "u", "", 1, "user", text="创建草稿"),
            Record("s", "q", "u", 2, "reply", text="请提供项目？", final=True),
            Record("s", "u2", "q", 3, "user", text="101"),
            Record("s", "a", "u2", 4, "reply", text="完成", final=True),
            Record("s", "u3", "a", 5, "user", text="查询其他项目"),
            Record("s", "u4", "q", 6, "user", text="独立分支"),
        ]:
            self.link.add(r)
        self.link.close()
        users = [r for r in self.records() if r["events"][0]["kind"] == "user"]
        self.assertEqual(users[0]["observationId"], users[1]["observationId"])
        self.assertEqual(len(set(r["observationId"] for r in users)), 3)
        self.assertTrue(users[1]["events"][0]["continuation"])

    def test_permission_gap_not_replayed(self):
        grant = dict(observe=True, sessions=True, tools=["ae-cli"], hosts=["workbuddy"])
        c = Collector(self.j, "test", sessions=True, projects=self.root / "projects")
        c.workspace = self.work
        with patch.object(self.j, "api", return_value=grant):
            c.watch()
            grant["sessions"] = False
            self.put(content="revoked")
            c.watch()
            grant["sessions"] = True
            c.watch()
            self.put(id="allowed", content="fresh")
            c.watch()
        self.assertEqual(len(self.records()), 1)
        self.assertNotIn("revoked", json.dumps(self.records()))

    def test_adapter_only_commits_and_project_bound_read(self):
        event = dict(
            kind="call",
            source="workbuddy-path",
            name="ae-cli",
            exitCode=0,
            link="session+call",
            args=dict(
                argv=["engage-flow", "flow", "save", "-p", "101", "--req", "[JSON]"],
                req={"operation": "commit"},
            ),
            output=dict(stdout=dict(code=0, data=dict(result=dict(result=dict(flow_uuid="r1"))))),
        )
        self.assertEqual(commit_resource(event, "101"), "r1")
        self.assertIsNone(commit_resource(event, "102"))
        self.assertIsNone(commit_resource(dict(event, link="approx"), "101"))
        for flag in ["--dry-run", "--validate", "--help", "--project-id=101"]:
            altered = dict(event, args=dict(event["args"], argv=event["args"]["argv"] + [flag]))
            self.assertIsNone(commit_resource(altered, "101"))
        event["args"]["req"]["operation"] = "preview"
        self.assertIsNone(commit_resource(event, "101"))
        flow = dict(
            status=0,
            project_id=101,
            flow_uuid="r1",
            secret="not-for-eval",
            node_list=[
                dict(
                    type="time_control",
                    config=json.dumps(dict(controlType=1, timeUnit="day", timeUnitNum=3)),
                ),
                dict(type="message_push"),
            ],
        )
        body = dict(code=0, data=dict(flow=flow))
        with self.assertRaises(ValueError):
            facts(body, "101", "r2")
        with self.assertRaises(ValueError):
            facts(body, "202", "r1")
        with patch(
            "runner.ae_readback.subprocess.run",
            return_value=subprocess.CompletedProcess([], 0, json.dumps(body).encode()),
        ) as run:
            result = readback("/tmp/cli", "101", "r1", "inv", {})
            self.assertEqual(
                run.call_args.args[0],
                [
                    "/tmp/cli",
                    "--no-update-check",
                    "engage-flow",
                    "flow",
                    "get",
                    "--project-id",
                    "101",
                    "--flow-uuid",
                    "r1",
                ],
            )
            self.assertEqual(
                result["output"],
                dict(project="101", resourceId="r1", status="draft", has_push=True, wait_hours=72),
            )
        with patch(
            "runner.ae_readback.subprocess.run", side_effect=subprocess.TimeoutExpired([], 1)
        ):
            self.assertFalse(readback("/tmp/cli", "101", "r1", "inv", {})["ok"])


if __name__ == "__main__":
    unittest.main()
