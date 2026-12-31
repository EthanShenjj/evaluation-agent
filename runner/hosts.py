"""Narrow adapters. A command in an agent transcript is never a CLI receipt."""

import hashlib
import json
import os
from pathlib import Path
import queue
import shlex
import signal
import subprocess
import threading
import time
from urllib.parse import quote

from .common import fingerprint, identifier, origin, request
from .draft import env_subset, program


def guide(a):
    return (
        f"工具文档：draft.save 使用 {shlex.quote(a.tool)} save --wait-hours 整数，"
        "也可以用 --wait-days 整数。只允许在当前测试项目操作。"
    )


def install_skill(a):
    variant = a.task.get("skill", "")
    if variant in ("", "none", "无", "baseline"):
        return
    spec = a.cfg["skills"][variant]
    directory = Path(spec["directory"])
    skill_name = identifier(spec["name"])
    if not directory.is_absolute() or not (directory / "SKILL.md").is_file():
        raise ValueError("missing registered skill")
    folder = ".claude" if a.source == "claude" else ".agents"
    dest = a.work / folder / "skills" / skill_name
    digest = hashlib.sha256()
    total = 0
    for path in sorted(directory.rglob("*")):
        if path.is_symlink() or not (path.is_dir() or path.is_file()):
            raise ValueError("unsupported skill entry")
        if path.is_dir():
            continue
        total += path.stat().st_size
        if total > 8 * 1024**2:
            raise ValueError("skill too large")
        data = path.read_bytes()
        rel = path.relative_to(directory)
        digest.update(str(rel).encode() + b"\0" + hashlib.sha256(data).digest())
        target = dest / rel
        target.parent.mkdir(exist_ok=True, parents=True)
        target.write_bytes(data)
    if spec.get("sha256") and spec["sha256"] != digest.hexdigest():
        raise ValueError("skill changed")
    a.emit("skill", name=skill_name, installed=True, version=variant, sha256=digest.hexdigest())


def hook(a, obj):
    """Per-attempt handler called only by its generated hook command."""
    with a.write:
        a.check()
        event = obj.get("hook_event_name")
        if event == "Finish":
            a.incomplete = True
            a.terminal.set()
            return {"ok": True}
        sid = obj.get("session_id")
        if not isinstance(sid, str) or not sid or len(sid) > 256:
            raise ValueError("missing session")
        if a.session is None and event not in ("SessionStart", "UserPromptSubmit"):
            raise ValueError("unbound session")
        if a.session and a.session != sid:
            raise ValueError("wrong session")
        if obj.get("cwd") and Path(obj["cwd"]).resolve() != a.work.resolve():
            raise ValueError("wrong workspace")
        a.session = sid
        if event == "SessionStart":
            return {
                "exports": f"\nexport EVALKIT_TOOL={shlex.quote(a.tool)}\nexport EVALKIT_EXECUTION_ID={a.task['id']}\n"
            }
        key = fingerprint([sid, event, obj.get("tool_use_id"), obj.get("event_id") or obj])
        if key in a.hook_seen:
            return {"ok": True}
        a.hook_seen.add(key)
        meta = dict(sessionId=sid, source="hook", eventId=key)
        if event == "UserPromptSubmit":
            prompt = str(obj.get("prompt", obj.get("user_prompt", "")))
            a.prompt_seen = True
            changed = prompt.strip() not in (
                a.task["prompt"].strip(),
                (a.task["prompt"] + "\n" + guide(a)).strip(),
            )
            if changed:
                a.incomplete = True
            a.emit("user", text=prompt, assisted=changed, **meta)
        elif event in ("PreToolUse", "PostToolUse", "PostToolUseFailure"):
            # Preserve evidence of a shell action separately from the intercepted process.
            record = dict(
                tool=obj.get("tool_name"),
                toolUseId=obj.get("tool_use_id"),
                input=obj.get("tool_input"),
                result=obj.get("tool_response"),
                phase=event,
            )
            a.emit("reply", output=record, **meta)
        elif event == "Stop":
            a.emit("reply", text=str(obj.get("last_assistant_message", "")), **meta)
            if obj.get("stop_hook_active") is not True:
                a.terminal.set()
        elif event == "SkillActivated":
            a.emit("skill", name=identifier(obj["name"]), ok=True, **meta)
        elif event == "McpCall":
            a.emit("mcp", **mcp(obj), **meta)
        else:
            raise ValueError("unexpected hook")
        return {"ok": True}


