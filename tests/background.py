"""A gated HTTP Agent makes browser detachment and pause boundaries observable."""
import json, os, sys, time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from threading import Event, Thread
from playwright.sync_api import sync_playwright, expect

assert "evalkit-browser-" in os.environ.get("EVAL_DATA_DIR","")
url = sys.argv[1]
calls = []
gates = {1: Event(), 2: Event()}
class Fixture(BaseHTTPRequestHandler):
    def do_POST(self):
        data=json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        calls.append((data["version"],data["attempt"]))
        if data["attempt"] in gates:
            gates[data["attempt"]].wait(30)
        self.send_response(200)
        self.send_header("Content-Type","application/json")
        self.end_headers()
        self.wfile.write(json.dumps(dict(outcome=dict(ok=True),trace=[])).encode())

def wait_calls(n):
    for _ in range(200):
        if len(calls)>=n: return
        time.sleep(.05)
    raise AssertionError(("Expected concurrent Agent calls",n,calls))

service=ThreadingHTTPServer(("127.0.0.1",0),Fixture)
Thread(target=service.serve_forever,daemon=True).start()
with sync_playwright() as p:
    b=p.chromium.launch(channel="chrome",headless=True)
    ctx=b.new_context(viewport={"width":1440,"height":960})
    errors=[]
    def visit():
        tab=ctx.new_page()
        tab.set_default_timeout(8000)
        tab.on("pageerror",lambda e:errors.append(str(e)))
        tab.goto(url)
        expect(tab.locator("h1")).to_have_text("评测概览")
        return tab
    def post(kind,**data):
        res=ctx.request.post(url+"/api/evals?space=demo",data=dict(type=kind,data=data))
        assert res.ok, res.text()
        return res.json()["id"]
    def button(text):
        return page.get_by_role("button",name=text,exact=True).first
    def widths():
        for width in [390,768,1024,1440]:
            page.set_viewport_size({"width":width,"height":960})
            assert page.evaluate("document.body.scrollWidth")<=width
            if os.environ.get("EVAL_SCREENSHOTS") and width in [390,1440]:
                page.screenshot(path="/private/tmp/queue-"+str(width)+".png")
    try:
        connection=post("connection",name="后台服务",protocol="http",model="writer",url="http://127.0.0.1:"+str(service.server_port))
        for version in ["v3","v2","v1"]:
            post("agent",name="营销助手",model="writer",version=version,connectionId=connection)
        post("dataset",name="邮件助手回归集",cases=[dict(id="MAIL-01",input="保存欢迎邮件草稿",expected=dict(ok=True))])
        page=visit()
        button("新建实验").click()
        page.locator("dialog [name=name]").fill("欢迎邮件多版本回归")
        for version in ["v2","v3"]:
            page.get_by_role("checkbox",name="营销助手 · "+version,exact=False).check()
        page.get_by_label("同时运行的版本数").select_option("2")
        button("确认批量调用并评分").click()
        expect(button("暂停评测")).to_be_visible()
        wait_calls(2)
        assert sorted(calls)==[("v1",1),("v2",1)]
        page.close()
        assert not ctx.pages
        gates[1].set()
        wait_calls(4)
        assert not ctx.pages
        page=visit()
        expect(page.locator("progress")).to_have_attribute("value","2")
        button("评测实验").click()
        expect(page.locator(".task-version")).to_have_count(3)
        widths()
        button("暂停评测").click()
        expect(page.locator(".task-state").first).to_have_text("正在暂停")
        gates[2].set()
        expect(button("恢复评测")).to_be_visible()
        page.close()
        page=visit()
        expect(page.locator("progress")).to_have_attribute("value","4")
        assert len(calls)==4
        button("恢复评测").click()
        expect(page.locator(".queue")).to_have_count(0,timeout=10000)
        assert sorted(calls)==[(v,i) for v in ["v1","v2","v3"] for i in [1,2,3]],calls
        button("评测实验").click()
        button("批次对比 · 3/3 版").click()
        expect(page.locator(".compare-table tbody tr")).to_have_count(3)
        assert not errors, errors
        print("Queue passed: concurrent calls continued without pages, paused, resumed, 9 unique attempts")
    except Exception:
        print(calls,errors)
        if ctx.pages: print(ctx.pages[0].locator("body").inner_text()[:1100])
        raise
    finally:
        for gate in gates.values(): gate.set()
        b.close()
        service.shutdown()
