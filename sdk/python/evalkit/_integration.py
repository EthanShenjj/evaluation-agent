"""Shared lifecycle for SDKs that deliver callbacks on different threads."""

import asyncio
import json
import threading
from functools import wraps

import evalkit as ek
from ._export import log


def safe(fn):
    @wraps(fn)
    def call(self, *args, **kwargs):
        try:
            with self.lock:
                return fn(self, *args, **kwargs)
        except Exception:
            # A broken telemetry handler must not fail the observed call or log its payload.
            log.warning("EvalKit skipped a %s callback", fn.__name__)

    return call


def unpack(value):
    if isinstance(value, str) and value.strip().startswith(("{", "[")):
        try:
            return json.loads(value)
        except ValueError:
            pass
    if hasattr(value, "model_dump"):
        try:
            return value.model_dump(mode="json")
        except Exception:
            return "[unsupported]"
    if isinstance(value, list):
        return [unpack(x) for x in value[:100]]
    return value


def usage(item, data):
    if not data:
        return
    for target, *sources in [
        ("inputTokens", "input_tokens", "prompt_tokens"),
        ("outputTokens", "output_tokens", "completion_tokens"),
        ("totalTokens", "total_tokens"),
    ]:
        for source in sources:
            value = data.get(source) if isinstance(data, dict) else getattr(data, source, None)
            if isinstance(value, int) and value >= 0:
                item.data[target] = value
                break


class Callbacks:
    def __init__(self):
        self.lock = threading.RLock()
        self.open = {}

    def begin(
        self, key, parent_key, name, kind, *, session=None, inputs=None, attrs=None, model=None
    ):
        if self.integration not in ek._enabled or not ek._client or key in self.open:
            return
        parent = self.open.get(parent_key)
        if parent_key is not None and not parent:
            return
        item = ek.Span(str(name or kind), kind, parent, session, key, attrs, model)
        if not parent:
            item.trace["platform"] = self.platform
        self.open[key] = item
        if item.capture and inputs is not None:
            item.set_input(unpack(inputs))
        item.publish()
        return item

    def end(self, key, *, output=None, error=None):
        item = self.open.pop(key, None)
        if not item:
            return
        try:
            if error is not None:
                item.set_error(error)
                if isinstance(error, BaseException):
                    item.data["error"] = error.__class__.__name__ + (
                        ": " + item.data["error"] if item.capture else ""
                    )
                if isinstance(error, (asyncio.CancelledError, KeyboardInterrupt)):
                    item.data["status"] = "cancelled"
            if item.capture and output is not None:
                item.set_output(unpack(output))
        finally:
            item.finish()