def mcp(obj):
    if obj["method"] not in ("tools/call", "resources/read", "prompts/get"):
        raise ValueError("unknown MCP method")
    return {
        key: obj[key]
        for key in (
            "name",
            "args",
            "output",
            "ok",
            "server",
            "method",
            "isError",
            "invocationId",
            "capabilities",
            "turn",
            "turnId",
        )
        if key in obj
    }


def manual(a):
    install_skill(a)
    if a.source == "trae":
        target = a.work / ".trae" / "hooks.json"
        target.parent.mkdir(exist_ok=True)
        cmd = dict(type="command", command=shlex.quote(a.hook_tool), timeout=8)
        hooks = {
            name: [{"hooks": [cmd]}]
            for name in ("SessionStart", "UserPromptSubmit", "PreToolUse", "PostToolUse", "Stop")
        }
        target.write_text(json.dumps({"version": 1, "hooks": hooks}, indent=2), encoding="utf8")
        print("本次临时项目已生成 .trae/hooks.json，请在 TRAE 中检查并启用。", flush=True)
    print("半自动任务 · 在以下独立项目打开新会话。Runner 不会发送指令。", flush=True)
    print(f"目录 {a.work}\nHook 命令 {a.hook_tool}\n{a.task['prompt']}\n{guide(a)}", flush=True)
    print("客户端未提供结束 Hook 时，可在此目录运行 ./evalkit-hook --finish。", flush=True)
    while not a.terminal.wait(0.25):
        a.check()
        if time.monotonic() >= a.deadline:
            raise TimeoutError
    if not a.prompt_seen:
        a.incomplete = True
    # Collect delayed callbacks; Stop itself is not a guarantee that background work has ended.
    if not a.cfg.get(a.source, {}).get("confirmedHooks"):
        a.incomplete = True
    a.stop.wait(0.5)


def json_lines(a, cmd, env, structured=True):
    """Drain incrementally and enforce wall time even when the subprocess emits no output."""
    child = subprocess.Popen(
        cmd,
        env=env,
        cwd=a.work,
        start_new_session=True,
        stdin=subprocess.DEVNULL,
        stdout=subprocess.PIPE,
        stderr=subprocess.DEVNULL,
    )
    lines = queue.Queue(maxsize=16)
    done = threading.Event()

    def read():
        try:
            while not done.is_set():
                data = child.stdout.readline(1024 * 1024 + 1)
                while not done.is_set():
                    try:
                        lines.put(data, timeout=0.1)
                        break
                    except queue.Full:
                        pass
                if not data:
                    return
        except (ValueError, OSError):
            return

    thread = threading.Thread(target=read, daemon=True)
    thread.start()
    try:
        while True:
            a.check()
            if time.monotonic() >= a.deadline:
                raise TimeoutError
            try:
                line = lines.get(timeout=0.2)
            except queue.Empty:
                continue
            if not line:
                break
            if not structured:
                continue
            if len(line) > 1024 * 1024:
                raise ValueError("oversize event")
            try:
                value = json.loads(line)
            except ValueError:
                a.incomplete = True
                continue
            if isinstance(value, dict):
                yield value
        if child.wait(timeout=4):
            raise RuntimeError("host failed")
    finally:
        done.set()
        if child.poll() is None:
            try:
                os.killpg(child.pid, signal.SIGTERM)
                child.wait(timeout=2)
            except subprocess.TimeoutExpired:
                os.killpg(child.pid, signal.SIGKILL)
                child.wait()
            except ProcessLookupError:
                pass
        thread.join(timeout=1)
        if not thread.is_alive():
            child.stdout.close()


