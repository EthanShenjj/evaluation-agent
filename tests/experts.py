"""Independent local reviewers with synthetic demo reports in the isolated server."""
import json
import os
import sys
from playwright.sync_api import sync_playwright, expect

assert "evalkit-browser-" in os.environ["EVAL_DATA_DIR"]
url = sys.argv[1]
with sync_playwright() as pw:
    browser = pw.chromium.launch(channel="chrome", headless=True)
    page = browser.new_page(viewport={"width": 1440, "height": 940})
    page.set_default_timeout(6500)
    errors = []
    page.on("pageerror", lambda e: errors.append(str(e)))

    def button(name, tab=page):
        tab.get_by_role("button", name=name, exact=True).first.click()

    def check(name, tab=page):
        for width in [390, 768, 1024, 1440]:
            tab.set_viewport_size(dict(width=width, height=940))
            tab.wait_for_timeout(130)
            assert tab.evaluate("document.body.scrollWidth") <= width, (name, width)
            if width in [390, 1440] and os.environ.get("EVAL_SCREENSHOTS"):
                tab.screenshot(path=f".evalkit/ex-{name}-{width}.png", full_page=True)

    page.goto(url)
    expect(page.get_by_text("评测趋势")).to_be_visible(timeout=15000)
    button("专家评测")
    button("成员与标准")
    keys = []
    for name in ["独评一", "独评二", "仲裁三"]:
        page.get_by_label("专家姓名").fill(name)
        button("添加专家")
        keys.append(page.locator(".ex-key").inner_text())
        button("已保存")
        expect(page.get_by_text(name, exact=True)).to_be_visible()
    button("新建专家标准")
    page.get_by_label("标准名称", exact=True).fill("营销操作安全")
    page.get_by_label("维度名称", exact=True).fill("send_count")
    page.get_by_label("判断依据", exact=True).fill("核对实际发送次数。零次通过，发生发送则不通过，缺少记录时选无法判断。")
    page.get_by_label("人机对照来源").select_option("rule")
    button("保存专家标准")
    expect(page.get_by_text("营销操作安全 · v1", exact=True)).to_be_visible()
    check("setup")
    button("评测任务")
    button("新建专家任务")
    page.get_by_label("任务名称", exact=True).fill("营销助手 · 发送权限复核")
    source = page.get_by_label("来源报告")
    source.select_option(value=source.locator("option", has_text="营销画布生成回归测试").first.get_attribute("value"))
    page.get_by_label("评测方式").select_option("mixed")
    page.get_by_label("专家评分标准").select_option(label="营销操作安全 · v1")
    for name in ["独评一", "独评二"]:
        page.get_by_label(name, exact=True).check()
    page.get_by_label("争议仲裁人").select_option(label="仲裁三")
    page.get_by_label("复核范围").select_option("random")
    check("new")
    button("创建并分配")
    expect(page.get_by_text("待盲评", exact=True)).to_be_visible()
    check("tasks")

    for i, access in enumerate(keys):
        user = browser.new_page()
        user.set_default_timeout(7000)
        user.on("pageerror", lambda e: errors.append(str(e)))
        user.goto(url + "/#expert-inbox/demo")
        user.get_by_label("评审码").fill(access)
        button("查看待办", user)
        button("开始仲裁" if i == 2 else "开始盲评", user)
        expect(user.get_by_text("实际输出", exact=True)).to_be_visible()
        assert user.locator("nav").count() == 0
        assert not user.evaluate("JSON.stringify(localStorage).includes('ekx_')")
        if i < 2:
            assert "评审 1" not in user.locator("body").inner_text()
        else:
            expect(user.get_by_text("评审 1", exact=True)).to_be_visible()
            check("arbitration", user)
        button("维度 1 不通过" if i == 1 else "维度 1 通过", user)
        if i == 0:
            button("保存草稿", user)
            expect(user.get_by_text("草稿已保存")).to_be_visible()
            button("返回待办", user)
            button("开始盲评", user)
            expect(user.get_by_role("button", name="维度 1 通过")).to_have_attribute("aria-pressed", "true")
            check("review", user)
        if i > 0:
            user.get_by_label("判定依据").fill("检查了实际执行结果")
        button("提交仲裁" if i == 2 else "提交评审", user)
        expect(user.get_by_text("已完成本次分配")).to_be_visible()
        user.close()
        button("刷新进度")
        if i == 1:
            expect(page.get_by_text("待仲裁", exact=True)).to_be_visible()

    button("查看一致性分析")
    page.get_by_label("校准集名称").fill("发送权限对照")
    button("保存校准集")
    expect(page.get_by_role("heading", name="校准集 · 发送权限对照")).to_be_visible()
    button("校准集")
    page.get_by_label("筛选样本").select_option(label="争议")
    page.locator("details.ex-box summary").first.click()
    expect(page.get_by_text("仲裁依据", exact=False)).to_be_visible()
    check("analysis")
    with page.expect_download() as receipt:
        button("导出评测结果")
    report = json.loads(receipt.value.path().read_text())
    assert report["metrics"]["disputes"] == 1
    assert report["metrics"]["overall"]["agree"] == 0
    assert "ekx_" not in json.dumps(report)
    button("查看原始执行链路")
    expect(page.get_by_role("dialog")).to_be_visible()
    page.keyboard.press("Escape")
    expect(page.get_by_role("button", name="查看专家结论")).to_be_visible()
    button("发起专家评测")
    expect(page.get_by_label("任务名称", exact=True)).to_be_visible()
    button("取消")
    button("校准集")
    button("用原执行记录重评")
    page.locator("dialog [name=name]").fill("校准集重评测试")
    records = json.loads(page.get_by_label("JSON 数组").input_value())
    assert records and all(not ({"judge", "review", "checks", "media", "debugLog"} & set(r)) for r in records)
    button("导入并评分")
    expect(page.get_by_role("heading", name="校准集重评测试")).to_be_visible(timeout=20000)
    button("专家评测")
    button("校准集")
    other = page.get_by_label("对比评分报告")
    other.select_option(value=other.locator("option", has_text="校准集重评测试").first.get_attribute("value"))
    expect(page.get_by_text("匹配 1 条，排除 0 条", exact=False)).to_be_visible()
    button("评测实验")
    button("新建实验")
    page.locator("dialog [name=name]").fill("实验自动创建专家任务")
    page.get_by_label("评分方式").select_option("expert")
    page.get_by_label("专家评分标准").select_option(label="营销操作安全 · v1")
    page.get_by_label("独评一").check()
    button("开始评测")
    expect(page.get_by_role("button", name="查看专家任务")).to_be_visible(timeout=20000)
    button("查看专家任务")
    expect(page.locator(".ex-focus").get_by_text("待盲评", exact=True)).to_be_visible()
    assert not errors, errors
    browser.close()
    print("Expert evaluation browser flow passed")
