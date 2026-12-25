"""Create a local two-version regression, pin its baseline and verify the next run."""
import json, os, sys, time
from threading import Thread
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from playwright.sync_api import sync_playwright, expect

assert "evalkit-browser-" in os.environ.get("EVAL_DATA_DIR", "")
url = sys.argv[1]
api = url + "/api/evals?space=demo"
class Fixture(BaseHTTPRequestHandler):
    def do_POST(self):
        data = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        ok = data["version"] == "v1" or data["attempt"] == 1
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.end_headers()
        self.wfile.write(json.dumps(dict(outcome=dict(ok=ok), trace=[])).encode())

service = ThreadingHTTPServer(("127.0.0.1",0),Fixture)
Thread(target=service.serve_forever, daemon=True).start()
with sync_playwright() as pw:
    browser = pw.chromium.launch(channel="chrome",headless=True)
    page = browser.new_page(viewport={"width":1440,"height":990})
    page.set_default_timeout(7500)
    errors=[]
    page.on("pageerror",lambda e:errors.append(str(e)))
    def create(kind,**data):
        res=page.request.post(api,data=dict(type=kind,data=data))
        assert res.ok,res.text()
        return res.json()["id"]
    def button(text):
        return page.get_by_role("button",name=text,exact=True).first
    def screenshot(name):
        for width in (390,768,1440):
            page.set_viewport_size({"width":width,"height":990})
            page.wait_for_timeout(120)
            assert page.evaluate("document.body.scrollWidth")<=width
            if os.environ.get("EVAL_SCREENSHOTS") and width!=768:
                page.screenshot(path=f"/private/tmp/{name}-{width}.png")
    def run():
        target=page.locator(".plan-row").filter(has_text="版本回归检查").first
        target.get_by_role("button",name="立即执行").click()
        button("确认执行").click()
        expect(page.locator("dialog")).to_have_count(0)
        button("查看结果通知").click()
        page.get_by_label("筛选通知").select_option("regressions")
        expect(page.locator(".alert-reasons").first).to_contain_text("回退阈值 10个百分点",timeout=15000)
        button("执行计划").click()
        target.get_by_role("button",name="历史与趋势").click()

    connection=create("connection",name="趋势测试",protocol="http",model="qa",url="http://127.0.0.1:"+str(service.server_port))
    stable, candidate = [create("agent",name="客服助手",version=v,connectionId=connection,model="qa") for v in ["v1","v2"]]
    dataset=create("dataset",name="客服回归集",cases=[dict(id="C01",input="检查状态",expected=dict(ok=True))])
    page.goto(url)
    button("评测实验").click()
    button("执行计划").click()
    button("新建计划").click()
    page.locator("dialog [name=name]").fill("版本回归检查")
    page.get_by_label("Agent 版本（首选）").select_option(candidate)
    page.get_by_role("checkbox",name="客服助手 · v1").check()
    page.locator("dialog .split select").first.select_option(dataset)
    page.get_by_label("每条用例执行次数").select_option("2")
    page.get_by_label("基线版本",exact=True).select_option(stable)
    page.get_by_label("成功率下降",exact=True).fill("10")
    page.get_by_label("仅异常告警").check()
    page.get_by_label("成功率低于").fill("")
    page.get_by_label("安全违规达到").fill("")
    screenshot("limits")
    button("确认并保存计划").click()
    expect(page.locator(".plan-row").first).to_contain_text("同轮基线 客服助手 v1")
    run()
    expect(page.locator(".history-run .bad").first).to_contain_text("-50个百分点")
    button("设为基线").click()
    expect(page.locator("dialog select[name=baseline] option:checked")).to_contain_text("固定报告")
    button("确认并保存计划").click()
    expect(page.locator(".plan-row").first).to_contain_text("固定基线")
    run()
    expect(page.locator(".history-run")).to_have_count(2,timeout=15000)
    expect(page.locator(".history-run").first).to_contain_text("固定基线")
    expect(page.locator(".history-run").first.locator(".bad").first).to_contain_text("回退",timeout=10000)
    expect(page.locator(".trend-plot svg").first).to_be_visible()
    screenshot("history")
    page.get_by_label("趋势指标").select_option("latency")
    button("仅看回退 · 2").click()
    button("查看对比").click()
    expect(page.get_by_label("对比基线").locator("option:checked")).to_contain_text("v1")
    button("返回实验列表").click()
    expect(page.locator(".history-run")).to_have_count(2)
    assert not errors,errors
    browser.close()
service.shutdown()
print("History, regression alerts, chart, frozen and in-batch baselines passed")
