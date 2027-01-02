"""Start one WorkBuddy process with its own temporary, workspace-scoped ae-cli PATH."""

import argparse
import contextlib
import getpass
import json
import os
from pathlib import Path
import plistlib
import queue
import re
import secrets
import shlex
import shutil
import signal
import subprocess
import sys
import tempfile
import threading
import time

from .capture import execute, exit_status, receipt
from .common import SECRET, LocalService, RemoteError, now, request, sanitize, uid
from .draft import program
from .journal import Journal
from .observe import capture
from .sessions import SessionLinker, valid_id
from .workbuddy_source import WorkBuddySource, signature
from .ae_readback import commit_resource, readback

ROOT = Path(__file__).resolve().parents[1]
MARKER = "# EvalKit WorkBuddy PATH"
SESSION = "EVALKIT_WB_SESSION"
SOURCE = "workbuddy-path"
SENSITIVE = {
    "login",
    "auth",
    "logout",
    "configure",
    "config",
    "credential",
    "credentials",
    "token",
}


def clean_env():
    return {k: v for k, v in os.environ.items() if not k.startswith("EVALKIT_")}


def resolve_cli(executable):
    filename = executable or shutil.which("ae-cli")
    if not filename:
        raise ValueError("未找到原始 ae-cli，请用 --ae-cli 指定绝对路径")
    path = Path(filename)
    program(path)
    with path.open("rb") as f:
        if MARKER.encode() in f.read(256):
            raise ValueError("不能把 PATH 代理当作真实 ae-cli")
    return str(path)


def parse_data(value):
    """Remove sensitive fields from embedded JSON before either transport or persistence."""
    if not isinstance(value, str) or not value.lstrip().startswith(("{", "[")):
        return value
    try:
        return json.loads(value)
    except (ValueError, RecursionError):
        return "[invalid JSON]"


def redact_receipt(event, private):
    argv = event["args"].get("argv", [])
    if any(a.lower() in SENSITIVE for a in argv):
        event["args"] = {}
        event["output"] = {}
        event["missing"].update(argv="sensitive", stdout="sensitive", stderr="sensitive")
    else:
        # Keep embedded JSON structured across both rounds of redaction. Re-encoding
        # it as an argv string would make the text redactor remove JSON delimiters.
        for i, raw in enumerate(argv):
            prefix, sep, value = raw.partition("=")
            inline = prefix.startswith("-") and sep
            option = prefix if inline else (argv[i - 1] if i else "")
            if option == "--jq":
                continue
            parsed = parse_data(value if inline else raw)
            if not isinstance(parsed, str):
                if option == "--req":
                    event["args"]["req"] = parsed
                elif not option.startswith("-") or not SECRET.search(option):
                    event["args"].setdefault("jsonArgs", {})[str(i)] = parsed
                parsed = "[JSON]"
            argv[i] = (prefix + "=" if inline else "") + parsed
    return sanitize(event, secrets.token_bytes(32), private)


def login_shell(env, directory):
    """WorkBuddy on macOS rebuilds PATH using $SHELL -l -i -c in a clean environment.

    Put the temporary bin first *after* login profiles run. The exported SHELL
    points back to the real shell for subsequent tools. No rc file is changed.
    """
    shell = env.get("SHELL") or "/bin/zsh"
    if (
        not os.path.isabs(shell)
        or Path(shell).name not in {"zsh", "bash", "sh"}
        or not os.access(shell, os.X_OK)
    ):
        return
    # Keep this separate from the PATH directory so a normal zsh/bash command
    # always resolves to the original binary.
    folder = directory / "login"
    folder.mkdir(mode=0o700)
    wrapper = folder / Path(shell).name
    prepend = shlex.quote(f'export PATH={shlex.quote(str(directory))}:"$PATH"\n')
    wrapper.write_text(
        "#!/bin/sh\n"
        f"export SHELL={shlex.quote(shell)}\n"
        'if [ "$#" = 4 ] && [ "$1" = -l ] && [ "$2" = -i ] && [ "$3" = -c ]; then\n'
        f'  set -- -l -i -c {prepend}"$4"\n'
        'elif [ "$#" = 2 ] && [ "$1" = -lic ]; then\n'
        f'  set -- -lic {prepend}"$2"\n'
        "fi\n"
        'exec "$SHELL" "$@"\n',
        encoding="utf-8",
    )
    wrapper.chmod(0o700)
    env["SHELL"] = str(wrapper)
    return str(wrapper), shell


