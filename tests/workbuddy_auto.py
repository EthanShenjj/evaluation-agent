"""Official flow on isolated OAuth + ACP fixtures. No real credentials."""
import json
import os
import re
import subprocess
import sys
import uuid
import zipfile
from pathlib import Path
from playwright.sync_api import sync_playwright, expect

url = sys.argv[1]
root = Path(os.environ["EVAL_DATA_DIR"])
assert root.name.startswith("evalkit-browser-")
assert os.environ["WORKBUDDY_CLIENT_ID"] == "evalkit-test-only"
suffix = uuid.uuid4().hex[:6]
name = "自动连接" + suffix

with sync_playwright() as pw:
    browser = pw.chromium.launch(channel="chrome", headless=True)
    ctx = browser.new_context(viewport={"width": 1366, "height": 920})
    page = ctx.new_page()
    errors = []
    page.on("pageerror", lambda exc: errors.append(str(exc)))
    page.set_default_timeout(12000)

    def click(t):
        page.get_by_role("button", name=t, exact=True).first.click()

    def field(t):
        return page.locator(f'dialog [name="{t}"]')

    def width_test():
        for w in (390, 1366):
            page.set_viewport_size(dict(width=w, height=920))
            assert page.evaluate("document.body.scrollWidth") <= w, w

    page.goto(url)
    page.get_by_label("切换项目").select_option("local")
    click("模型连接")
    click("新建连接")
    field("name").fill(name)
    field("protocol").select_option("cloud_acp")
    field("model").fill("fixture")
    assert field("apiKey").count() == field("desktopVersion").count() == 0
    click("保存连接")
    panel = page.locator(".wb-panel").filter(has_text=name).first
    expect(panel.get_by_text("待授权", exact=True)).to_be_visible()
    cid = panel.locator('input[name="id"]').input_value()
    with ctx.expect_page() as event:
        click("前往官方授权")
    popup = event.value
    expect(popup.locator("body")).to_contain_text("WorkBuddy 已授权")
    popup.close()
    click("刷新授权状态")
    expect(panel.get_by_text("已授权", exact=True)).to_be_visible()
    cmd = ["node","--import","tsx","scripts/workbuddy/openapi-doctor.ts","--id",cid]
    binding = json.loads(subprocess.check_output(cmd+["--status"]))["binding"]
    assert binding["simulated"]
    review = root / "simulated.json"
    review.write_text(json.dumps(dict(account=binding["account"],generation=binding["generation"],
        capabilities=["text","controlled","batch","schedule"],
        evidence={k:"fixture" for k in ["P1","P2","P3","P4","P5","pilot"]})))
    assert json.loads(subprocess.check_output(cmd+["--attest",str(review)]))["canSchedule"]
    click("刷新授权状态")
    expect(panel).to_contain_text("定时可用")
    click("添加云端受控任务集")
    expect(panel).to_contain_text("已添加到评测集")
    width_test()
    click("Agent 管理")
    click("添加 Agent 版本")
    field("name").fill(name)
    page.locator("dialog select").first.select_option(label=name+" · fixture")
    field("version").fill("v2")
    click("保存")
    expect(page.locator("dialog")).to_have_count(0)
    click("评测实验")
    click("新建实验")
    field("name").fill("云端回归 "+suffix)
    page.get_by_label("Agent 版本（对比基线）").select_option(label=name+" · v2")
    page.locator("dialog select").filter(has=page.locator("option",has_text="WorkBuddy · 云端受控任务")).select_option(label="WorkBuddy · 云端受控任务 v1（3 条）")
    page.get_by_label("每条用例执行次数").select_option("2")
    expect(page.locator("dialog")).to_contain_text("6 个独立任务")
    width_test()
    field("external").check()
    click("确认调用并评分")
    expect(page.locator("article.waiting_external").first).to_be_visible()
    assert page.get_by_role("button",name="复制领取指令").count()==0
    click("暂停评测")
    expect(page.get_by_role("button", name="恢复评测").first).to_be_visible()
    click("恢复评测")
    page.close()
    page = ctx.new_page()
    page.on("pageerror", lambda exc: errors.append(str(exc)))
    page.goto(url)
    page.get_by_label("切换项目").select_option("local")
    click("评测实验")
    report = page.locator("button.name").filter(has_text="云端回归 "+suffix)
    expect(report).to_be_visible(timeout=35000)
    report.click()
    expect(page.get_by_text(re.compile("全程自动通过 6/6"))).to_be_visible()
    click("WB-C03")
    expect(page.get_by_text(re.compile("模型提交数据，EvalKit 写表"))).to_be_visible()
    expect(page.get_by_text("工作簿逐行核对通过")).to_be_visible()
    width_test()
    click("关闭")
    with page.expect_download() as exported:
        click("导出 Excel 报告")
    with zipfile.ZipFile(exported.value.path()) as book:
        assert b"WorkBuddy" in book.read("xl/workbook.xml")
        assert "controlled_rows" in book.read("xl/sharedStrings.xml").decode()
    click("评测实验")
    click("执行计划")
    click("新建计划")
    field("name").fill("云端计划 "+suffix)
    page.get_by_label("Agent 版本（首选）").select_option(label=name+" · v2")
    page.locator("dialog select").filter(has=page.locator("option",has_text="WorkBuddy · 云端受控任务")).select_option(label="WorkBuddy · 云端受控任务 v1（3 条）")
    page.get_by_label("每条用例执行次数").select_option("1")
    page.get_by_label("执行频率").select_option("daily")
    field("external").check()
    click("确认并保存计划")
    row = page.locator(".plan-row").filter(has_text="云端计划 "+suffix)
    expect(row).to_be_visible()
    row.get_by_role("button",name="立即执行").click()
    click("确认执行")
    expect(page.locator("dialog")).to_have_count(0)
    api=url+"/api/evals?space=local&view=schedules"
    def plan():
        return next(p for p in ctx.request.get(api).json()["plans"] if p["template"]["name"]=="云端计划 "+suffix)
    for _ in range(44):
        if (plan().get("lastJob") or {}).get("state")=="completed":
            break
        page.wait_for_timeout(500)
    assert plan()["lastJob"]["state"]=="completed"
    click("模型连接")
    click("停用授权")
    click("确认停用")
    expect(page.get_by_text(re.compile("已清除本地令牌"))).to_be_visible()
    stale=plan()
    denied=ctx.request.post(url+"/api/evals?space=local",data={"type":"scheduleAction","id":stale["id"],"revision":stale["revision"],"action":"run"})
    assert not denied.ok
    assert not errors, errors
    browser.close()
print("WorkBuddy v2 simulated OAuth + ACP + 6 tasks + report + Excel + disconnect passed")
