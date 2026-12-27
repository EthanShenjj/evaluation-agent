"""EvalKit live tracing and opt-in framework integrations."""

from __future__ import annotations

import asyncio
import contextvars
import functools
import inspect
import math
import os
import re
import secrets
import time
from contextlib import contextmanager
from itertools import islice

from ._export import Exporter
from ._feedback import feedback

__version__ = "1.3.0"
__all__ = ["feedback", "init", "observe", "span", "current_span", "flush", "shutdown", "Span"]
_active = contextvars.ContextVar("evalkit_span", default=None)
_client = None
_enabled = set()
_secret = re.compile(
    r"(?:^|[_.-])(?:api.?key|password|passwd|secret|authorization|cookie|"
    r"(?:access|refresh|auth|id|bearer)[_.-]?token|token|private.?key)$",
    re.I,
)
_credentials = re.compile(r"ekf?_[a-f0-9]{64}|Bearer\s+[\w.+/=~-]+", re.I)
_kinds = {
    "agent",
    "llm",
    "tool",
    "retrieval",
    "rerank",
    "embedding",
    "guardrail",
    "handoff",
    "memory",
    "custom",
}
_alias = {"generation": "llm", "tool_call": "tool", "retriever": "retrieval"}


def _secret_field(key):
    # Match the receiver's word boundaries, including dbPassword and DBPassword.
    key = str(key).strip()
    if _secret.search(key):
        return True
    words = re.sub(r"([a-z0-9])([A-Z])", r"\1_\2", key)
    return _secret.search(re.sub(r"([A-Z])([A-Z][a-z])", r"\1_\2", words))


def _clean(value, depth, budget):
    """Snapshot mutable arguments; never call repr() on arbitrary user objects."""
    if budget[0] <= 0:
        return "[truncated]"
    budget[0] -= 1
    if isinstance(value, str):
        text = _credentials.sub("[REDACTED]", value)
        return text if len(text) <= 16000 else text[:16000] + "…[truncated]"
    if value is None or isinstance(value, (bool, int)):
        return value
    if isinstance(value, float):
        return value if math.isfinite(value) else None
    if depth >= 8:
        return "[truncated]"
    if isinstance(value, dict):
        data = {
            str(k)[:512]: "[REDACTED]" if _secret_field(k) else _clean(v, depth + 1, budget)
            for k, v in islice(value.items(), 100)
        }
        if len(value) > 100:
            data["…"] = "[truncated]"
        return data
    if isinstance(value, (list, tuple)):
        return [_clean(v, depth + 1, budget) for v in value[:100]] + (
            ["[truncated]"] if len(value) > 100 else []
        )
    return "<" + type(value).__name__ + ">"


def _snapshot(value):
    try:
        return _clean(value, 0, [2048])
    except Exception:
        return "[unsupported]"


def init(
    *,
    agent_name=None,
    project=None,
    api_key=None,
    endpoint=None,
    agent_version=None,
    session_id=None,
    capture_content=False,
    integrations=(),
    live=True,
):
    """Configure once at process startup. The key determines the destination project."""
    global _client, _enabled
    agent = agent_name or project or os.getenv("EVALKIT_AGENT_NAME")
    if not agent or not agent.strip():
        raise ValueError("Set agent_name")
    enabled = set([integrations] if isinstance(integrations, str) else integrations)
    if enabled - {"langgraph", "openai_agents"}:
        raise ValueError("Supported integrations: langgraph, openai_agents")
    if "langgraph" in enabled:
        from ._langgraph import install

        install()
    if "openai_agents" in enabled:
        from ._openai import install

        install()
    sender = Exporter(
        endpoint or os.getenv("EVALKIT_ENDPOINT", "http://127.0.0.1:3000"),
        api_key or os.getenv("EVALKIT_API_KEY"),
    )
    previous = _client
    if "langgraph" in _enabled:
        from ._langgraph import install as graph_handler

        graph_handler().reset()
    _client = (
        sender,
        {
            "agent": agent,
            "version": agent_version,
            "sessionId": session_id,
            "platform": "Python SDK",
        },
        capture_content,
        live,
    )
    _enabled = enabled
    if previous:
        previous[0].close()


def current_span():
    return _active.get()


def flush(timeout=10):
    return _client is None or _client[0].flush(timeout)


def shutdown():
    global _client, _enabled
    if "langgraph" in _enabled:
        from ._langgraph import install

        install().reset()
    _enabled = set()
    client, _client = _client, None
    if client:
        client[0].close()


