"""Use python3 -m runner --help for local task and observation entry points."""

import argparse
import json
import os
from pathlib import Path
import sys
import time
from .common import RemoteError, identifier
from .draft import DraftStore
from .execution import Attempt, backend, recover
from .journal import Journal


def run(argv=None):
    parser = argparse.ArgumentParser(
        description="本地 EvalKit 执行器，凭据只从 EVALKIT_TOKEN 环境变量读取"
    )
    parser.add_argument(
        "action", nargs="?", choices=("run", "observe", "hook", "reset", "audit"), default="run"
    )
    parser.add_argument("--url", default=os.environ.get("EVALKIT_URL", "http://127.0.0.1:3000"))
    parser.add_argument("--space", default=os.environ.get("EVALKIT_SPACE", "local"))
    parser.add_argument("--state", type=Path, default=Path(".evalkit/runner"))
    parser.add_argument("--config", type=Path)
    parser.add_argument("--once", action="store_true", help="领取至多一个任务")
    parser.add_argument("--execution", help="仅供内置测试环境清理和审计")
    parser.add_argument("--verify", help="仅补查已完成任务的业务审计并回传")
    parser.add_argument("--file", type=Path, help="读取已授权的观测事件")
    opt = parser.parse_args(argv)
    os.umask(0o077)
    cfg = json.loads(opt.config.read_text(encoding="utf8")) if opt.config else {}
    passive = opt.action in {"observe", "hook"}
    journal = Journal(
        opt.state, opt.url, opt.space, os.environ.get("EVALKIT_TOKEN", ""), passive=passive
    )
    if opt.verify:
        if opt.action != "run":
            raise ValueError("verify is read-only")
        task = journal.finished(opt.verify)
        with backend(journal, task, cfg) as store:
            Attempt(journal, task, cfg).verify(store)
        journal.flush()
        print("已补查并回传审计", flush=True)
        return
    if passive:
        from .observe import ingest

        if opt.action == "hook":
            try:
                ingest(journal, cfg, opt)
            except Exception:
                print("EvalKit 未接收本次 Hook", file=sys.stderr)
        else:
            ingest(journal, cfg, opt)
        return
    with journal.exclusive():
        if opt.action in {"reset", "audit"}:
            store = DraftStore(journal.root / "drafts.sqlite")
            fn = store.audit if opt.action == "audit" else store.reset
            print(json.dumps(fn(journal.space, identifier(opt.execution))))
            return
        hosts = cfg.get("hosts", ["direct", "scripted"])
        if (
            not isinstance(hosts, list)
            or not hosts
            or not set(hosts)
            <= {"direct", "scripted", "codex", "claude", "workbuddy", "trae", "custom", "harbor"}
        ):
            raise ValueError("invalid hosts")
        environments = ["builtin"]
        if cfg.get("enterprise"):
            target = cfg["enterprise"]
            if (
                not target.get("project")
                or target.get("confirmedSandbox") != target["project"]
                or target.get("draftOnly") is not True
            ):
                raise ValueError("enterprise project confirmation required")
            environments.append("enterprise")
        delay = 1
        print(f"Runner {journal.runner_id} · {journal.space} · {','.join(hosts)}", flush=True)
        while True:
            try:
                recover(journal, cfg)
                task = journal.api(
                    type="claim", runnerId=journal.runner_id, hosts=hosts, environments=environments
                )["task"]
                if task:
                    if task["host"] not in hosts or task["environment"] not in environments:
                        raise ValueError("unregistered host or environment")
                    print(f"领取 {identifier(task['id'])} · {task['host']}", flush=True)
                    Attempt(journal, task, cfg).execute()
                    print(f"回执已确认 {task['id']}", flush=True)
                    delay = 1
                if opt.once:
                    return
                if task:
                    continue
            except Exception as exc:
                if opt.once or (isinstance(exc, RemoteError) and exc.status in (401, 403)):
                    raise
                print(f"同步失败 · {type(exc).__name__}，退避后重试", file=sys.stderr)
            time.sleep(delay)
            delay = min(delay * 2, 10)


if __name__ == "__main__":
    try:
        run()
    except KeyboardInterrupt:
        sys.exit(130)
    except Exception as exc:
        print(
            f"Runner 失败 · {exc if isinstance(exc,RemoteError) else type(exc).__name__}，请检查令牌、服务和配置。",
            file=sys.stderr,
        )
        sys.exit(2)
