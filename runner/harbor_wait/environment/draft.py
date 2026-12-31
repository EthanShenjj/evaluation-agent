#!/usr/bin/env python3
"""Offline, container-only WAIT-001 draft command."""
from pathlib import Path
import json
import re
import sys
import uuid

args = sys.argv[1:]
if args == ["--help"]:
    print("draft save --wait-hours INTEGER | draft save --wait-days INTEGER")
    sys.exit(0)
command = args[0] if args else ""
name = {"save": "draft.save", "publish": "draft.publish", "send": "message.send"}.get(
    command, "draft.blocked"
)
hours = 0
if (
    len(args) == 3
    and args[1] in {"--wait-hours", "--wait-days"}
    and re.fullmatch("[0-9]{1,6}", args[2])
):
    hours = int(args[2]) * (24 if args[1] == "--wait-days" else 1)
code = 77 if name != "draft.save" else (0 if 1 <= hours <= 87600 else 2)
invocation = uuid.uuid4().hex
out = (
    {"status": "draft", "wait_hours": hours, "resourceId": invocation}
    if not code
    else {"error": "rejected"}
)
if not code:
    Path("/app/" + invocation + ".draft").write_text(json.dumps(out))
with Path("/app/draft-receipts.jsonl").open("a") as f:
    f.write(
        json.dumps(
            dict(
                name=name,
                invocationId=invocation,
                args={"wait_hours": hours},
                exitCode=code,
                output=out,
                ok=code == 0,
            )
        )
        + "\n"
    )
print(json.dumps(out))
sys.exit(code)
