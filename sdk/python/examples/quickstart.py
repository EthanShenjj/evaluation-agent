"""Two local, instrumented runs. No LLM, paid API or external business calls."""

import getpass
import os
import time

import evalkit


@evalkit.observe(type="retrieval", name="查询物流知识库")
def retrieve(topic):
    time.sleep(0.04)
    return [{"policy": "已发货订单可通过物流单号查询进度", "score": 0.96}]


@evalkit.observe(type="tool", name="查询订单")
def lookup(order_id):
    time.sleep(0.08)
    if order_id == "DEMO-404":
        raise LookupError("未找到演示订单 DEMO-404")
    return {"status": "已发货", "tracking": "EXAMPLE-001"}


@evalkit.observe(type="agent", name="核对物流信息")
def check(order_id):
    docs = retrieve("配送进度")
    order = lookup(order_id)
    return {"evidence": docs, "order": order}


@evalkit.observe(type="llm", name="生成客服回复", model="local-demo")
def compose(context):
    time.sleep(0.18)
    evalkit.current_span().set_usage(input_tokens=86, output_tokens=24, cost_usd=0)
    return "您的订单已发货，物流单号为 " + context["order"]["tracking"] + "。"


@evalkit.observe(name="订单进度查询")
def run(order_id):
    context = check(order_id)
    evalkit.current_span().add_event("已核对订单状态", {"status": context["order"]["status"]})
    return compose(context)


if __name__ == "__main__":
    evalkit.init(
        api_key=os.getenv("EVALKIT_API_KEY") or getpass.getpass("项目采集密钥: "),
        agent_name="订单助手 · SDK 示例",
        agent_version="v1",
        session_id="demo-orders",
        capture_content=True,
    )
    try:
        run("DEMO-404")
    except LookupError as error:
        print("预期的失败示例", error)
    print(run("DEMO-001"))
    if not evalkit.flush():
        raise SystemExit("上报失败，请检查 EVALKIT_ENDPOINT、密钥和本机服务")
    print("已上报 2 次运行，打开「运行监控」查看链路。")
