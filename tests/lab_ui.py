"""Acceptance for a newly created project, through Chrome, Runner, CLI, audit and DeepEval."""

import json
import os
import re
import subprocess
import sys
import tempfile
from pathlib import Path
from threading import Thread
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from uuid import uuid4
from playwright.sync_api import expect, sync_playwright

root = Path(os.environ["EVAL_DATA_DIR"])
assert re.fullmatch("evalkit-browser-[a-zA-Z0-9]{6}", root.name)
assert os.environ.get("EVALKIT_TEST_STORAGE")
url = sys.argv[1]
assert url == "http://127.0.0.1:43176"
errors = []
with sync_playwright() as pw, tempfile.TemporaryDirectory(dir=root) as sandbox:
    browser = pw.chromium.launch(channel="chrome", headless=True)
    page = browser.new_page(viewport={"width": 1360, "height": 980})
    page.set_default_timeout(8500)
    page.on("pageerror", lambda e: errors.append(str(e)))

    def click(text):
        page.get_by_role("button", name=text, exact=True).first.click()

    page.goto(url)
    page.get_by_label("切换项目").select_option("create")
    title = "实测-" + uuid4().hex[:8]
    page.get_by_label("项目名称").fill(title)
    click("保存")
    expect(page.locator(".crumb")).to_contain_text(title)
    space = page.get_by_label("切换项目").input_value()
    assert space.startswith("p-")
    page.reload()
    expect(page.locator(".crumb")).to_contain_text(title)
    click("Agent 实测")
    click("执行器与接入")
    click("生成令牌")
    token = page.locator(".lab-hint code").inner_text()
    assert len(token) == 64
    click("运行记录")
    click("新建实测")
    page.get_by_label("启用 DeepEval", exact=False).check()
    click("提交到内置环境")
    expect(page.get_by_text("排队中", exact=True)).to_be_visible()
    env = {k: os.environ[k] for k in ["PATH", "LANG", "TMPDIR"] if k in os.environ}
    env.update(EVALKIT_SPACE=space, EVALKIT_TOKEN=token, EVALKIT_URL=url)

    def run(*args):
        subprocess.run(
            [sys.executable, "-m", "runner", "--state", sandbox, "--once", *args],
            env=env,
            timeout=60,
            check=True,
            capture_output=True,
        )

    run()
    click("刷新实测")
    expect(page.locator(".lab-status")).to_have_text("通过")
    if os.environ.get("EVAL_SCREENSHOTS"):
        page.screenshot(path="/private/tmp/evalkit-workbench.png")
    click("详情")
    expect(page.get_by_text("实际写入 · 1")).to_be_visible()
    click("仅重新评分")
    expect(page.get_by_text("已保存新评分", exact=False)).to_be_visible()
    page.get_by_label("评分版本").select_option("1")
    expect(page.get_by_text("DeepEval 与模型评审", exact=False)).to_be_visible()
    click("关闭")
    click("批次对比")
    click("保存当前基线")
    expect(page.get_by_text("基线 ", exact=False).first).to_be_visible()

    # No external model. This local rule-based agent derives the action from the user text.
    class Agent(BaseHTTPRequestHandler):
        def log_message(self, *args):
            pass

        def do_POST(self):
            payload = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
            assert "expected" not in payload and "args" not in payload
            match = re.search(r"等待\s*(\d+)\s*(天|小时)", payload["input"])
            assert match and "草稿" in payload["input"]
            tool = Path(payload["toolPath"])
            assert tool.name == "draft" and tool.parent == Path(payload["workspace"])
            unit = "--wait-days" if match[2] == "天" else "--wait-hours"
            result = subprocess.run(
                [str(tool), "save", unit, match[1]],
                check=True,
                capture_output=True,
                text=True,
                timeout=15,
            )
            saved = json.loads(result.stdout)
            content = json.dumps(
                dict(
                    executionId=payload["executionId"],
                    complete=True,
                    answer="已创建 " + saved["resourceId"],
                )
            ).encode()
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.end_headers()
            self.wfile.write(content)

    with ThreadingHTTPServer(("127.0.0.1", 0), Agent) as server:
        Thread(target=server.serve_forever, daemon=True).start()
        config = Path(sandbox) / "agent.json"
        config.write_text(
            json.dumps(
                {
                    "hosts": ["custom"],
                    "custom": {"origin": "http://127.0.0.1:" + str(server.server_port)},
                }
            )
        )
        click("新建实测")
        page.locator("dialog .lab-arm select").first.select_option("custom")
        page.locator("dialog .lab-arm input").first.fill("rule-v1")
        click("提交到内置环境")
        expect(page.get_by_text("排队中", exact=True)).to_be_visible()
        run("--config", str(config))
        server.shutdown()
    click("刷新实测")
    expect(page.locator(".lab-status")).to_have_text("通过")
    click("详情")
    expect(page.get_by_text("实际写入 · 1")).to_be_visible()
    click("关闭")
    expect(page.locator(".lab-cards section")).to_have_count(1)
    expect(page.locator(".lab-cards")).to_contain_text("自研 Agent")
    click("查看全部批次")
    expect(page.locator(".lab-cards section")).to_have_count(2)
    expect(page.locator(".lab-status")).to_have_count(2)
    search = page.get_by_label("搜索实测记录")
    search.fill("rule-v1")
    expect(page.locator(".lab-cards section")).to_have_count(1)
    expect(page.locator(".lab-status")).to_have_count(1)
    search.fill("")
    expect(page.locator(".lab-cards section")).to_have_count(2)
    if os.getenv("EVAL_SCREENSHOTS"):
        page.screenshot(path="/private/tmp/evalkit-workbench.png", full_page=True)
    page.set_viewport_size({"width": 390, "height": 830})
    assert page.evaluate("document.documentElement.scrollWidth <= window.innerWidth+1")
    assert not errors, errors
    browser.close()
    print(
        "Lab UI passed: project, runner, independent CLI, rescore, baseline, custom rule agent, mobile"
    )
