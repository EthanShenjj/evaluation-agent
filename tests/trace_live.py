"""Hold calls open until the browser has inspected them. Only local fixture data."""

import json
import os
import subprocess
import sys
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from playwright.sync_api import expect

ROOT = Path(__file__).resolve().parents[1]


def inspect_live(page, click, env, check_widths):
    click("返回运行列表")
    page.get_by_label("运行状态").select_option("")
    page.get_by_label("搜索运行").fill("")
    click("接入 Agent")
    for tab, name in [("LangGraph", "langgraph"), ("OpenAI Agents SDK", "openai_agents")]:
        click(tab)
        expect(page.locator("dialog")).to_contain_text('integrations=["' + name + '"]')
    click("关闭")

    framework = os.environ.get("EVALKIT_FRAMEWORK_PYTHON")
    cases = [("Python SDK", "custom")]
    if framework:
        cases.extend([("LangGraph", "langgraph"), ("OpenAI Agents SDK", "openai_agents")])
    for platform, kind in cases:
        page.get_by_label("运行平台").select_option(platform)
        proc = subprocess.Popen(
            [
                framework or sys.executable,
                "-u",
                "-c",
                '''
import sys
import evalkit
integration=sys.argv[1]

def hold(order_id:str)->str:
    """Wait until the browser sees the active tool."""
    assert evalkit.flush()
    assert sys.stdin.readline().strip()=="ok"
    return "result-visible"

if integration=="custom":
    evalkit.init(agent_name="实时测试",capture_content=True)
    with evalkit.span("进行中的任务",type="agent"):
        evalkit.observe(type="tool")(hold)("abc")
else:
    if integration=="openai_agents":
        from agents import tracing
        tracing.set_trace_processors([])
    sys.path.insert(0,sys.argv[2])
    import live
    evalkit.init(agent_name="实时测试",capture_content=True,integrations=[integration])
    getattr(live,integration)(hold)
assert evalkit.flush()
''',
                kind,
                str(ROOT / "sdk/python/examples"),
            ],
            env=dict(env, LANGSMITH_TRACING="false", LANGCHAIN_TRACING_V2="false"),
            stdin=subprocess.PIPE,
            text=True,
        )
        try:
            row = page.locator(".tm tbody tr").filter(has_text="实时测试")
            expect(row).to_contain_text("运行中", timeout=15000)
            expect(row).to_contain_text("hold")
            row.locator("button").first.click()
            page.locator(".tm-node").filter(has_text="hold").click()
            expect(page.locator(".tm-inspector")).to_contain_text("运行中")
            if kind == "langgraph":
                check_widths("live")
            proc.communicate("ok\n", timeout=15)
            assert proc.returncode == 0
            expect(page.locator(".tm-inspector")).to_contain_text("result-visible")
            expect(page.locator(".tm-summary")).to_contain_text("成功")
            click("返回运行列表")
        finally:
            if proc.poll() is None:
                proc.kill()
                proc.wait()
    page.get_by_label("运行平台").select_option("Dify")
    dify_fixture(page, click)
    page.get_by_label("运行平台").select_option("")


def dify_fixture(page, click):
    started = int(time.time())
    pause, resume, finish = [threading.Event() for _ in range(3)]
    state = {"status": "running"}
    calls = []

    class Fixture(BaseHTTPRequestHandler):
        def log_message(self, *args):
            pass

        def do_GET(self):
            assert self.headers.get("Authorization") == "Bearer app-fixture"
            calls.append(self.path)
            if self.path.startswith("/v1/workflows/logs?"):
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.end_headers()
                self.wfile.write(
                    json.dumps(
                        {
                            "data": [
                                {
                                    "workflow_run": {
                                        "id": "live-1",
                                        "created_at": started,
                                        **state,
                                    },
                                    "created_by_end_user": {"session_id": "user-id"},
                                },
                                {
                                    "workflow_run": {
                                        "id": "old-1",
                                        "created_at": started - 30,
                                        "status": "succeeded",
                                        "elapsed_time": 2,
                                    }
                                },
                            ]
                        }
                    ).encode()
                )
                return
            assert (
                self.path.startswith("/v1/workflow/live-1/events?") and "user=user-id" in self.path
            )
            self.send_response(200)
            self.send_header("Content-Type", "text/event-stream")
            self.end_headers()

            def emit(event, **data):
                payload = json.dumps({"event": event, "workflow_run_id": "live-1", "data": data})
                self.wfile.write(("data: " + payload + "\r\n\r\n").encode())
                self.wfile.flush()

            emit("workflow_started", id="live-1", inputs={"topic": "private-input"})
            emit(
                "node_started",
                id="step-1",
                node_id="node",
                node_type="tool",
                title="核对库存",
                created_at=started,
            )
            if not pause.wait(25):
                return
            state.update(status="paused")
            emit("workflow_paused", id="live-1")
            if not resume.wait(25):
                return
            state.update(status="running")
            emit("workflow_started", id="live-1")
            if not finish.wait(25):
                return
            emit(
                "node_finished",
                id="step-1",
                node_id="node",
                status="succeeded",
                outputs={"value": "private-output"},
                execution_metadata={"total_tokens": 12},
            )
            emit("workflow_finished", status="succeeded", total_steps=1, total_tokens=12)
            state.update(status="succeeded", total_steps=1, total_tokens=12)

    server = ThreadingHTTPServer(("127.0.0.1", 0), Fixture)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    try:
        click("接入 Agent")
        click("Dify")
        form = page.locator("dialog form.tm-connect")
        form.locator('[name="name"]').fill("Dify 库存")
        form.locator('[name="url"]').fill("http://127.0.0.1:%s/v1" % server.server_port)
        form.locator('[name="apiKey"]').fill("app-fixture")
        click("验证并连接")
        expect(page.locator("dialog .notice")).to_contain_text("Dify 库存")
        endpoint = page.url.split("#")[0] + "api/evals?space=local&view=dify"
        assert "app-fixture" not in page.request.get(endpoint).text()
        click("关闭")
        expect(page.locator(".tm tbody tr")).to_have_count(2)
        expect(page.locator(".tm tbody tr").last).to_contain_text("链路不全")
        running = page.locator(".tm tbody tr").filter(has_text="核对库存")
        expect(running).to_contain_text("运行中")
        running.locator("button").click()
        expect(page.locator(".tm-step")).to_have_count(2)
        pause.set()
        expect(page.locator(".tm-summary")).to_contain_text("已暂停")
        resume.set()
        expect(page.locator(".tm-summary")).to_contain_text("运行中")
        finish.set()
        expect(page.locator(".tm-summary")).to_contain_text("成功")
        expect(page.locator(".tm-summary")).not_to_contain_text("链路不全")
        page.locator(".tm-node").last.click()
        expect(page.locator(".tm-inspector")).to_contain_text("Token 合计 12")
        assert (
            "private-"
            not in page.request.get(
                endpoint.replace("view=dify", "view=traces&id=" + page.url.split("/")[-1])
            ).text()
        )
        expect(page.locator(".tm-inspector")).not_to_contain_text("private-output")
        for _ in range(60):
            if sum("logs?" in path for path in calls) > 1:
                break
            page.wait_for_timeout(100)
        assert sum("logs?" in path for path in calls) > 1
        click("接入 Agent")
        click("Dify")
        click("断开连接")
        click("确认断开")
        expect(page.locator("dialog")).to_contain_text("当前项目还没有连接")
        click("关闭")
        click("返回运行列表")
        expect(page.locator(".tm tbody tr")).to_have_count(2)
    finally:
        for event in (pause, resume, finish):
            event.set()
        server.shutdown()
        server.server_close()
