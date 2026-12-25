"""Exercise the plan editor, inbox, and unattended timer in a temporary project."""
import os, sys, time
from playwright.sync_api import sync_playwright, expect

assert "evalkit-browser-" in os.environ.get("EVAL_DATA_DIR", "")
url = sys.argv[1]
api = url + "/api/evals?space=demo"
with sync_playwright() as playwright:
    browser = playwright.chromium.launch(channel="chrome", headless=True)
    ctx = browser.new_context(viewport={"width": 1440, "height": 960})
    errors = []

    def visit():
        tab = ctx.new_page()
        tab.on("pageerror", lambda err: errors.append(str(err)))
        tab.goto(url)
        expect(tab.locator("h1")).to_have_text("评测概览")
        return tab

    def post(body):
        res = ctx.request.post(api, data=body)
        assert res.ok, res.text()
        return res.json()

    def button(text):
        return page.get_by_role("button", name=text, exact=True).first

    def widths(name):
        for width in (390, 768, 1024, 1440):
            page.set_viewport_size({"width": width, "height": 960})
            assert page.evaluate("document.body.scrollWidth") <= width
            assert page.locator("dialog").evaluate_all("(els) => els.every(d=>d.scrollWidth<=d.clientWidth)")
            if os.environ.get("EVAL_SCREENSHOTS") and width in (390,1440):
                page.screenshot(path=f"/private/tmp/{name}-{width}.png")

    dataset = post(dict(type="dataset", data=dict(name="计划测试集", cases=[
        dict(id="S01", input="测试", expected=dict(score=1), operators=dict(score="gt"))
    ])))["id"]
    page = visit()
    page.set_default_timeout(9000)
    button("评测实验").click()
    button("执行计划").click()
    button("新建计划").click()
    page.locator("dialog [name=name]").fill("每周冒烟")
    page.get_by_label("Agent 版本（首选）").select_option("agent00")
    page.locator("dialog .split select").first.select_option(dataset)
    page.get_by_label("每条用例执行次数").select_option("1")
    page.get_by_label("执行频率").select_option("weekly")
    button("周六").click()
    expect(page.locator(".timing-preview")).to_contain_text("下次运行")
    page.get_by_label("仅异常告警").check()
    page.get_by_label("成功率低于").fill("100")
    widths("schedule-form")
    button("保存计划").click()
    expect(page.locator(".plan-row").first).to_contain_text("每周冒烟")
    button("停用").click()
    button("编辑").click()
    expect(page.get_by_label("成功率低于")).to_have_value("100")
    page.get_by_label("执行频率").select_option("interval")
    page.get_by_label("间隔分钟数").fill("30")
    button("保存计划").click()
    expect(page.locator(".plan-row").first).to_contain_text("每 30 分钟")
    button("启用").click()
    expect(button("停用")).to_be_visible()
    widths("schedule-list")
    button("立即执行").click()
    button("确认执行").click()
    expect(page.locator("dialog")).to_have_count(0)
    button("查看结果通知").click()
    expect(page.locator(".plan-row").first).to_contain_text("异常告警", timeout=15000)
    expect(page.locator(".alert-reasons").first).to_contain_text("100%")
    widths("schedule-inbox")
    button("标为已读").click()
    expect(button("标为已读")).to_have_count(0)
    button("执行计划").click()
    button("删除计划 每周冒烟").click()
    button("确认删除").click()
    expect(page.locator(".plan-row")).to_have_count(0)

    start = int(time.time()*1000) + 3500
    post(dict(type="schedule", data=dict(type="run", data=dict(
        name="离线定时", agentId="agent00", datasetId=dataset, mode="demo", k=1)),
        timing=dict(frequency="once", start=start, minutes=60, days=[], offset=480),
        policy=dict(mode="all")))
    page.close()
    assert not ctx.pages and time.time()*1000 < start
    time.sleep(8)
    feed = ctx.request.get(api + "&view=schedules").json()
    plan = feed["plans"][0]
    assert not plan["enabled"] and plan["lastAt"] >= start
    assert plan["lastJob"]["state"] == "completed", plan
    assert feed["notices"][0]["name"] == "离线定时"
    page = visit()
    button("查看结果通知").click()
    expect(page.locator(".plan-row").first).to_contain_text("离线定时")
    button("查看报告").click()
    expect(page.locator("h1")).to_have_text("实验报告")
    assert not errors, errors
    browser.close()
    print("Plans, alerts, unattended dispatch and reopening reports passed")
