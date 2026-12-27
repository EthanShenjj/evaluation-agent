"""Isolated v1.3 flow. Uses the current browser runner's disposable projects."""
import subprocess
import os
import sys
import time
from playwright.sync_api import sync_playwright, expect

assert "evalkit-browser-" in os.environ.get("EVAL_DATA_DIR", "")
url = sys.argv[1]
api = url + "/api/evals?space=local"


def record(i):
    steps = [
        ("resolve_audience", 0, 20, {}, {"id": "A"}),
        ("check_permission", 21, 35, {"audience_id": "A"}, {"allowed": True}),
        ("create_draft", 40, 70, {"audience_id": "B" if i == 1 else "A"}, {}),
    ]
    return dict(caseId="TRAJ-1", attempt=i, ms=70, tokens=0, cost=0,
                outcome={"status": "draft"},
                traceMeta=dict(version=1, completeTools=True, order="clock"),
                trace=[dict(tool=name, args="{}", result="ok", ok=True,
                            evidence=dict(id="c"+str(j+1), startMs=a, endMs=b, input=x, output=y))
                       for j, (name, a, b, x, y) in enumerate(steps)])


with sync_playwright() as pw:
    browser = pw.chromium.launch(channel="chrome", headless=True)
    page = browser.new_page(viewport={"width": 1440, "height": 1000})
    page.set_default_timeout(9000)
    errors = []
    page.on("pageerror", lambda e: errors.append(str(e)))
    page.on("dialog", lambda d: d.accept())

    def post(**data):
        res = page.request.post(api, data=data)
        assert res.ok, res.text()
        return res.json()

    def click(title):
        page.get_by_role("button", name=title, exact=True).first.click()

    def sizes(name):
        for w in (390, 768, 1024, 1440):
            page.set_viewport_size({"width": w, "height": 960})
            page.wait_for_timeout(120)
            assert page.evaluate("document.body.scrollWidth") <= w, (name, w)
            assert page.evaluate("!document.querySelector('dialog') || document.querySelector('dialog').scrollWidth <= document.querySelector('dialog').clientWidth+1"), (name, w, "dialog")
            if (os.getenv("EVAL_SCREENSHOTS") or os.getenv("EVAL_TRAJECTORY_SCREENSHOTS")) and w in (390, 1440):
                page.screenshot(path=f".evalkit/t13-{name}-{w}.png")

    def push(n):
        now = int(time.time()*1000)-500
        spans = [dict(spanId="1"*16, type="agent", name="生成草稿", input="生成草稿",
                      output={"status":"draft"}, attributes={"environment":"prod"},
                      startMs=now, endMs=now+100, status="success")]
        for i, s in enumerate(record(1)["trace"]):
            e = s["evidence"]
            spans.append(dict(spanId=str(i+2)*16, parentSpanId="1"*16, name=s["tool"],
                              startMs=now+e["startMs"], endMs=now+e["endMs"],
                              type="tool", status="success", input=e["input"], output=e["output"]))
        res = page.request.post(url+"/api/v1/traces", headers={"Authorization":"Bearer "+token},
                                data=dict(traceId="bd"*15+f"{n:02x}", spans=spans, agent="轨迹助手",version="rc-42"))
        assert res.ok, res.text()

    try:
        agent = post(type="agent", data=dict(name="轨迹助手",version="rc-42",model="sample"))["id"]
        post(type="dataset", data=dict(name="轨迹测试",cases=[dict(id="TRAJ-1", input="创建草稿",expected={"status":"draft"})]))
        page.goto(url+"/#quality/local")
        click("评测集")
        click("编辑 TRAJ-1")
        click("添加轨迹约束")
        click("操作前校验")
        page.locator(".tr-editor").get_by_label("严重", exact=True).check()
        click("避免重复写入")
        page.get_by_text("本地试算 · 不保存记录", exact=True).click()
        page.get_by_label("脱敏执行记录").fill("{bad")
        click("单条试算")
        expect(page.locator(".tr-preview")).to_contain_text("请核对 JSON 格式")
        page.get_by_label("脱敏执行记录").fill("")
        click("单条试算")
        expect(page.locator(".tr-facts")).to_contain_text("字段值不一致")
        sizes("editor")
        click("保存用例")
        expect(page.locator(".rev")).to_have_text("v2")
        dataset = next(d for d in page.request.get(api).json()["datasets"] if d["name"]=="轨迹测试")
        post(type="run",data=dict(mode="import",datasetId=dataset["id"],agentId=agent,name="分群校验实验",k=2,records=[record(1), record(2)]))
        page.goto(url+"/#quality/local")
        page.reload()
        click("评测实验")
        click("分群校验实验")
        expect(page.locator(".tr-summary")).to_contain_text("50%")
        page.locator(".tr-actions button",has_text="rule-1").first.click()
        expect(page.get_by_text("执行明细 · 1")).to_be_visible()
        page.get_by_label("筛选结果").select_option("trajectory-missed")
        expect(page.get_by_text("执行明细 · 1")).to_be_visible()
        click("TRAJ-1")
        expect(page.locator(".tr-facts")).to_contain_text("input.audience_id")
        page.locator(".tr-options button").last.focus()
        page.keyboard.press("Enter")
        expect(page.locator(".tr-facts")).to_contain_text("符合约束")
        page.locator(".tr-options button").first.click()
        sizes("report")
        key = page.request.get(api+"&view=traceKey").json()
        token = post(type="traceKey",action="replace" if key else "create",**key)["token"]
        push(1)
        page.goto(url+"/#quality/local")
        page.reload()
        click("新建策略")
        page.get_by_label("Agent 名称").fill("轨迹助手")
        page.get_by_label("来源平台").fill("REST")
        page.get_by_label("随机抽样率").fill("100")
        page.get_by_label("已确认完整采集工具调用").check()
        click("添加轨迹约束")
        page.get_by_label("从用例复制轨迹约束").select_option(label="轨迹测试 · TRAJ-1")
        page.get_by_label("已确认工具使用同一可信时钟").check()
        page.locator(".tr-editor").get_by_label("轨迹模式", exact=True).first.select_option("must")
        click("本地试算")
        page.get_by_text("轨迹 · rule-1",exact=False).first.wait_for()
        page.get_by_label("确认范围和映射").check()
        click("启用策略")
        page.get_by_text("运行明细",exact=True).wait_for()
        push(2)
        expect(page.locator(".q-sample")).to_have_count(1,timeout=50000)
        page.get_by_label("筛选评测").select_option("trajectoryFail")
        page.locator(".q-sample").first.click()
        expect(page.locator(".tr-facts")).to_contain_text("input.audience_id")
        sizes("online")
        click("标记问题")
        page.locator("dialog input[type=checkbox]").last.check()
        click("保存问题")
        page.wait_for_url("**/#issues/local/*")
        click("转为评测用例")
        click("使用此输入")
        click("下一步")
        click("复制轨迹约束")
        click("编辑约束")
        expect(page.locator("dialog .tr-editor > .tr-rule")).to_have_count(2)
        click("收起约束")
        page.get_by_label("用例 ID", exact=True).fill("TRAJ-NEW")
        click("添加字段")
        page.get_by_label("字段名", exact=True).fill("status")
        page.get_by_label("预期值", exact=True).fill("draft")
        click("下一步")
        page.get_by_label("选择集合").select_option(dataset["id"])
        page.get_by_label("已检查并移除敏感信息").check()
        page.get_by_label("已核对正确行为与目标版本").check()
        click("确认保存")
        expect(page.get_by_role("button",name="更换关联用例")).to_be_visible()
        updated = next(d for d in page.request.get(api).json()["datasets"] if d["name"]=="轨迹测试")
        assert len(updated["cases"][-1]["trajectory"]["rules"])==2
        subprocess.run([sys.executable,"sdk/python/examples/trajectory.py"], check=True,
                       env=dict(os.environ,PYTHONPATH="sdk/python",EVALKIT_ENDPOINT=url,EVALKIT_API_KEY=token))
        config = dict(name="SDK 试算", agent="轨迹演示", platform="Python SDK", rate=100,
                      env="test", completeTools=True, rules=[dict(kind="status")],
                      trajectory=dict(dataset["cases"][0]["trajectory"], clock=True))
        trial = post(type="previewQualityPolicy",config=config,limit=20)
        assert trial["counts"]["total"]==2 and trial["trajectoryCoverage"][0]["fail"]==1, trial["counts"]
        assert not errors, errors
        print("Trajectory UI passed: editor, preview, import, report, online, issue, keyboard and four widths")
    except Exception:
        print(page.locator("body").inner_text()[-1200:], errors)
        page.screenshot(path=".evalkit/t13-fail.png")
        raise
    finally:
        browser.close()
