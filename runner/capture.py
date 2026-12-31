"""Run a locally registered program once. Observation is optional and never controls its outcome."""

import argparse
import json
import os
from pathlib import Path
import signal
import subprocess
import sys
import threading
import time

from .common import SECRET, now, uid
from .draft import program
from .journal import Journal
from .observe import approved_tools, capture


def registration(argv):
    parser = argparse.ArgumentParser(description="观测本机授权的 CLI。用 -- 划分包装参数和原命令。")
    parser.add_argument("--config", type=Path, required=True)
    parser.add_argument("--url", default=os.getenv("EVALKIT_URL", "http://127.0.0.1:3000"))
    parser.add_argument("--space", default=os.getenv("EVALKIT_SPACE", "local"))
    parser.add_argument("--state", type=Path, default=Path(".evalkit/runner"))
    boundary = argv.index("--") if "--" in argv else len(argv)
    opt = parser.parse_args(argv[:boundary])
    if len(argv) <= boundary + 1:
        parser.error("需要 -- 别名 [参数...]")
    alias, *args = argv[boundary + 1 :]
    config = json.loads(opt.config.read_text(encoding="utf-8"))
    spec = config["capture"][alias]
    # Validate the path but preserve argv[0] for multi-call binaries.
    program(spec["program"])
    if "allowArgs" in spec and args not in spec["allowArgs"]:
        raise ValueError("arguments not registered")
    return opt, config.get("observe", {}), spec, [spec["program"], *args]


def authorize(opt, scope, spec, token):
    if not token or scope.get("enabled") is not True:
        return None
    root = Path(scope["workspace"])
    if not root.is_absolute() or root.resolve() != Path.cwd() or not scope["version"]:
        return None
    session = os.getenv(scope["sessionEnv"]) if "sessionEnv" in scope else uid()
    if not session or len(session) > 256:
        return None
    journal = Journal(opt.state, opt.url, opt.space, token, timeout=0.75, passive=True)
    if spec["tool"] in approved_tools(journal, scope):
        return journal, session


class Relay:
    """Forward opaque bytes first. Never read stdin or keep a partial secret from a long stream."""

    def __init__(self, stream, fd, limit):
        self.stream = stream
        self.fd = fd
        self.limit = limit
        self.sample = bytearray()
        self.missing = None
        self.thread = threading.Thread(target=self.pump, daemon=True)
        self.thread.start()

    def pump(self):
        try:
            with self.stream:
                while chunk := os.read(self.stream.fileno(), 65536):
                    data = memoryview(chunk)
                    while data:
                        data = data[os.write(self.fd, data) :]
                    if len(self.sample) + len(chunk) > self.limit:
                        self.sample.clear()
                        self.missing = "oversize"
                    elif not self.missing:
                        self.sample.extend(chunk)
        except OSError:
            self.missing = "pipe-closed"

    def result(self):
        self.thread.join(timeout=1)
        if self.thread.is_alive():
            return None, "pipe-open"
        if self.missing:
            return None, self.missing
        if b"\x00" in self.sample:
            return None, "binary"
        try:
            value = self.sample.decode("utf-8")
        except UnicodeError:
            return None, "binary"
        try:
            parsed = json.loads(value)
            if isinstance(parsed, (dict, list)):
                return parsed, None
        except (ValueError, RecursionError):
            pass
        return value, None


def execute(command, env, limit):
    # Keep the original process group and terminal. Only pipe expressly authorized non-TTY output.
    modes, missing, output = {}, {"stdin": "never-read"}, {}
    for name, fd in (("stdout", 1), ("stderr", 2)):
        if os.isatty(fd):
            missing[name] = "tty"
        elif not limit:
            missing[name] = "disabled"
        else:
            modes[name] = subprocess.PIPE
    child = subprocess.Popen(command, env=env, bufsize=0, **modes)
    handlers = {}
    try:
        for sig in (
            signal.SIGINT,
            signal.SIGTERM,
            signal.SIGHUP,
            signal.SIGQUIT,
            signal.SIGUSR1,
            signal.SIGUSR2,
        ):
            handlers[sig] = signal.signal(sig, lambda received, frame: child.send_signal(received))
        relays = {
            name: Relay(getattr(child, name), 1 if name == "stdout" else 2, limit) for name in modes
        }
        code = child.wait()
        for name, relay in relays.items():
            value, reason = relay.result()
            if reason:
                missing[name] = reason
            else:
                output[name] = value
    finally:
        for sig, handler in handlers.items():
            signal.signal(sig, handler)
    return code, output, missing


def receipt(spec, command, code, output, missing, start, elapsed):
    args = {}
    argv = command[1:]
    if spec.get("recordArgs", True) is not True:
        missing["argv"] = "disabled"
    elif sum(len(os.fsencode(item)) + 1 for item in argv) > 65536:
        missing["argv"] = "oversize"
    else:
        args["argv"] = [os.fsencode(item).decode("utf-8", "replace") for item in argv]
    invocation = uid()
    call = dict(
        kind="call",
        name=spec["tool"],
        source="cli-wrapper",
        at=start,
        eventId=invocation,
        invocationId=invocation,
        args=args,
        output=output,
        exitCode=code,
        durationMs=elapsed,
        ok=code == 0,
        missing=missing,
    )
    private = [value for key, value in os.environ.items() if SECRET.search(key)]
    for i, item in enumerate(argv):
        key, sep, value = item.partition("=")
        if item.startswith("-") and SECRET.search(key):
            private.extend([value] if sep else argv[i + 1 : i + 2])
    return call, private


def report(binding, scope, spec, command, code, output, missing, start, elapsed):
    journal, session = binding
    if spec["tool"] not in approved_tools(journal, scope):
        return
    call, private = receipt(spec, command, code, output, missing, start, elapsed)
    invocation = call["invocationId"]
    events = [call]
    if "sessionEnv" not in scope:
        events.append(
            dict(
                kind="end",
                at=now(),
                eventId=invocation + "-end",
                source="cli-wrapper",
                complete=False,
            )
        )
    capture(journal, scope, dict(observationId=session, events=events), private=private)
    journal.flush(max_batches=2)


def run(argv):
    try:
        opt, scope, spec, command = registration(argv)
    except (KeyError, ValueError, OSError, TypeError):
        print("EvalKit 未登记此命令或参数，请检查本机配置。", file=sys.stderr)
        return 126
    env = dict(os.environ)
    token = env.pop("EVALKIT_TOKEN", None)
    try:
        limit = spec.get("maxBytes", 65536)
        if type(limit) is not int or not 0 <= limit <= 65536:
            limit = 0
        binding = authorize(opt, scope, spec, token)
    except Exception:
        binding = None
    try:
        if not binding:
            signal.signal(signal.SIGPIPE, signal.SIG_DFL)
            os.execve(command[0], command, env)
        start, clock = now(), time.monotonic_ns()
        code, output, missing = execute(command, env, limit)
    except OSError:
        return 126
    elapsed = (time.monotonic_ns() - clock) // 1_000_000
    try:
        report(binding, scope, spec, command, code, output, missing, start, elapsed)
    except Exception:
        # CLI consumers rely on clean stdout/stderr. A failed upload remains in the scoped outbox.
        pass
    return exit_status(code)


def exit_status(code):
    if code < 0:
        if -code not in (signal.SIGKILL, signal.SIGSTOP):
            signal.signal(-code, signal.SIG_DFL)
        os.kill(os.getpid(), -code)
    return code


if __name__ == "__main__":
    sys.exit(run(sys.argv[1:]))
