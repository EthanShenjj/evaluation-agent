"""A durable inbox of dispatch intents and an ordered redacted outbox."""

import contextlib
import fcntl
import hashlib
import hmac
import json
from pathlib import Path
import sqlite3
import threading

from .common import (
    RemoteError,
    encode,
    fingerprint,
    identifier,
    now,
    origin,
    request,
    sanitize,
    uid,
)


class Journal:
    def __init__(self, directory, url, space, token, *, timeout=10, passive=False):
        self.url = origin(url)
        self.space = identifier(space)
        if not token:
            raise ValueError("missing EVALKIT_TOKEN")
        self.token = token
        self.timeout = timeout
        if passive:
            # Never flush the dispatcher's lease queue or another observation identity's payloads.
            directory = Path(directory) / "capture" / fingerprint(token)[:24]
        self.root = Path(directory).resolve() / fingerprint([self.url, self.space])[:20]
        self.root.mkdir(parents=True, exist_ok=True, mode=0o700)
        self.root.chmod(0o700)
        self.path = self.root / "queue.sqlite"
        self.sending = threading.Lock()
        with self.db() as db:
            db.executescript(
                """
                CREATE TABLE IF NOT EXISTS identity (id TEXT PRIMARY KEY, seed TEXT);
                CREATE TABLE IF NOT EXISTS runs (id TEXT PRIMARY KEY, lease TEXT, host TEXT,
                    environment TEXT, state TEXT, target TEXT);
                CREATE TABLE IF NOT EXISTS queue (seq INTEGER PRIMARY KEY, task TEXT,
                    event TEXT, message BLOB, hash TEXT, disposition TEXT DEFAULT 'queued',
                    UNIQUE(task,event));
            """
            )
            db.execute("INSERT OR IGNORE INTO identity VALUES ('local',?)", (uid(),))
            self.seed = db.execute("SELECT seed FROM identity").fetchone()[0].encode()
        self.path.chmod(0o600)
        self.runner_id = "runner-" + hashlib.sha256(self.seed).hexdigest()[:16]

    @contextlib.contextmanager
    def db(self):
        with contextlib.closing(sqlite3.connect(self.path, timeout=5)) as db, db:
            db.row_factory = sqlite3.Row
            yield db

    @contextlib.contextmanager
    def exclusive(self):
        with (self.root / "runner.lock").open("a") as lock:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
            yield

    def api(self, **body):
        return request(
            self.url, "/api/lab?space=" + self.space, body, token=self.token, timeout=self.timeout
        )

    def known(self, task, event):
        # Replay reconstructs parent relationships locally, never replacing a delivered fact.
        with self.db() as db:
            return (
                db.execute(
                    "SELECT 1 FROM queue WHERE task=? AND event=? AND disposition IN ('queued','sent')",
                    (task, event),
                ).fetchone()
                is not None
            )

    def begin(self, task):
        # A duplicate claim or stale lease can never dispatch the same task twice.
        with self.db() as db:
            db.execute(
                "INSERT INTO runs VALUES(?,?,?,?,'intent',?)",
                (
                    identifier(task["id"]),
                    task["lease"],
                    identifier(task["host"]),
                    task["environment"],
                    task.get("target"),
                ),
            )

    def pending(self):
        with self.db() as db:
            return [dict(r) for r in db.execute("SELECT * FROM runs WHERE state='intent'")]

    def finished(self, tid):
        with self.db() as db:
            row = db.execute(
                "SELECT * FROM runs WHERE id=? AND state='finished'", (identifier(tid),)
            ).fetchone()
            if not row or not row["lease"] or row["host"] == "harbor":
                raise ValueError("not a locally completed draft task")
            return dict(row)

    def record(self, task, event, observation=False, private=()):
        tid = identifier(task["id"])
        event = dict(event)
        event.setdefault("eventId", uid())
        event.setdefault("at", now())
        event.setdefault("source", task["host"])
        salt = hmac.new(self.seed, tid.encode(), hashlib.sha256).digest()
        event = sanitize(event, salt, (self.token, task.get("lease"), *private))
        if observation:
            message = dict(
                type="observe",
                observationId=tid,
                host=task["host"],
                version=task["version"],
                environment=task["environment"],
                events=[event],
            )
            message.update(
                {
                    k: task[k]
                    for k in ("target", "skill", "cohort", "session", "sessionEpoch")
                    if k in task
                }
            )
        else:
            message = dict(type="events", id=tid, lease=task["lease"], events=[event])
        with self.db() as db:
            db.execute("BEGIN IMMEDIATE")
            digest = fingerprint(message)
            row = db.execute(
                "SELECT hash,disposition FROM queue WHERE task=? AND event=?",
                (tid, event["eventId"]),
            ).fetchone()
            if row and row["disposition"] == "denied" and message.get("sessionEpoch"):
                # Only a freshly read event can fill a rejected row. Never replay its old payload.
                db.execute(
                    "UPDATE queue SET message=?,hash=?,disposition='queued' WHERE task=? AND event=?",
                    (encode(message), digest, tid, event["eventId"]),
                )
                return True
            if row:
                if row[0] != digest:
                    raise ValueError("event id conflict")
                return False
            if not observation:
                run = db.execute("SELECT * FROM runs WHERE id=?", (tid,)).fetchone()
                if (
                    not run
                    or (run["state"] != "intent" and event["kind"] != "verify")
                    or run["lease"] != task["lease"]
                ):
                    raise ValueError("execution no longer active")
                if event["kind"] == "end":
                    db.execute("UPDATE runs SET state='finished' WHERE id=?", (tid,))
            db.execute(
                "INSERT INTO queue(task,event,message,hash) VALUES(?,?,?,?)",
                (tid, event["eventId"], encode(message), digest),
            )
        return True

    def flush(self, max_batches=None):
        # Batch only contiguous records with identical scope and lease. Delete payload after ACK.
        with self.sending:
            while max_batches is None or max_batches > 0:
                if max_batches is not None:
                    max_batches -= 1
                with self.db() as db:
                    rows = db.execute(
                        "SELECT * FROM queue WHERE disposition='queued' ORDER BY seq LIMIT 128"
                    ).fetchall()
                if not rows:
                    return
                header = json.loads(rows[0]["message"])
                header.pop("events")
                seqs, events, size = [], [], 0
                for row in rows:
                    item = json.loads(row["message"])
                    chunk = item.pop("events")
                    if item != header or size + len(row["message"]) > 3 * 1024**2:
                        break
                    # Another process can replace a denied row during this HTTP request.
                    seqs.append((row["seq"], row["hash"]))
                    events.extend(chunk)
                    size += len(row["message"])
                try:
                    ack = self.api(**header, events=events)
                    if ack.get("ok") is not True:
                        raise RuntimeError("no delivery confirmation")
                except RemoteError as err:
                    denied_observation = header.get("type") == "observe" and err.status == 403
                    if err.status not in (409, 410, 413, 422) and not denied_observation:
                        raise
                    # Quarantine permanently rejected messages. Keep only event IDs and hashes.
                    state = "denied" if denied_observation and header.get("session") else "rejected"
                    with self.db() as db:
                        db.executemany(
                            "UPDATE queue SET disposition=?,message=NULL "
                            "WHERE seq=? AND hash=? AND disposition='queued'",
                            [(state, seq, digest) for seq, digest in seqs],
                        )
                    if denied_observation:
                        continue
                    raise
                with self.db() as db:
                    db.executemany(
                        "UPDATE queue SET disposition='sent',message=NULL "
                        "WHERE seq=? AND hash=? AND disposition='queued'",
                        seqs,
                    )