def shim(folder, workspace, original, url, session, proof, limit, login=None):
    """Process entry point. There is no project credential in the shim or WorkBuddy."""
    env = clean_env()
    if login and env.get("SHELL") == login[0]:
        env["SHELL"] = login[1]
    env["PATH"] = os.pathsep.join(
        p for p in os.get_exec_path(env) if os.path.realpath(p or ".") != folder
    )
    cmd = [original, *sys.argv[1:]]
    enabled = False
    try:
        if os.getenv(SESSION) == session and Path.cwd().resolve().is_relative_to(workspace):
            grant = request(url, "/allow", {}, token=proof, timeout=1.25)
            enabled = grant.get("allowed") is True
    except Exception:
        pass
    try:
        if not enabled:
            signal.signal(signal.SIGPIPE, signal.SIG_DFL)
            os.execve(original, cmd, env)
        start, tick = now(), time.monotonic_ns()
        code, output, missing = execute(cmd, env, limit)
    except OSError:
        return 126
    try:
        event, private = receipt(
            {"tool": "ae-cli"},
            cmd,
            code,
            output,
            missing,
            start,
            (time.monotonic_ns() - tick) // 1_000_000,
        )
        event.update(source=SOURCE, pathSession=session)
        event = redact_receipt(event, private)
        if grant.get("sessions"):
            event["context"] = {
                k: os.environ[name]
                for k, name in (
                    ("session", "CODEBUDDY_SESSION_ID"),
                    ("call", "CODEBUDDY_TOOL_CALL_ID"),
                    ("message", "CODEBUDDY_CONVERSATION_MESSAGE_ID"),
                    ("request", "CODEBUDDY_CONVERSATION_REQUEST_ID"),
                )
                if valid_id(os.getenv(name))
            }
            event["context"]["signature"] = signature(proof, cmd[1:])
            event["context"]["epoch"] = grant.get("epoch")
        request(url, "/receipt", event, token=proof, timeout=2)
    except Exception:
        # Never retry a command or write diagnostics to its output streams.
        pass
    return exit_status(code)


