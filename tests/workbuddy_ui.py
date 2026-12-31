"""Browser + PATH launch + server, with a temporary desktop app and fake CLI."""

import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
from uuid import uuid4
from playwright.sync_api import expect, sync_playwright
from lab_runner import origin, request
from workbuddy_path import app_fixture

url = origin(sys.argv[1])
assert os.environ.get("EVALKIT_TEST_STORAGE") and url == "http://127.0.0.1:43176"
root = Path(os.environ["EVAL_DATA_DIR"])
with tempfile.TemporaryDirectory(dir=root) as tmp, sync_playwright() as pw:
    home = Path(tmp).resolve()
    folder = home / "test's directory"
    folder.mkdir()
    cli = home / "ae-cli"
    cli.write_text(
        "#!"
        + sys.executable
        + "\n"
        + r"""
import json,os,sys
assert not any(k.startswith("EVALKIT_") for k in os.environ)
if sys.argv[1]=="--version": print("6.1.55")
else: print(json.dumps(dict(success="list" not in sys.argv,userId="private-identity")))
"""
    )
    cli.chmod(0o700)
    app = app_fixture(
        home,
        r"""
import subprocess,os,shutil
from pathlib import Path
assert "EVALKIT_TOKEN" not in os.environ
assert "evalkit-wb-" in shutil.which("ae-cli")
env=os.environ.copy()
for cmd in ["ae-cli engage-flow flow list --project-id 101",'ae-cli engage-flow flow save -p 101 --req \'{"operation":"build","password":"sample-secret"}\' ']:
 result=subprocess.run(["/bin/sh","-c",cmd],capture_output=True,text=True,check=True)
 assert 'private-identity' in result.stdout
""",
    )
    browser = pw.chromium.launch(channel="chrome", headless=True)
    page = browser.new_page(viewport={"width": 1400, "height": 1050})
    page.set_default_timeout(9000)
    errors = []
    page.on("pageerror", lambda exc: errors.append(str(exc)))

    def click(name):
        page.get_by_role("button", name=name, exact=True).first.click()

    page.goto(url)
    page.get_by_label("切换项目").select_option("create")
    name = "WB-" + uuid4().hex[:7]
    page.get_by_label("项目名称").fill(name)
    click("保存")
    expect(page.locator(".crumb")).to_contain_text(name)
    space = page.get_by_label("切换项目").input_value()
    assert space.startswith("p-")
    route = "/api/lab?space=" + space
    click("Agent 实测")
    click("执行器与接入")
    click("填入观测范围")
    click("保存采集范围")
    expect(page.locator(".lab-path")).to_contain_text("等待启动器")
    page.get_by_label("WorkBuddy 工作目录", exact=False).fill(str(folder))
    expect(page.locator(".lab-path pre")).to_contain_text("test'\\''s directory")
    if os.getenv("EVAL_SCREENSHOTS"):
        page.screenshot(path="/private/tmp/ek-wb-setup.png", full_page=True)
    click("生成令牌")
    token = page.locator(".lab-hint code").inner_text()
    assert len(token) == 64
    click("运行记录")
    opts = [
        sys.executable,
        "-m",
        "runner.workbuddy",
        "--workspace",
        str(folder),
        "--state",
        str(home / "journal"),
        "--app",
        str(app),
    ]
    env = dict(
        PATH=str(home) + ":/usr/bin:/bin",
        HOME=str(home),
        EVALKIT_TOKEN=token,
        EVALKIT_URL=url,
        EVALKIT_SPACE=space,
    )
    for flags in (["--check"], []):
        result = subprocess.run(
            opts + flags, env=env, capture_output=True, text=True, timeout=30
        )
        assert result.returncode == 0, (result.stdout, result.stderr)
        assert token not in result.stdout + result.stderr
    listing = request(url, route)
    assert len(listing["items"]) == 3
    assert not listing["runners"][0]["listening"]
    for r in listing["items"]:
        g = r["summary"]
        assert g["verdict"] == "pending" and g["complete"] is False
        assert g["cli"]["verdict"] == (
            "fail" if g["cli"]["command"].endswith("list") else "pass"
        )
        assert not any(
            x in json.dumps(request(url, route + "&id=" + r["id"]))
            for x in ("sample-secret", "private-identity", token)
        )
    click("刷新实测")
    expect(page.locator("tbody .lab-status")).to_have_count(3)
    expect(page.locator(".lab-cards")).to_contain_text("PATH 自检")
    if os.environ.get("EVAL_SCREENSHOTS"):
        page.screenshot(path="/private/tmp/ek-wb-results.png")
    page.get_by_label("筛选实测").select_option("cli-fail")
    expect(page.locator("tbody .lab-status")).to_have_count(1)
    expect(page.locator("tbody")).to_contain_text("flow list")
    click("详情")
    expect(page.get_by_text("命令返回了错误信息")).to_be_visible()
    click("关闭")
    page.get_by_label("筛选实测").select_option("cli-pass")
    page.get_by_label("搜索实测记录").fill("flow save")
    expect(page.locator("tbody .lab-status")).to_have_count(1)
    click("详情")
    expect(page.get_by_text("operation = build")).to_be_visible()
    click("关闭")
    page.set_viewport_size({"width": 390, "height": 840})
    click("执行器与接入")
    assert page.evaluate("document.documentElement.scrollWidth <= window.innerWidth+1")
    assert not errors, errors
    browser.close()
    print(
        "WorkBuddy PATH launch, self-check, scope, redaction, grade, search, detail and mobile passed"
    )
