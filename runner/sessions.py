"""Host-neutral, scoped task reconstruction. IDs, never wall-clock adjacency, join receipts."""

from collections import OrderedDict
from dataclasses import dataclass, field
import hashlib
import hmac
import re

from .common import encode, now


def valid_id(value):
    return isinstance(value, str) and bool(re.fullmatch(r"[\w.:-]{1,160}", value))


@dataclass
class Record:
    session: str
    id: str
    parent: str
    at: int
    kind: str = "bridge"
    request: str = ""
    message: str = ""
    signatures: tuple = ()
    call: str = ""
    name: str = ""
    text: str = ""
    final: bool = False
    cancelled: bool = False
    truncated: bool = False
    expected: int = 0
    ok: bool | None = None
    commands: tuple = ()
    evidence: dict = field(default_factory=dict)


@dataclass
class Task:
    key: str
    session: str
    turn: str
    waiting: bool = False
    closed: bool = False
    last: int = 0
    pending: set = field(default_factory=set)


class SessionLinker:
    """The source supplies normalized records. Receipts may arrive before or after JSONL."""

    def __init__(self, journal, scope, workspace, verify=None, *, replay=False):
        self.journal = journal
        self.scope = scope
        self.workspace = str(workspace)
        self.verify = verify
        self.replay = replay
        self.saved = 0
        self.parents = OrderedDict()
        self.calls = OrderedDict()
        self.orphans = OrderedDict()
        self.messages = OrderedDict()
        self.candidates = OrderedDict()
        self.tasks = OrderedDict()
        self.invalid = set()
        self.links = 0
        self.gaps = 0

    def alias(self, *parts):
        return hmac.new(
            self.journal.seed, encode([self.scope["host"], self.workspace, *parts]), hashlib.sha256
        ).hexdigest()[:32]

    def emit(self, t, kind, ident, at, *, origin=None, **data):
        event = dict(
            kind=kind,
            eventId=self.alias("event", t.key, ident),
            at=at,
            source="session",
            turnId=origin or t.turn,
            **data,
        )
        self.save(t, event)

    def save(self, t, event):
        spec = {k: self.scope[k] for k in ("host", "environment", "version")}
        spec.update(id="session-" + t.key, session=t.session, cohort="会话评测")
        if self.scope.get("sessionEpoch"):
            spec["sessionEpoch"] = self.scope["sessionEpoch"]
        t.last = max(t.last, event["at"])
        if self.replay and self.journal.known(spec["id"], event["eventId"]):
            return False
        saved = self.journal.record(spec, event, observation=True)
        self.saved += int(saved)
        return saved

    def end(self, t, ident, at, complete, cancelled=False):
        self.emit(
            t,
            "end",
            ident,
            at,
            complete=complete and not t.pending and not t.waiting,
            cancelled=cancelled,
            waiting=t.waiting,
        )
        t.closed = True

    def close(self):
        for t in self.tasks.values():
            if not t.closed:
                self.end(t, "interrupted-" + t.turn, max(now(), t.last), False)

    def bounded(self, store, key, value, limit):
        store[key] = value
        if len(store) > limit:
            store.popitem(last=False)

    def add(self, r):
        if r is None:
            self.gaps += 1
            return
        sid = self.alias("session", r.session)
        row = (sid, r.id)
        if row in self.parents:
            return
        parent = self.parents.get((sid, r.parent))
        t = parent[0] if parent else None
        turn = parent[1] if parent else None
        pair = (sid, r.call)
        if r.kind == "user":
            turn = self.alias("turn", sid, r.id)
            # A new request creates a new task except for an explicit clarification.
            resume = bool(
                t
                and t.turn == parent[1]
                and t.waiting
                and not re.match(
                    r"^(?:新任务|另一个任务|换个话题|重新开始|new task|另外[，,]|接下来请)",
                    r.text,
                    re.I,
                )
            )
            if not resume:
                key = self.alias("task", sid, r.id)
                t = Task(key, sid, turn)
                if len(self.tasks) >= 2048:
                    _, old = self.tasks.popitem(last=False)
                    if not old.closed:
                        self.end(old, "limit-" + old.turn, max(now(), old.last), False)
                self.tasks[key] = t
            t.turn = turn
            t.waiting = t.closed = False
            self.emit(
                t, "user", r.id, r.at, text=r.text, continuation=resume, truncated=r.truncated
            )
        elif r.kind == "result" and pair in self.calls:
            task, origin, call = self.calls[pair]
            if (
                (t and t is not task)
                or pair in self.invalid
                or (r.name and call.kind == "shell" and r.name != call.name)
            ):
                self.gaps += 1
                return
            t, turn = task, origin
            t.pending.discard(r.call)
            if "facts" in r.evidence and "query" not in call.evidence:
                r.evidence.pop("facts")
            self.emit(
                t,
                call.kind,
                r.id,
                r.at,
                actionId=self.alias("action", *pair),
                phase="result",
                origin=turn,
                name=call.name,
                **(
                    {"output": r.evidence}
                    if r.evidence and call.kind == "shell" and call.expected
                    else {}
                ),
                **({"ok": r.ok} if r.ok is not None else {}),
            )
        elif not t:
            return
        elif r.kind == "reply":
            self.emit(
                t,
                "reply",
                r.id,
                r.at,
                origin=turn,
                text=r.text,
                truncated=r.truncated,
                final=r.final,
            )
            if turn == t.turn and (r.final or r.cancelled):
                t.waiting = t.waiting or bool(
                    re.search(
                        r"(?:[？?]$|请(?:补充|确认|提供|选择)|需要你(?:补充|确认|提供))", r.text
                    )
                )
                self.end(t, "end-" + r.id, r.at, r.final, r.cancelled)
        elif r.kind in ("shell", "skill"):
            if pair in self.calls:
                self.invalid.add(pair)
                for affected in (self.calls[pair][0], t):
                    self.emit(
                        affected,
                        "error",
                        "conflict-" + r.id,
                        r.at,
                        text="宿主调用号重复，关联不可信",
                    )
                return
            t.closed = False
            t.waiting = False
            t.pending.add(r.call)
            self.bounded(self.calls, pair, (t, turn, r), 24000)
            if r.kind == "shell" and r.request and r.message:
                for signature in set(r.signatures):
                    key = (sid, r.request, r.message, signature)
                    # One response can schedule parallel Bash tools with identical argv.
                    # Such a signature cannot identify which tool actually ran.
                    self.bounded(
                        self.messages, key, pair if key not in self.messages else None, 24000
                    )
            self.emit(
                t,
                r.kind,
                r.id,
                r.at,
                actionId=self.alias("action", *pair),
                phase="request",
                origin=turn,
                name=r.name,
                expected=r.expected,
                **({"commands": list(r.commands)} if r.commands else {}),
                **({"query": r.evidence["query"]} if "query" in r.evidence else {}),
            )
            for receipt in self.orphans.pop(pair, []):
                self.attach(pair, receipt)
        elif r.kind == "question":
            t.waiting = True
        self.bounded(self.parents, row, (t, turn), 100000)

    def receipt(self, context, event):
        if not valid_id(context.get("session")):
            return
        sid = self.alias("session", context["session"])
        incoming = (context, event)
        if not valid_id(context.get("call")):
            if all(valid_id(context.get(k)) for k in ("request", "message", "signature")):
                self.bounded(self.candidates, event["eventId"], (sid, incoming), 512)
            return
        pair = (sid, context["call"])
        if pair in self.invalid:
            return
        if pair in self.calls:
            self.attach(pair, incoming)
        else:
            items = self.orphans.get(pair, [])
            if len(items) < 64:
                items.append(incoming)
                self.bounded(self.orphans, pair, items, 256)

    def resolve_messages(self):
        # Wait for the host's tool result so parallel tool declarations are known.
        for ident, (sid, incoming) in list(self.candidates.items()):
            c, event = incoming
            pair = self.messages.get((sid, c["request"], c["message"], c["signature"]))
            if not pair or pair not in self.calls:
                continue
            task, _, call = self.calls[pair]
            if call.call in task.pending:
                continue
            self.candidates.pop(ident)
            self.attach(pair, incoming)

    def attach(self, pair, incoming):
        context, event = incoming
        t, turn, call = self.calls[pair]
        if call.kind != "shell" or pair in self.invalid:
            return
        if (call.request and context.get("request") and call.request != context["request"]) or (
            call.message and context.get("message") and call.message != context["message"]
        ):
            self.emit(
                t,
                "error",
                "mismatch-" + event["eventId"],
                event["at"],
                text="请求标识冲突，未合并 CLI",
            )
            return
        item = dict(
            event,
            turnId=turn,
            actionId=self.alias("action", *pair),
            link="session+call" if context.get("call") else "session+request+message+argv",
        )
        if valid_id(context.get("request")):
            item["requestId"] = self.alias("request", pair[0], context["request"])
        if valid_id(context.get("message")):
            item["messageId"] = self.alias("message", pair[0], context["message"])
        if self.save(t, item):
            self.links += 1
            if self.verify:
                self.verify(t, item)
