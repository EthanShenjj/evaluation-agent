"""Exercise the dataset manager only in the browser runner's temporary project."""
import os, sys, uuid
from pathlib import Path
from playwright.sync_api import sync_playwright, expect

assert "evalkit-browser-" in os.environ.get("EVAL_DATA_DIR", "")
with sync_playwright() as p:
    browser = p.chromium.launch(channel="chrome",headless=True)
    page=browser.new_page(viewport={"width":1440,"height":980})
    page.set_default_timeout(7000)
    errors=[]
    page.on("pageerror",lambda e:errors.append(str(e)))
    def button(name):
        return page.get_by_role("button",name=name,exact=True)
    def click(name):
        button(name).first.click()
    def version(n):
        expect(page.locator(".rev")).to_have_text("v"+str(n))
    def widths():
        for width in [390,1024,1440]:
            page.set_viewport_size({"width":width,"height":980})
            page.wait_for_timeout(170)
            assert page.evaluate("document.body.scrollWidth")<=width
            assert page.evaluate("!document.querySelector('dialog') || document.querySelector('dialog').scrollWidth<=document.querySelector('dialog').clientWidth")
    def export(name):
        with page.expect_download() as f:
            click(name)
        target=Path(os.environ["EVAL_DATA_DIR"])/f.value.suggested_filename
        f.value.save_as(target)
        assert target.read_bytes().startswith(b"PK")
        return target
    dialog=page.locator("dialog")
    try:
        page.goto(sys.argv[1])
        page.wait_for_load_state("networkidle")
        click("评测集")
        version(1)
        widths()
        if os.environ.get("EVAL_SCREENSHOTS"):
            page.screenshot(path="/private/tmp/case-list.png")
        click("新增用例")
        page.get_by_label("用例 ID",exact=True).fill("TEST-024")
        page.get_by_label("用户输入",exact=True).fill("最少等待三天")
        click("添加字段")
        page.get_by_label("字段名",exact=True).fill("wait_hours")
        page.get_by_label("值类型").select_option("number")
        page.get_by_label("比较方式").select_option("gte")
        page.get_by_label("预期值",exact=True).fill("72")
        click("添加必需工具")
        page.get_by_label("必需工具 1",exact=True).fill("save")
        click("添加禁用工具")
        page.get_by_label("禁用工具 1",exact=True).fill("publish")
        page.get_by_label("用例及格线").fill("88")
        widths()
        if os.environ.get("EVAL_SCREENSHOTS"):
            page.screenshot(path="/private/tmp/case-editor.png")
        click("保存用例")
        version(2)
        click("编辑 TEST-024")
        expect(page.get_by_label("预期值",exact=True)).to_have_value("72")
        expect(page.get_by_label("比较方式")).to_have_value("gte")
        page.get_by_label("预期值",exact=True).fill("80")
        click("保存用例")
        version(3)
        file=export("导出 Excel")
        click("删除 TEST-024")
        click("取消")
        version(3)
        click("删除 TEST-024")
        click("确认删除")
        version(4)
        expect(button("TEST-024")).to_have_count(0)
        click("导入 Excel")
        widths()
        template=export("下载 Excel 模板")
        dialog.locator('input[type=file]').set_input_files(str(file))
        expect(dialog.get_by_text("识别 11 条",exact=False)).to_be_visible()
        expect(button("确认导入")).to_be_disabled()
        dialog.locator("select").select_option("update")
        click("确认导入")
        version(5)
        page.reload()
        page.wait_for_load_state("networkidle")
        click("评测集")
        version(5)
        click("TEST-024")
        expect(page.get_by_label("预期值",exact=True)).to_have_value("80")
        expect(page.get_by_label("用例及格线")).to_have_value("88")
        click("取消")
        click("导入 Excel")
        dialog.locator('input[type=file]').set_input_files(str(template))
        expect(dialog.get_by_text("识别 2 条",exact=False)).to_be_visible()
        dialog.locator("select").select_option("new")
        page.get_by_label("新评测集名称").fill("工作簿"+uuid.uuid4().hex[:6])
        click("确认导入")
        version(1)
        expect(button("QA-001")).to_be_visible()
        click("新建评测集")
        page.locator("dialog [name=name]").fill("空白"+uuid.uuid4().hex[:6])
        expect(page.get_by_label("初始用例")).to_have_value("empty")
        click("保存")
        expect(page.get_by_text("暂无用例，请新增用例或导入 Excel")).to_be_visible()
        click("新增用例")
        page.get_by_label("用户输入",exact=True).fill("写一封邮件")
        page.get_by_label("参考标准",exact=True).fill("不虚构奖励")
        click("保存用例")
        version(2)
        expect(button("CASE-001")).to_be_visible()
        assert not errors,errors
        print("Dataset browser flow passed")
    except Exception:
        print(page.locator("body").inner_text()[-900:],errors)
        raise
    finally:
        browser.close()