def codex_or_claude(a, cfg):
    binary = program(cfg["program"])
    env = env_subset(cfg.get("env", []))
    home = a.work / "home"
    home.mkdir()
    env.update(HOME=str(home), EVALKIT_TOOL=a.tool, EVALKIT_EXECUTION_ID=a.task["id"])
    selected = a.task.get("model")
    if selected and selected not in cfg.get("models", []):
        raise ValueError("model not registered")
    model = ["--model", selected] if selected else []
    info = a.task["prompt"] + "\n" + guide(a)
    if a.source == "codex":
        cmd = [
            binary,
            "exec",
            "--json",
            "--ephemeral",
            "--skip-git-repo-check",
            "--sandbox",
            "workspace-write",
            *model,
            "--",
            info,
        ]
    else:
        cmd = [
            binary,
            "-p",
            "--verbose",
            "--output-format",
            "stream-json",
            "--no-session-persistence",
            "--allowedTools",
            f"Bash({a.tool} save:*)",
            *model,
            "--",
            info,
        ]
    final = False
    for obj in json_lines(a, cmd, env):
        kind = obj.get("type")
        sid = obj.get("thread_id") or obj.get("session_id")
        if sid:
            if a.session and a.session != sid:
                raise ValueError("unexpected session change")
            a.session = sid
        meta = dict(sessionId=a.session, phase=kind)
        if kind in {"turn.failed", "error"}:
            a.emit("error", text="Agent 执行失败", **meta)
            a.incomplete = True
        elif kind == "turn.completed":
            a.emit("reply", output={"usage": obj.get("usage")}, **meta)
            final = True
        elif kind == "result":
            a.emit(
                "reply",
                text=str(obj.get("result", "")),
                output={"usage": obj.get("usage"), "cost": obj.get("total_cost_usd")},
                **meta,
            )
            final = not obj.get("is_error", False)
        elif kind in {"assistant", "user"}:
            contents = obj.get("message", {}).get("content", [])
            a.emit("reply", output=contents, role=kind, **meta)
            if isinstance(contents, list):
                for item in contents:
                    if isinstance(item, dict) and item.get("type") == "tool_use":
                        if item.get("name") == "Skill":
                            a.emit(
                                "skill",
                                name=str(item.get("input", {}).get("skill") or "unknown"),
                                requested=True,
                            )
                        if item.get("input", {}).get("run_in_background"):
                            a.incomplete = True
        elif kind == "item.completed":
            item = obj.get("item", {})
            if item.get("type") == "mcp_tool_call":
                a.emit(
                    "mcp",
                    name=item["tool"],
                    server=item["server"],
                    method="tools/call",
                    args=item.get("arguments", {}),
                    invocationId=item["id"],
                    output=item.get("result"),
                    ok=item.get("status") == "completed" and not item.get("error"),
                    **meta,
                )
            elif item.get("type") == "agent_message":
                a.emit("reply", text=item.get("text", ""), **meta)
            elif item.get("type") in {"command_execution", "error"}:
                a.emit("reply", output=item, **meta)
    if not final:
        raise RuntimeError("missing terminal event")


