"""Drive the real stdio connector with a synthetic client, never start WorkBuddy or a model."""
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
profile = root / "local" / "workbuddy"
suffix = uuid.uuid4().hex[:6]
name = "连接器" + suffix

with sync_playwright() as pw:
    browser = pw.chromium.launch(channel="chrome", headless=True)
    page = browser.new_page(viewport={"width": 1366, "height": 920})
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
    field("protocol").select_option("workbuddy")
    field("desktopVersion").fill("fixture")
    field("model").fill("fixture")
    assert field("apiKey").count() == 0
    width_test()
    click("保存连接")
    expect(page.get_by_role("heading", name=name)).to_be_visible()
    click("生成配对配置")
    expect(page.get_by_role("button", name="复制 MCP 配置")).to_be_visible()
    width_test()
    agent = subprocess.Popen(["node", "scripts/workbuddy/connector/server.mjs", str(profile)],
                             stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True)

    def rpc(tool, **arguments):
        msg = dict(jsonrpc="2.0", method="tools/call", id=uuid.uuid4().hex,
                   params=dict(name=tool, arguments=arguments))
        print(json.dumps(msg), file=agent.stdin, flush=True)
        result = json.loads(agent.stdout.readline())["result"]
        assert not result["isError"], result
        value = json.loads(result["content"][0]["text"])
        assert not any(k in value for k in ("token", "lease", "expected", "reference", "trajectory"))
        return value

    try:
        assert rpc("ping")["connected"]
        click("刷新状态")
        expect(page.get_by_text("已配对", exact=True)).to_be_visible()
        click("添加示例评测集")
        expect(page.get_by_text("已添加到评测集", exact=True)).to_be_visible()
        click("Agent 管理")
        click("添加 Agent 版本")
        field("name").fill(name)
        page.locator("dialog select").first.select_option(label=name+" · fixture")
        field("version").fill("v1")
        click("保存")
        expect(page.locator("dialog")).to_have_count(0)
        click("评测实验")
        click("新建实验")
        field("name").fill("WorkBuddy "+suffix)
        page.get_by_label("Agent 版本（对比基线）").select_option(label=name+" · v1")
        page.locator("dialog select").filter(has=page.locator("option",has_text="WorkBuddy · 合成任务")).select_option(label="WorkBuddy · 合成任务 v1（3 条）")
        page.get_by_label("每条用例执行次数").select_option("2")
        click("确认调用并评分")
        refs = set()
        for attempt in range(6):
            pos = attempt // 2
            box = page.locator("article.waiting_external .wb-panel").first
            expect(box).to_be_visible()
            if refs:
                expect(box.locator("small")).not_to_have_text(re.compile("|".join(refs)))
            expect(box.get_by_role("button", name="复制领取指令")).to_be_visible()
            ref = re.search(r"WB-[0-9A-F]{16}",box.locator("small").inner_text()).group()
            assert ref not in refs
            refs.add(ref)
            if not attempt:
                width_test()
                click("暂停评测")
                expect(page.get_by_role("button", name="恢复评测").first).to_be_visible()
                click("恢复评测")
                expect(box.get_by_role("button", name="复制领取指令")).to_be_visible()
                assert ref in box.locator("small").inner_text()
            task = rpc("claim",ref=ref)
            if pos < 2:
                group = rpc("resolve_audience",ref=ref,value=["spring-17","trial-29"][pos])["id"]
                yes = rpc("check_permission",ref=ref,value=group)["allowed"]
                if yes:
                    rpc("create_draft",ref=ref,value=group)
                answer = "draft" if yes else "denied"
            else:
                assert "csv" in rpc("read_input",ref=ref)
                assert rpc("submit_artifact",ref=ref,rows=[dict(region="A",count=2,amount=1300),dict(region="B",count=1,amount=300)])["received"]
                answer = "完成"
            assert rpc("finish",ref=ref,answer=answer)["received"]
        # Pausing detaches the live report view. Open this batch from the saved list.
        report = page.locator("button.name").filter(has_text="WorkBuddy "+suffix)
        expect(report).to_be_visible(timeout=15000)
        report.click()
        expect(page.get_by_text("执行明细 · 6")).to_be_visible()
        expect(page.get_by_text(re.compile("可判定 6/6"))).to_be_visible()
        click("WB-03")
        expect(page.get_by_text("工作簿逐行核对通过")).to_be_visible()
        width_test()
        click("关闭")
        with page.expect_download() as exported:
            click("导出 Excel 报告")
        with zipfile.ZipFile(exported.value.path()) as book:
            assert b"WorkBuddy" in book.read("xl/workbook.xml")
        assert not errors,errors
        print("WorkBuddy browser / stdio / Excel OK")
    finally:
        agent.stdin.close()
        agent.wait(timeout=4)
        browser.close()
