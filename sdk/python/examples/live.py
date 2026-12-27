"""Real framework runs using only local order data and a simulated model."""

import argparse
import getpass
import os
import time
from typing import TypedDict

import evalkit


def lookup_order(order_id: str) -> str:
    """查询演示订单的发货状态。"""
    time.sleep(6)
    return order_id + " 已发货，运单号为 EXAMPLE-001"


def langgraph(lookup=lookup_order):
    from langchain_core.tools import tool
    from langgraph.graph import START, END, StateGraph

    class State(TypedDict):
        order_id: str
        result: str

    query = tool(lookup)

    def handle(state):
        return {"result": query.invoke({"order_id": state["order_id"]})}

    workflow = StateGraph(State)
    workflow.add_node("核对物流", handle)
    workflow.add_edge(START, "核对物流")
    workflow.add_edge("核对物流", END)
    graph = workflow.compile()
    return graph.invoke(
        {"order_id": "SAMPLE-001"},
        config={
            "run_name": "查询订单进度",
            "configurable": {"thread_id": "sample-orders"},
        },
    )["result"]


def openai_agents(lookup=lookup_order):
    from agents import Agent, Model, ModelResponse, Runner, RunConfig, Usage, function_tool, tracing
    from openai.types.responses import ResponseFunctionToolCall

    class LocalModel(Model):
        async def get_response(self, *args, **kwargs):
            call = ResponseFunctionToolCall(
                type="function_call",
                name=lookup.__name__,
                call_id="local-order",
                arguments='{"order_id":"SAMPLE-001"}',
            )
            # Custom models produce their own native Agents SDK generation span.
            with tracing.generation_span(
                model="local-simulation",
                output=[call.model_dump()],
                usage={"input_tokens": 12, "output_tokens": 8},
            ):
                return ModelResponse(
                    output=[call],
                    usage=Usage(input_tokens=12, output_tokens=8, total_tokens=20),
                    response_id=None,
                )

        def stream_response(self, *args, **kwargs):
            raise NotImplementedError

    agent = Agent(
        name="物流专员",
        model=LocalModel(),
        tools=[function_tool(lookup)],
        tool_use_behavior="stop_on_first_tool",
    )
    return Runner.run_sync(
        agent,
        "查看订单 SAMPLE-001",
        run_config=RunConfig(workflow_name="跟踪物流进度", group_id="sample-orders"),
    ).final_output


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("integration", choices=["langgraph", "openai_agents"])
    choice = parser.parse_args().integration
    if choice == "openai_agents":
        # This standalone demo sends data only to EvalKit. Never reset an application's processors.
        from agents import tracing

        tracing.set_trace_processors([])
    evalkit.init(
        agent_name="订单助手 · 框架示例",
        integrations=[choice],
        capture_content=True,
        api_key=os.getenv("EVALKIT_API_KEY") or getpass.getpass("项目采集密钥: "),
    )
    print((openai_agents if choice == "openai_agents" else langgraph)())
    if not evalkit.flush():
        raise SystemExit("未完成上报，请检查服务地址和密钥")
