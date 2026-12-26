"""Exercise calibration with a disposable project and a loopback Judge."""
import json, os, sys
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from threading import Thread
from playwright.sync_api import sync_playwright, expect

assert "evalkit-browser-" in os.environ.get("EVAL_DATA_DIR", "")
url = sys.argv[1]
api = url + "/api/evals?space=demo"
calls = []

class Judge(BaseHTTPRequestHandler):
    def do_POST(self):
        calls.append(json.loads(self.rfile.read(int(self.headers["Content-Length"]))))
        scores = [dict(name="事实准确", score=3, reason="机器依据")]
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.end_headers()
        self.wfile.write(json.dumps(dict(choices=[dict(message=dict(content=json.dumps(dict(scores=scores))))])).encode())

server = ThreadingHTTPServer(("127.0.0.1",0),Judge)
Thread(target=server.serve_forever,daemon=True).start()
with sync_playwright() as pw:
    browser = pw.chromium.launch(channel="chrome",headless=True)
    page = browser.new_page(viewport={"width":1440,"height":980})
    page.set_default_timeout(8000)
    errors = []
    page.on("pageerror", lambda e: errors.append(str(e)))
    page.on("dialog", lambda d: d.accept())
    def create(kind,**data):
        res = page.request.post(api,data=dict(type=kind,data=data))
        assert res.ok, res.text()
        return res.json()["id"]

    def button(text):
        return page.get_by_role("button",name=text,exact=True).first

    def widths(stage):
        for width in (390,768,1024,1440):
            page.set_viewport_size({"width":width,"height":980})
            page.wait_for_timeout(100)
            assert page.evaluate("document.body.scrollWidth")<=width, (stage,width)
            assert page.evaluate("!document.querySelector('dialog') || document.querySelector('dialog').scrollWidth <= document.querySelector('dialog').clientWidth")
            if os.environ.get("EVAL_SCREENSHOTS") and width in (390,1440):
                page.screenshot(path=f"/private/tmp/evalkit-{stage}-{width}.png", full_page=True)

    try:
        page.goto(url)
        button("评分器").click()
        button("标注校准").click()
        if not any(r.get("rubric") for r in page.request.get(api).json()["runs"]):
            expect(button("新建校准任务")).to_be_disabled()
        conn = create("connection",name="测试评审",protocol="chat",model="fixture",url="http://127.0.0.1:"+str(server.server_port))
        agent = create("agent",name="召回助手",version="v1",model="offline")
        rubric = create("rubric",name="召回邮件质量",connectionId=conn,threshold=75,dimensions=[dict(name="事实准确",weight=1,description="不得虚构用户奖励")])
        cases = [dict(id="Q"+str(i),input="为沉默用户撰写一封召回邮件",expected={},reference="语气温和，不得编造奖励。") for i in range(6)]
        dataset = create("dataset",name="校准用例",cases=cases)
        records = [dict(caseId=c["id"],attempt=1,ms=20,tokens=40,cost=0,trace=[],outcome=dict(answer="回来就送 50 元" if i%2 else "有空回来看看吧")) for i,c in enumerate(cases)]
        run = create("run",name="欢迎邮件初评",mode="import",agentId=agent,datasetId=dataset,rubricId=rubric,k=1,records=records)
        assert len(calls)==6
        page.reload()
        button("欢迎邮件初评").click()
        button("发起校准").click()
        expect(page.get_by_label("来源实验")).to_have_value(run)
        page.get_by_label("预留验证用例数").fill("1")
        expect(page.locator("dialog")).to_contain_text("验证 1 个用例")
        widths("create")
        button("创建并开始标注").click()
        expect(page.locator(".ca-answer")).to_be_visible()
        task = page.url.split("/")[-1]
        data = page.request.get(api+"&view=calibration&id="+task).json()
        assert data["state"]=="labeling"
        assert not any(k in json.dumps(data) for k in ['"held"', '"score"', '"passed"', '"review"', '"threshold"'])
        stale = dict(type="labelCalibration", id=task, index=data["items"][0]["index"],
                     label="pass", revision=1, taskRevision=data["revision"])
        first = page.get_by_label("选择标注样本").input_value()
        button("稍后处理").click()
        assert page.get_by_label("选择标注样本").input_value()!=first
        page.get_by_label("选择标注样本").select_option(first)
        button("只看待标注").click()
        widths("label")
        for i in range(6):
            output=page.locator(".ca-answer")
            expect(output).to_be_visible()
            assert "机器依据" not in page.content()
            if "50" in output.inner_text():
                button("不通过").click()
                page.get_by_label("原因标签").select_option("事实错误")
                page.get_by_label("判断依据").fill("未授权奖励")
            else:
                button("通过").click()
            save = button("保存并下一条" if i!=5 else "保存标注")
            if i==0:
                page.route("**/api/evals?space=demo",lambda route:route.abort(),times=1)
                save.click()
                expect(page.locator(".ca [role=alert]")).to_be_visible()
                expect(save).to_be_enabled()
            save.click()
            expect(page.locator(".ca-bar")).to_contain_text(f"已标注 {i+1}/6")
            if i==0:
                assert page.request.post(api,data=stale).status==409
                page.reload()
                expect(page.locator(".ca-bar")).to_contain_text("已标注 1/6")
        button("提交标注并查看分析").click()
        expect(page.locator(".ca-matrix")).to_be_visible()
        expect(page.locator(".ca tbody tr")).to_have_count(5)
        widths("analysis")
        page.locator(".ca-matrix button").filter(has_text="误放").click()
        page.get_by_label("筛选原因标签").select_option("事实错误")
        button("查看依据").click()
        expect(page.locator("dialog")).to_contain_text("机器依据")
        expect(page.locator("dialog")).to_contain_text("未授权奖励")
        button("关闭").click()
        line=page.get_by_label("候选及格线")
        line.fill("101")
        expect(page.locator(".ca-threshold [role=alert]")).to_be_visible()
        line.fill("81")
        expect(page.locator(".ca-threshold")).to_contain_text("通过转为拒绝 5 次")
        button("只看判定变化").click()
        expect(page.locator(".ca tbody tr")).to_have_count(5)
        button("确认并查看验证结果").click()
        expect(page.locator(".ca-threshold")).to_contain_text("已锁定候选")
        expect(line).to_have_count(0)
        expect(page.locator(".ca tbody tr")).to_have_count(1)
        widths("validation")
        button("调参组 · 5 个用例").click()
        expect(page.locator(".ca tbody tr")).to_have_count(5)
        page.get_by_label("新标准名称").fill("召回质量校准版")
        button("另存为新评分标准").click()
        button("查看新标准").click()
        expect(page.locator(".connection").filter(has_text="召回质量校准版")).to_contain_text("及格线 81 分")
        button("评测实验").click()
        button("新建实验").click()
        page.get_by_label("执行方式").select_option("import")
        expect(page.get_by_label("评分方式")).to_contain_text("召回质量校准版")
        button("关闭").click()
        button("评分器").click()
        button("标注校准").click()
        button("查看结果").click()
        expect(page.locator(".ca-threshold")).to_contain_text("已锁定候选")
        button("返回校准任务").click()
        expect(page.locator(".ca-line").first).to_contain_text("欢迎邮件初评")
        button("新建校准任务").click()
        page.get_by_label("来源实验").select_option(run)
        page.get_by_label("抽取用例数").fill("1")
        expect(page.locator("dialog")).to_contain_text("需标注 1 次尝试")
        button("创建并开始标注").click()
        expect(page.locator(".ca-answer")).to_be_visible()
        button("无法判断").click()
        expect(button("保存标注")).to_be_disabled()
        page.get_by_label("判断依据").fill("缺少活动规则")
        button("保存标注").click()
        button("提交标注并查看分析").click()
        expect(page.locator(".ca")).to_contain_text("数据不足")
        expect(line).to_have_count(0)
        page.get_by_label("切换项目").select_option("local")
        button("评分器").click()
        button("标注校准").click()
        expect(page.locator(".ca-line")).to_have_count(0)
        assert len(calls)==6 and not errors, errors
        print("Calibration browser flow passed")
    except Exception:
        print(page.locator("body").inner_text()[-1300:],errors)
        raise
    finally:
        browser.close()
        server.shutdown()
