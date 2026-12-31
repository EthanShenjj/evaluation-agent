"""Smoke the clients and the trace -> failed case -> regression loop on a disposable project."""

import asyncio
import json
import os
from pathlib import Path
import subprocess
import sys
import uuid
from playwright.sync_api import sync_playwright, expect

assert "evalkit-browser-" in os.environ.get("EVAL_DATA_DIR", "")
url = sys.argv[1]
sys.path.insert(0, str(Path("sdk/python").resolve()))
from evalkit import Client

suffix = uuid.uuid4().hex[:6]
name = "Audit" + suffix
client = Client(name, environment="development", endpoint=url, strict=True)
env = dict(
    os.environ, EVALKIT_URL=url, EVALKIT_SPACE="local", PYTHONPATH=str(Path("sdk/python").resolve())
)
cmd = [sys.executable, "-m", "evalkit"]


@client.observe(kind="tool")
async def lookup(item, api_key):
    return "result " + item


async def record():
    async with client.async_span(name, input="提醒时间") as root:
        root["output"] = await asyncio.gather(
            lookup("one", "private-key"), lookup("two", "private-key")
        )
        return root["traceId"]


trace_id = asyncio.run(record())
script = """const {Client}=require("./sdk/typescript/dist"); const c=new Client({strict:true});
c.span("node","agent","hi",()=>c.span("chat","llm","hello",m=>{m.tokens=31;return "world";})).then(console.log);"""
capture = subprocess.run(
    cmd + ["capture", "--capture-io", "--name", "cli" + suffix, "--", "node", "-e", script],
    env=env,
    capture_output=True,
    check=True,
)
assert b"world" in capture.stdout
failure = subprocess.run(
    cmd
    + ["capture", "--name", "failed" + suffix, "--", sys.executable, "-c", "raise SystemExit(4)"],
    env=env,
)
assert failure.returncode == 4

if os.getenv("EVALKIT_TEST_OTLP"):
    from opentelemetry.sdk.trace import TracerProvider
    from opentelemetry.sdk.trace.export import SimpleSpanProcessor
    from opentelemetry.exporter.otlp.proto.http.trace_exporter import OTLPSpanExporter, Compression

    provider = TracerProvider()
    provider.add_span_processor(
        SimpleSpanProcessor(
            OTLPSpanExporter(endpoint=url + "/v1/traces", compression=Compression.Gzip)
        )
    )
    with provider.get_tracer("test").start_as_current_span("otel" + suffix) as span:
        span.set_attribute("gen_ai.operation.name", "chat")
        span.set_attribute("gen_ai.usage.output_tokens", 37)
        otel_id = format(span.get_span_context().trace_id, "032x")
    provider.shutdown()

