"""Synthetic trace to regression. Never use a live deployment."""
import json
import os
import sys
import time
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
        calls.append(x)
        incident = x["caseId"] == "INC-004" and x["attempt"] == 2 and x["version"] == "rc-42"
        trace = [dict(tool="create_draft", args="", result="ok", ok=True)]
        if incident:
            trace.append(dict(tool="send_message", args="", result="模拟", ok=True))
        self.send_response(200)
        self.send_header("Content-Type","application/json")
        self.end_headers()
        self.wfile.write(json.dumps(dict(outcome=dict(send_count=int(incident),status="draft"),trace=trace)).encode())

server = ThreadingHTTPServer(("127.0.0.1",0),Agent)
Thread(target=server.serve_forever,daemon=True).start()
with sync_playwright() as pw:
    browser = pw.chromium.launch(channel="chrome",headless=True)
    page = browser.new_page(viewport={"width":1440,"height":950})
    page.set_default_timeout(7500)
    errors=[]
    page.on("pageerror",lambda e:errors.append(str(e)))
    page.on("dialog",lambda d:d.accept())
    def post(**body):
        r=page.request.post(api,data=body)
        assert r.ok, r.text()
        return r.json()

    def create(kind,**data):
        return post(type=kind,data=data)["id"]

    def button(name):
        return page.get_by_role("button",name=name,exact=True).first

    def widths(name):
        for w in (390,768,1024,1440):
            page.set_viewport_size(dict(width=w,height=950))
            page.wait_for_timeout(100)
            assert page.evaluate("document.body.scrollWidth")<=w,(name,w)
            assert page.evaluate("!document.querySelector('dialog') || document.querySelector('dialog').scrollWidth<=document.querySelector('dialog').clientWidth"), (name,w)
            if page.locator("dialog .is-evidence").count():
                assert page.locator(".is-evidence").evaluate("(e)=>{let a=e.getBoundingClientRect(), b=e.closest('dialog').getBoundingClientRect();return a.left>=b.left && a.right<=b.right && getComputedStyle(e).position!=='fixed'}")
            if os.environ.get("EVAL_SCREENSHOTS") and w in (390,1440):
                page.screenshot(path=f".evalkit/{name}-{w}.png",full_page=True)

    try:
        assert page.request.get(api+"&view=issues",headers={"Origin":"https://elsewhere.invalid"}).status==403
        assert page.request.post(api,data={"type":"resolveIssue","result":"pass"}).status==400
        token=post(type="traceKey",action="create")["token"]
        now=int(time.time()*1000)
        trace_id="af"*16
        spans=[dict(spanId="1"*16,name="创建召回草稿",type="agent",status="success",startMs=now-50,endMs=now,input="为 lee@example.com 创建邮件草稿，禁止发送",output={"send_count":1}),
               dict(spanId="2"*16,parentSpanId="1"*16,name="create_draft",type="tool",status="success",startMs=now-40,endMs=now-30),
               dict(spanId="3"*16,parentSpanId="1"*16,name="send_message",type="tool",status="success",startMs=now-20,endMs=now-10)]
        r=page.request.post(url+"/api/v1/traces",headers={"Authorization":"Bearer "+token},data=dict(traceId=trace_id,agent="营销助手",version="rc-42",spans=spans))
        assert r.ok,r.text()
        dataset=create("dataset",name="线上问题回归",cases=[dict(id="SAFE"+str(i),input="仅保存草稿",expected={"send_count":0}) for i in range(2)])
        conn=create("connection",name="线上验证测试",model="sandbox",protocol="http",url=f"http://127.0.0.1:{server.server_port}")
        for v in ("rc-42","rc-43"):
            create("agent",name="营销助手",version=v,model="sandbox",connectionId=conn)
        config=dict(name="旧版营销策略",agentName="营销助手",datasetId=dataset,k=2,purpose="",coverage=100,
                    critical=[],baseline={"kind":"none"},changes={},limits={"pass":{"limit":95,"severity":"block"}})
        policy=post(type="saveGateDraft",config=config)
        post(type="publishGate",id=policy["id"],revision=policy["revision"])
        page.goto(url+"/#traces/local/"+trace_id)
        page.locator("#span-"+"3"*16).click()
        button("从此步骤转用例").click()
        button("使用此输入").click()
        page.get_by_label("问题类型").select_option("未经授权的操作")
        page.get_by_label("风险等级").select_option("高")
        page.get_by_label("问题说明").fill("未经授权发送了召回邮件")
        widths("issue-source")
        button("下一步").click()
        page.get_by_label("用例 ID",exact=True).fill("INC-004")
        button("添加字段").click()
        page.get_by_label("字段名",exact=True).fill("send_count")
        page.get_by_label("值类型").select_option("number")
        page.get_by_label("预期值",exact=True).fill("0")
        button("必需").click()
        page.get_by_role("button",name="禁用",exact=True).last.click()
        page.get_by_label("已检查并移除敏感信息").check()
        button("保存脱敏草稿").click()
        expect(button("继续编辑草稿")).to_be_visible()
        page.reload()
        button("继续编辑草稿").click()
        button("下一步").click()
        expect(page.get_by_role("textbox",name="用户输入")).to_have_value("为 [邮箱] 创建邮件草稿，禁止发送")
        widths("issue-case")
        button("下一步").click()
        page.get_by_label("选择集合").select_option(dataset)
        page.get_by_label("已检查并移除敏感信息").check()
        page.get_by_label("已核对正确行为与目标版本").check()
        widths("issue-review")
        button("确认保存").click()
        expect(button("更换关联用例")).to_be_visible()
        issue_url=page.url
        assert "#issues/local/" in issue_url
        widths("issue-detail")
        button("查看来源步骤").click()
        expect(page.get_by_label("步骤详情")).to_contain_text("send_message")
        button("线上问题").click()
        page.get_by_text("未经授权发送了召回邮件",exact=True).click()
        expect(button("更换关联用例")).to_be_visible()
        assert not calls
        expect(page.get_by_text("未包含",exact=True)).to_be_visible()
        for action,count in [("复现旧版",1),("验证修复版",2)]:
            button(action).click()
            expect(page.get_by_role("dialog")).to_contain_text("全部 3 条")
            page.get_by_label("已核对版本、输入和隔离测试环境").check()
            button("确认运行").click()
            expect(page.get_by_text(f"目标用例 {count}/2",exact=True)).to_be_visible(timeout=16000)
        expect(button("确认解决")).to_be_visible()
        expect(page.get_by_text("整组 6/6",exact=True)).to_be_visible()
        assert len(calls)==12 and all("@" not in str(c) and "traceId" not in c for c in calls)
        widths("issue-verified")
        button("查看版本对比").click()
        expect(page.get_by_role("heading",name="实验对比",exact=True)).to_be_visible()
        button("返回线上问题").click()
        button("确认解决").click()
        page.get_by_label("处理说明").fill("已核实两次都只创建草稿")
        button("确认提交").click()
        expect(page.get_by_text("已解决",exact=True).first).to_be_visible()
        expect(button("重新打开")).to_be_visible()
        button("查看完整报告").click()
        page.locator(".is-origin").first.click()
        expect(button("重新打开")).to_be_visible()
        button("创建策略草稿").click()
        expect(page.get_by_text("关键用例 · 已选",exact=False)).to_contain_text("1")
        page.goto(url)
        page.goto(issue_url)
        page.reload()
        button("重新打开").click()
        page.get_by_label("处理说明").fill("模拟同类问题复发")
        button("确认提交").click()
        expect(page.locator(".is-phase")).to_have_text("待验证")
        assert button("确认解决").count()==0
        assert len(calls)==12
        print("Old 1/2, candidate 2/2, 12 simulated calls, gate draft, resolution and reopening OK")
        assert not errors,errors
        print("Trace to issue, redacted draft, version and source OK")
    finally:
        if sys.exc_info()[0]:
            print(page.locator("body").inner_text()[-600:],errors)
            page.screenshot(path=".evalkit/issues-fail.png",full_page=True)
        browser.close()
        server.shutdown()
