"""Use the isolated project and server in tests/browser-runner.ts."""

import json
import os
from pathlib import Path
import subprocess
import sys
import time
from playwright.sync_api import sync_playwright, expect
from trace_live import inspect_live

assert "evalkit-browser-" in os.environ.get("EVAL_DATA_DIR", "")
url = sys.argv[1]
root = Path(__file__).resolve().parents[1]
sdk = os.getenv("EVALKIT_TEST_SDK", str(root / "sdk/python"))


def test_late_child(page, key):
    tid = "de" * 16
    now = int(time.time() * 1000)
    parent = dict(spanId="a"*16, name="late", type="agent", status="success",
                  startMs=now-5000, endMs=now)
    child = dict(spanId="b"*16, name="lookup", type="tool", status="running",
                 startMs=now-3000, parentSpanId=parent["spanId"])

    def send(*spans):
        r = page.request.post(url+"/api/v1/traces", headers={"Authorization": "Bearer "+key},
                              data=dict(traceId=tid, spans=spans))
        assert r.ok, r.text()

    send(parent, child)
    page.goto(url + "/#traces/local/" + tid)
    try:
        expect(page.locator(".tm-step")).to_have_count(2)
        summary = page.locator(".tm-summary")
        expect(summary).to_contain_text("链路不全")
        send(dict(child, status="success", endMs=now-500, attributes={"sessionToken":"fixture-secret"}))
        expect(summary).not_to_contain_text("链路不全", timeout=7000)
        with page.expect_download() as exported:
            page.get_by_role("button", name="导出 JSON", exact=True).click()
        trace = json.loads(exported.value.path().read_text())
        assert not trace["partial"]
        assert trace["spans"][1]["attributes"]["sessionToken"] == "[REDACTED]"
    finally:
        page.close()


def test_otlp(key):
    from opentelemetry.sdk.trace import TracerProvider
    from opentelemetry.sdk.trace.export import SimpleSpanProcessor
    from opentelemetry.sdk.resources import Resource
    from opentelemetry.trace import StatusCode
    from opentelemetry.exporter.otlp.proto.http.trace_exporter import OTLPSpanExporter
    from opentelemetry.exporter.otlp.proto.http import Compression

    tracer_provider = TracerProvider(resource=Resource.create({"service.name": "OTel 隔离验证"}))
    exporter = OTLPSpanExporter(
        endpoint=url + "/v1/traces",
        headers={"Authorization": "Bearer " + key},
        compression=Compression.Gzip,
    )
    tracer_provider.add_span_processor(SimpleSpanProcessor(exporter))
    tracer = tracer_provider.get_tracer("smoke")
    with tracer.start_as_current_span("原生 OTLP 验证") as agent:
        agent.set_attribute("openinference.span.kind", "AGENT")
        with tracer.start_as_current_span("对话调用") as step:
            step.set_attribute("gen_ai.operation.name", "chat")
            step.set_attribute("gen_ai.usage.input_tokens", 13)
            step.set_attribute("gen_ai.usage.output_tokens", 4)
            step.set_attribute("output.value", "原生导出成功")
            step.add_event("模型已返回")
        agent.set_status(StatusCode.OK)
    tracer_provider.shutdown()


with sync_playwright() as p:
    browser = p.chromium.launch(channel="chrome", headless=True)
    page = browser.new_page(viewport={"width": 1440, "height": 920})
    page.set_default_timeout(8000)
    errors = []
    page.on("pageerror", lambda error: errors.append(str(error)))

    def click(name):
        page.get_by_role("button", name=name, exact=True).first.click()

    def check_widths(scene):
        for width in (390, 768, 1024, 1440):
            page.set_viewport_size({"width": width, "height": 900})
            page.wait_for_timeout(90)
            assert page.evaluate("document.body.scrollWidth") <= width
            if os.getenv("EVALKIT_SCREENSHOTS") and width in (390, 1440):
                page.screenshot(
                    path=os.path.join(os.environ["EVALKIT_SCREENSHOTS"], f"{scene}-{width}.png"),
                    full_page=True,
                )

    page.goto(url)
    page.get_by_label("切换项目").select_option("local")
    expect(page.get_by_text("本地项目", exact=True).last).to_be_visible()
    click("运行监控")
    click("接入 Agent")
    click("生成采集密钥")
    key = page.locator("dialog .notice code").inner_text()
    assert key.startswith("ek_")
    click("关闭")
    env = dict(os.environ, PYTHONPATH=sdk, EVALKIT_API_KEY=key, EVALKIT_ENDPOINT=url)
    subprocess.run(
        [sys.executable, str(root / "sdk/python/examples/quickstart.py")], env=env, check=True
    )
    if os.getenv("EVALKIT_TEST_OTLP"):
        test_otlp(key)
    click("刷新")
    expect(page.locator(".tm tbody tr")).to_have_count(3 if os.getenv("EVALKIT_TEST_OTLP") else 2)
    check_widths("list")
    if os.getenv("EVALKIT_TEST_OTLP"):
        click("原生 OTLP 验证")
        expect(page.locator(".tm-step")).to_have_count(2)
        page.locator(".tm-node").last.click()
        expect(page.locator(".tm-inspector")).to_contain_text("原生导出成功")
        expect(page.locator(".tm-inspector")).to_contain_text("Token 合计 17")
        click("返回运行列表")
    page.get_by_label("搜索运行").fill("demo-orders")
    expect(page.locator(".tm tbody tr")).to_have_count(2)
    page.get_by_label("运行状态").select_option("success")
    expect(page.locator(".tm tbody tr")).to_have_count(1)
    click("订单进度查询")
    expect(page.locator(".tm-step")).to_have_count(5)
    click("折叠 核对物流信息")
    expect(page.locator(".tm-step")).to_have_count(3)
    click("全部展开")
    page.locator(".tm-node").filter(has_text="生成客服回复").click()
    expect(page.locator(".tm-inspector")).to_contain_text("Token 合计 110")
    expect(page.locator(".tm-inspector")).to_contain_text("EXAMPLE-001")
    check_widths("waterfall")
    with page.expect_download() as download:
        click("导出 JSON")
    assert len(json.loads(download.value.path().read_text())["spans"]) == 5
    page.reload()
    expect(page.locator(".tm-step")).to_have_count(5)
    click("返回运行列表")
    page.get_by_label("运行状态").select_option("error")
    expect(page.locator(".tm tbody tr")).to_have_count(1)
    click("订单进度查询")
    click("定位异常 · 3")
    expect(page.locator(".tm-inspector")).to_contain_text("LookupError")
    inspect_live(page, click, env, check_widths)
    test_late_child(browser.new_page(), key)
    click("接入 Agent")
    expect(page.get_by_text("重新生成", exact=True)).to_be_visible()
    assert key not in page.locator("dialog").inner_text()
    click("重新生成")
    click("确认重新生成")
    expect(page.locator("dialog .notice code")).to_be_visible()
    assert (
        page.request.post(
            url + "/api/v1/traces", headers={"Authorization": "Bearer " + key}, data={}
        ).status
        == 401
    )
    click("停用密钥")
    click("确认停用")
    expect(page.get_by_text("生成采集密钥")).to_be_visible()
    click("关闭")
    page.get_by_label("切换项目").select_option("demo")
    expect(page.get_by_text("评测趋势")).to_be_visible()
    click("运行监控")
    expect(page.get_by_text("还没有运行记录")).to_be_visible()
    assert not errors, errors
    browser.close()
    print("SDK and trace UI flow passed")
