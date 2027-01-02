"""Session capture contracts with synthetic records. No access to personal chat files."""

import json
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import patch
import subprocess
from types import SimpleNamespace
import plistlib

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from runner.workbuddy_source import WorkBuddySource, signature, signatures, parse
from runner.sessions import Record, SessionLinker
from runner.common import RemoteError, now
from runner.ae_readback import facts, commit_resource, readback
from runner.journal import Journal
from runner.workbuddy import Collector
from runner.workbuddy_service import install, paths, read_token, watch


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

    def test_shell_counts_executable_positions_only(self):
        for command, expected in [
            (
                'case "$(command -v ae-cli)" in */evalkit-wb-*/ae-cli) echo PATH_PROXY=yes ;; *) echo no ;; esac',
                0,
            ),
            ("which ae-cli; type -a ae-cli; command -V ae-cli", 0),
            ("echo 'ae-cli --version'; printf '%s' ae-cli; # ae-cli", 0),
            ("test -f /tmp/ae-cli && echo ae-cli", 0),
            ("echo ae-cli; ae-cli --help | cat", 1),
            ("command -v ae-cli && command ae-cli --version", 1),
            ("source ./activate.sh && set -o pipefail && ae-cli get 2>&1 | cat", 1),
            ("ae-cli --version\nae-cli --help", 2),
            ("env FOO=1 ae-cli --version && /opt/bin/ae-cli --help", 2),
        ]:
            row = dict(
                sessionId="s",
                cwd=str(self.work),
                id="cmd",
                timestamp=now(),
                type="function_call",
                name="Bash",
                callId="tool",
                arguments={"command": command},
            )
            rec = parse(row, self.work, "s", "key")
            self.assertEqual(rec.expected, expected, command)
            self.assertEqual(len(rec.signatures), expected, command)

    def test_readonly_task_scope_binds_retry_but_rejects_pipelines_and_computed_values(self):
        from runner.ae_task import query_scope

        cmd = "ae-cli --no-update-check engage-task task get -p 101 --host https://example.org "
        first = query_scope(cmd + """--req '{"task_id":"789"}'""")
        corrected = query_scope(
            cmd + "--task-id 789 --jq '.result|{project_id,task_id,status,mapping_status}'"
        )
        self.assertEqual(first, corrected)
        self.assertEqual(first["task"], "789")
        self.assertNotIn("example.org", json.dumps(first))
        for other in [cmd.replace("101", "999"), cmd.replace("example.org", "test.net")]:
            self.assertNotEqual(first, query_scope(other + "--task-id 789"))
        for extra in [
            "",
            "--help",
            "--task-id 789 | cat",
            "--task-id 789 && echo ok",
            "--task-id 789 --task-id 790",
            "--task-id 789 --jq '{status:0}'",
            "--task-id 789 --jq '{status:.result.mapping_status}'",
            "--task-id 789 --token private-value",
            "--task-id 789 --dry-run",
            "--task-id 789 --req @file",
            "--task-id $ID",
            "--task-id 789\necho hi",
        ]:
            self.assertIsNone(query_scope(cmd + extra))
        self.assertIsNone(query_scope("ae-cli engage-task task save -p 101 --req '{}'"))

    def test_local_query_fact_allowlist_and_output_bounds(self):
        from runner.workbuddy_source import shell_evidence

        data = dict(
            task_id="789",
            project_id=101,
            status=0,
            mapping_status=4,
            title="private-value",
            audience=["private-value"],
            creator="private-value",
        )

        def capture(cmd, payload, **flags):
            response = dict(
                ok=True,
                data=dict(result=payload),
                meta=dict(capability_id="engage-task.task." + cmd),
            )
            return shell_evidence(
                {"output": {"text": "Stdout: " + json.dumps(response) + "\nStderr: (empty)"}},
                {"exitCode": 0, **flags},
            )

        self.assertEqual(
            capture("get", data)["facts"],
            dict(action="get", task="789", project="101", status=0, mapping_status=4),
        )
        self.assertNotIn(
            "private-value",
            json.dumps(
                capture("list", dict(pager_result={"total_num": 1}, operation_task_dtos=[data]))
            ),
        )
        for flags in [
            dict(stdoutBytesTruncated=1),
            dict(exitCode=1),
            dict(sandboxDenied=True),
            dict(interrupted=True),
        ]:
            self.assertNotIn("facts", capture("get", data, **flags))
        self.assertNotIn("facts", capture("get", dict(data, status=False)))
        self.assertNotIn("facts", capture("save", data))
        self.assertNotIn(
            "facts",
            capture("list", dict(pager_result={"total_num": 51}, operation_task_dtos=[data] * 51)),
        )

    def test_import_filters_and_host_evidence(self):
        self.put(content="go")
        self.put(
            id="skill",
            parentId="u",
            type="function_call",
            name="Skill",
            callId="s1",
            arguments={"skill": "ae-engage"},
        )
        self.put(
            id="sr",
            parentId="skill",
            type="function_call_result",
            name="Skill",
            callId="s1",
            status="incomplete",
            providerData={"toolResult": {"error": "not found"}},
        )
        self.put(
            id="call",
            parentId="sr",
            type="function_call",
            name="Bash",
            callId="c",
            arguments={
                "command": "ae-cli --no-update-check engage-task task get --task-id do-not-record"
            },
        )
        self.put(
            id="result",
            parentId="call",
            type="function_call_result",
            name="Bash",
            callId="c",
            status="completed",
            providerData={"toolResult": {"rawResponse": {"exitCode": 0}}},
            output={"text": 'Stdout: {"ok":false,"data":"do-not-record"}\nStderr: (empty)'},
        )
        self.put(id="end", parentId="result", role="assistant", content="done", status="completed")
        self.file.write_bytes(self.file.read_bytes().rstrip())
        self.assertEqual(
            list(WorkBuddySource(self.work, self.root / "projects", history={"other"}).read()), []
        )
        for run in range(2):
            link = SessionLinker(self.j, self.link.scope, self.work, replay=True)
            for rec in WorkBuddySource(self.work, self.root / "projects", history={"s"}).read():
                link.add(rec)
            self.assertEqual(link.saved, 0 if run else 7)
        events = [r["events"][0] for r in self.records()]
        self.assertFalse(events[2]["ok"])
        self.assertEqual(events[3]["commands"], ["ae-cli engage-task task get"])
        self.assertEqual(events[4]["output"], dict(shellExitCode=0, reportedOk=False))
        self.assertNotIn("do-not-record", json.dumps(events))
        self.assertFalse(any(e["kind"] == "call" for e in events))

    def test_service_restart_and_new_authorization(self):
        opt = SimpleNamespace(workspace=self.work, projects=self.root / "projects")
        self.put(id="before", content="excluded")

        def once(epoch):
            stop = SimpleNamespace(is_set=lambda: False, wait=lambda _: None)
            flag = iter([False, True])
            stop.is_set = lambda: next(flag)
            grant = dict(
                observe=True,
                sessions=True,
                hosts=["workbuddy"],
                tools=["ae-cli"],
                session_epoch=epoch,
            )
            with patch.object(self.j, "api", return_value=grant), patch.object(self.j, "flush"):
                watch(opt, self.j, self.link.scope, stop)

        once("old")
        self.put(id="new", content="captured")
        once("old")
        once("old")
        self.put(id="paused", content="excluded")
        once("reauthorized")
        self.put(id="new2", content="also captured")
        once("reauthorized")
        self.assertEqual(
            [r["events"][0]["text"] for r in self.records()], ["captured", "also captured"]
        )

    def test_refused_session_requires_fresh_import_and_ignores_late_ack(self):
        row = Record("s", "u", "", now(), "user", text="hello")

        def read(epoch):
            link = SessionLinker(
                self.j, dict(self.link.scope, sessionEpoch=epoch), self.work, replay=True
            )
            link.add(row)
            return link.saved

        self.assertEqual(read("old"), 1)
        other = Journal(self.root / "state", self.j.url, self.j.space, self.j.token, passive=True)

        def slow_response(**message):
            self.assertEqual(message["sessionEpoch"], "old")
            with patch.object(other, "api", side_effect=RemoteError(403)):
                other.flush()
            with self.j.db() as db:
                state = db.execute("SELECT disposition,message FROM queue").fetchone()
                self.assertEqual(tuple(state), ("denied", None))
            self.assertEqual(read("new"), 1)
            return {"ok": True}

        with patch.object(self.j, "api", side_effect=slow_response):
            self.j.flush(max_batches=1)
        with patch.object(self.j, "api", return_value={"ok": True}) as send:
            self.j.flush()
            send.assert_called_once()
            self.assertEqual(send.call_args.kwargs["sessionEpoch"], "new")
        self.assertEqual(read("new"), 0)

    def test_launch_agent_keeps_token_out_of_arguments_and_plist(self):
        opt = SimpleNamespace(
            workspace=self.work,
            state=self.root / "service",
            app=self.root / "WorkBuddy.app",
            url=self.j.url,
            space="local",
            projects=None,
            remove_agent=False,
        )
        with patch("runner.workbuddy_service.Path.home", return_value=self.root), patch(
            "runner.workbuddy_service.sys.platform", "darwin"
        ), patch("runner.workbuddy_service.subprocess.run") as run:
            run.side_effect = [subprocess.CompletedProcess([], code) for code in (0, 0, 0, 1)]
            install(opt, self.j.token)
            _, plist, secret = paths(opt)
            self.assertTrue(plistlib.loads(plist.read_bytes())["RunAtLoad"])
            self.assertNotIn(self.j.token, plist.read_text())
            self.assertNotIn(self.j.token, str(run.call_args))
            self.assertEqual(read_token(opt), self.j.token)
            self.assertEqual(secret.stat().st_mode & 0o777, 0o600)
            opt.remove_agent = True
            install(opt, "")
            self.assertFalse(plist.exists() or secret.exists())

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

    def test_path_reauthorization_between_polls_starts_from_new_eof(self):
        grant = dict(
            observe=True,
            sessions=True,
            tools=["ae-cli"],
            hosts=["workbuddy"],
            session_epoch="first",
        )
        c = Collector(self.j, "test", sessions=True, projects=self.root / "projects")
        c.workspace = self.work
        with patch.object(self.j, "api", return_value=grant):
            c.watch()
            # The user switched off capture and re-enabled it between two checks.
            self.put(content="during-pause")
            grant["session_epoch"] = "again"
            c.watch()
            self.put(id="after", content="allowed")
            c.watch()
        records = self.records()
        self.assertEqual([r["events"][0]["text"] for r in records], ["allowed"])
        self.assertEqual(records[0]["sessionEpoch"], "again")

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
