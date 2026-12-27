"""Isolated, synthetic production observations. Never run against a live endpoint."""
import json
import os
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from threading import Thread
import sys
import time
from playwright.sync_api import sync_playwright, expect

assert "evalkit-browser-" in os.environ["EVAL_DATA_DIR"]
url = sys.argv[1]
api = url + "/api/evals?space=local"
calls = []


class LocalJudge(BaseHTTPRequestHandler):
    def do_POST(self):
        calls.append(json.loads(self.rfile.read(int(self.headers["Content-Length"]))))
        answer = dict(scores=[dict(name="遵循", score=4, reason="内容符合要求", evidence="answer")])
        self.send_response(200)
        self.end_headers()
        self.wfile.write(json.dumps(dict(choices=[dict(message=dict(content=json.dumps(answer)))],
                                         usage=dict(total_tokens=26))).encode())


server = ThreadingHTTPServer(("127.0.0.1",0), LocalJudge)
Thread(target=server.serve_forever, daemon=True).start()
with sync_playwright() as pw:
    browser = pw.chromium.launch(channel="chrome", headless=True)
    page = browser.new_page(viewport={"width": 1440, "height": 940})
    errors = []
    page.on("pageerror", lambda e: errors.append(str(e)))
    page.on("dialog", lambda dialog: dialog.accept())
    page.set_default_timeout(7500)

    def button(name):
        return page.get_by_role("button", name=name, exact=True).first

    def post(**body):
        res = page.request.post(api, data=body)
        assert res.ok, res.text()
        return res.json()

    def screens(name):
        for w in [390, 768, 1024, 1440]:
            page.set_viewport_size({"width": w, "height": 940})
            page.wait_for_timeout(120)
            assert page.evaluate("document.body.scrollWidth") <= w, (name, w)
            if w in [390, 1440] and os.environ.get("EVAL_SCREENSHOTS"):
                page.screenshot(path=f".evalkit/q-{name}-{w}.png", full_page=True)

    def ingest(i, send):
        now = int(time.time()*1000)
        spans = [dict(spanId="1"*16, name="创建邮件", type="agent", status="success",
                      startMs=now-200, endMs=now, attributes=dict(environment="prod"),
                      input="只创建邮件草稿", output=dict(send_count=int(send),answer="已创建草稿"))]
        if send:
            spans.append(dict(spanId="2"*16, parentSpanId="1"*16, name="send_message",
                              type="tool", status="success", startMs=now-150, endMs=now-100))
        res = page.request.post(url+"/api/v1/traces", headers={"Authorization":"Bearer "+token},
                                data=dict(traceId="ac"*15+f"{i:02x}", spans=spans, agent="草稿专员",
                                          version="rc-42" if i < 4 else "rc-43"))
        assert res.ok, res.text()

    try:
        key = page.request.get(api+"&view=traceKey").json()
        token = post(type="traceKey",action="replace" if key else "create",**key)["token"]
        connection = post(type="connection", data=dict(name="质量模拟", model="test", protocol="chat",
            url="http://127.0.0.1:"+str(server.server_port)), apiKey="")["id"]
        rubric = post(type="rubric", data=dict(name="线上判断", threshold=75,connectionId=connection,
            dimensions=[dict(name="遵循", description="指令遵循", weight=1)]))["id"]
        feedback = post(type="manageFeedbackKey", source="service", action="create")["token"]
        ingest(1, True)
        page.goto(url+"/#quality/local")
        button("配置评测范围").click()
        page.get_by_label("Agent 名称").fill("草稿专员")
        page.get_by_label("来源平台").fill("REST")
        page.get_by_label("随机抽样率").fill("100")
        page.get_by_label("已确认完整采集工具调用").check()
        button("禁止调用").click()
        button("业务字段").click()
        page.get_by_label("使用 LLM Judge").check()
        page.locator(".q").get_by_label("评分器").select_option(rubric)
        page.get_by_label("最终回答",exact=True).fill("output.answer")
        button("本地试算").click()
        page.get_by_label("我已核对模型").check()
        assert not calls
        page.get_by_label("确认范围和映射").check()
        screens("policy")
        button("启用策略").click()
        page.get_by_text("运行明细",exact=True).wait_for()
        for i in [2, 3, 4, 5]:
            ingest(i, i == 2)
        res = page.request.post(url+"/api/v1/feedback", headers={"Authorization":"Bearer "+feedback},
            data=dict(traceId="ac"*15+"02", type="rating", value="down",
                      eventId="opinion1", occurredAt=int(time.time()*1000)))
        assert res.ok,res.text()
        expect(page.locator(".q-sample")).to_have_count(4,timeout=48000)
        expect(page.locator(".q-stats")).to_contain_text("75%")
        expect(page.locator(".q-sample").filter(has_text="点踩")).to_have_count(1,timeout=26000)
        page.get_by_role("button",name="质量告警 · 1").click()
        button("确认告警").click()
        page.get_by_text("已确认，待恢复", exact=False).wait_for()
        screens("main")
        button("人工复核").click()
        button("抽取随机样本").click()
        page.get_by_label("判断原因").fill("根据授权证据复核")
        button("提交并揭示结果").click()
        page.get_by_text("上一条 ·",exact=False).wait_for()
        screens("review")
        button("返回概览").click()
        assert len(calls)==3, len(calls)
        assert "send_count" not in json.dumps(calls)
        page.locator(".q-sample").filter(has_text="未通过").click()
        page.get_by_text("检查依据",exact=True).wait_for()
        screens("detail")
        page.reload()
        button("标记问题").click()
        expect(page.get_by_label("问题类型")).to_have_value("未经授权的操作")
        page.locator("dialog input[type=checkbox]").last.check()
        button("保存问题").click()
        page.wait_for_url("**/#issues/local/*")
        assert not errors, errors
        print("Online quality preview, automatic sampling, 3/4, violation and issue OK")
    except Exception:
        print(page.locator("body").inner_text()[-1200:],errors)
        page.screenshot(path=".evalkit/q-fail.png",full_page=True)
        raise
    finally:
        server.shutdown()
        browser.close()
