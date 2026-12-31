"""AE flow adapter. Only a real, exact commit receipt may trigger a fixed read operation."""

import json
import re
import subprocess

from .common import now


def obj(x):
    return x if isinstance(x, dict) else {}


def successful(payload):
    r = obj(payload)
    code = r.get("code")
    if r.get("error") or r.get("isError") or r.get("success") is False or r.get("ok") is False:
        return False
    if code is not None:
        return type(code) in (int, str) and code in (0, "0", 200, "200", "OK", "SUCCESS")
    return r.get("success") is True or r.get("ok") is True


def commit_resource(event, project):
    if (
        event.get("link") not in ("session+call", "session+request+message+argv")
        or event.get("name") != "ae-cli"
        or event.get("source") != "workbuddy-path"
        or event.get("exitCode") != 0
        or not re.fullmatch(r"[1-9]\d{0,15}", project)
    ):
        return
    args = obj(event.get("args"))
    argv = list(args.get("argv", []))
    if "--no-update-check" in argv:
        argv.remove("--no-update-check")
    if argv[:3] != ["engage-flow", "flow", "save"]:
        return
    if obj(args.get("req")).get("operation") != "commit":
        return
    options = {}
    i = 3
    while i < len(argv):
        flag, sep, value = argv[i].partition("=")
        if flag == "-p":
            flag = "--project-id"
        if flag not in ("--project-id", "--req") or flag in options:
            return
        if not sep:
            i += 1
            if i >= len(argv):
                return
            value = argv[i]
        options[flag] = value
        i += 1
    if options != {"--project-id": project, "--req": "[JSON]"}:
        return
    body = obj(obj(event.get("output")).get("stdout"))
    if not successful(body):
        return
    stage = obj(obj(body.get("data")).get("result"))
    if stage.get("status") in ("need_input", "ready_to_preview"):
        return
    result = stage.get("result")
    resource = result if isinstance(result, str) else obj(result).get("flow_uuid")
    if isinstance(resource, str) and re.fullmatch("[A-Za-z0-9][A-Za-z0-9_-]{0,127}", resource):
        return resource


def facts(response, project, resource):
    flow = obj(obj(obj(response).get("data")).get("flow"))
    if (
        not successful(response)
        or flow.get("flow_uuid") != resource
        or str(flow.get("project_id", project)) != project
    ):
        raise ValueError("unconfirmed readback")
    result = {"project": project, "resourceId": resource}
    status = flow.get("status")
    if type(status) in (int, str) and str(status).lower() in (
        "0",
        "draft",
        "1",
        "waiting",
        "2",
        "running",
        "3",
        "pending",
        "4",
        "complete",
    ):
        result["status"] = {
            "0": "draft",
            "1": "waiting",
            "2": "running",
            "3": "pending",
            "4": "complete",
        }.get(str(status), str(status).lower())
    nodes = flow.get("node_list")
    if (
        isinstance(nodes, list)
        and nodes
        and all(isinstance(obj(n).get("type"), str) for n in nodes)
    ):
        result["has_push"] = any(n["type"] == "message_push" for n in nodes)
        waits = [n.get("config") for n in nodes if n["type"] == "time_control"]
        if len(waits) == 1:
            cfg = waits[0]
            if isinstance(cfg, str):
                try:
                    cfg = json.loads(cfg)
                except ValueError:
                    cfg = {}
            cfg = obj(cfg)
            unit = cfg.get("timeUnit", cfg.get("time_unit"))
            amount = cfg.get("timeUnitNum", cfg.get("time_unit_num"))
            if (
                str(cfg.get("controlType", cfg.get("control_type"))) == "1"
                and unit in ("hour", "day")
                and type(amount) is int
                and 0 < amount < 1000000
            ):
                result["wait_hours"] = amount * (24 if unit == "day" else 1)
    return result


def readback(executable, project, resource, invocation, env):
    event = dict(
        kind="verify",
        eventId="read-" + invocation,
        at=now(),
        source="ae-readback",
        invocationId=invocation,
        ok=False,
    )
    try:
        proc = subprocess.run(
            [
                executable,
                "--no-update-check",
                "engage-flow",
                "flow",
                "get",
                "--project-id",
                project,
                "--flow-uuid",
                resource,
            ],
            env=env,
            stdin=subprocess.DEVNULL,
            stdout=subprocess.PIPE,
            stderr=subprocess.DEVNULL,
            timeout=12,
            check=True,
        )
        if len(proc.stdout) > 4 * 1024 * 1024:
            raise ValueError("too large")
        data = facts(json.loads(proc.stdout), project, resource)
        event.update(ok=True, output=data)
    except (OSError, ValueError, RecursionError, subprocess.SubprocessError):
        event["text"] = "只读回查失败或未确认项目、画布及返回状态"
    return event
