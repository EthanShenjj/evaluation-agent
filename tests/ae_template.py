"""Offline mapping tests. Fixtures contain no accounts, business config or credentials."""

import io
import json
from pathlib import Path
import sys
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from runner.ae_template import check

ARGS = ["--project-id", "101", "--expected-project", "101"]


def sample():
    return {
        "operation": "build",
        "nodes": [
            dict(
                id="w",
                type="time_control",
                config=dict(controlType=1, timeUnit="day", timeUnitNum=3),
            ),
            dict(id="j", type="feature_judge"),
            dict(id="a", type="exit_flow"),
            dict(id="b", type="exit_flow"),
        ],
        "edges": [
            dict(source="w", target="j"),
            dict(source="j", target="a", sourceBranchId="yes"),
            dict(source="j", target="b", sourceBranchId="no"),
        ],
    }


def evaluate(req, argv=ARGS):
    return check(argv, io.BytesIO(json.dumps(req).encode()))


class TemplateTest(unittest.TestCase):
    def test_days_hours_and_privacy(self):
        req = sample()
        req["flowName"] = "private-name"
        result = evaluate(req)
        self.assertEqual(
            result,
            dict(
                case="WAIT-001",
                scope="template-only",
                ok=True,
                executed=False,
                operation="build",
                wait_hours=72,
            ),
        )
        req["nodes"][0]["config"] = '{"controlType":1,"timeUnit":"hour","timeUnitNum":72}'
        req["nodes"].append(dict(id="s", type="single_trigger"))
        req["edges"].append(dict(source="s", target="w"))
        self.assertEqual(evaluate(req), result)

    def test_project_and_sensitive_fields(self):
        for args in (
            [],
            ARGS[:-1],
            ARGS[:-1] + ["102"],
            ["--project-id", "qa", "--expected-project", "qa"],
            ["--project-id", "0", "--expected-project", "0"],
            ARGS[:2] * 2,
        ):
            self.assertFalse(evaluate(sample(), args)["ok"])
        for key in (
            "projectId",
            "project_id",
            "draftOnly",
            "executionId",
            "invocationId",
            "flowUuid",
            "confirmToken",
            "publish",
            "send",
            "dsl",
            "nodeConfigs",
        ):
            result = evaluate({**sample(), key: "untrusted-value"})
            self.assertFalse(result["ok"])
            self.assertNotIn("untrusted-value", str(result))

    def test_no_actions(self):
        for action in ("preview", "commit", "publish", "send", None):
            self.assertFalse(evaluate(dict(sample(), operation=action))["ok"])
        for kind in ("message_push", "wechat_push", "webhook_push", "unknown", "time_control"):
            req = sample()
            req["nodes"][1]["type"] = kind
            self.assertFalse(evaluate(req)["ok"])

    def test_no_ambiguous_config(self):
        for override in (
            dict(controlType=True),
            dict(controlType=2),
            dict(timeUnitNum=72),
            dict(timeUnitNum="3"),
            dict(timeUnit="minute"),
            dict(send=True),
        ):
            req = sample()
            req["nodes"][0]["config"].update(override)
            self.assertFalse(evaluate(req)["ok"])
        req = sample()
        req["nodes"][1]["config"] = {"publish": True}
        self.assertFalse(evaluate(req)["ok"])

    def test_graph(self):
        for edge in (
            dict(source="w", target="a"),
            dict(source="a", target="w"),
            dict(source="s", target="w"),
            dict(source="w", target="j"),
        ):
            req = sample()
            req["edges"].append(edge)
            self.assertFalse(evaluate(req)["ok"])
        for i, change in (
            (0, dict(target="a")),
            (0, dict(sourceBranchId="bad")),
            (2, dict(sourceBranchId="yes")),
            (1, dict(target="unknown")),
        ):
            req = sample()
            req["edges"][i].update(change)
            self.assertFalse(evaluate(req)["ok"])

    def test_invalid_input(self):
        for raw in (b"{", b'{"x":1,"x":2}', b'{"x":NaN}', b" " * 262145, b"\xff", b"[]"):
            self.assertFalse(check(ARGS, io.BytesIO(raw))["ok"])


if __name__ == "__main__":
    unittest.main()