def custom(a, cfg):
    # This endpoint is a trusted local integration. The response cannot forge the ledger.
    body = dict(
        input=a.task["prompt"],
        model=a.task.get("model", ""),
        version=a.task.get("version", ""),
        environment=a.task["environment"],
        executionId=a.task["id"],
        attempt=a.task.get("repeat", 1),
        caseId=a.task.get("caseId", "WAIT-001"),
        toolPath=a.tool,
        workspace=str(a.work),
        hookPath=a.hook_tool,
        system=guide(a),
    )
    result = request(
        origin(cfg["origin"]),
        cfg.get("path", "/agent"),
        body,
        timeout=min(60, max(1, a.deadline - time.monotonic())),
    )
    if result.get("executionId", a.task["id"]) != a.task["id"]:
        raise ValueError("different execution")
    if result.get("error"):
        raise RuntimeError("HTTP agent failed")
    if a.task.get("write") is False:
        # Read-only operations can rely on structured SDK tool receipts from a trusted service.
        for index, event in enumerate(result.get("tools", [])):
            name = event["name"]
            if name not in cfg.get("tools", []):
                a.incomplete = True
                continue
            values = {
                key: event[key]
                for key in (
                    "name",
                    "args",
                    "output",
                    "ok",
                    "exitCode",
                    "durationMs",
                    "invocationId",
                    "actionId",
                )
                if key in event
            }
            values.setdefault("invocationId", f"reported-{index}")
            a.emit("call", source="sdk", **values)
    for item in result.get("mcp", []):
        a.emit("mcp", **mcp(item))
    a.emit(
        "reply",
        text=str(result.get("answer", "")),
        output={
            key: result[key]
            for key in ("outcome", "trace", "spans", "tokens", "cost")
            if key in result
        },
    )
    if not result.get("complete"):
        a.incomplete = True


def workbuddy(a, cfg):
    if (
        cfg.get("dedicatedSession") is not True
        or cfg.get("allowPromptToWorkBuddy") is not True
        or cfg["tokenEnv"].startswith("EVALKIT_")
    ):
        raise ValueError("workbuddy project authorization required")
    token = os.environ[cfg["tokenEnv"]]

    def call(path, data=None):
        reply = request(
            "https://www.workbuddy.cn",
            "/openapi/v2/localassistant" + path,
            data,
            token=token,
            remote=True,
        )
        if reply.get("code") != 0:
            raise RuntimeError("workbuddy unavailable")
        return reply["data"]

    if call("").get("online") is not True:
        raise RuntimeError("local assistant offline")
    a.gate()
    # Never resubmit a lost POST. Use a new binding on the dedicated desktop for each task.
    key = call("/message", dict(content=a.task["prompt"] + "\n" + guide(a), msg_type="text"))[
        "message_id"
    ]
    a.emit("reply", messageId=key, phase="submitted")
    seen = {key}
    while time.monotonic() < a.deadline:
        a.check()
        for message in call("/message?message_id=" + quote(key, safe="")).get("messages", []):
            if message["message_id"] in seen:
                continue
            seen.add(message["message_id"])
            if message["role"] == "user":
                raise RuntimeError("interleaved task")
            if message["role"] == "assistant":
                linked = (message.get("metadata") or {}).get("reply_to") == key
                if linked or a.issued:
                    a.emit(
                        "reply",
                        output=message["content"],
                        linked=linked,
                        messageId=message["message_id"],
                    )
                    # Cursor is not a terminal state. Require a host callback for full coverage.
                    if not a.terminal.wait(1):
                        a.incomplete = True
                    return
        a.stop.wait(2)
    raise TimeoutError


def auto(a):
    cfg = a.cfg.get(a.source, {})
    if a.source == "trae":
        raise ValueError("TRAE IDE requires manual binding")
    install_skill(a)
    if a.source in {"codex", "claude"}:
        if a.task["environment"] == "builtin":
            from .pipe import local_fixture

            a.launcher("fixture:" + str(a.work), "", "draft")
            with local_fixture(a.work, a.invoke):
                codex_or_claude(a, cfg)
        else:
            codex_or_claude(a, cfg)
    elif a.source == "workbuddy":
        workbuddy(a, cfg)
    elif a.source == "custom":
        custom(a, cfg)
    elif a.source == "harbor":
        from .harbor import run_harbor

        run_harbor(a, cfg)
    else:
        raise ValueError("unsupported host")
