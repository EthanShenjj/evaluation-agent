"""Entry points for the per-task launchers. Only draft access, never the Runner token."""

import json
import os
import sys
from .common import request, uid


def main(url, token, hook=False):
    if hook:
        try:
            obj = (
                {"hook_event_name": "Finish"}
                if sys.argv[1:] == ["--finish"]
                else json.loads(sys.stdin.buffer.read(1024**2 + 1))
            )
            result = request(url, "/hook", obj, token=token, timeout=3)
            envfile = os.environ.get("TRAE_ENV_FILE")
            if envfile and "exports" in result:
                with open(envfile, "a", encoding="utf-8") as target:
                    target.write(result["exports"])
        except Exception:
            print("EvalKit hook unavailable", file=sys.stderr)
        return 0  # Passive hooks never block or change a host decision.
    if sys.argv[1:] == ["--version"]:
        print("EvalKit draft/1")
        return 0
    if sys.argv[1:] in ([], ["--help"]):
        print("draft save --wait-hours INTEGER | draft save --wait-days INTEGER")
        return 0
    try:
        body = {"argv": sys.argv[1:], "invocationId": uid()}
        if url.startswith("fixture:"):
            from .pipe import submit

            result = submit(url[len("fixture:") :], body)
        else:
            result = request(url, "/cli", body, token=token, timeout=40)
        print(json.dumps(result["output"], ensure_ascii=False))
        return result["exitCode"]
    except Exception:
        print("EvalKit command unconfirmed; check the audit before retrying", file=sys.stderr)
        return 75
