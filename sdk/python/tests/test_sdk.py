import asyncio
import io
import json
import queue
import sys
import unittest
from pathlib import Path
from unittest.mock import patch
from urllib.error import HTTPError

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import evalkit


class Response(io.BytesIO):
    status = 200


class SDKTest(unittest.TestCase):
    def setUp(self):
        self.sent = []

        def deliver(request, timeout):
            self.sent.append(json.loads(request.data))
            return Response(b'{"traces":1}')

        patcher = patch("urllib.request.OpenerDirector.open", side_effect=deliver)
        self.send = patcher.start()
        self.addCleanup(patcher.stop)
        self.addCleanup(evalkit.shutdown)
        self.init()

    def init(self, capture=False):
        evalkit.init(
            agent_name="test", agent_version="1.2", api_key="test-key", capture_content=capture
        )

    def test_privacy_and_exception(self):
        @evalkit.observe(type="tool")
        def broken(secret):
            raise LookupError(secret)

        with self.assertRaisesRegex(LookupError, "private"):
            broken("private")
        self.assertIsNone(evalkit.current_span())
        self.assertTrue(evalkit.flush())
        self.assertNotIn("private", json.dumps(self.sent))
        self.assertEqual(self.sent[0]["spans"][0]["status"], "error")
        self.assertEqual(self.sent[0]["spans"][0]["error"], "LookupError")

    def test_structured_redaction_without_content_capture(self):
        cases = json.loads(Path(__file__).with_name("redaction.json").read_text())
        values = {k: "hidden" for k in cases["sensitive"]}
        values.update({k: 7 for k in cases["ordinary"]})
        with evalkit.span("root", attributes={"nested": [values]}, input="hidden") as root:
            root.add_event("event", values)
            root.set_attribute("clientSecret", "hidden")
        self.assertTrue(evalkit.flush())
        self.assertNotIn("hidden", json.dumps(self.sent))
        span = self.sent[-1]["spans"][0]
        self.assertNotIn("input", span)
        attrs = span["attributes"]["nested"][0]
        for k in cases["sensitive"]:
            self.assertEqual(attrs[k], "[REDACTED]")
        for k in cases["ordinary"]:
            self.assertEqual(attrs[k], 7)

    def test_oversized_finish_stops_heartbeat_and_preserves_outcome(self):
        self.init(True)
        sender = evalkit._client[0]
        with self.assertLogs("evalkit", "WARNING"):
            with evalkit.span("large", type="agent") as root:
                self.assertTrue(evalkit.flush())
                sender._heartbeat()
                self.assertTrue(self.sent[-1]["heartbeat"])
                root.set_output([["x" * 15990] * 90 for _ in range(3)])
            self.assertFalse(evalkit.flush())
        self.assertTrue(evalkit.flush())
        sender._heartbeat()
        final = self.sent[-1]["spans"][0]
        self.assertEqual(final["status"], "success")
        self.assertTrue(final["partial"])
        self.assertEqual(final["spanId"], root.span_id)
        self.assertIn("endMs", final)
        self.assertNotIn("output", final)

    def test_dropped_finish_cannot_reactivate_an_older_start(self):
        sender = evalkit._client[0]
        # Keep the worker from completing a batch until the terminal enqueue fails.
        with sender.condition, self.assertLogs("evalkit", "WARNING"):
            with patch.object(sender.pending, "put_nowait", wraps=sender.pending.put_nowait) as put:
                with evalkit.span("full") as root:
                    self.assertIn(root.trace_id, sender.active)
                    put.side_effect = queue.Full
        self.assertFalse(evalkit.flush())
        sender._heartbeat()
        self.assertEqual(len(self.sent), 1)
        self.assertEqual(self.sent[0]["spans"][0]["status"], "running")

    def test_content_with_usage_and_events(self):
        self.init(True)

        @evalkit.observe(name="answer", type="llm")
        def model(query, api_key):
            evalkit.current_span().set_usage(input_tokens=3, output_tokens=1)
            return {"answer": query, "cookie": api_key}

        with evalkit.span("agent", type="agent", session_id="abc") as root:
            root.add_event("retry", {"authorization": "private"})
            value = model("ok", "private")
            root.set_output(value)

        self.assertEqual(value["cookie"], "private")
        self.assertTrue(evalkit.flush())
        self.assertNotIn("private", json.dumps(self.sent))
        self.assertEqual(self.sent[0]["sessionId"], "abc")
        first, second = self.sent[0]["spans"]
        self.assertEqual(first["events"][0]["name"], "retry")
        self.assertEqual(second["inputTokens"], 3)
        self.assertEqual(second["parentSpanId"], first["spanId"])
        self.assertEqual(second["input"]["query"], "ok")

    def test_async_contexts(self):
        @evalkit.observe(type="tool")
        async def work():
            await asyncio.sleep(0)
            return evalkit.current_span().trace_id

        @evalkit.observe
        async def run():
            return await asyncio.gather(work(), work())

        async def main():
            return await asyncio.gather(run(), run())

        a, b = asyncio.run(main())
        self.assertNotEqual(a, b)
        self.assertEqual(a[0], a[1])
        self.assertTrue(evalkit.flush())
        self.assertEqual({s["traceId"] for s in self.sent}, {a[0], b[0]})
        for trace in self.sent:
            root, left, right = trace["spans"]
            self.assertEqual(root["spanId"], left["parentSpanId"])
            self.assertEqual(root["spanId"], right["parentSpanId"])
            self.assertNotEqual(left["spanId"], right["spanId"])

    def test_export_failure_preserves_result_and_drains(self):
        @evalkit.observe
        def ok():
            return 7

        self.send.side_effect = [OSError(), Response(b'{"traces":1}')]
        self.assertEqual(ok(), 7)
        self.assertTrue(evalkit.flush())
        self.assertEqual(self.send.call_count, 2)
        self.assertEqual(
            self.send.call_args_list[0].args[0].data, self.send.call_args_list[1].args[0].data
        )
        self.send.side_effect = HTTPError("http://localhost", 401, "denied", {}, None)
        with self.assertLogs("evalkit", "WARNING"):
            self.assertEqual(ok(), 7)
            self.assertFalse(evalkit.flush())
        self.assertEqual(self.send.call_count, 3)

    def test_refuse_remote_cleartext(self):
        with self.assertRaises(ValueError):
            evalkit.init(agent_name="test", endpoint="http://remote.invalid", api_key="test-key")
