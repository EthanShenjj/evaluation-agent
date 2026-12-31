"""Use a disposable EvalKit workspace. All model calls go to a local fixture."""
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from threading import Thread
import sys, json, uuid, time
from playwright.sync_api import sync_playwright, expect

calls = []
suffix = uuid.uuid4().hex[:6]
secret = 'local-fixture-'+suffix

class Fixture(BaseHTTPRequestHandler):
    def do_POST(self):
        data = json.loads(self.rfile.read(int(self.headers['Content-Length'])))
        assert self.headers.get("Authorization") == "Bearer "+secret
        calls.append(self.path)
        if self.path == '/agent':
            assert 'expected' not in data
            payload = dict(outcome=dict(status="draft",answer="欢迎回来"), trace=[], tokens=13, cost=0.002)
        else:
            judged = len(data['messages']) > 1
            text = json.dumps(dict(scores=[
                dict(name="意图匹配",score=4,reason="满足需求"),
                dict(name="事实准确",score=3,reason="未声称已发送"),
                dict(name="表达质量",score=3,reason="简短清晰")
            ])) if judged else 'OK'
            payload = dict(choices=[dict(message=dict(content=text))],usage=dict(total_tokens=24))
        time.sleep(.12)
        self.send_response(200)
        self.send_header("Content-Type","application/json")
        self.end_headers()
        self.wfile.write(json.dumps(payload).encode())

service = ThreadingHTTPServer(('127.0.0.1',0),Fixture)
Thread(target=service.serve_forever,daemon=True).start()
with sync_playwright() as p:
    b = p.chromium.launch(channel="chrome",headless=True)
    page = b.new_page(viewport=dict(width=1366,height=920))
    page.set_default_timeout(6000)
    errors = []
    page.on('pageerror', lambda e: errors.append(str(e)))
    def button(name):
        page.get_by_role("button",name=name,exact=True).first.click()
    def field(name):
        return page.locator('dialog [name="'+name+'"]')
    def visible(text):
        expect(page.get_by_text(text,exact=True).first).to_be_visible()
    def widths():
        for w in [390,1366]:
            page.set_viewport_size(dict(width=w,height=920))
            assert page.evaluate("document.body.scrollWidth")<=w
            assert page.evaluate("!document.querySelector('dialog') || document.querySelector('dialog').scrollWidth <= document.querySelector('dialog').clientWidth")
    try:
        page.goto(sys.argv[1])
        page.wait_for_load_state("networkidle")
        page.get_by_label("切换项目").select_option("local")
        button("模型连接")
        for name,protocol in [("评审","chat"),("助手","http")]:
            button("新建连接")
            field("name").fill(name+suffix)
            field("protocol").select_option(protocol)
            field("url").fill("http://127.0.0.1:"+str(service.server_port)+("/agent" if protocol=="http" else "/chat"))
            field("model").fill(protocol+"-model")
            field("apiKey").fill(secret)
            widths()
            button("保存连接")
            visible(name+suffix)
        button("测试连接")
        visible("连接成功，已收到模型回复")
        button("评分器")
        page.get_by_label("评审方式").select_option("local")
        page.get_by_label("评审连接").select_option(index=1)
        widths()
        button("保存评审策略")
        visible("评审策略已保存")
        button("新建评分标准")
        field("name").fill("质量"+suffix)
        widths()
        button("保存标准")
        visible("质量"+suffix)
        button("Agent 管理")
        button("添加 Agent 版本")
        field("name").fill("邮件"+suffix)
        page.locator("dialog select").first.select_option(index=1)
        field("version").fill("v1")
        button("保存")
        expect(page.locator("dialog")).to_have_count(0)
        button("评测集")
        button("新建评测集")
        page.get_by_label("初始用例").select_option("json")
        field("name").fill("欢迎"+suffix)
        page.get_by_label("JSON 数组").fill(json.dumps([dict(id="Q1",input="写欢迎邮件",expected=dict(status="draft"))]))
        button("保存")
        expect(page.locator("dialog")).to_have_count(0)
        button("评测实验")
        button("新建实验")
        field("name").fill("真实调用"+suffix)
        page.locator("dialog select").last.select_option(index=1)
        widths()
        button("确认调用并评分")
        visible("执行明细 · 3")
        visible("85 分")
        button("Q1")
        visible("满足需求")
        visible("欢迎回来")
        widths()
        button("关闭")
        with page.expect_download() as exported:
            button("导出报告")
        raw=exported.value.path().read_text()
        assert secret not in raw and secret not in page.content()
        report=json.loads(raw)
        assert report['stats']['passed']==3 and report['stats']['judge']['tokens']==72
        assert calls==['/chat']+['/agent','/chat']*3, calls
        button("评测集")
        button("新建评测集")
        page.get_by_label("初始用例").select_option("json")
        field("name").fill("开放式"+suffix)
        button("使用开放式问答模板")
        button("保存")
        expect(page.locator("dialog")).to_have_count(0)
        button("Agent 管理")
        button("添加 Agent 版本")
        field("name").fill("对话"+suffix)
        field("version").fill("v2")
        page.locator("dialog select").first.select_option(index=2)
        button("保存")
        expect(page.locator("dialog")).to_have_count(0)
        button("评测实验")
        button("新建实验")
        field("name").fill("邮件问答"+suffix)
        page.locator("dialog select").nth(2).select_option("1")
        page.locator("dialog select").last.select_option(index=1)
        button("确认调用并评分")
        visible("执行明细 · 1")
        button("Q1")
        visible("OK")
        visible("满足需求")
        assert not errors, errors
        print('Online browser flow passed')
    except Exception:
        print(page.locator("body").inner_text()[-900:],errors)
        raise
    finally:
        b.close()
        service.shutdown()