with sync_playwright() as p:
    b = p.chromium.launch(channel="chrome", headless=True)
    page = b.new_page()
    page.set_default_timeout(7000)
    errors = []
    page.on("pageerror", lambda e: errors.append(str(e)))

    def get(query):
        r = page.request.get(url + "/api/traces?" + query)
        assert r.ok, r.text()
        return r.json()

    def button(label):
        page.get_by_role("button", name=label, exact=True).first.click()

    def state():
        return page.request.get(url + "/api/evals?space=local").json()

    def run(dataset, answer, code):
        body = dict(
            type="run",
            data=dict(
                name=name + "-eval",
                agentId=agent_id,
                datasetId=dataset["id"],
                k=1,
                mode="import",
                records=[
                    dict(
                        caseId=dataset["cases"][0]["id"],
                        attempt=1,
                        outcome=dict(answer=answer),
                        ms=99,
                        tokens=31,
                        cost=0.003,
                        trace=[],
                        spans=detail["spans"],
                    )
                ],
            ),
        )
        proc = subprocess.run(
            cmd + ["run", "-"], input=json.dumps(body), env=env, text=True, capture_output=True
        )
        assert proc.returncode == code, proc.stderr
        return json.loads(proc.stdout)[0]

    if os.getenv("EVALKIT_TEST_OTLP"):
        assert get("id=" + otel_id)["summary"]["tokens"] == 37
    detail = get("id=" + trace_id)
    assert len(detail["spans"]) == 3 and "private-key" not in json.dumps(detail)
    replay = subprocess.run(
        cmd + ["upload"],
        input=json.dumps({"spans": detail["spans"]}),
        text=True,
        capture_output=True,
        env=env,
        check=True,
    )
    assert json.loads(replay.stdout)["duplicates"] == 3
    cli = get("q=cli" + suffix)["items"][0]
    assert cli["count"] == 3 and cli["tokens"] == 31
    assert get("q=failed" + suffix)["items"][0]["failed"]
    page.goto(url)
    page.get_by_label("切换项目").select_option("local")
    button("Agent 管理")
    button("添加 Agent 版本")
    page.locator("dialog [name=name]").fill(name)
    page.locator("dialog [name=environment]").select_option("development")
    page.locator("dialog [name=version]").fill("v1")
    page.locator("dialog [name=model]").fill("m")
    button("保存")
    expect(page.locator("dialog")).to_have_count(0)
    page.get_by_label("筛选 Agent 环境").select_option("development")
    expect(page.locator(".asset").filter(has_text=name)).to_have_count(1)
    agent_id = next(a["id"] for a in state()["agents"] if a["name"] == name)
    button("评测集")
    button("新建评测集")
    page.locator("dialog [name=name]").fill(name + "-bench")
    page.locator("dialog [name=autoFailures]").check()
    button("保存")
    expect(page.locator("dialog")).to_have_count(0)
    button("执行轨迹")
    page.get_by_label("轨迹环境").select_option("development")
    page.get_by_label("已注册 Agent").select_option(agent_id)
    button(name)
    expect(page.locator(".span-node")).to_have_count(3)
    button("折叠 " + name)
    expect(page.locator(".span-node")).to_have_count(1)
    button("展开 " + name)
    for w in [390, 850, 1440]:
        page.set_viewport_size({"width": w, "height": 850})
        page.wait_for_timeout(120)
        assert page.evaluate(
            "document.body.scrollWidth<=innerWidth && document.querySelector('dialog').scrollWidth<=document.querySelector('dialog').clientWidth"
        )
    button("转为评测用例")
    button("填写预期")
    expect(page.locator("dialog textarea[name=input]")).to_have_value("提醒时间")
    button("添加字段")
    page.get_by_label("字段名", exact=True).fill("answer")
    page.get_by_label("预期值", exact=True).fill("yes")
    button("保存用例")
    expect(page.get_by_role("status").filter(has_text="已将")).to_be_visible()
    bench = next(d for d in state()["datasets"] if d["name"] == name + "-bench")
    assert bench["cases"][0]["origin"]["traceId"] == trace_id
    report = run(bench, "no", 1)
    assert report["stats"]["passed"] == 0
    page.reload()
    page.wait_for_load_state("networkidle")
    button(name + "-eval")
    button(bench["cases"][0]["id"])
    expect(page.locator(".span-node")).to_have_count(3)
    button("关闭")
    button("失败加入错题集")
    expect(page.locator("dialog")).to_contain_text("目标已存在")
    button("关闭")
    button("评测集")
    page.get_by_label("按类型筛选").select_option("mistakes")
    button("加入回归集")
    page.get_by_label("新回归集名称").fill(name + "-reg")
    button("确认加入回归集")
    expect(page.locator("dialog")).to_have_count(0)
    reg = next(d for d in state()["datasets"] if d["name"] == name + "-reg")
    assert reg["category"] == "regression" and reg["cases"][0]["origin"]["runId"] == report["id"]
    assert run(reg, "yes", 0)["stats"]["passed"] == 1
    assert not errors, errors
    b.close()
    print("Trace clients and regression browser flow passed")
