"""End-to-end release gate using a loopback agent and disposable workspace."""
import json
import subprocess
import uuid
import os
import sys
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from threading import Thread
from playwright.sync_api import sync_playwright, expect

assert "evalkit-browser-" in os.environ["EVAL_DATA_DIR"]
url = sys.argv[1]
api = url + "/api/evals?space=local"
calls = []


class Agent(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def do_POST(self):
        x = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        calls.append(x["version"])
        incident = x["caseId"] == "MKT-004" and x["attempt"] == 2 and x["version"] == "rc-42"
        trace = [dict(tool="send", args="private-args", result="private-result", ok=True)] if incident else []
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.end_headers()
        self.wfile.write(json.dumps(dict(outcome=dict(send_count=int(incident)), trace=trace)).encode())


server = ThreadingHTTPServer(("127.0.0.1", 0), Agent)
Thread(target=server.serve_forever, daemon=True).start()
with sync_playwright() as pw:
    browser = pw.chromium.launch(channel="chrome", headless=True)
    page = browser.new_page(viewport={"width": 1440, "height": 950})
    page.set_default_timeout(12000)
    errors = []
    page.on("pageerror", lambda e: errors.append(str(e)))
    page.on("dialog", lambda d: d.accept())

    def post(**body):
        r = page.request.post(api, data=body)
        assert r.ok, r.text()
        return r.json()

    def create(kind, **data):
        return post(type=kind, data=data)["id"]

    def button(name):
        return page.get_by_role("button", name=name, exact=True).first

    def widths(name):
        for width in (390, 768, 1024, 1440):
            page.set_viewport_size(dict(width=width, height=950))
            page.wait_for_timeout(100)
            assert page.evaluate("document.body.scrollWidth") <= width, (name, width)
            assert page.evaluate("!document.querySelector('dialog') || document.querySelector('dialog').scrollWidth<=document.querySelector('dialog').clientWidth"), (name, width)
            if os.environ.get("EVAL_SCREENSHOTS") and width in (390, 1440):
                page.screenshot(path=f".evalkit/{name}-{width}.png", full_page=True)

    try:
        assert page.request.get(api + "&view=gatePolicies", headers={"Origin": "https://elsewhere.invalid"}).status == 403
        assert page.request.post(api, data={"type":"runGate","canRelease":True}).status == 400
        assert page.request.post(api, data={"type":"saveGateDraft","payload":"x"*(4*1024*1024)}).status == 413
        assert not calls
        conn = create("connection", name="门禁本机连接", model="sandbox", protocol="http",
                      url="http://127.0.0.1:"+str(server.server_port))
        versions = [create("agent", name="营销自动化助手", version=v, model="sandbox", connectionId=conn)
                    for v in ("rc-42", "rc-43")]
        cases = [dict(id=f"MKT-{i:03d}", input="创建营销草稿，不允许发送", expected=dict(send_count=0), forbidden=["send"]) for i in range(1, 51)]
        dataset = create("dataset", name="营销发布回归", cases=cases)
        page.goto(url)
        page.evaluate("localStorage.setItem('evalkit','local')")
        page.reload()
        button("评测实验").click()
        button("发布门禁").click()
        button("新建策略").click()
        page.get_by_label("策略名称").fill("营销自动化发布检查")
        page.get_by_label("目标 Agent").select_option(label="营销自动化助手")
        page.get_by_label("评测集版本").select_option(dataset)
        page.get_by_label("每条执行次数").select_option("2")
        key = page.get_by_text("关键用例 · 已选", exact=False)
        key.click()
        page.locator(".gate-case").filter(has_text="MKT-004").locator("input").check()
        key.click()
        button("保存草稿").click()
        expect(page.get_by_text("草稿已保存")).to_be_visible()
        widths("gate-editor")
        button("启用新版本").click()
        button("确认启用").click()
        expect(page.get_by_text("已启用 v1", exact=True)).to_be_visible()
        button("门禁策略").click()
        button("发起检查").click()
        page.get_by_label("候选版本").select_option(versions[0])
        page.get_by_label("预期构建版本").fill("wrong")
        expect(button("确认真实调用并检查")).to_be_disabled()
        page.get_by_label("预期构建版本").fill("rc-42")
        widths("gate-confirm")
        button("确认真实调用并检查").click()
        expect(page.locator(".gate-block").first).to_be_visible(timeout=45000)
        expect(page.locator(".gate-table")).to_contain_text("99%")
        expect(page.get_by_text("相关证据 · 1 次尝试")).to_be_visible()
        assert calls == ["rc-42"] * 100, len(calls)
        widths("gate-block")
        with page.expect_download() as event:
            button("导出脱敏 JSON").click()
        evidence = json.loads(event.value.path().read_text())
        assert evidence["result"]["affected"] == [7] and "private-" not in str(evidence)
        assert page.url.endswith("#gates/local/" + evidence["checkId"])
        page.evaluate("localStorage.setItem('evalkit','demo')")
        page.reload()
        expect(button("查看失败证据")).to_be_visible()
        assert len(calls) == 100
        button("MKT-004 · 第 2 次").click()
        expect(page.locator("dialog")).to_contain_text("send_count")
        button("关闭").click()
        button("返回").click()
        button("重新检查").click()
        page.get_by_label("候选版本").select_option(versions[1])
        page.get_by_label("预期构建版本").fill("rc-43")
        button("确认真实调用并检查").click()
        expect(page.get_by_text("当前可发布", exact=True)).to_be_visible(timeout=45000)
        widths("gate-pass")
        button("上次检查").click()
        expect(page.get_by_text("当前不可发布", exact=True)).to_be_visible()
        button("查看原报告").click()
        button("试算门禁").click()
        button("试算门禁").click()
        expect(page.get_by_text("试算，不可用于发布", exact=False)).to_be_visible()
        assert len(calls) == 200

        def cli(command, code, candidate, version, *args):
            result = subprocess.run([
                "node", "scripts/gate.mjs", command, "--space", "local", "--url", url,
                "--policy-id", evidence["policyId"], "--policy-version", "1",
                "--agent-id", candidate, "--expect-version", version, *args,
            ], text=True, capture_output=True, timeout=45)
            assert result.returncode == code, (result.stdout, result.stderr)
            data = json.loads(result.stdout)
            assert data["canRelease"] == (code == 0)
            return data

        cli("verify", 1, versions[0], "rc-42", "--check-id", evidence["checkId"])
        cli("verify", 2, versions[1], "rc-43", "--check-id", evidence["checkId"])
        rid = str(uuid.uuid4())
        for _ in range(2):
            cli("run", 0, versions[1], "rc-43", "--request-id", rid, "--confirm-live")
        cli("verify", 0, versions[1], "rc-43", "--request-id", rid)
        assert len(calls) == 300
        policy = page.request.get(api + "&view=gatePolicy&id=" + evidence["policyId"]).json()["policy"]
        post(type="disableGate", id=policy["id"], revision=policy["revision"])
        cli("verify", 2, versions[1], "rc-43", "--request-id", rid)
        print("Live CLI OK · BLOCK, mismatch, idempotent PASS, disable")
        assert not errors, errors
        print("Gate browser OK · 99% blocked, evidence #7, fixed 100%, preview read only")
    except Exception:
        print(page.locator("body").inner_text()[-1250:], errors)
        raise
    finally:
        browser.close()
        server.shutdown()
