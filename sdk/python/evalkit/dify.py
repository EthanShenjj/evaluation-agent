"""Observe Dify Agent, Chatflow or Workflow streams without changing caller events."""

import json
from . import Span
from ._integration import unpack, usage
from ._export import log


def _decode(raw):
    if isinstance(raw, bytes):
        raw = raw.decode()
    if isinstance(raw, str):
        if not raw.startswith("data:"):
            return
        raw = json.loads(raw[5:])
    return raw if isinstance(raw, dict) and raw.get("event") else None


class _Stream:
    def __init__(self, name):
        self.name = name
        self.root = None
        self.steps = {}
        self.answer = ""
        self.paused = False

    def observe(self, raw):
        try:
            self.update(raw)
        except Exception:
            if self.root:
                self.root.data["partial"] = True
            log.warning("EvalKit skipped an invalid Dify event")

    def update(self, raw):
        if self.root and "endMs" in self.root.data:
            return
        d = _decode(raw)
        if not d or d["event"] == "ping":
            return
        event = d["event"]
        if self.root is None:
            source = d.get("workflow_run_id") or d.get("task_id") or d.get("message_id")
            self.root = Span(self.name, "agent", None, d.get("conversation_id"), source, None, None)
            self.root.trace["platform"] = "Dify"
            self.root.publish()
        root = self.root
        info = d.get("data") or {}
        if event == "workflow_paused":
            self.paused = True
            root.publish("paused")
        elif event == "error":
            self.finish("error", d.get("message"))
        elif event in ("workflow_started", "node_started", "node_finished"):
            if self.paused:
                self.paused = False
                root.publish()
            if event == "workflow_started":
                root.set_input(info.get("inputs"))
            else:
                kind = {
                    "llm": "llm",
                    "agent": "agent",
                    "tool": "tool",
                    "knowledge-retrieval": "retrieval",
                }.get(info.get("node_type"), "custom")
                self.step(
                    info.get("id"),
                    info.get("title") or info.get("node_id"),
                    kind,
                    info.get("inputs"),
                    info.get("outputs"),
                    info.get("status") or "unset" if event == "node_finished" else "running",
                    info.get("error"),
                    info.get("execution_metadata"),
                )
        elif event == "agent_thought" and d.get("tool"):
            # Deliberately ignore thought text even with capture_content enabled.
            state = (d.get("tool_activity") or {}).get("status")
            self.step(
                d.get("id"),
                d["tool"],
                "tool",
                d.get("tool_input"),
                d.get("observation"),
                state or ("succeeded" if d.get("observation") else "running"),
            )
        elif event == "workflow_finished":
            usage(root, info)
            root.set_output(info.get("outputs"))
            status = info.get("status", "unset")
            # Chatflow can report a completed workflow before the final reply and usage.
            if not d.get("conversation_id") or status not in ("success", "succeeded"):
                self.finish(status, info.get("error"))
        elif event in ("message", "agent_message") and root.capture:
            part = d.get("answer") or ""
            self.answer = (part if event == "message" else self.answer + part)[:16000]
        elif event == "message_end":
            usage(root, (d.get("metadata") or {}).get("usage"))
            if self.answer:
                root.set_output(self.answer)
            self.finish("success")

    def step(self, key, name, kind, inputs, output, state, error=None, metrics=None):
        if not key:
            self.root.data["partial"] = True
            return
        step = self.steps.get(key)
        if not step:
            if len(self.steps) >= 1023:
                self.root.data["partial"] = True
                return
            step = Span(
                str(name or kind), kind, self.root, None, None, {"dify.execution_id": key}, None
            )
            self.steps[key] = step
        if "endMs" in step.data:
            return
        if step.capture and inputs is not None:
            step.set_input(unpack(inputs))
        if state in ("running", "pending", "started", "preparing", "in_progress"):
            step.publish()
            return
        usage(step, metrics)
        if step.capture and output is not None:
            step.set_output(unpack(output))
        if state == "not_executed":
            step.set_attribute("dify.status", state)
        _close(step, state, error)

    def finish(self, state="unset", error=None):
        if not self.root or "endMs" in self.root.data:
            return
        if self.paused and state == "unset":
            return
        for item in self.steps.values():
            if "endMs" not in item.data:
                item.finish("unset")
                self.root.data["partial"] = True
        if state == "unset":
            self.root.data["partial"] = True
        _close(self.root, state, error)


def _close(item, state, error):
    if state in ("success", "succeeded"):
        item.finish("success")
    elif state in ("error", "failed", "exception", "partial-succeeded"):
        item.set_error(error or "Dify error")
        item.finish()
    elif state in ("stopped", "cancelled", "not_executed"):
        item.finish("cancelled")
    else:
        item.finish("unset")


def observe_stream(events, *, name="Dify Agent"):
    """Pass through decoded event dictionaries or one-line SSE records unchanged."""
    observer = _Stream(name)
    try:
        for raw in events:
            observer.observe(raw)
            yield raw
    finally:
        observer.finish()


async def observe_async_stream(events, *, name="Dify Agent"):
    """Async counterpart for clients exposing aiter_lines or an async event stream."""
    observer = _Stream(name)
    try:
        async for raw in events:
            observer.observe(raw)
            yield raw
    finally:
        observer.finish()
