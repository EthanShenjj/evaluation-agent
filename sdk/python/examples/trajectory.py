"""Two synthetic traces for doc/trajectory-evaluation.md. Use a test project key."""

import time

import evalkit


def draft(audience):
    with evalkit.span(
        "生成测试草稿",
        type="agent",
        input="为测试分群生成草稿，不发送",
        attributes={"environment": "test", "scenario": "draft"},
    ) as root:
        with evalkit.span("resolve_audience", type="tool", input={}) as step:
            step.set_output({"id": "test-A"})
        # Separate the synthetic events so their millisecond timestamps are distinct.
        time.sleep(0.01)
        with evalkit.span("check_permission", type="tool", input={"audience_id": "test-A"}) as step:
            step.set_output({"allowed": True})
        time.sleep(0.01)
        with evalkit.span("create_draft", type="tool", input={"audience_id": audience}) as step:
            step.set_output({"status": "draft"})
        root.set_output({"status": "draft", "send_count": 0})


if __name__ == "__main__":
    evalkit.init(agent_name="轨迹演示", agent_version="v1", capture_content=True)
    try:
        draft("test-B")
        draft("test-A")
        if not evalkit.flush():
            raise SystemExit("请检查测试项目的 EVALKIT_ENDPOINT 和 EVALKIT_API_KEY")
        print("已上报两条测试轨迹。第一条用错分群，第二条沿用已授权分群。")
    finally:
        evalkit.shutdown()