class Span:
    def __init__(self, name, kind, parent, session_id, source_run_id, attributes, model):
        self.client = parent.client if parent else _client
        self.capture = bool(self.client and self.client[2])
        self.live = bool(self.client and self.client[3])
        self.revision = 0
        if parent:
            self.trace = parent.trace
        else:
            defaults = self.client[1] if self.client else {}
            self.trace = {k: str(v)[:512] for k, v in defaults.items() if v}
            self.trace.update(traceId=secrets.token_hex(16), spans=[])
            if session_id:
                self.trace["sessionId"] = str(session_id)[:512]
            if source_run_id:
                self.trace["sourceRunId"] = str(source_run_id)[:512]
        self.trace_id = self.trace["traceId"]
        self.span_id = secrets.token_hex(8)
        self.start = time.perf_counter_ns()
        self.data = {
            "name": name[:512],
            "type": kind,
            "spanId": self.span_id,
            "startMs": time.time_ns() / 1e6,
            "status": "success",
        }
        if parent:
            self.data["parentSpanId"] = parent.span_id
        if attributes:
            self.data["attributes"] = _snapshot(attributes)
        if model:
            self.data["model"] = str(model)[:512]
        if len(self.trace["spans"]) < 1024:
            self.trace["spans"].append(self.data)
        else:
            self.trace["partial"] = True
            self.live = False

    def publish(self, state="running"):
        if self.live and "endMs" not in self.data:
            self.revision += 1
            self._send([{**self.data, "status": state, "revision": self.revision}])

    def _send(self, spans):
        context = {k: v for k, v in self.trace.items() if k not in ("spans", "partial")}
        self.client[0].enqueue({**context, "spans": spans})

    def finish(self, status=None):
        if "endMs" in self.data:
            return
        if status:
            self.data["status"] = status
        self.data["endMs"] = self.data["startMs"] + (time.perf_counter_ns() - self.start) / 1e6
        if not self.client:
            return
        if "parentSpanId" not in self.data:
            finished = [s for s in self.trace["spans"] if "endMs" in s]
            if len(finished) != len(self.trace["spans"]) or self.trace.get("partial"):
                self.data["partial"] = True
            # Reconcile completed children in case an intermediate send failed.
            self._send(finished)
        elif self.live:
            self._send([self.data])

    def set_input(self, value):
        if self.capture:
            self.data["input"] = _snapshot(value)

    def set_output(self, value):
        if self.capture:
            self.data["output"] = _snapshot(value)

    def set_attribute(self, name, value):
        self.data.setdefault("attributes", {}).update(_snapshot({name: value}))

    def set_usage(
        self, *, input_tokens=None, output_tokens=None, total_tokens=None, cost_usd=None, model=None
    ):
        for key, value in (
            ("inputTokens", input_tokens),
            ("outputTokens", output_tokens),
            ("totalTokens", total_tokens),
            ("costUsd", cost_usd),
            ("model", model),
        ):
            if value is not None:
                self.data[key] = value

    def add_event(self, name, attributes=None):
        if len(self.data.get("events", ())) >= 1024:
            self.trace["partial"] = True
            return
        self.data.setdefault("events", []).append(
            {
                "timeMs": time.time_ns() / 1e6,
                "name": name[:512],
                "attributes": _snapshot(attributes or {}),
            }
        )
        self.publish()

    def set_error(self, message):
        self.data["status"] = "error"
        self.data["error"] = _snapshot(str(message)) if self.capture else "Error"


@contextmanager
def span(
    name,
    *,
    type="custom",
    input=None,
    session_id=None,
    source_run_id=None,
    attributes=None,
    model=None,
):
    """Start a root trace or nest beneath the current span in this task."""
    kind = _alias.get(type, type)
    if not name.strip() or kind not in _kinds:
        raise ValueError("Invalid EvalKit span name or type")
    parent = _active.get()
    item = Span(name, kind, parent, session_id, source_run_id, attributes, model)
    if input is not None:
        item.set_input(input)
    item.publish()
    token = _active.set(item)
    try:
        yield item
    except BaseException as error:
        item.data["status"] = (
            "cancelled"
            if isinstance(error, (asyncio.CancelledError, KeyboardInterrupt))
            else "error"
        )
        item.data["error"] = error.__class__.__name__
        if item.capture:
            try:
                item.data["error"] = _snapshot(item.data["error"] + ": " + str(error))
            except Exception:
                pass
        raise
    finally:
        _active.reset(token)
        item.finish()


def observe(func=None, *, name=None, type="agent", **options):
    """Decorate sync or async functions. Content capture is opt-in via init()."""

    def decorate(fn):
        if inspect.isgeneratorfunction(fn) or inspect.isasyncgenfunction(fn):
            raise TypeError("Use 'with evalkit.span(...)' around stream consumption")
        signature = inspect.signature(fn)

        def start(args, kwargs):
            if _client and _client[2] and "input" not in options:
                try:
                    values = signature.bind(*args, **kwargs).arguments
                    return span(
                        name or fn.__name__,
                        type=type,
                        input={k: v for k, v in values.items() if k not in ("self", "cls")},
                        **options,
                    )
                except TypeError:
                    pass
            return span(name or fn.__name__, type=type, **options)

        @functools.wraps(fn)
        async def async_wrapper(*args, **kwargs):
            with start(args, kwargs) as step:
                result = await fn(*args, **kwargs)
                step.set_output(result)
                return result

        @functools.wraps(fn)
        def wrapper(*args, **kwargs):
            with start(args, kwargs) as step:
                result = fn(*args, **kwargs)
                step.set_output(result)
                return result

        return async_wrapper if inspect.iscoroutinefunction(fn) else wrapper

    return decorate(func) if func is not None else decorate
