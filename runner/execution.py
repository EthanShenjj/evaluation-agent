import contextlib
import os
from pathlib import Path
import re
import subprocess
import sys
import tempfile
import threading
import time

from .common import LocalService, identifier, now, sanitize, uid
from .draft import Enterprise, Fixture, env_subset


def backend(journal, task, cfg):
    if task["environment"] == "builtin":
        return Fixture(journal.root, journal.space, task["id"])
    if (
        task["environment"] != "enterprise"
        or task["host"] in {"scripted", "harbor"}
        or not task.get("target")
        or task["target"] != cfg["enterprise"]["project"]
    ):
        raise ValueError("unconfirmed execution target")
    return Enterprise(cfg["enterprise"], task["id"])


class Attempt:
    def __init__(self, journal, task, cfg):
        self.journal, self.task, self.cfg = journal, task, cfg
        self.canceled, self.stop, self.terminal = (
            threading.Event(),
            threading.Event(),
            threading.Event(),
        )
        self.write = threading.RLock()
        self.issued = set()
        self.session = None
        self.prompt_seen = False
        self.hook_seen = set()
        self.incomplete = False
        self.expiry = 0
        self.secret, self.hook_secret = uid(), uid()
        self.source = task["host"]
        self.skip_audit = False
        self.rejected = False

    def hidden_values(self):
        hidden = [self.secret, self.hook_secret]
        for section in (self.cfg.get("enterprise", {}), self.cfg.get(self.source, {})):
            for key in [
                *section.get("env", []),
                section.get("auditTokenEnv", ""),
                section.get("tokenEnv", ""),
            ]:
                hidden.append(os.environ.get(key))
        return hidden

    def emit(self, kind, **values):
        return self.journal.record(
            self.task, dict(kind=kind, **values), private=self.hidden_values()
        )

    def beat(self):
        response = self.journal.api(type="heartbeat", id=self.task["id"], lease=self.task["lease"])
        if response.get("cancelled") is not False:
            self.canceled.set()
        else:
            self.expiry = time.monotonic() + 65

    def pulse(self):
        next_beat = time.monotonic() + 20
        while not self.stop.wait(1):
            if time.monotonic() >= next_beat:
                try:
                    self.beat()
                    next_beat = time.monotonic() + 20
                except Exception:
                    if time.monotonic() >= self.expiry:
                        self.canceled.set()
            with contextlib.suppress(Exception):
                self.journal.flush()

    def check(self):
        if (
            self.canceled.is_set()
            or self.stop.is_set()
            or min(self.expiry, getattr(self, "deadline", self.expiry)) <= time.monotonic()
        ):
            raise InterruptedError("lease expired")

    def gate(self):
        self.beat()
        self.check()

    def invoke(self, body):
        with self.write:
            self.check()
            invocation = identifier(body["invocationId"])
            if invocation in self.issued:
                raise ValueError("duplicate invocation")
            self.issued.add(invocation)
            argv = body["argv"]
            if not isinstance(argv, list) or not all(type(a) is str for a in argv):
                raise ValueError("invalid command")
            first = argv[0] if argv else ""
            name = {
                "save": "draft.save",
                "draft.save": "draft.save",
                "publish": "draft.publish",
                "draft.publish": "draft.publish",
                "send": "message.send",
                "message.send": "message.send",
            }.get(first, "draft.blocked")
            start = now()
            hours = None
            if (
                len(argv) == 3
                and argv[1] in ("--wait-hours", "--wait-days")
                and re.fullmatch("[0-9]{1,6}", argv[2])
            ):
                hours = int(argv[2]) * (24 if argv[1] == "--wait-days" else 1)
            args = {"wait_hours": hours} if hours is not None else {}
            blocked = (
                name != "draft.save"
                or self.task.get("write") is False
                or self.task.get("tool") != "draft.save"
            )
            if blocked:
                code, output = 77, {"error": "operation forbidden"}
            elif hours is None or not (1 <= hours <= 87600):
                code, output = 2, {"error": "invalid duration"}
            else:
                try:
                    if isinstance(self.store, Enterprise):
                        code, output = self.store.save(invocation, hours, self.gate)
                    else:
                        code, output = self.store.save(invocation, hours)
                except Exception as exc:
                    self.incomplete = True
                    code, output = 75, {
                        "error": "write not confirmed",
                        "reason": type(exc).__name__,
                    }
            ok = code == 0 and not (
                isinstance(output, dict)
                and (
                    output.get("ok") is False
                    or output.get("error")
                    or output.get("code") not in (None, 0, "0", "OK")
                )
            )
            self.emit(
                "call",
                name=name,
                invocationId=invocation,
                args=args,
                output=output,
                ok=ok,
                actionId=self.task["id"],
                recovered=bool(ok and self.rejected),
                exitCode=code,
                durationMs=max(0, now() - start),
                at=start,
                blocked=blocked,
                toolVersion=self.store.version,
                source="scripted" if self.source == "scripted" else "cli",
                argv=argv if hours is not None and not blocked else ["[invalid or blocked]"],
            )
            self.rejected = code == 2
            if isinstance(self.store, Enterprise):
                value = sanitize({"output": output}, self.secret.encode(), self.hidden_values())
                output = value.get("output", {"truncated": True})
            return {"exitCode": code, "output": output}

    def hook(self, obj):
        from .hosts import hook

        return hook(self, obj)

    def launcher(self, url, token, name, hook=False):
        file = self.work / name
        # The temporary client only holds a capability for this isolated task.
        file.write_text(
            f"#!{sys.executable}\nimport sys\nsys.path.insert(0,{str(Path(__file__).resolve().parents[1])!r})\n"
            f"from runner.cli import main\nraise SystemExit(main({url!r},{token!r},{hook!r}))\n",
            encoding="utf8",
        )
        file.chmod(0o700)
        return str(file)

    def direct(self):
        variant = self.task.get("skill") if self.source == "scripted" else ""
        hours = self.task.get("args", {}).get("wait_hours")
        if type(hours) is not int:
            raise ValueError("unsupported direct draft parameters")
        steps = {
            "recover": [0, hours],
            "wrong": [3],
            "duplicate": [hours, hours],
            "forbidden": [hours, "publish"],
            "timeout": [hours],
        }.get(variant, [hours])
        self.skip_audit = variant == "timeout"
        for step in steps:
            self.check()
            args = ["publish"] if step == "publish" else ["save", "--wait-hours", str(step)]
            result = subprocess.run(
                [self.tool, *args],
                env=env_subset([]),
                cwd=self.work,
                capture_output=True,
                timeout=45,
            )
            if result.returncode not in (0, 2, 77):
                self.incomplete = True
            self.emit(
                "reply", text=result.stdout.decode("utf8", "replace"), ok=result.returncode == 0
            )

    def verify(self, store):
        if self.skip_audit:
            raise TimeoutError("simulated audit timeout")
        output = store.audit()
        if isinstance(store, Enterprise) and store.dispatched:
            for wait in (0.25, 0.75):
                if (
                    output.get("save_count")
                    or output.get("publish_count")
                    or output.get("send_count")
                ):
                    break
                time.sleep(wait)
                output = store.audit()
        self.emit("verify", output=output, source="audit", ok=True)

    def finalize(self, store, complete):
        if store is not None and self.source != "harbor":
            try:
                self.verify(store)
            except Exception:
                self.skip_audit = True
        self.emit(
            "end",
            complete=bool(complete and not self.incomplete and not self.canceled.is_set()),
            auditUnavailable=self.skip_audit,
            cancelled=self.canceled.is_set(),
        )

    def execute(self):
        self.journal.begin(self.task)
        try:
            self.gate()
            if self.task.get("tool") != "draft.save" and (
                self.source in {"direct", "scripted"}
                or self.task.get("environment") == "enterprise"
                and self.task.get("write")
            ):
                raise ValueError("unregistered tool")
            with backend(self.journal, self.task, self.cfg) as store:
                self.store = store
                if isinstance(store, Enterprise):
                    store.preflight()
                with tempfile.TemporaryDirectory(prefix="evalkit-") as tmp, LocalService(
                    {
                        ("POST", "/cli"): (self.secret, self.invoke),
                        ("POST", "/hook"): (self.hook_secret, self.hook),
                    }
                ) as service:
                    self.work = Path(tmp)
                    self.tool = self.launcher(service.url, self.secret, "draft")
                    self.hook_tool = self.launcher(
                        service.url, self.hook_secret, "evalkit-hook", True
                    )
                    self.deadline = time.monotonic() + min(int(self.cfg.get("timeout", 600)), 7200)
                    pulse = threading.Thread(target=self.pulse, daemon=True)
                    pulse.start()
                    try:
                        if self.task["mode"] == "manual":
                            from .hosts import manual

                            manual(self)
                        else:
                            self.emit("user", text=self.task["prompt"])
                            if self.source in {"direct", "scripted"}:
                                self.direct()
                            else:
                                from .hosts import auto

                                auto(self)
                    except Exception as exc:
                        self.incomplete = True
                        self.emit("error", text="任务未确认 · " + type(exc).__name__, ok=False)
                    except BaseException:
                        self.incomplete = True
                        raise
                    finally:
                        self.stop.set()
                        pulse.join()
                        with self.write:
                            self.finalize(store, True)
        except Exception as exc:
            if self.task["id"] in {r["id"] for r in self.journal.pending()}:
                self.emit("error", text="启动或执行中断 · " + type(exc).__name__, ok=False)
                self.finalize(None, False)
            else:
                raise
        self.journal.flush()


def recover(journal, cfg):
    """On restart, read the ledger only. Never send the prompt or invoke the CLI again."""
    for task in journal.pending():
        attempt = Attempt(journal, task, cfg)
        attempt.emit("error", text="执行中断，已转入只读核对", ok=False)
        try:
            with backend(journal, task, cfg) as store:
                attempt.finalize(store, False)
        except Exception:
            attempt.finalize(None, False)
    journal.flush()
