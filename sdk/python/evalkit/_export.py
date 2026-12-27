"""Bounded background export. No redirects or ambient proxy credentials."""

import atexit
import json
import logging
import queue
import threading
import time
import urllib.error
import urllib.request
from urllib.parse import urlsplit


log = logging.getLogger("evalkit")
_MAX_BYTES = 4 * 1024 * 1024


def _encode(trace):
    return json.dumps(trace, ensure_ascii=False, allow_nan=False).encode()


def _terminal_summary(trace):
    """Preserve root identity and outcome when the full payload cannot be sent."""
    for span in trace["spans"]:
        if not span.get("parentSpanId") and "endMs" in span:
            fields = ("spanId", "name", "type", "status", "startMs", "endMs")
            root = {key: span[key] for key in fields}
            return _encode({**trace, "spans": [{**root, "partial": True}]})
    return None


class _NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):
        return None


class Exporter:
    def __init__(self, endpoint, api_key):
        url = urlsplit(endpoint)
        if (
            not url.hostname
            or url.username
            or url.password
            or url.query
            or url.fragment
            or not (
                url.scheme == "https"
                or (url.scheme == "http" and url.hostname in {"localhost", "127.0.0.1", "::1"})
            )
        ):
            raise ValueError("Use HTTPS or a local HTTP address for EVALKIT_ENDPOINT")
        if not api_key or not api_key.isascii() or not api_key.isprintable():
            raise ValueError("Set EVALKIT_API_KEY to a project ingestion key")
        self.url = endpoint.rstrip("/") + "/api/v1/traces"
        self.key = api_key
        self.pending = queue.Queue(maxsize=2048)
        self.queued_bytes = 0
        self.condition = threading.Condition()
        self.active = set()
        self.enqueued = self.completed = self.failures = 0
        self.closed = False
        self.opener = urllib.request.build_opener(urllib.request.ProxyHandler({}), _NoRedirect())
        self.thread = threading.Thread(target=self._worker, name="evalkit-export", daemon=True)
        self.thread.start()
        atexit.register(self.close)

    def enqueue(self, trace):
        trace_id = trace["traceId"]
        root = next((s for s in trace["spans"] if not s.get("parentSpanId")), None)
        running = root is not None and root["status"] == "running"
        # A stop/pause takes effect even if encoding or queue admission fails.
        # Draining a previously queued start must never restart the heartbeat.
        if root is not None and not running:
            with self.condition:
                self.active.discard(trace_id)
        try:
            self._queue(_encode(trace), trace_id if running else None)
        except Exception:
            with self.condition:
                self.failures += 1
            try:
                summary = _terminal_summary(trace)
                if summary:
                    self._queue(summary)
                    log.warning("EvalKit queued only the terminal summary of a trace")
                    return
            except Exception:
                pass
            log.warning("EvalKit dropped a trace (payload, queue limit or closed client)")

    def _queue(self, data, running_id=None):
        with self.condition:
            if self.closed or len(data) > _MAX_BYTES or self.queued_bytes + len(data) > 32 * 1024 * 1024:
                raise queue.Full
            self.pending.put_nowait(data)
            self.queued_bytes += len(data)
            self.enqueued += 1
            if running_id:
                self.active.add(running_id)

    def _post(self, data):
        request = urllib.request.Request(
            self.url,
            data,
            {
                "Authorization": "Bearer " + self.key,
                "Content-Type": "application/json",
            },
        )
        for attempt in range(3):
            try:
                with self.opener.open(request, timeout=3) as response:
                    return (
                        response.status == 200
                        and json.loads(response.read(1024)).get("traces") == 1
                    )
            except urllib.error.HTTPError as error:
                error.close()
                if error.code < 500 and error.code != 429:
                    log.warning("EvalKit rejected a trace (HTTP %s)", error.code)
                    return False
            except OSError:
                pass
            if attempt < 2:
                time.sleep(0.15 * (attempt + 1))
        log.warning("EvalKit export failed after 3 attempts")
        return False

    def _heartbeat(self):
        with self.condition:
            pending = tuple(self.active)
        for trace_id in pending:
            with self.condition:
                if trace_id not in self.active:
                    continue
            try:
                self._post(_encode({"traceId": trace_id, "heartbeat": True}))
            except Exception:
                log.warning("EvalKit heartbeat failed")

    def _worker(self):
        next_beat = time.monotonic() + 10
        while True:
            if time.monotonic() >= next_beat:
                self._heartbeat()
                next_beat = time.monotonic() + 10
            try:
                first = self.pending.get(timeout=max(0.01, next_beat - time.monotonic()))
            except queue.Empty:
                continue
            if first is None:
                return
            # Coalesce a short burst by span ID. Fast calls still use one request,
            # long-running calls send starts independently from their final results.
            batch = [first]
            deadline = time.monotonic() + 0.025
            while len(batch) < 2048 and time.monotonic() < deadline:
                try:
                    data = self.pending.get(timeout=max(0, deadline - time.monotonic()))
                except queue.Empty:
                    break
                if data is None:
                    break
                batch.append(data)
            grouped = {}
            for data in batch:
                trace = json.loads(data)
                spans = trace.pop("spans")
                trace_id = trace["traceId"]
                entry = grouped.setdefault(trace_id, {**trace, "spans": {}})
                entry.update(trace)
                for step in spans:
                    entry["spans"][step["spanId"]] = step
            failures = 0
            for trace in grouped.values():
                trace["spans"] = sorted(trace["spans"].values(), key=lambda step: step["startMs"])
                try:
                    data = _encode(trace)
                    if len(data) > _MAX_BYTES:
                        # Several individually valid submissions can exceed the cap together.
                        failures += 1
                        data = _terminal_summary(trace)
                        if data:
                            self._post(data)
                    elif not self._post(data):
                        failures += 1
                except Exception:
                    log.warning("EvalKit could not export a trace")
                    failures += 1
            with self.condition:
                self.queued_bytes -= sum(map(len, batch))
                self.completed += len(batch)
                self.failures += failures
                self.condition.notify_all()

    def flush(self, timeout=10):
        """Wait for traces submitted so far. False on timeout or drops since last flush."""
        with self.condition:
            goal = self.enqueued
            if not self.condition.wait_for(lambda: self.completed >= goal, timeout):
                return False
            ok = not self.failures
            self.failures = 0
            return ok

    def close(self):
        with self.condition:
            if self.closed:
                return
            self.closed = True
            self.active.clear()
        self.flush()
        try:
            self.pending.put_nowait(None)
        except queue.Full:
            pass
        atexit.unregister(self.close)
