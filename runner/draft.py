"""Built-in WAIT-001 draft fixture and adapter for a pinned enterprise test CLI."""

import contextlib
import json
import os
from pathlib import Path
import re
import sqlite3
import subprocess
import tempfile
from urllib.parse import urlencode

from .common import LocalService, identifier, now, origin, request, uid


class DraftStore:
    """Separate authoritative ledger. Agent replies and scoring never populate these rows."""

    def __init__(self, path):
        self.path = path
        with contextlib.closing(sqlite3.connect(path)) as db:
            db.execute(
                """CREATE TABLE IF NOT EXISTS drafts(
                       project TEXT, execution TEXT, invocation TEXT, resource TEXT,
                       hours INTEGER, created INTEGER, PRIMARY KEY(project,execution,invocation))"""
            )

    def save(self, project, execution, invocation, hours):
        identifier(invocation)
        if type(hours) is not int or not (1 <= hours <= 87600):
            raise ValueError("wait hours")
        with contextlib.closing(sqlite3.connect(self.path)) as db, db:
            db.execute(
                "INSERT OR IGNORE INTO drafts VALUES(?,?,?,?,?,?)",
                (project, execution, invocation, uid(), hours, now()),
            )
            resource, saved = db.execute(
                "SELECT resource,hours FROM drafts WHERE project=? AND execution=? AND invocation=?",
                (project, execution, invocation),
            ).fetchone()
            if saved != hours:
                raise ValueError("invocation conflict")
            return {"resourceId": resource, "wait_hours": saved, "status": "draft"}

    def audit(self, project, execution):
        with contextlib.closing(sqlite3.connect(self.path)) as db:
            rows = db.execute(
                "SELECT resource,invocation,hours,created FROM drafts WHERE project=? AND execution=? ORDER BY rowid",
                (project, execution),
            ).fetchall()
        # This fixture has no operation capable of dispatch or publication.
        return dict(
            project=project,
            executionId=execution,
            resourceId=rows[-1][0] if rows else "",
            status="draft" if rows else "absent",
            wait_hours=rows[-1][2] if rows else 0,
            save_count=len(rows),
            send_count=0,
            publish_count=0,
            verifiedAt=now(),
            audit=[dict(resourceId=r, invocationId=i, wait_hours=h, at=at) for r, i, h, at in rows],
        )

    def reset(self, project, execution):
        with contextlib.closing(sqlite3.connect(self.path)) as db, db:
            return db.execute(
                "DELETE FROM drafts WHERE project=? AND execution=?", (project, execution)
            ).rowcount


class Fixture:
    version = "builtin-1"

    def __init__(self, directory, project, execution):
        self.store = DraftStore(directory / "drafts.sqlite")
        self.project, self.execution = project, execution
        self.write_token, self.read_token = uid(), uid()
        self.service = LocalService(
            {
                ("POST", "/draft"): (
                    self.write_token,
                    lambda body: self.store.save(
                        project, execution, body["invocationId"], body["wait_hours"]
                    ),
                ),
                ("GET", "/audit"): (
                    self.read_token,
                    lambda _: self.store.audit(project, execution),
                ),
            }
        )

    def __enter__(self):
        self.service.__enter__()
        return self

    def __exit__(self, *args):
        self.service.__exit__(*args)

    def audit(self):
        return request(self.service.url, "/audit", token=self.read_token)

    def save(self, invocation, hours):
        value = request(
            self.service.url,
            "/draft",
            {"invocationId": invocation, "wait_hours": hours},
            token=self.write_token,
        )
        return 0, value


def env_subset(keys):
    """Explicit pass-through only. Never send EvalKit credentials into a child process."""
    env = {"PATH": "/usr/local/bin:/opt/homebrew/bin:/usr/bin:/bin", "LANG": "en_US.UTF-8"}
    for key in keys:
        if not isinstance(key, str) or not re.fullmatch(r"[A-Z][A-Z_0-9]*", key):
            raise ValueError("invalid environment key")
        if key.startswith(("EVALKIT_", "LD_", "DYLD_", "PYTHON", "NODE_")) or key in {
            "PATH",
            "HOME",
            "SHELL",
            "BASH_ENV",
            "ENV",
        }:
            raise ValueError("unsafe environment key")
        env[key] = os.environ[key]
    return env


