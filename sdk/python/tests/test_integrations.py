import asyncio
import importlib.util
import json
import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import evalkit
from examples import live


class LiveTests(unittest.TestCase):
    def start(self, *integrations, capture=False, live=True):
        self.events = []
        evalkit.init(
            agent_name="test",
            api_key="test",
            capture_content=capture,
            integrations=integrations,
            live=live,
        )
        evalkit._client[0]._post = lambda data: self.events.append(json.loads(data)) or True
        self.addCleanup(evalkit.shutdown)

    def test_live(self):
        self.start()
        with evalkit.span("root") as root:
            self.assertTrue(evalkit.flush())
            self.assertEqual(self.events[0]["spans"][0]["status"], "running")
            root.add_event("read")
            self.assertTrue(evalkit.flush())
            self.assertEqual(self.events[-1]["spans"][0]["revision"], 2)
        self.assertTrue(evalkit.flush())
        self.assertEqual(self.events[-1]["spans"][0]["status"], "success")

    def test_dify_agent(self):
        from evalkit.dify import observe_stream

        self.start(capture=True)
        event = {
            "event": "agent_thought",
            "id": "call-1",
            "thought": "private-thought",
            "task_id": "task",
            "tool": "lookup",
            "tool_input": '{"api_key":"private-key"}',
        }

        def events():
            yield event
            evalkit.flush()
            yield {**event, "tool_activity": {"status": "succeeded"}, "observation": "ok"}
            yield {"event": "agent_message", "answer": "hel"}
            yield {"event": "message", "answer": "hello"}
            yield {"event": "message_end", "metadata": {"usage": {"total_tokens": 17}}}

        self.assertIs(list(observe_stream(events()))[0], event)
        self.assertTrue(evalkit.flush())
        self.assertNotIn("private", json.dumps(self.events))
        self.assertEqual(self.events[0]["spans"][-1]["status"], "running")
        root, tool = self.events[-1]["spans"]
        self.assertEqual(tool["status"], "success")
        self.assertEqual(root["output"], "hello")
        self.assertEqual(root["totalTokens"], 17)

    def test_async_dify_chatflow(self):
        from evalkit.dify import observe_async_stream

        self.start(capture=True)

        async def events():
            yield {"event": "workflow_started", "conversation_id": "chat"}
            yield {
                "event": "workflow_finished",
                "conversation_id": "chat",
                "data": {"status": "succeeded"},
            }
            yield {"event": "message", "answer": "ok"}
            yield {"event": "message_end", "metadata": {"usage": {"total_tokens": 7}}}

        async def consume():
            return [event async for event in observe_async_stream(events())]

        self.assertEqual(len(asyncio.run(consume())), 4)
        self.assertTrue(evalkit.flush())
        root = self.events[-1]["spans"][0]
        self.assertEqual(root["output"], "ok")
        self.assertEqual(root["totalTokens"], 7)
        self.assertEqual(self.events[-1]["sessionId"], "chat")

    def test_dify_stream_loss(self):
        from evalkit.dify import observe_stream

        self.start()

        def events():
            yield b'data: {"event":"workflow_started","workflow_run_id":"wf"}'
            yield b'data: {"event":"node_started","data":{"id":"1","node_type":"llm"}}'
            raise ConnectionError("private")

        with self.assertRaises(ConnectionError):
            list(observe_stream(events()))
        self.assertTrue(evalkit.flush())
        root, node = self.events[-1]["spans"]
        self.assertEqual(root["status"], "unset")
        self.assertTrue(root["partial"])
        self.assertEqual(node["type"], "llm")

    def test_finished_only(self):
        self.start(live=False)
        with evalkit.span("root"):
            with evalkit.span("work"):
                pass
            self.assertTrue(evalkit.flush())
            self.assertFalse(self.events)
        self.assertTrue(evalkit.flush())
        self.assertEqual(len(self.events[0]["spans"]), 2)

    def verify(self, runner, platform):
        def lookup(order_id: str) -> str:
            """Order lookup."""
            evalkit.flush()
            return order_id + "-ok"

        self.assertEqual(runner(lookup), "SAMPLE-001-ok")
        self.assertTrue(evalkit.flush())
        self.assertEqual(len({e["traceId"] for e in self.events}), 1)
        self.assertEqual(self.events[0]["platform"], platform)
        self.assertEqual(self.events[0]["sessionId"], "sample-orders")
        spans = self.events[-1]["spans"]
        tool = next(s for s in spans if s["type"] == "tool")
        self.assertEqual(tool["status"], "success")
        self.assertIn(tool["parentSpanId"], {s["spanId"] for s in spans})
        self.assertTrue(
            any(
                s["status"] == "running" and s["spanId"] == tool["spanId"]
                for e in self.events[:-1]
                for s in e["spans"]
            )
        )
        self.assertTrue(all("endMs" in s for s in spans))
        return spans

    @unittest.skipUnless(importlib.util.find_spec("langgraph"), "install [langgraph]")
    def test_graph(self):
        self.start("langgraph")
        self.start("langgraph")
        self.verify(live.langgraph, "LangGraph")
        self.assertNotIn("SAMPLE-001", json.dumps(self.events))

        def missing(order_id: str) -> str:
            """Unavailable tool."""
            raise LookupError("private-value")

        with self.assertRaises(LookupError):
            live.langgraph(missing)
        self.assertTrue(evalkit.flush())
        self.assertNotIn("private-value", json.dumps(self.events))
        self.assertEqual(self.events[-1]["spans"][0]["status"], "error")

    @unittest.skipUnless(importlib.util.find_spec("langgraph"), "install [langgraph]")
    def test_graph_pause_and_resume(self):
        from langgraph.graph import StateGraph, START, END
        from langgraph.checkpoint.memory import InMemorySaver
        from langgraph.types import interrupt, Command

        self.start("langgraph")
        graph = StateGraph(dict)
        graph.add_node("review", lambda state: {"approved": interrupt("confirm")})
        graph.add_edge(START, "review")
        graph.add_edge("review", END)
        app = graph.compile(checkpointer=InMemorySaver())
        config = {"configurable": {"thread_id": "test-thread"}}
        app.invoke({"approved": False}, config)
        self.assertTrue(evalkit.flush())
        self.assertTrue(all(s["status"] == "paused" for s in self.events[-1]["spans"]))
        self.assertTrue(app.invoke(Command(resume=True), config)["approved"])
        self.assertTrue(evalkit.flush())
        self.assertEqual(len({e["traceId"] for e in self.events}), 1)
        self.assertEqual(self.events[-1]["spans"][0]["status"], "success")
        self.assertTrue(all("endMs" in s for s in self.events[-1]["spans"]))

    @unittest.skipUnless(importlib.util.find_spec("langgraph"), "install [langgraph]")
    def test_async_graph_concurrency(self):
        from langgraph.graph import StateGraph, START, END

        self.start("langgraph", capture=True)

        async def node(state):
            await asyncio.sleep(0.01)
            return state

        workflow = StateGraph(dict)
        workflow.add_node("check", node)
        workflow.add_edge(START, "check")
        workflow.add_edge("check", END)
        app = workflow.compile()

        async def run():
            await asyncio.gather(
                *(
                    app.ainvoke({"name": key}, config={"configurable": {"thread_id": key}})
                    for key in ["a", "b"]
                )
            )

        asyncio.run(run())
        self.assertTrue(evalkit.flush())
        final = {event["traceId"]: event for event in self.events}
        self.assertEqual(len(final), 2)
        for event in final.values():
            root, child = event["spans"]
            self.assertEqual(child["parentSpanId"], root["spanId"])
            self.assertEqual(child["output"]["name"], event["sessionId"])

    @unittest.skipUnless(importlib.util.find_spec("agents"), "install [openai-agents]")
    def test_agents(self):
        from agents import tracing

        loop = asyncio.new_event_loop()
        asyncio.set_event_loop(loop)
        self.addCleanup(loop.close)
        self.addCleanup(asyncio.set_event_loop, None)
        original = tracing.get_trace_processors()
        self.addCleanup(tracing.set_trace_processors, list(original))
        tracing.set_trace_processors([])
        self.start("openai_agents", capture=True)
        self.start("openai_agents", capture=True)
        spans = self.verify(live.openai_agents, "OpenAI Agents SDK")
        self.assertEqual(next(s for s in spans if s["type"] == "llm")["outputTokens"], 8)
        self.assertIn("SAMPLE-001", json.dumps(self.events))
        with tracing.trace("failure"):
            with tracing.agent_span("agent") as agent:
                agent.set_error({"message": "test"})
        self.assertTrue(evalkit.flush())
        self.assertEqual(self.events[-1]["spans"][0]["status"], "error")
