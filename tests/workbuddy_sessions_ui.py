"""Run the real PATH launcher and actual UI against an isolated app, AE executable and storage."""

import json
import os
from pathlib import Path
import sys
import subprocess
import tempfile
import time
from uuid import uuid4
from playwright.sync_api import expect, sync_playwright
from lab_runner import request, origin
from workbuddy_path import app_fixture
from runner.common import RemoteError

url = origin(sys.argv[1])
assert os.environ.get("EVALKIT_TEST_STORAGE") and url == "http://127.0.0.1:43176"
with tempfile.TemporaryDirectory(dir=os.environ["EVAL_DATA_DIR"]) as tmp, sync_playwright() as pw:
    home = Path(tmp).resolve()
    workspace = home / "workspace"
    workspace.mkdir()
    cli = home / "ae-cli"
    cli.write_text(
        "#!"
        + sys.executable
        + "\n"
        + r"""
from pathlib import Path
import os,sys,json
args=sys.argv[1:]
if args[0]=="--no-update-check":
    assert args==["--no-update-check","engage-flow","flow","get","--project-id","101","--flow-uuid","flow-abc"]
    assert not any(k.startswith("EVALKIT_") for k in os.environ)
    with (Path.home()/"reads").open("a") as f:f.write("read\n")
    print(json.dumps(dict(code=0,data=dict(flow=dict(flow_uuid="flow-abc",project_id=101,status=0,node_list=[dict(type="time_control",config=dict(timeUnit="day",timeUnitNum=3,controlType=1)),dict(type="message_push")])))))
elif args==["--version"]:print("6.1.55")
else:
    assert args[:3]==["engage-flow","flow","save"]
    print(json.dumps(dict(success=True,data=dict(result=dict(result=dict(flow_uuid="flow-abc"))))))
"""
    )
    cli.chmod(0o700)
    app = app_fixture(
        home,
        r"""
from pathlib import Path
import os,sys,json,subprocess,time
path=Path.home()/".workbuddy"/"projects"/str(Path.cwd()).strip("/").replace("/","-")
path.mkdir(parents=True)
def line(s,i,parent,t="message",**more):
    with (path/(s+".jsonl")).open("a") as f:
        print(json.dumps(dict(sessionId=s,cwd=os.getcwd(),timestamp=time.time_ns()//1000000,id=i,parentId=parent,type=t,**more)),file=f)
def ask(s,i,p,text):
    line(s,i,p,role="user",content=[dict(type="input_text",text=text)])
def reply(s,i,p,text):
    line(s,i,p,role="assistant",status="completed",content=[dict(type="output_text",text=text)])
def call(s,i,p,tool,kind="function_call",**args):
    line(s,i,p,kind,callId=tool,name="Skill" if tool=="skill1" else "Bash",arguments=json.dumps(args),status="completed",providerData={"conversationRequestId":"r1","messageId":"m1"})
def execute(s,args):
    env=dict(os.environ,CODEBUDDY_SESSION_ID=s,CODEBUDDY_TOOL_CALL_ID="shared-call",CODEBUDDY_CONVERSATION_REQUEST_ID="r1")
    if s=="session-two":
        del env["CODEBUDDY_TOOL_CALL_ID"]
        env["CODEBUDDY_CONVERSATION_MESSAGE_ID"]="m1"
    return subprocess.run(["ae-cli"]+args,env=env,capture_output=True,check=True)
a="workbuddy-original-session"
b="session-two"
ask(a,"u","","创建召回画布 <system-reminder>do-not-copy</system-reminder> private@example.com")
reply(a,"q","u","请提供项目？")
ask(a,"u2","q","101")
call(a,"sk","u2","skill1",skill="ae-engage")
call(a,"sr","sk","skill1","function_call_result")
call(a,"c","sr","shared-call",command="ae-cli --version && ae-cli engage-flow flow save")
ask(b,"u","","独立会话")
execute(b,["--version"])
execute(a,["--version"])
execute(a,["engage-flow","flow","save","-p","101","--req",json.dumps({"operation":"commit","confirmToken":"private-confirm"})])
call(a,"out","c","shared-call","function_call_result")
reply(a,"end","out","已保存草稿")
ask(a,"u3","end","第二项任务")
call(a,"c3","u3","no-id",command="ae-cli --version")
subprocess.run(["ae-cli","--version"],check=True,capture_output=True)
call(a,"res3","c3","no-id","function_call_result")
reply(a,"end3","res3","未确认")
call(b,"c","u","shared-call",command="ae-cli --version")
call(b,"out","c","shared-call","function_call_result")
reply(b,"end","out","读取版本")
""",
    )
    browser = pw.chromium.launch(channel="chrome", headless=True)
    page = browser.new_page(viewport=dict(width=1410, height=1060))
    errors = []
    page.on("pageerror", lambda e: errors.append(str(e)))
    page.set_default_timeout(7000)

    def click(label):
        page.get_by_role("button", name=label, exact=True).first.click()

    page.goto(url)
    page.get_by_label("切换项目").select_option("create")
    name = "WB-sessions-" + uuid4().hex[:6]
    page.get_by_label("项目名称").fill(name)
    click("保存")
    expect(page.locator(".crumb")).to_contain_text(name)
    space = page.get_by_label("切换项目").input_value()
    route = "/api/lab?space=" + space
    click("Agent 实测")
    click("执行器与接入")
    click("填入观测范围")
    page.get_by_label("允许监听 WorkBuddy 新增会话").check()
    page.get_by_label("预期 Skill").fill("ae-engage")
    page.get_by_label("授权只读回查").fill("101")
    click("填入 72 小时草稿示例")
    click("保存采集范围")
    expect(page.locator(".lab-path pre")).to_contain_text("--sessions --verify-project '101'")
    page.get_by_label("WorkBuddy 工作目录").fill(str(workspace))
    page.locator(".wb-service select").select_option("--install-agent")
    expect(page.locator(".wb-service pre")).to_contain_text("--sessions --install-agent")
    page.locator(".wb-service select").select_option("--import-days")
    expect(page.locator(".wb-service pre")).to_contain_text("--import-days 7")
    click("生成令牌")
    token = page.locator(".lab-hint code").inner_text()
    env = dict(
        PATH=str(home) + ":/usr/bin:/bin",
        HOME=str(home),
        EVALKIT_TOKEN=token,
        EVALKIT_URL=url,
        EVALKIT_SPACE=space,
    )
    args = [
        sys.executable,
        "-m",
        "runner.workbuddy",
        "--workspace",
        str(workspace),
        "--state",
        str(home / "state"),
        "--app",
        str(app),
        "--sessions",
        "--verify-project",
        "101",
    ]
    result = subprocess.run(args, env=env, capture_output=True, text=True, timeout=40)
    assert result.returncode == 0, (result.stdout, result.stderr)
    assert (home / "reads").read_text() == "read\n"
    all_rows = request(url, route)["items"]
    assert len(all_rows) == 7, len(all_rows)
    groups = request(url, route + "&view=sessions")["items"]
    assert len(groups) == 2, groups
    assert next(g for g in groups if g["tasks"] == 1)["linked"] == 1, groups
    first = next(g for g in groups if g["tasks"] == 2)
    assert (first["linked"], first["unlinked"], first["passed"]) == (2, 1, 1), first
    tasks = request(url, route + "&view=sessions&session=" + first["session"])["items"]
    task = next(r for r in tasks if r["summary"]["session"]["linked"] == 2)
    detail = request(url, route + "&id=" + task["id"])
    assert first["traceId"] == detail["traceId"]
    feed = "/api/traces?space=" + space
    assert len(request(url, feed)["items"]) == 2
    graph = request(url, feed + "&id=" + detail["traceId"])
    assert graph["session"] == first["session"]
    assert sum(s["attributes"].get("event") == "score" for s in graph["spans"]) == 2
    report = detail["summary"]["session"]
    assert (
        report["turns"] == 2 and report["skillMatch"] == "pass" and report["readbacks"] == 1
    ), report
    for raw in [
        token,
        "private-confirm",
        "do-not-copy",
        "private@example.com",
        "workbuddy-original-session",
        "shared-call",
    ]:
        assert raw not in json.dumps(detail)
        assert raw not in json.dumps(graph)
    click("会话评测")
    expect(page.locator(".session-row")).to_have_count(2)
    page.get_by_label("搜索会话").fill("ae-engage")
    expect(page.locator(".session-row")).to_have_count(1)
    page.locator(".session-row").first.click()
    expect(page.locator(".session-row")).to_have_count(2)
    if os.getenv("EVAL_SCREENSHOTS"):
        page.screenshot(path="/private/tmp/ek-session-tasks.png")
    page.locator(".session-row").filter(has_text="创建召回画布").click()
    expect(page.locator(".session-detail")).to_contain_text("已保存草稿")
    expect(page.locator(".session-detail")).to_contain_text("AE 只读回查")
    if os.getenv("EVAL_SCREENSHOTS"):
        page.screenshot(path="/private/tmp/ek-session-detail.png")
    click("关闭")
    page.get_by_role("link", name="查看会话 Trace", exact=True).click()
    expect(page.locator(".tree")).to_contain_text("自动评测")
    page.locator(".span-node").filter(has_text="创建召回画布").last.click()
    page.get_by_role("link", name="查看任务评分").click()
    expect(page.locator(".session-detail")).to_contain_text("已保存草稿")
    click("关闭")
    page.set_viewport_size(dict(width=390, height=844))
    assert page.evaluate("document.documentElement.scrollWidth <= window.innerWidth+1")
    assert not errors, errors
    base = args[:-2]

    def run(*flags):
        return subprocess.run(
            base + list(flags), env=env, capture_output=True, text=True, timeout=25, check=True
        ).stdout

    preview = run("--list-history")
    assert first["session"] in preview and "original-session" not in preview
    assert "新增 0 条" in run("--import-session", first["session"])
    assert "新增 0 条" in run("--import-days", "1")
    assert len(request(url, feed)["items"]) == 2
    path = home / ".workbuddy" / "projects" / str(workspace).strip("/").replace("/", "-")

    def row(s, k, parent, t="message", **fields):
        with (path / (s + ".jsonl")).open("a") as f:
            print(
                json.dumps(
                    dict(
                        sessionId=s,
                        cwd=str(workspace),
                        timestamp=time.time_ns() // 1000000,
                        id=k,
                        parentId=parent,
                        type=t,
                        **fields
                    )
                ),
                file=f,
            )

    row("history", "u", "", role="user", content="原始历史")
    row(
        "history",
        "c",
        "u",
        "function_call",
        name="Bash",
        callId="b",
        arguments={"command": "ae-cli --version && touch SHOULD_NOT_EXIST"},
    )
    row("history", "r", "c", "function_call_result", name="Bash", callId="b", status="completed")
    row("history", "a", "r", role="assistant", status="completed", content="旧回复")
    assert "新增 5 条" in run("--import-days", "2")
    assert len(request(url, feed)["items"]) == 3
    assert not (workspace / "SHOULD_NOT_EXIST").exists()

    def until(test):
        for _ in range(90):
            if test():
                return
            time.sleep(0.15)
        raise AssertionError("watch timeout")

    watcher = subprocess.Popen(base + ["--watch"], env=env, stdout=subprocess.PIPE, text=True)
    try:
        until(
            lambda: any(
                r["listening"] and r["capabilities"]["method"] == "watch"
                for r in request(url, route)["runners"]
            )
        )
        row("new", "u", "", role="user", content="后台新会话")
        row("new", "a", "u", role="assistant", status="completed", content="无工具")
        until(lambda: len(request(url, feed)["items"]) == 4)
        assert len(request(url, route + "&view=sessions")["items"]) == 4
    finally:
        watcher.terminate()
        watcher.wait(timeout=12)
    assert "新增 0 条" in run("--import-days", "2")
    request(url, route, dict(type="configure", observe=True, hosts=["workbuddy"], tools=["ae-cli"]))
    forbidden = dict(
        type="observe",
        environment="enterprise",
        host="workbuddy",
        version="test",
        session="a" * 32,
        observationId="session-x",
        events=[dict(kind="user", eventId="e", at=1, text="blocked")],
    )
    try:
        request(url, route, forbidden, token=token)
    except RemoteError as error:
        assert error.status == 403
    else:
        raise AssertionError("missing permission gate")
    browser.close()
    print(
        "Session UI, concurrent sessions, clarification, readback, redaction, revocation and exact one-to-many linkage passed"
    )