class Collector:
    def __init__(self, journal, version, probe=False, *, sessions=False, project="", projects=None):
        self.journal = journal
        self.session = uid()
        self.probe = probe
        self.sessions = sessions and not probe
        self.project = project
        self.projects = projects
        self.epoch = None
        self.source = None
        self.linker = None
        self.proof = ""
        self.inbox = queue.Queue(maxsize=256)
        self.verifications = []
        self.scope = dict(
            enabled=True,
            space=journal.space,
            host="workbuddy",
            version=version,
            environment="enterprise",
            tools=["ae-cli"],
            cohort="PATH 自检" if probe else "WorkBuddy PATH",
        )
        self.wake = threading.Event()
        self.stop = threading.Event()
        self.received = threading.Event()
        self.error = False

    def allow(self, _):
        try:
            grant = self.journal.api(type="scope")
            active = (
                grant.get("observe") is True
                and "workbuddy" in grant["hosts"]
                and "ae-cli" in grant["tools"]
            )
            sessions = active and self.sessions and grant.get("sessions") is True
            return {
                "allowed": active,
                "sessions": sessions,
                "epoch": (grant.get("session_epoch") or "legacy") if sessions else None,
                "verify": bool(
                    sessions and self.project and self.project == grant.get("ae_project")
                ),
            }
        except Exception:
            return {"allowed": False, "sessions": False, "verify": False}

    def watch(self):
        if not self.sessions:
            return
        grant = self.allow(None)
        if not grant["sessions"] or self.epoch != grant.get("epoch"):
            # Capture may be disabled and re-enabled between polls.
            self.epoch = grant.get("epoch")
            self.source = None
            self.linker = None
            self.verifications.clear()
            if not grant["sessions"]:
                while not self.inbox.empty():
                    self.inbox.get_nowait()
                return
        if not self.source:
            self.source = WorkBuddySource(self.workspace, self.projects, self.proof)
            self.linker = SessionLinker(
                self.journal,
                dict(self.scope, sessionEpoch=self.epoch),
                self.workspace,
                self.schedule_read,
            )
        for record in self.source.read():
            self.linker.add(record)
        while not self.inbox.empty():
            context, event = self.inbox.get_nowait()
            if context.get("epoch") == self.epoch:
                self.linker.receipt(context, event)
        self.linker.resolve_messages()
        while self.verifications:
            task, resource, invocation = self.verifications.pop()
            grant = self.allow(None)
            if not grant["verify"] or grant.get("epoch") != self.epoch:
                continue
            event = readback(self.executable, self.project, resource, invocation, clean_env())
            grant = self.allow(None)
            if grant["verify"] and grant.get("epoch") == self.epoch:
                self.linker.save(task, event)

    def schedule_read(self, task, event):
        if self.project:
            resource = commit_resource(event, self.project)
            if resource:
                self.verifications.append((task, resource, event["invocationId"]))

    def receive(self, event):
        if (
            event.get("pathSession") != self.session
            or event.get("kind") != "call"
            or event.get("source") != SOURCE
            or event.get("name") != "ae-cli"
            or not re.fullmatch("[0-9a-f]{32}", event["eventId"])
            or event["invocationId"] != event["eventId"]
            or type(event["exitCode"]) is not int
        ):
            raise ValueError("invalid receipt")
        grant = self.allow(None)
        if not grant["allowed"]:
            return {"ok": False}
        context = event.pop("context", {})
        if context.get("epoch") != grant.get("epoch"):
            context = {}
        if grant["sessions"]:
            event["hasContext"] = valid_id(context.get("session")) and (
                valid_id(context.get("call"))
                or (valid_id(context.get("request")) and valid_id(context.get("message")))
            )
        call_id = event["eventId"]
        # Each process is an observation. A WorkBuddy instance can have several chat sessions.
        end = dict(
            kind="end",
            eventId=call_id + "-end",
            at=now(),
            source=SOURCE,
            complete=False,
        )
        capture(self.journal, self.scope, dict(observationId=call_id, events=[event, end]))
        if grant["sessions"] and event["hasContext"]:
            try:
                self.inbox.put_nowait((context, event))
            except queue.Full:
                print("会话队列已满，仅保留单次命令", file=sys.stderr)
        self.received.set()
        self.wake.set()
        print(f"ae-cli · 退出码 {event['exitCode']} · 已采集 {call_id[:8]}", flush=True)
        return {"ok": True}

    def update(self, state):
        if not self.probe:
            self.journal.api(
                type="pathStatus",
                session=self.session,
                version=self.scope["version"],
                state=state,
                sessions=bool(self.source),
                links=self.linker.links if self.linker else 0,
                gaps=self.linker.gaps if self.linker else 0,
            )

    def drain(self):
        heartbeat = 0
        while not self.stop.is_set():
            try:
                self.watch()
                if time.monotonic() >= heartbeat:
                    self.update("active")
                    heartbeat = time.monotonic() + 8
                self.journal.flush(max_batches=8)
                self.error = False
            except Exception:
                if not self.error:
                    print(
                        "服务不可用或授权已撤销，已暂停上报。真实 ae-cli 仍可执行。",
                        file=sys.stderr,
                    )
                self.error = True
            self.wake.wait(1 if self.sessions else 8)
            self.wake.clear()

    @contextlib.contextmanager
    def proxy(self, workspace, executable, limit):
        self.workspace = workspace.resolve()
        self.executable = executable
        grant = self.allow(None)
        if self.sessions and not grant["sessions"]:
            raise ValueError("请先保存本项目的 WorkBuddy 会话采集授权")
        if self.sessions and self.project and not grant["verify"]:
            raise ValueError("只读回查项目与授权不符")
        if not grant["allowed"]:
            raise ValueError("请检查服务、配对令牌及项目的 WorkBuddy / ae-cli 观测授权")
        proof = self.proof = secrets.token_hex(32)
        routes = {
            ("POST", "/allow"): (proof, self.allow),
            ("POST", "/receipt"): (proof, self.receive),
        }
        with tempfile.TemporaryDirectory(prefix="evalkit-wb-") as tmp:
            folder = Path(tmp).resolve()
            env = clean_env()
            env[SESSION] = self.session
            env["PATH"] = str(folder) + os.pathsep + os.environ.get("PATH", os.defpath)
            login = login_shell(env, folder)
            thread = threading.Thread(target=self.drain, daemon=True)
            try:
                with LocalService(routes) as service:
                    # Only an ephemeral receipt channel is exposed. It cannot dispatch commands.
                    args = (
                        str(folder),
                        str(workspace.resolve()),
                        executable,
                        service.url,
                        self.session,
                        proof,
                        limit,
                        login,
                    )
                    entry = folder / "entry.py"
                    entry.write_text(
                        f"import sys\nsys.path.insert(0,{str(ROOT)!r})\n"
                        "from runner.workbuddy import shim\n"
                        f"sys.exit(shim(*{args!r}))\n",
                        encoding="utf-8",
                    )
                    proxy = folder / "ae-cli"
                    launcher = shlex.join([sys.executable, "-I", "-B", str(entry)])
                    proxy.write_text(
                        f'#!/bin/sh\n{MARKER}\nexec {launcher} "$@"\n', encoding="utf-8"
                    )
                    proxy.chmod(0o700)
                    if shutil.which("ae-cli", path=env["PATH"]) != str(proxy):
                        raise ValueError("临时目录无法执行代理，请检查 TMPDIR 及可执行权限")
                    if not self.probe:
                        self.watch()
                        thread.start()
                    yield env, proxy
            finally:
                self.stop.set()
                self.wake.set()
                if thread.is_alive():
                    thread.join(timeout=18 if self.sessions else 3)
                try:
                    if self.sessions and not thread.is_alive():
                        self.watch()
                        if self.linker:
                            self.linker.close()
                            print(
                                f"已精确关联 {self.linker.links} 次 CLI 调用，跳过 {self.linker.gaps} 条异常记录。"
                            )
                    self.journal.flush(max_batches=8)
                    self.update("stopped")
                except Exception:
                    if self.probe:
                        raise
                    print(
                        "未能完成上报，下次用原配对令牌启动时将重试待传回执。",
                        file=sys.stderr,
                    )


