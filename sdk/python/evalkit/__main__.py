import argparse
import json
import os
import subprocess
import sys
from contextlib import nullcontext
from pathlib import Path
from threading import Thread
from . import Client


def capture(client, args):
    command = args.command
    if command and command[0] == "--":
        command = command[1:]
    if not command:
        raise ValueError("capture requires -- COMMAND")
    # Keep the child's stdin, stdout and stderr intact unless explicitly asked to tee.
    with client.span(args.name or Path(command[0]).name, input=args.input) as span:
        env = dict(
            os.environ,
            EVALKIT_URL=client.endpoint,
            EVALKIT_SPACE=client.space,
            EVALKIT_TRACE_ID=span["traceId"],
            EVALKIT_PARENT_SPAN_ID=span["spanId"],
            EVALKIT_AGENT=client.info["agent"],
            EVALKIT_VERSION=client.info["version"],
            EVALKIT_ENV=client.info["environment"],
        )
        pipe = subprocess.PIPE if args.capture_io else None
        with subprocess.Popen(command, env=env, stdout=pipe, stderr=pipe) as proc:
            streams = {}

            def copy(stream, dst, name):
                sample = bytearray()
                with stream:
                    for chunk in iter(lambda: stream.read1(8192), b""):
                        dst.buffer.write(chunk)
                        dst.buffer.flush()
                        sample.extend(chunk[: 32000 - len(sample)])
                streams[name] = sample.decode(errors="replace")

            workers = []
            if args.capture_io:
                for channel in ["stdout", "stderr"]:
                    thread = Thread(
                        target=copy, args=(getattr(proc, channel), getattr(sys, channel), channel)
                    )
                    thread.start()
                    workers.append(thread)
            code = proc.wait()
            for worker in workers:
                worker.join()
            if streams:
                span["output"] = streams
            span["attributes"] = {"exitCode": code}
            if code:
                span.update(status="error", error=f"exit {code}")
            return code if code >= 0 else 128 - code


def main():
    parser = argparse.ArgumentParser(prog="evalkit")
    parser.add_argument("--url")
    parser.add_argument("--space", help="Project key: local, demo or p-UUID")
    sub = parser.add_subparsers(dest="action", required=True)
    cap = sub.add_parser("capture", help="Wrap a local command and propagate trace context")
    for key in ("name", "input", "agent", "version", "environment"):
        cap.add_argument("--" + key)
    cap.add_argument(
        "--capture-io", action="store_true", help="Also store first 32 KB of stdout/stderr"
    )
    cap.add_argument("command", nargs=argparse.REMAINDER)
    sub.add_parser("upload", help="Upload spans as JSON lines from file or stdin").add_argument(
        "file", nargs="?", default="-"
    )
    sub.add_parser(
        "run", help="Submit run, batch or retry JSON to local EvalKit and wait"
    ).add_argument("file")
    args = parser.parse_args()
    try:
        opts = {"endpoint": args.url, "space": args.space}
        if args.action == "capture":
            return capture(Client(args.agent, args.version, args.environment, **opts), args)
        client = Client(**opts)
        with (
            nullcontext(sys.stdin) if args.file == "-" else open(args.file, encoding="utf8")
        ) as source:
            if args.action == "run":
                body = json.load(source)
                if not isinstance(body, dict) or body.get("type") not in ("run", "batch", "retry"):
                    raise ValueError("Expected run, batch or retry request")
                result = client.post("/api/evals", body, timeout=86400)
                reports = [r for r in result["state"]["runs"] if r["id"] in result["ids"]]
                print(json.dumps(reports, ensure_ascii=False))
                return int(any(r["stats"]["passed"] < r["stats"]["total"] for r in reports))
            for line in source:
                if line.strip():
                    item = json.loads(line)
                    print(json.dumps(client.send(item.get("spans", [item]))), flush=True)
        return 0
    except (ValueError, RuntimeError, OSError) as err:
        print(f"evalkit: {err}", file=sys.stderr)
        return 2


if __name__ == "__main__":
    sys.exit(main())