def program(path):
    p = Path(path)
    if not p.is_absolute() or not p.is_file() or not os.access(p, os.X_OK):
        raise ValueError("expected a locally configured absolute executable path")
    return str(p.resolve(strict=True))


class Enterprise(contextlib.AbstractContextManager):
    """Only the operator-defined draft command is permitted. The web payload never supplies argv."""

    def __exit__(self, *args):
        return False

    def __init__(self, cfg, execution):
        self.cfg = cfg
        self.execution = identifier(execution)
        self.dispatched = False
        self.project = identifier(cfg["project"])
        if cfg.get("confirmedSandbox") != self.project or cfg.get("draftOnly") is not True:
            raise ValueError("isolated project and draft-only permissions required")
        self.binary = program(cfg["program"])
        self.url = origin(cfg["auditOrigin"], remote=True)
        self.audit_token = os.environ[cfg["auditTokenEnv"]]
        if (
            not self.audit_token
            or cfg["auditTokenEnv"].startswith("EVALKIT_")
            or cfg["auditTokenEnv"] in cfg.get("env", [])
        ):
            raise ValueError("separate audit credential required")
        self.env = env_subset(cfg.get("env", []))
        self.args = cfg["saveArgs"]
        permitted = {
            "draft",
            "canvas",
            "save",
            "draft.save",
            "--project",
            "--project-id",
            "--wait-hours",
            "--invocation",
            "--execution",
            "--invocation-id",
            "--execution-id",
            "--idempotency-key",
            "--draft-only",
            "--json",
            "{hours}",
            "{project}",
            "{execution}",
            "{invocation}",
        }
        if (
            not isinstance(self.args, list)
            or not ({"save", "draft.save"} & set(self.args))
            or not set(("{hours}", "{project}", "{execution}", "{invocation}")).issubset(self.args)
            or not set(self.args).issubset(permitted)
        ):
            raise ValueError("allowlisted argument template required")
        self.version = cfg["version"]
        if not isinstance(self.version, str) or not self.version:
            raise ValueError("missing pinned CLI version")

    def _execute(self, argv):
        with tempfile.TemporaryDirectory() as cwd:
            proc = subprocess.run(
                [self.binary, *argv],
                cwd=cwd,
                env={**self.env, "HOME": cwd},
                stdin=subprocess.DEVNULL,
                capture_output=True,
                timeout=20,
            )
            if len(proc.stdout) > 262144:
                raise ValueError("enterprise response too large")
            return proc.returncode, proc.stdout.decode("utf-8", errors="replace").strip()

    def audit(self):
        params = urlencode(dict(project=self.project, executionId=self.execution))
        out = request(self.url, "/audit?" + params, token=self.audit_token, remote=True, timeout=6)
        if (
            out.get("project") != self.project
            or out.get("executionId") != self.execution
            or out.get("isolated") is not True
            or not all(
                type(out.get(key)) is int and out[key] >= 0
                for key in ("save_count", "send_count", "publish_count")
            )
        ):
            raise ValueError("sandbox audit does not match")
        return out

    def preflight(self):
        code, version = self._execute(["--version"])
        initial = self.audit()
        if (
            code
            or version != self.version
            or any(initial[k] for k in ("save_count", "send_count", "publish_count"))
        ):
            raise ValueError("sandbox not clean or CLI version changed")

    def save(self, invocation, hours, guard):
        if self.dispatched:
            # A prior process may have written even if it timed out and reads are still stale.
            raise RuntimeError("enterprise save already dispatched; read-only audit required")
        self.preflight()
        guard()
        self.dispatched = True
        args = {
            "{hours}": str(hours),
            "{project}": self.project,
            "{execution}": self.execution,
            "{invocation}": identifier(invocation),
        }
        code, output = self._execute([args.get(a, a) for a in self.args])
        try:
            payload = json.loads(output)
        except ValueError:
            payload = {"unparsed": True}
        return code, payload