def workbuddy_app(bundle):
    with (bundle / "Contents/Info.plist").open("rb") as f:
        info = plistlib.load(f)
    name = info["CFBundleExecutable"]
    binary = bundle / "Contents/MacOS" / name
    if (
        Path(name).name != name
        or bundle.suffix != ".app"
        or "workbuddy" not in str(info.get("CFBundleName", "")).lower()
    ):
        raise ValueError("请选择 WorkBuddy.app")
    return program(binary), str(info["CFBundleShortVersionString"])


def launch(opt, token):
    if sys.version_info < (3, 10):
        raise ValueError("请使用 Python 3.10 或更高版本")
    workspace = opt.workspace.expanduser().resolve(strict=True)
    if not workspace.is_dir() or workspace in (Path("/"), Path.home().resolve()):
        raise ValueError("请选择具体的 WorkBuddy 项目目录")
    if not 0 <= opt.max_bytes <= 65536:
        raise ValueError("输出采集上限需在 0 至 65536 之间")
    binary, version = workbuddy_app(opt.app.expanduser().resolve())
    original = resolve_cli(opt.ae_cli)
    if not opt.check:
        found = subprocess.run(
            ["/usr/bin/pgrep", "-f", "^" + re.escape(binary) + "( |$)"],
            stdout=subprocess.DEVNULL,
        )
        if found.returncode != 1:
            raise ValueError(
                "请先保存工作并完全退出已有 WorkBuddy，再从此处启动。不会强制退出任何应用。"
            )
    journal = Journal(opt.state, opt.url, opt.space, token, timeout=0.8, passive=True)
    if opt.verify_project and (
        not opt.sessions or not re.fullmatch("[1-9][0-9]{0,15}", opt.verify_project)
    ):
        raise ValueError("回查需开启 --sessions 并指定数字项目 ID")
    collector = Collector(
        journal,
        version,
        opt.check,
        sessions=opt.sessions,
        project=opt.verify_project,
        projects=opt.projects,
    )
    print(
        f"WorkBuddy {version} · {opt.space} · {workspace}\n真实程序 {original}",
        flush=True,
    )
    with collector.proxy(workspace, original, opt.max_bytes) as (env, path):
        if opt.check:
            result = subprocess.run(
                ["ae-cli", "--version"], cwd=workspace, env=env, timeout=20, capture_output=True
            )
            if result.returncode or not collector.received.is_set():
                raise ValueError("自检未取得成功回执，请检查可执行路径、工作目录及项目授权")
        else:
            print(
                f"仅采集指定目录及子目录。请在 WorkBuddy 内运行 command -v ae-cli 核对路径\n{path}\n"
                "退出 WorkBuddy 或在本终端按 Ctrl+C 停止采集。",
                flush=True,
            )
            child = subprocess.Popen([binary], env=env, cwd=workspace, start_new_session=True)
            status = child.wait()
            if not collector.received.is_set():
                print(
                    "没有收到调用。请检查客户端是否复用了旧实例或重设了 PATH。",
                    file=sys.stderr,
                )
            return status
    print("PATH 自检完成。请在运行记录查看自检结果，仍需在 WorkBuddy 内确认 PATH。")
    return 0


