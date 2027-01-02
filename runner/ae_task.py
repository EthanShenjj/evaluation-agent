"""Bounded evidence from WorkBuddy's AE task queries. Never execute or persist shell text."""

import hashlib
import json
import re
import shlex

COUNTS = (
    "all_num",
    "draft_num",
    "working_num",
    "pending_num",
    "complete_num",
    "approve_num",
    "deny_num",
)
FIELDS = {
    "project_id",
    "task_id",
    "status",
    "status_name",
    "mapping_status",
    "mapping_status_name",
}


def identifier(value):
    return str(value) if re.fullmatch(r"[1-9][0-9]{0,14}", str(value)) else None


def projection(action, query):
    """Accept field selections, never calculated values or renamed constants."""
    q = re.sub(r"\s+", "", query)
    if q in ("", ".", ".result"):
        return True
    if action == "list":
        match = re.fullmatch(
            r"\{pager:\.result\.pager_result,items:\[\.result\.operation_task_dtos\[\]\|\{([a-z_,]+)\}\]\}",
            q,
        )
        return bool(match and set(match[1].split(",")) <= FIELDS)
    allowed = FIELDS if action == "get" else set(COUNTS)
    if q.startswith(".result|{") and q.endswith("}"):
        return set(q[9:-1].split(",")) <= allowed
    if q.startswith("{") and q.endswith("}"):
        return all(x in {f"{key}:.result.{key}" for key in allowed} for x in q[1:-1].split(","))
    return False


def query_scope(command):
    # A shell chain's exit code / printed JSON may belong to a different program.
    command = command.strip()
    if not command.startswith("ae-cli ") or re.search(r"[\n\r`$\\]", command):
        return None
    try:
        lexer = shlex.shlex(re.sub(r"\s+2>&1$", "", command), posix=True, punctuation_chars=True)
        lexer.whitespace_split = True
        args = iter(lexer)
        next(args)
        flags, path = {}, []
        for word in args:
            if word == "--no-update-check":
                continue
            if not word.startswith("-"):
                path.append(word)
                continue
            key, sep, value = word.partition("=")
            key = "--project-id" if key == "-p" else key
            if key in flags or key not in (
                "--host",
                "--project-id",
                "--task-id",
                "--req",
                "--jq",
                "--format",
            ):
                return None
            flags[key] = value if sep else next(args)
        if (
            len(path) != 3
            or path[:2] != ["engage-task", "task"]
            or path[2] not in ("get", "list", "stats")
        ):
            return None
        action = path[2]
        host = flags.get("--host", "").rstrip("/").lower()
        if host and not re.fullmatch(r"https?://[a-z0-9.-]+(:[0-9]+)?", host):
            return None
        project = identifier(flags.get("--project-id"))
        if (
            not project
            or flags.get("--format", "json") != "json"
            or not projection(action, flags.get("--jq", ""))
        ):
            return None
        req = json.loads(flags.get("--req", "{}"))
        if not isinstance(req, dict):
            return None
        scope = dict(
            action=action,
            project=project,
            endpoint=hashlib.sha256(host.encode()).hexdigest()[:24],
        )
        if action == "get":
            # Invalid --req is a common first attempt. It identifies intent only.
            ids = [
                identifier(v)
                for v in [flags.get("--task-id"), req.get("task_id"), req.get("taskId")]
                if v is not None
            ]
            if set(req) - {"task_id", "taskId"} or len(ids) != 1 or not ids[0]:
                return None
            scope["task"] = ids[0]
        else:
            if "--task-id" in flags or set(req) - {
                "pageNum",
                "pageSize",
                "mappingStatus",
            }:
                return None
            for k, v in req.items():
                if type(v) is not int or not (
                    0 <= v <= 5 if k == "mappingStatus" else 1 <= v <= 100000
                ):
                    return None
            scope.update(req)
        return scope
    except (ValueError, RecursionError, StopIteration):
        return None


def task_row(row):
    if not isinstance(row, dict):
        return None
    project, task = identifier(row.get("project_id")), identifier(row.get("task_id"))
    if not project or not task:
        return None
    result = dict(project=project, task=task)
    for key, limit in (("status", 3), ("mapping_status", 5)):
        code = row.get(key)
        if type(code) is int and 0 <= code <= limit:
            result[key] = code
    return result


def task_facts(envelope):
    # Do not retain task titles, audience definitions, IDs of people or free text.
    meta, data = envelope.get("meta"), envelope.get("data")
    if (
        envelope.get("ok") is not True
        or envelope.get("error")
        or not isinstance(meta, dict)
        or not isinstance(data, dict)
    ):
        return None
    data = data.get("result", data)
    if not isinstance(data, dict):
        return None
    capability = meta.get("capability_id")
    if capability == "engage-task.task.get":
        row = task_row(data)
        if row and "status" in row and "mapping_status" in row:
            return dict(action="get", **row)
    if capability == "engage-task.task.stats":
        if all(type(data.get(k)) is int and 0 <= data[k] <= 10**9 for k in COUNTS):
            return dict(action="stats", **{k: data[k] for k in COUNTS})
    if capability == "engage-task.task.list":
        pager = data.get("pager_result", data.get("pager"))
        items = data.get("operation_task_dtos", data.get("items"))
        if isinstance(pager, dict) and isinstance(items, list) and len(items) <= 50:
            total = pager.get("total_num")
            rows = [task_row(x) for x in items]
            if (
                type(total) is int
                and len(rows) <= total <= 10**9
                and all(r and "mapping_status" in r for r in rows)
            ):
                return dict(action="list", total=total, items=rows)
    return None
