"""Explicitly scoped, read-only collectors. Never run a captured command."""

import json
from pathlib import Path
import shlex
import sys

from .common import fingerprint, now, uid
from .hosts import mcp


def approved_tools(journal, scope):
    """Require both local consent and the current project grant for this host."""
    if (
        scope.get("enabled") is not True
        or not isinstance(scope.get("tools"), list)
        or scope.get("space", journal.space) != journal.space
    ):
        return set()
    grant = journal.api(type="scope")
    if (
        grant.get("observe") is not True
        or not isinstance(grant.get("hosts"), list)
        or scope.get("host") not in grant["hosts"]
        or not isinstance(grant.get("tools"), list)
    ):
        return set()
    return set(grant["tools"]).intersection(scope["tools"])


def project_hook(scope, obj):
    """Extract from an authorized project hook. A text command alone is not execution evidence."""
    workspace = Path(scope["workspace"])
    if (
        not workspace.is_absolute()
        or not obj.get("cwd")
        or Path(obj["cwd"]).resolve() != workspace.resolve()
    ):
        raise ValueError("hook workspace mismatch")
    sid = obj.get("session_id")
    if not isinstance(sid, str) or not sid:
        raise ValueError("hook has no session")
    phase = obj.get("hook_event_name")
    at = obj.get("at", now())
    event_id = obj.get("event_id") or obj.get("tool_use_id")
    key = fingerprint([phase, sid, event_id or uid()])
    meta = {"at": at, "source": "hook", "eventId": key, "sessionId": sid}
    if phase == "UserPromptSubmit":
        events = [dict(kind="user", text=obj.get("prompt", obj.get("user_prompt", "")), **meta)]
    elif phase == "Stop":
        events = [dict(kind="reply", text=obj.get("last_assistant_message", ""), **meta)]
        if obj.get("stop_hook_active") is not True:
            events.append(
                dict(kind="end", at=at, source="hook", eventId=key + "-stop", complete=False)
            )
    elif phase == "McpCall":
        events = [dict(kind="mcp", **mcp(obj), **meta)]
    elif phase in ("PreToolUse", "PostToolUse", "PostToolUseFailure"):
        name = obj.get("tool_name")
        if name in ("Bash", "RunCommand"):
            argv = shlex.split(obj.get("tool_input", {}).get("command", ""))
            if not argv or argv[0] not in scope.get("programs", []):
                return None
            # Shell text could include another command. Keep only the approved executable.
            events = [
                dict(
                    kind="reply",
                    phase=phase,
                    actionId=obj.get("tool_use_id") or key,
                    output={"program": argv[0], "status": "shell-only"},
                    **meta
                )
            ]
        elif name in scope["tools"]:
            fields = {}
            if phase != "PreToolUse":
                fields["output"] = obj.get("tool_response")
                if phase == "PostToolUseFailure":
                    fields["ok"] = False
                elif type(obj.get("ok")) is bool:
                    fields["ok"] = obj["ok"]
            events = [
                dict(
                    kind="call",
                    name=name,
                    invocationId=obj["tool_use_id"],
                    args=obj.get("tool_input", {}),
                    **fields,
                    **meta
                )
            ]
        else:
            return None
    else:
        return None
    return {"observationId": sid, "events": events}


def capture(journal, scope, obj, *, private=()):
    if scope.get("enabled") is not True:
        return 0
    if str(scope["host"]) not in {"custom", "workbuddy", "trae", "codex", "claude", "direct"}:
        raise ValueError("unauthorized host")
    if scope["environment"] not in ("builtin", "enterprise") or not scope.get("tools"):
        raise ValueError("missing observation scope")
    task = {
        key: scope[key]
        for key in ("host", "version", "environment", "target", "skill", "cohort")
        if key in scope
    }
    if not isinstance(obj["observationId"], str) or not obj["observationId"]:
        raise ValueError("missing observation id")
    task["id"] = "obs-" + fingerprint([task, obj["observationId"]])
    events = obj["events"]
    if not isinstance(events, list) or len(events) > 1000:
        raise ValueError("invalid observation")
    for event in events:
        kind = event["kind"]
        if kind not in {"user", "reply", "end", "error", "skill", "mcp", "call"}:
            raise ValueError("invalid observation type")
        if kind in {"call", "mcp"} and event["name"] not in scope["tools"]:
            raise ValueError("outside tool scope")
        if kind == "mcp":
            mcp(event)
        if type(event.get("at")) not in (int, float) or event["at"] < 0:
            raise ValueError("timestamp required")
        if not isinstance(event.get("eventId"), str) or not 0 < len(event["eventId"]) <= 160:
            raise ValueError("event identity required")
    return sum(journal.record(task, event, observation=True, private=private) for event in events)


def ingest(journal, cfg, opt):
    scope = cfg.get("observe", {})
    allowed = approved_tools(journal, scope)
    if not allowed:
        return
    scope = dict(scope, tools=sorted(allowed))
    if opt.file:
        with opt.file.open("rb") as handle:
            blob = handle.read(4 * 1024**2 + 1)
    else:
        blob = sys.stdin.buffer.read(4 * 1024**2 + 1)
    if len(blob) > 4 * 1024**2:
        raise ValueError("input too large")
    data = json.loads(blob)
    if opt.action == "hook":
        data = project_hook(scope, data)
    if data is not None:
        capture(journal, scope, data)
        journal.flush()
