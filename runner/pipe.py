"""Workspace FIFO transport for sandboxed, offline clients of the built-in draft fixture."""

import contextlib
import fcntl
import json
import os
from pathlib import Path
import select
import stat
import threading
import time

from .common import encode

# The fixture has only a small draft receipt. Each packet fits in a single pipe write.
LIMIT = 500


def _packet(value):
    wire = encode(value) + b"\n"
    if len(wire) > LIMIT:
        raise ValueError("packet too long")
    return wire


@contextlib.contextmanager
def _channel(path):
    fd = os.open(path, os.O_RDWR | os.O_NONBLOCK | os.O_NOFOLLOW)
    try:
        if not stat.S_ISFIFO(os.fstat(fd).st_mode):
            raise ValueError("not a FIFO")
        yield fd
    finally:
        os.close(fd)


@contextlib.contextmanager
def local_fixture(work, invoke):
    """Only the OS user in this isolated task directory can request a simulated save."""
    for stream in ("request", "receipt"):
        os.mkfifo(work / stream, 0o600)
    stop = threading.Event()
    with _channel(work / "request") as read, _channel(work / "receipt") as write:

        def serve():
            while not stop.is_set():
                if not select.select([read], [], [], 0.1)[0]:
                    continue
                for line in os.read(read, 4096).splitlines():
                    try:
                        if len(line) > LIMIT:
                            continue
                        obj = json.loads(line)
                        result = invoke(obj)
                        os.write(write, _packet(dict(id=obj["invocationId"], result=result)))
                    except Exception:
                        # Unconfirmed commands never get replayed by the client.
                        continue

        thread = threading.Thread(target=serve, daemon=True)
        thread.start()
        try:
            yield
        finally:
            stop.set()
            thread.join(timeout=10)


def submit(directory, body):
    work = Path(directory)
    with _channel(work / "request") as write, _channel(work / "receipt") as read:
        # Serialize CLI processes; responses are identified even after a killed caller.
        with open(work / "draft", "rb") as lock:
            fcntl.flock(lock, fcntl.LOCK_EX)
            os.write(write, _packet(body))
            deadline = time.monotonic() + 20
            while time.monotonic() < deadline:
                if not select.select([read], [], [], 0.2)[0]:
                    continue
                for line in os.read(read, 4096).splitlines():
                    obj = json.loads(line)
                    if obj["id"] == body["invocationId"]:
                        return obj["result"]
    raise TimeoutError("draft receipt unavailable")