def main():
    parser = argparse.ArgumentParser(
        description="专用 WorkBuddy 启动器，仅采集经临时 PATH 执行的 ae-cli"
    )
    parser.add_argument("--workspace", required=True, type=Path, help="允许采集的工作区及其子目录")
    parser.add_argument(
        "--sessions", action="store_true", help="仅监听授权工作区内启动后新增的会话事件"
    )
    parser.add_argument(
        "--projects", type=Path, help="WorkBuddy projects 根目录，默认 ~/.workbuddy/projects"
    )
    parser.add_argument(
        "--verify-project", default="", help="仅对授权 AE 项目中已关联的画布提交执行只读回查"
    )
    parser.add_argument("--app", type=Path, default=Path("/Applications/WorkBuddy.app"))
    parser.add_argument("--ae-cli", help="真实 ae-cli 绝对路径，默认启动前查找")
    parser.add_argument("--check", action="store_true", help="仅验证 ae-cli --version 的采集和上报")
    parser.add_argument(
        "--max-bytes",
        type=int,
        default=65536,
        help="非 TTY 每路采集上限，0 关闭输出正文",
    )
    parser.add_argument("--url", default=os.getenv("EVALKIT_URL", "http://127.0.0.1:3176"))
    parser.add_argument("--space", default=os.getenv("EVALKIT_SPACE", "local"))
    parser.add_argument("--state", type=Path)
    from .workbuddy_service import add_options, manage

    add_options(parser)
    args = parser.parse_args()
    if args.state is None:
        args.state = (
            Path.home() / "Library/Application Support/EvalKit/WorkBuddy"
            if sys.platform == "darwin" and (args.sessions or args.remove_agent)
            else ROOT / ".evalkit" / "runner"
        )
    try:
        if args.remove_agent:
            return manage(args, "")
        token = os.environ.pop("EVALKIT_TOKEN", "")
        if not token:
            if not sys.stdin.isatty():
                raise ValueError("请从终端输入配对令牌，或在启动器环境配置 EVALKIT_TOKEN")
            token = getpass.getpass("EvalKit 项目配对令牌（不回显） ").strip()
        if (
            args.watch
            or args.install_agent
            or args.list_history
            or args.import_session
            or args.import_days is not None
        ):
            return manage(args, token)
        return launch(args, token)
    except KeyboardInterrupt:
        print("\n采集已停止。重新正常打开 WorkBuddy 即可恢复原启动环境。")
        return 130
    except (ValueError, OSError, RemoteError, RuntimeError, subprocess.CalledProcessError) as exc:
        print(f"启动失败 · {exc}", file=sys.stderr)
    except Exception as exc:
        print("启动失败 · " + type(exc).__name__, file=sys.stderr)
    return 1


if __name__ == "__main__":
    sys.exit(main())
