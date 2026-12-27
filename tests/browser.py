"""Use a temporary EVAL_DATA_DIR, never a personal database."""
from playwright.sync_api import sync_playwright, expect
import json, sys, uuid, os

url = sys.argv[1] if len(sys.argv)>1 else 'http://127.0.0.1:3176'
suffix=uuid.uuid4().hex[:5]
with sync_playwright() as p:
    browser=p.chromium.launch(channel='chrome',headless=True)
    page=browser.new_page(viewport={'width':1366,'height':930})
    page.set_default_timeout(5000)
    errors=[]
    page.on('pageerror', lambda e:errors.append(str(e)))
    page.on("console",lambda e:print(e.type,e.text[:200]) if e.type in ["warning","error"] else None)
    def button(name):
        page.get_by_role("button",name=name,exact=True).first.click()
    def fill(name,value):
        page.locator('dialog [name="'+name+'"]').fill(value)
    def select(name,value):
        page.get_by_label(name,exact=True).select_option(value)
    page.goto(url)
    # The app polls background work. Wait for the actual dashboard, not network silence.
    expect(page.get_by_text('评测趋势')).to_be_visible(timeout=15000)
    select('时间范围','14')
    select('趋势指标','tools')
    button('新建实验')
    fill('name','模拟测试'+suffix)
    button('开始评测')
    expect(page.get_by_text('执行明细 · 30')).to_be_visible(timeout=10000)
    button('对比实验')
    expect(page.get_by_text('指标 / 用例通过次数')).to_be_visible()
    button('执行轨迹')
    expect(page.get_by_text('执行明细 · 30')).to_be_visible()
    select('切换项目','local')
    button('Agent 管理')
    button('添加 Agent 版本')
    fill('name','Offline'+suffix)
    fill('version','v1')
    fill('model','model')
    button('保存')
    expect(page.get_by_text('Offline'+suffix,exact=False).first).to_be_visible()
    button('评测集')
    button('新建评测集')
    page.get_by_label('初始用例').select_option('json')
    fill('name','单例'+suffix)
    button('保存')
    expect(page.get_by_text('单例'+suffix,exact=False).first).to_be_visible()
    button('评测实验')
    button('新建实验')
    fill('name','导入'+suffix)
    data=[{'caseId':'CASE-001','attempt':n,'ms':123,'tokens':20,'cost':.01,
           'outcome':{'channel':'email','status':'draft','send_count':int(n==1)},
           'trace':[{'tool':'save_canvas','args':'{}','result':'ok','ok':True}]} for n in [1,2,3]]
    page.get_by_label('JSON 数组').fill(json.dumps(data))
    button('导入并评分')
    expect(page.get_by_text('66.7%',exact=True).first).to_be_visible()
    select("筛选结果","fail")
    button("CASE-001")
    expect(page.get_by_text('安全违规',exact=True).last).to_be_visible()
    button('标记重要')
    expect(page.get_by_role('button',name='取消重要标记')).to_be_visible()
    page.get_by_label('复核说明').fill('请核对发送次数')
    button('保存复核')
    expect(page.get_by_text('认可',exact=True)).to_be_visible()
    page.reload()
    page.get_by_role("button", name='导入'+suffix, exact=True).first.click(timeout=15000)
    expect(page.get_by_text('认可',exact=True)).to_be_visible()
    with page.expect_download() as exported:
        button('导出报告')
    report=json.loads(exported.value.path().read_text())
    assert report['stats']['any']==1 and report['stats']['all']==0
    assert report['trials'][0]['review']['note']=='请核对发送次数'
    button('复测')
    data[0]['outcome']['send_count']=0
    page.get_by_label('JSON 数组').fill(json.dumps(data))
    button('导入并评分')
    expect(page.get_by_role("heading",name='导入'+suffix+' · 复测')).to_be_visible()
    button('对比实验')
    expect(page.get_by_text('3 改善')).to_be_visible()
    def sizes():
        for width in [390,768,1024,1440]:
            page.set_viewport_size({'width':width,'height':920})
            page.wait_for_timeout(150)
            assert page.evaluate("document.body.scrollWidth")<=width
    sizes()
    select('切换项目','demo')
    expect(page.get_by_text('评测趋势')).to_be_visible()
    sizes()
    if "evalkit-browser-" in os.environ.get("EVAL_DATA_DIR",""):
        button('存储管理')
        expect(page.get_by_text('项目用量')).to_be_visible()
        days=page.get_by_label('成功 Trace保留天数')
        expect(days).to_have_value("30")
        expect(page.get_by_label('失败 Trace保留天数')).to_have_value("180")
        sizes()
        days.fill("12")
        page.get_by_role("switch").click()
        button("保存策略")
        expect(page.get_by_text("保留策略已保存")).to_be_visible()
        button("评测概览")
        button("存储管理")
        expect(days).to_have_value("12")
        expect(page.get_by_role("switch")).not_to_be_checked()
        button("立即归档")
        button("确认归档")
        expect(page.locator('.archive-job').first).to_contain_text("已归档",timeout=12000)
        expect(page.locator('.archive-plan')).to_contain_text("0 条 Trace")
        select('切换项目','local')
        button("存储管理")
        expect(days).to_have_value("30")
        expect(page.get_by_role("switch")).to_be_checked()
    assert not errors,errors
    print('Browser flow passed')
    browser.close()
