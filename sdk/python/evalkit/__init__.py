"""Local EvalKit SDK. No network traffic until an instrumented span ends."""

import asyncio
import contextlib
import contextvars
import functools
import http.client
import inspect
from itertools import islice
import json
import logging
import os
import re
import secrets
import time
from urllib.parse import urlsplit

_secret = re.compile(
    r"password|api[_-]?key|authorization|cookie|secret|access[_-]?token|^token$", re.I
)


def _clean(value, depth=0, seen=None):
    if seen is None:
        seen = set()
    if isinstance(value, (dict, list, tuple)):
        if id(value) in seen:
            return "[repeated]"
        seen.add(id(value))
    if depth > 8:
        return "[depth limit]"
    if isinstance(value, dict):
        return {
            str(k): "[redacted]" if _secret.search(str(k)) else _clean(v, depth + 1, seen)
            for k, v in islice(value.items(), 100)
        }
    if isinstance(value, (tuple, list)):
        return [_clean(v, depth + 1, seen) for v in value[:100]]
    if isinstance(value, str):
        return value[:32000]
    if value is None or isinstance(value, (int, float, bool)):
        return value
    return f"[{type(value).__name__}]"


class Client:
    def __init__(
        self,
        agent=None,
        version=None,
        environment=None,
        *,
        endpoint=None,
        space=None,
        capture_io=True,
        timeout=5,
        strict=False,
    ):
        self.endpoint = endpoint or os.getenv("EVALKIT_URL", "http://127.0.0.1:3000")
        self.space = os.getenv("EVALKIT_SPACE", "local") if space is None else space
        self.info = dict(
            agent=agent or os.getenv("EVALKIT_AGENT", "python"),
            version=version or os.getenv("EVALKIT_VERSION", "v1"),
            environment=environment or os.getenv("EVALKIT_ENV", "test"),
        )
        self.capture_io, self.timeout, self.strict = capture_io, timeout, strict
        self._context = contextvars.ContextVar("evalkit", default=None)
        url = urlsplit(self.endpoint)
        if (
            url.scheme != "http"
            or url.hostname not in {"localhost", "127.0.0.1", "::1"}
            or url.username is not None
            or url.path not in ("", "/")
            or url.query
            or url.fragment
            or not isinstance(self.space, str)
            or not re.fullmatch(
                r"local|demo|p-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}",
                self.space,
            )
        ):
            raise ValueError("Expected local EvalKit HTTP origin and a valid project key")

    def post(self, path, data, timeout=None):
        url = urlsplit(self.endpoint)
        conn = http.client.HTTPConnection(url.hostname, url.port, timeout=timeout or self.timeout)
        try:
            body = json.dumps(data, ensure_ascii=False, allow_nan=False).encode()
            conn.request(
                "POST", f"{path}?space={self.space}", body, {"Content-Type": "application/json"}
            )
            response = conn.getresponse()
            value = json.loads(response.read())
            if response.status != 200:
                raise RuntimeError(value.get("error", str(response.status)))
            return value
        finally:
            conn.close()

    def send(self, spans):
        return self.post("/api/traces", {"spans": spans})

    def _start(self, name, kind, input):
        parent = self._context.get()
        tid = (
            parent["traceId"] if parent else os.getenv("EVALKIT_TRACE_ID") or secrets.token_hex(16)
        )
        pid = parent["spanId"] if parent else os.getenv("EVALKIT_PARENT_SPAN_ID")
        span = dict(
            self.info,
            traceId=tid,
            spanId=secrets.token_hex(8),
            name=name,
            kind=kind,
            status="ok",
            startTime=time.time_ns() / 1e6,
        )
        if pid:
            span["parentSpanId"] = pid
        if self.capture_io:
            span["input"] = _clean(input)
        return span, self._context.set(span)

    def _end(self, span, exc):
        span["endTime"] = max(span["startTime"], time.time_ns() / 1e6)
        if exc is not None:
            span.update(status="error", error=type(exc).__name__)
        if not self.capture_io:
            span.pop("input", None)
            span.pop("output", None)
        try:
            self.send([_clean(span)])
        except Exception:
            if self.strict and exc is None:
                raise
            logging.getLogger("evalkit").warning("Span delivery failed")

    @contextlib.contextmanager
    def span(self, name, kind="agent", input=None):
        span, token = self._start(name, kind, input)
        try:
            yield span
        except BaseException as error:
            self._context.reset(token)
            self._end(span, error)
            raise
        else:
            self._context.reset(token)
            self._end(span, None)

    @contextlib.asynccontextmanager
    async def async_span(self, name, kind="agent", input=None):
        span, token = self._start(name, kind, input)
        try:
            yield span
        except BaseException as error:
            self._context.reset(token)
            await asyncio.to_thread(self._end, span, error)
            raise
        else:
            self._context.reset(token)
            await asyncio.to_thread(self._end, span, None)

    def observe(self, name=None, kind="agent"):
        def wrap(fn):
            label = name or fn.__name__

            def inputs(args, kwargs):
                if not self.capture_io:
                    return None
                values = dict(inspect.signature(fn).bind(*args, **kwargs).arguments)
                values.pop("self", None)
                values.pop("cls", None)
                return values

            if inspect.iscoroutinefunction(fn):

                @functools.wraps(fn)
                async def asynchronous(*args, **kwargs):
                    async with self.async_span(label, kind, inputs(args, kwargs)) as span:
                        span["output"] = await fn(*args, **kwargs)
                        return span["output"]

                return asynchronous

            @functools.wraps(fn)
            def synchronous(*args, **kwargs):
                with self.span(label, kind, inputs(args, kwargs)) as span:
                    span["output"] = fn(*args, **kwargs)
                    return span["output"]

            return synchronous

        return wrap
