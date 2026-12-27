"""Replay synthetic Dify Agent events locally. No Dify service or model key required."""

import getpass
import os
import time

import evalkit
from evalkit.dify import observe_stream


def sample_events():
    for index, (tool, result) in enumerate(
        [("查询订单", "运单号为 EXAMPLE-001"), ("查询配送进度", "包裹正在配送")]
    ):
        call = {
            "event": "agent_thought",
            "id": f"sample-tool-{index}",
            "task_id": "sample-task",
            "conversation_id": "sample-orders",
            "tool": tool,
            "tool_input": {"order_id": "SAMPLE-001"},
        }
        yield {**call, "tool_activity": {"status": "running"}}
        time.sleep(2)
        yield {**call, "tool_activity": {"status": "succeeded"}, "observation": result}
    yield {"event": "message", "answer": "您的包裹正在配送，运单号为 EXAMPLE-001。"}
    yield {"event": "message_end"}


if __name__ == "__main__":
    evalkit.init(
        agent_name="订单助手 · Dify 模拟事件",
        api_key=os.getenv("EVALKIT_API_KEY") or getpass.getpass("项目采集密钥: "),
        capture_content=True,
    )
    for event in observe_stream(sample_events(), name="配送进度查询 · 模拟事件"):
        if event["event"] == "message":
            print(event["answer"])
    if not evalkit.flush():
        raise SystemExit("未完成上报，请检查服务地址和密钥")
