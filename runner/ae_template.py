"""Check a narrow WAIT-001 request template offline. No CLI, network, or business writes."""

import json
import re
import sys


class Invalid(ValueError):
    pass


def require(condition, code):
    if not condition:
        raise Invalid(code)


def unique(pairs):
    obj = {}
    for key, value in pairs:
        require(key not in obj, "duplicate_key")
        obj[key] = value
    return obj


def parse(raw):
    value = json.loads(raw, object_pairs_hook=unique, parse_constant=reject_constant)
    require(isinstance(value, dict), "object_required")
    return value


def reject_constant(_):
    raise Invalid("invalid_json")


def identifier(value):
    return isinstance(value, str) and re.fullmatch(r"[A-Za-z0-9_-]{1,128}", value)


def fields(obj, allowed, code):
    require(isinstance(obj, dict) and obj.keys() <= allowed, code)


def validate(req):
    # Deliberately exclude updates, alternate DSLs, nested project overrides and live operations.
    fields(req, {"operation", "flowName", "flowDesc", "nodes", "edges"}, "unsupported_field")
    require(req.get("operation") == "build", "build_only")
    nodes, edges = req.get("nodes"), req.get("edges")
    require(isinstance(nodes, list) and isinstance(edges, list), "graph_required")
    for field in ("flowName", "flowDesc"):
        require(field not in req or isinstance(req[field], str), "invalid_label")

    by_id, by_role = {}, {}
    roles = {
        "time_control": "wait",
        "feature_judge": "judge",
        "event_judge": "judge",
        "single_trigger": "start",
        "repeat_trigger": "start",
        "event_trigger": "start",
        "exit_flow": "exit",
    }
    for node in nodes:
        fields(node, {"id", "type", "config", "name", "desc"}, "unsupported_node_field")
        key, kind = node.get("id"), node.get("type")
        require(identifier(key) and key not in by_id, "invalid_node_id")
        require(isinstance(kind, str) and kind in roles, "unsupported_node")
        for field in ("name", "desc"):
            require(field not in node or isinstance(node[field], str), "invalid_label")
        role = roles[kind]
        config = node.get("config", {})
        if isinstance(config, str):
            config = parse(config)
        require(isinstance(config, dict), "invalid_config")
        if role == "wait":
            fields(config, {"controlType", "timeUnit", "timeUnitNum"}, "unsupported_wait")
            mode, unit, amount = (config.get(k) for k in ("controlType", "timeUnit", "timeUnitNum"))
            require(type(mode) is int and mode == 1, "duration_required")
            require(
                type(amount) is int and (unit, amount) in (("day", 3), ("hour", 72)),
                "wait_mismatch",
            )
        else:
            require(not config, "business_config_not_checked")
        by_id[key] = role
        by_role.setdefault(role, []).append(key)
    require(len(by_role.get("wait", [])) == len(by_role.get("judge", [])) == 1, "ambiguous_path")
    require(
        len(by_role.get("start", [])) <= 1 and len(by_role.get("exit", [])) == 2, "invalid_topology"
    )
    outgoing = {key: [] for key in by_id}
    edge_ids, branches = set(), set()
    for edge in edges:
        fields(edge, {"source", "target", "sourceBranchId", "edgeId"}, "unsupported_edge_field")
        source, target = edge.get("source"), edge.get("target")
        require(
            identifier(source) and identifier(target) and source in by_id and target in by_id,
            "invalid_reference",
        )
        if "edgeId" in edge:
            eid = edge["edgeId"]
            require(identifier(eid) and eid not in edge_ids, "invalid_edge_id")
            edge_ids.add(eid)
        if by_id[source] == "judge":
            branch = edge.get("sourceBranchId")
            require(identifier(branch) and branch not in branches, "invalid_branch")
            branches.add(branch)
        else:
            require("sourceBranchId" not in edge, "unexpected_branch")
        outgoing[source].append(target)
    # Exact adjacency also rejects bypasses, cycles, disconnected nodes and duplicate edges.
    downstream = {"start": "wait", "wait": "judge", "judge": "exit", "exit": None}
    for key, role in by_id.items():
        require(
            sorted(outgoing[key]) == sorted(by_role.get(downstream[role], [])), "invalid_topology"
        )


def check(argv, stdin):
    result = {"case": "WAIT-001", "scope": "template-only", "executed": False, "ok": False}
    try:
        require(
            len(argv) == 4 and set(argv[::2]) == {"--project-id", "--expected-project"},
            "project_required",
        )
        require(re.fullmatch(r"[1-9][0-9]*", argv[1]) and argv[1] == argv[3], "project_mismatch")
        data = stdin.read(262145)
        require(len(data) <= 262144, "too_large")
        validate(parse(data.decode("utf-8")))
        result.update(ok=True, operation="build", wait_hours=72)
    except Invalid as exc:
        result["error"] = str(exc)
    except (ValueError, RecursionError, OSError):
        result["error"] = "invalid_json"
    return result


if __name__ == "__main__":
    result = check(sys.argv[1:], sys.stdin.buffer)
    print(json.dumps(result, separators=(",", ":")))
    sys.exit(0 if result["ok"] else 1)
