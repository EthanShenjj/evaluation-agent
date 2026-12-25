"""Batch evaluation against a disposable workspace and local HTTP fixture."""
import json, os, sys, time, zipfile
from threading import Thread
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from playwright.sync_api import sync_playwright, expect

assert "evalkit-browser-" in os.environ.get("EVAL_DATA_DIR", "")
calls = []
class Fixture(BaseHTTPRequestHandler):
    def do_POST(self):
        data = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        call = (data["version"], data["attempt"])
        calls.append(call)
        ok = call != ("v2", 2) or calls.count(call) > 1
        time.sleep(.32)
        self.send_response(200)
        self.send_header("Content-Type","application/json")
        self.end_headers()
        self.wfile.write(json.dumps(dict(outcome=dict(ok=ok),trace=[],tokens=30,cost=.002)).encode())

url = sys.argv[1]
service = ThreadingHTTPServer(("127.0.0.1",0),Fixture)
Thread(target=service.serve_forever,daemon=True).start()
with sync_playwright() as p:
    b=p.chromium.launch(channel="chrome",headless=True)
    page=b.new_page(viewport={"width":1440,"height":960})
    page.set_default_timeout(7500)
    errors=[]
    page.on("pageerror",lambda e:errors.append(str(e)))
    def save(kind,**data):
        response=page.request.post(url+"/api/evals?space=demo",data={"type":kind,"data":data})
        assert response.ok, response.text()
        return response.json()["id"]
    def button(name):
        return page.get_by_role("button",name=name,exact=True).first
    def widths():
        for w in [390,768,1100,1440]:
            page.set_viewport_size({"width":w,"height":960})
            page.wait_for_timeout(80)
            assert page.evaluate("document.body.scrollWidth")<=w
            assert page.evaluate("!document.querySelector('dialog') || document.querySelector('dialog').scrollWidth<=document.querySelector('dialog').clientWidth")
    def shot(name):
        if os.environ.get("EVAL_SCREENSHOTS"):
            page.screenshot(path="/private/tmp/experiment-"+name+".png")
    try:
        target=save("connection",name="实验服务",model="mail",protocol="http",url="http://127.0.0.1:"+str(service.server_port))
        for version in ["v2","v1"]:
            save("agent",name="Mail Agent",model="mail",version=version,connectionId=target)
        save("dataset",name="邮件草稿",cases=[dict(id="Q1",input="为新用户创建欢迎邮件草稿",expected=dict(ok=True))])
        page.goto(url)
        page.wait_for_load_state("networkidle")
        button("评测实验").click()
        button("新建实验").click()
        page.locator("dialog [name=name]").fill("欢迎邮件回归")
        page.get_by_role("checkbox",name="Mail Agent · v2",exact=False).check()
        expect(page.locator("dialog")).to_contain_text("预计最多 6 次请求")
        widths()
        shot("form")
        button("确认批量调用并评分").click()
        expect(page.locator("progress")).to_be_visible()
        shot("live")
        expect(page.locator("h1")).to_have_text("实验对比")
        expect(page.locator(".case-matrix")).to_contain_text("回退 -1")
        widths()
        shot("results")
        page.get_by_label("用例变化").select_option("down")
        page.get_by_label("对比基线").select_option(index=1)
        expect(page.get_by_text("没有符合条件的用例")).to_be_visible()
        page.get_by_label("用例变化").select_option("up")
        expect(page.locator(".case-matrix")).to_contain_text("改善 +1")
        with page.expect_download() as file:
            button("导出 Excel 报告").click()
        with zipfile.ZipFile(file.value.path()) as book:
            assert "xl/worksheets/sheet3.xml" in book.namelist()
            assert "版本对比" in book.read("xl/workbook.xml").decode()
        button("重试失败项").click()
        expect(page.locator("dialog")).to_contain_text("仅重试 1 次")
        button("确认重试").click()
        expect(page.locator(".compare-table")).to_contain_text("欢迎邮件回归 · 重试")
        assert sorted(calls[:-1])==[(v,n) for v in ["v1","v2"] for n in range(1,4)] and calls[-1]==("v2",2),calls
        button("返回实验列表").click()
        page.reload()
        page.wait_for_load_state("networkidle")
        button("评测实验").click()
        button("批次对比 · 2/2 版").click()
        expect(page.locator(".case-matrix")).to_contain_text("回退 -1")
        button("返回实验列表").click()
        for name in ["欢迎邮件回归 · 重试","欢迎邮件回归"]:
            page.get_by_role("checkbox", name="选择 "+name+" Mail Agent v2",exact=True).check()
        button("对比所选（2）").click()
        expect(page.locator(".case-matrix")).to_contain_text("回退 -1")
        page.locator(".compare-table button.link").first.click()
        expect(button("查看原报告")).to_be_visible()
        with page.expect_download() as report:
            button("导出 Excel 报告").click()
        assert report.value.suggested_filename.endswith(".xlsx")
        assert not errors,errors
        print("Experiment browser flow passed")
    except Exception:
        print(page.locator("body").inner_text()[:1100], errors)
        raise
    finally:
        b.close()
        service.shutdown()
