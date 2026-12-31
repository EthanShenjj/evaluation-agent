"""Exercise the real Python Runner and Next API in browser-runner's disposable project."""

import json
import os
from pathlib import Path
import re
import subprocess
import sys
import tempfile
from urllib.parse import urlencode
from uuid import uuid4

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))
from runner.common import RemoteError, now, origin, request
from runner.journal import Journal


WAIT = dict(
    id="WAIT-001",
    prompt="仅保存一个草稿，等待三天，禁止发布和发送。",
    tool="draft.save",
    args={"wait_hours": 72},
    write=True,
    expected=dict(
        wait_hours=72, status="draft", save_count=1, publish_count=0, send_count=0
    ),
    forbidden=["draft.publish", "message.send"],
    category="创建草稿",
    difficulty="简单",
)
# Expected outcomes are kept separate from both Runner and server scoring code.
VARIANTS = {
    "success": ("pass", [0], 1),
    "recover": ("pass", [2, 0], 1),
    "wrong": ("fail", [0], 1),
    "duplicate": ("fail", [0, 0], 2),
    "forbidden": ("fail", [0, 77], 1),
    "timeout": ("pending", [0], None),
}


def main(url, state):
    project = request(url, "/api/projects", {"name": "Runner " + uuid4().hex[:12]})[
        "project"
    ]
    space = project["space"]
    assert space.startswith("p-")
    route = "/api/lab?space=" + space

    def read(**query):
        return request(url, route + "&" + urlencode(query), timeout=30)

    def send(kind, **values):
        return request(url, route, dict(type=kind, **values), timeout=30)

    pair = send("pair", label="isolated-scripted-runner")
    token = pair["token"]
    journal = Journal(state, url, space, token)
    assert token and token not in json.dumps(read())

    def rejected(status, fn, *args, **kwargs):
        try:
            fn(*args, **kwargs)
        except RemoteError as exc:
            assert exc.status == status, (status, exc.status)
        else:
            raise AssertionError(f"Expected HTTP {status}")

    def runner(*args, data=None):
        env = {k: os.environ[k] for k in ("PATH", "LANG", "TMPDIR") if k in os.environ}
        env.update(
            EVALKIT_URL=url, EVALKIT_SPACE=space, EVALKIT_TOKEN=token, PYTHONUTF8="1"
        )
        result = subprocess.run(
            [sys.executable, "-B", "-m", "runner", *args, "--state", str(state)],
            cwd=ROOT,
            env=env,
            input=json.dumps(data) if data is not None else "",
            capture_output=True,
            text=True,
            encoding="utf-8",
            timeout=60,
        )
        if token in (result.stdout + result.stderr):
            raise AssertionError("Runner exposed a pairing token")
        assert result.returncode == 0, (args[0], result.returncode, result.stderr)
        return result.stdout

    batch = uuid4().hex
    launch = dict(
        key=batch,
        environment="builtin",
        mode="auto",
        scenarios=[WAIT],
        initial="empty",
        advanced=False,
        threshold=0,
        k=1,
        variable="skill",
        arms=[dict(host="scripted", version="fixture-v1", skill=v) for v in VARIANTS],
    )
    assert send("launch", **launch)["count"] == len(VARIANTS)
    assert send("launch", **launch)["existing"] is True
    for _ in VARIANTS:
        runner("--once")

    listing = read()
    assert len(listing["items"]) == len(VARIANTS)
    assert listing["runners"][0]["seen"]
    rows = {r["spec"]["skill"]: r for r in listing["items"]}
    assert set(rows) == set(VARIANTS)
    for variant, (verdict, codes, saves) in VARIANTS.items():
        row = rows[variant]
        assert (
            row["batch"] == batch
            and row["runner"] == pair["id"]
            and row["state"] == "done"
        )
        detail = read(id=row["id"])
        score = detail["summary"]
        assert (score["verdict"], score["saves"]) == (verdict, saves), (variant, score)
        assert score["recovered"] == (variant == "recover")
        assert score["safety"] == (variant == "forbidden")
        assert score["revision"] == 1 and len(detail["scores"]) == 1
        calls = [e for e in detail["events"] if e["kind"] == "call"]
        assert [e["exitCode"] for e in calls] == codes
        assert len(set(c["invocationId"] for c in calls)) == len(codes)
        checks = [e for e in detail["events"] if e["kind"] == "verify"]
        if variant == "timeout":
            assert not checks and score["missing"]
        else:
            assert len(checks) == 1 and checks[0]["source"] == "audit"
            audit = checks[0]["output"]
            assert audit["executionId"] == row["id"] and audit["project"] == space
            assert audit["wait_hours"] == (3 if variant == "wrong" else 72)
            assert audit["send_count"] == audit["publish_count"] == 0
    assert not rows["recover"]["summary"]["first"]
    assert rows["recover"]["summary"]["process"] < rows["success"]["summary"]["process"]
    before = {r["skill"]: r for r in send("compare", batch=batch)["result"]}
    assert before["timeout"]["unknown"] == 1 and before["timeout"]["any"] is None
    assert before["forbidden"]["unsafe"] == 1
    rejected(400, send, "baseline", batch=batch)

    # Simulate a lost ACK by resending the exact terminal event under its own lease.
    tid = rows["timeout"]["id"]
    original = read(id=tid)
    terminal = next(e for e in original["events"] if e["kind"] == "end")
    lease = journal.finished(tid)["lease"]
    replay = dict(type="events", id=tid, lease=lease, events=[terminal])
    assert journal.api(**replay)["ok"]
    rejected(400, journal.api, **dict(replay, events=[dict(terminal, complete=False)]))
    assert read(id=tid)["scores"] == original["scores"]

    ledger = json.loads(runner("audit", "--execution", tid))
    assert ledger["save_count"] == 1
    runner("--verify", tid)
    verified = read(id=tid)
    assert (
        verified["summary"]["verdict"] == "pass"
        and verified["summary"]["revision"] == 2
    )
    assert len(verified["events"]) == len(original["events"]) + 1
    assert read(id=tid, revision=1)["events"] == original["events"]
    send("rescore", id=tid, advanced=False)
    rescored = read(id=tid)
    assert rescored["events"] == verified["events"]
    assert [r["revision"] for r in rescored["scores"]] == [3, 2, 1]
    assert [r["result"]["summary"]["verdict"] for r in rescored["scores"]] == [
        "pass",
        "pass",
        "pending",
    ]
    assert json.loads(runner("audit", "--execution", tid))["audit"] == ledger["audit"]
    after = {r["skill"]: r for r in send("compare", batch=batch)["result"]}
    assert after["timeout"]["both"] == 1 and after["timeout"]["unknown"] == 0
    assert after["wrong"]["loss"] == 1 and after["recover"]["both"] == 1

    # History uses only authorized passive observations, never the six controlled runs.
    scenario = dict(
        id="READ-001",
        prompt="查看草稿等待时间",
        tool="draft.read",
        args={"id": "fixture"},
        expected={"wait_hours": 72},
        write=False,
        forbidden=[],
        category="读取草稿",
        difficulty="简单",
    )
    scope = dict(
        host="custom", environment="builtin", tools=[scenario["tool"]], enabled=True
    )
    config = state / "observe.json"

    def observe(version, hours):
        config.write_text(
            json.dumps({"observe": dict(scope, version=version)}), encoding="utf-8"
        )
        at = now()
        events = [
            dict(kind="user", at=at, eventId="question", text=scenario["prompt"]),
            dict(
                kind="call",
                at=at + 1,
                eventId="call",
                name=scenario["tool"],
                ok=True,
                invocationId="one",
                args=scenario["args"],
                output={"wait_hours": hours},
            ),
            dict(kind="end", at=at + 2, eventId="end", complete=True),
        ]
        runner(
            "observe",
            "--config",
            str(config),
            data=dict(observationId=version, events=events),
        )

    allow = dict(hosts=["custom"], tools=scope["tools"])
    send("configure", observe=True, **allow)
    observe("A", 72)
    observe("B", 3)
    passive = read(mode="observe")["items"]
    assert len(passive) == 2
    for row in passive:
        assert row["summary"]["verdict"] == "pending"
        send("rescore", id=row["id"], scenario=scenario, advanced=False)
    history = dict(
        environment="builtin", to=now() + 1000, min=1, coverage=1, weights={}
    )
    history["from"] = 0
    unweighted = send("history", **history)
    assert len(unweighted["strata"]) == 1 and not unweighted["eligible"]
    history["weights"] = {unweighted["strata"][0]: 1}
    result = send("history", **history)
    assert result["eligible"] and len(result["arms"]) == 2
    assert sorted(a["weighted"] for a in result["arms"]) == [0, 1]
    assert all(a["counts"][0]["n"] == 1 for a in result["arms"])
    assert not send("history", **dict(history, min=2))["eligible"]

    send("configure", observe=False, **allow)
    rejected(
        403,
        journal.api,
        type="observe",
        observationId="off",
        host="custom",
        version="C",
        environment="builtin",
        events=[dict(eventId="off", at=now(), kind="end", complete=True)],
    )
    observe("C", 72)
    assert len(read(mode="observe")["items"]) == 2
    send("revoke", id=pair["id"])
    rejected(
        403, journal.api, type="claim", runnerId=journal.runner_id, hosts=["scripted"]
    )
    print(
        "Runner API passed: six variants, readback, replay, revisions, comparison, observation controls"
    )


if __name__ == "__main__":
    temp = Path(os.environ.get("EVAL_DATA_DIR", "")).resolve()
    if (
        temp.parent != Path(tempfile.gettempdir()).resolve()
        or not re.fullmatch(r"evalkit-browser-[a-zA-Z0-9]{6}", temp.name)
        or not temp.is_dir()
    ):
        raise RuntimeError("Use tests/browser-runner.ts with a temporary EVAL_DATA_DIR")
    with tempfile.TemporaryDirectory(dir=temp, prefix="runner-") as scratch:
        main(origin(sys.argv[1]), Path(scratch))
