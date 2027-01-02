"""Optional workspace-scoped WorkBuddy log collector. Never runs recorded tools."""

from contextlib import suppress
import argparse
import hashlib
import fcntl
import json
import os
from pathlib import Path
import plistlib
import signal
import subprocess
import sys
import threading
import time
import zipfile

from .common import RemoteError, fingerprint, identifier, origin, uid
from .journal import Journal
from .sessions import SessionLinker
from .workbuddy_source import WorkBuddySource


def add_options(parser):
    choice = parser.add_mutually_exclusive_group()
    choice.add_argument("--watch", action="store_true", help="持续采集工作区新会话，不启动桌面应用")
    choice.add_argument(
        "--list-history", action="store_true", help="仅列出可导入的本地会话代号与时间"
    )
    choice.add_argument(
        "--import-session", action="append", metavar="ID", help="按代号导入，可重复"
    )
    choice.add_argument(
        "--import-days", type=int, metavar="N", help="导入最近 N 天内修改的完整会话"
    )
    choice.add_argument(
        "--install-agent", action="store_true", help="安装当前 macOS 用户的登录后台服务"
    )
    choice.add_argument(
        "--remove-agent", action="store_true", help="停用并移除该目录的后台服务与本地令牌"
    )
    parser.set_defaults(agent=False)


def paths(opt):
    key = fingerprint(
        [origin(opt.url), identifier(opt.space), str(opt.workspace.expanduser().resolve())]
    )[:20]
    label = "local.evalkit.workbuddy." + key
    return (
        label,
        Path.home() / "Library/LaunchAgents" / (label + ".plist"),
        opt.state.expanduser().resolve() / "agents" / key / "token",
    )


def read_token(opt):
    _, _, file = paths(opt)
    if file.is_symlink() or file.stat().st_mode & 0o077 or file.stat().st_uid != os.getuid():
        raise ValueError("后台令牌文件权限异常")
    return file.read_text().strip()


def launch_config(opt):
    label, _, token = paths(opt)
    args = [
        sys.executable,
        "-I",
        str(token.with_name("observer.pyz")),
        "--agent",
        "--sessions",
        "--workspace",
        str(opt.workspace.expanduser().resolve()),
        "--url",
        origin(opt.url),
        "--space",
        opt.space,
        "--state",
        str(opt.state.expanduser().resolve()),
        "--app",
        str(opt.app.expanduser().resolve()),
    ]
    if opt.projects:
        args.extend(["--projects", str(opt.projects.expanduser().resolve())])
    return dict(
        Label=label,
        ProgramArguments=args,
        WorkingDirectory=str(token.parent),
        RunAtLoad=True,
        KeepAlive=True,
        ThrottleInterval=15,
        ProcessType="Background",
    )


def install(opt, token):
    if sys.platform != "darwin":
        raise ValueError("登录后台服务仅支持 macOS，其他平台可使用 --watch")
    label, plist, file = paths(opt)
    runtime = file.with_name("observer.pyz")
    domain = "gui/" + str(os.getuid())
    ctl = "/bin/launchctl"
    if opt.remove_agent:
        if plist.is_symlink() or file.is_symlink() or runtime.is_symlink():
            raise ValueError("服务文件路径异常")
        if plist.exists() and plistlib.loads(plist.read_bytes()).get("Label") != label:
            raise ValueError("服务标识不符")

        def loaded():
            return (
                subprocess.run([ctl, "print", domain + "/" + label], capture_output=True).returncode
                == 0
            )

        if loaded():
            subprocess.run([ctl, "bootout", domain + "/" + label], check=True)
            deadline = time.monotonic() + 15
            while loaded():
                if time.monotonic() >= deadline:
                    raise RuntimeError("后台服务正在停止，稍后请再次执行卸载")
                time.sleep(0.15)
        plist.unlink(missing_ok=True)
        file.unlink(missing_ok=True)
        runtime.unlink(missing_ok=True)
        print("已移除后台监听和本地令牌。项目内的历史记录不变。")
        return 0
    plist.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    file.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    if plist.exists() or file.exists() or runtime.exists() or runtime.is_symlink():
        raise ValueError("该项目和目录已有服务。需要替换时先执行 --remove-agent")
    # Neither launchctl arguments nor the plist contain a credential.
    with os.fdopen(os.open(file, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600), "w") as f:
        f.write(token)
    created = False
    try:
        # The checkout may be on Desktop, inaccessible to a login agent. Package only our
        # standard-library observer and its imports, without any workspace files or settings.
        with zipfile.ZipFile(runtime, "x", zipfile.ZIP_DEFLATED) as archive:
            for name in (
                "__init__",
                "common",
                "workbuddy_service",
                "workbuddy_source",
                "ae_task",
                "sessions",
                "journal",
            ):
                archive.write(Path(__file__).with_name(name + ".py"), "runner/" + name + ".py")
            archive.writestr(
                "__main__.py", "from runner.workbuddy_service import agent_main\nagent_main()\n"
            )
        with os.fdopen(os.open(plist, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600), "wb") as f:
            created = True
            plistlib.dump(launch_config(opt), f)
        subprocess.run([ctl, "bootstrap", domain, str(plist)], check=True)
    except BaseException:
        if created:
            plist.unlink(missing_ok=True)
        runtime.unlink(missing_ok=True)
        file.unlink(missing_ok=True)
        raise
    print("已安装登录后台服务", label, "请在「执行器与接入」核对心跳")
    return 0


def agent_main():
    parser = argparse.ArgumentParser()
    for key in ("state", "workspace", "app", "projects"):
        parser.add_argument("--" + key, type=Path, required=key != "projects")
    for key in ("url", "space"):
        parser.add_argument("--" + key, required=True)
    parser.add_argument("--agent", action="store_true", required=True)
    parser.add_argument("--sessions", action="store_true", required=True)
    opt = parser.parse_args()
    opt.check = opt.remove_agent = opt.verify_project = False
    raise SystemExit(manage(opt, read_token(opt)))


def scope(journal):
    grant = journal.api(type="scope")
    if (
        grant.get("observe")
        and grant.get("sessions")
        and "workbuddy" in grant["hosts"]
        and "ae-cli" in grant["tools"]
    ):
        return grant.get("session_epoch") or "legacy"
    return None


def source_options(opt):
    return dict(workspace=opt.workspace, root=opt.projects)


def history(opt, journal, link, epoch):
    # Select by opaque, locally derived ID. Verify cwd in every row before emission.
    source = WorkBuddySource(**source_options(opt), history=set())
    choices = {}
    for path in source.paths():
        with suppress(OSError):
            choices[link.alias("session", path.stem)] = (path.stem, path.stat().st_mtime)
    if opt.list_history:
        source.history = {v[0] for v in choices.values()}
        valid = set()
        for i, row in enumerate(source.read()):
            if i % 128 == 0 and scope(journal) != epoch:
                raise ValueError("授权已变更，停止预览")
            if row and row.kind == "user":
                valid.add(link.alias("session", row.session))
        for key in sorted(valid, key=lambda k: choices[k][1], reverse=True):
            print(key, time.strftime("%Y-%m-%d %H:%M", time.localtime(choices[key][1])))
        print("可选会话", len(valid), "未导入")
        return 0
    if opt.import_days is not None:
        if not 1 <= opt.import_days <= 3650:
            raise ValueError("天数范围为 1 至 3650")
        cutoff = time.time() - 86400 * opt.import_days
        source.history = {sid for sid, modified in choices.values() if modified >= cutoff}
    else:
        if any(k not in choices for k in opt.import_session):
            raise ValueError("未找到会话，请用同一配对与工作区执行 --list-history")
        source.history = {choices[k][0] for k in opt.import_session}
    sessions = set()
    for i, record in enumerate(source.read()):
        if i % 128 == 0:
            if scope(journal) != epoch:
                raise ValueError("授权已变更，停止导入")
            journal.flush(max_batches=16)
        if record and record.kind == "user":
            sessions.add(record.session)
        link.add(record)
    # A snapshot of unfinished history can be graded only as incomplete. A real later
    # reply supersedes the snapshot without creating another task or a new trace.
    for task in link.tasks.values():
        if not task.closed:
            link.emit(
                task,
                "end",
                "snapshot-" + task.turn + "-" + str(task.last),
                task.last,
                complete=False,
                snapshot=True,
                waiting=task.waiting,
            )
    if scope(journal) != epoch:
        raise ValueError("授权已变更，停止导入")
    journal.flush()
    print(
        f"读取 {len(sessions)} 个会话，新增 {link.saved} 条事件，异常 {link.gaps} 条。未执行历史命令。"
    )
    return 0


def watch(opt, journal, spec, stopped):
    session = uid()
    source = link = epoch = None
    heartbeat = 0
    paused = False
    key = fingerprint([str(opt.workspace), str(opt.projects or "")])
    checkpoint = journal.root / ("watch-" + key + ".json")

    def update(state):
        journal.api(
            type="pathStatus",
            method="watch",
            session=session,
            state=state,
            version=spec["version"],
            sessions=bool(source),
            links=0,
            gaps=link.gaps if link else 0,
        )

    try:
        while not stopped.is_set():
            try:
                grant = scope(journal)
                if not grant:
                    if not paused:
                        print("未授权会话采集，等待项目授权。", flush=True)
                    paused = True
                    source = link = epoch = None
                    checkpoint.unlink(missing_ok=True)
                    stopped.wait(3)
                    continue
                if grant != epoch or source is None:
                    saved = {}
                    if checkpoint.exists():
                        with suppress(ValueError):
                            saved = json.loads(checkpoint.read_text())
                    since = saved.get("since") if saved.get("epoch") == grant else None
                    source = WorkBuddySource(
                        **source_options(opt),
                        since=since,
                        baseline=saved.get("baseline") if since else None,
                    )
                    if since is None:
                        source.baseline = {
                            hashlib.sha256(os.fsencode(p)).hexdigest(): offset
                            for p, offset in source.offsets.items()
                        }
                    link = SessionLinker(
                        journal, dict(spec, sessionEpoch=grant), opt.workspace, replay=True
                    )
                    epoch = grant
                    tmp = checkpoint.with_suffix(".tmp")
                    tmp.write_text(
                        json.dumps(dict(epoch=epoch, since=source.start, baseline=source.baseline))
                    )
                    tmp.replace(checkpoint)
                    heartbeat = 0
                    print("WorkBuddy 会话监听已开启", flush=True)
                paused = False
                for i, row in enumerate(source.read()):
                    if i and i % 128 == 0:
                        if scope(journal) != epoch:
                            source = link = epoch = None
                            break
                        journal.flush(max_batches=8)
                    link.add(row)
                if source is None:
                    continue
                journal.flush(max_batches=16)
                if time.monotonic() >= heartbeat:
                    update("active")
                    heartbeat = time.monotonic() + 8
                stopped.wait(2)
            except (OSError, RemoteError, TimeoutError, RuntimeError) as err:
                if not paused:
                    print("采集暂停，正在等待本机服务和项目授权。", flush=True)
                paused = True
                if isinstance(err, RemoteError) and err.status == 403:
                    checkpoint.unlink(missing_ok=True)
                    source = link = epoch = None
                stopped.wait(5)
    finally:
        with suppress(Exception):
            journal.flush(max_batches=8)
            update("stopped")
    return 0


def manage(opt, token):
    if opt.remove_agent:
        return install(opt, "")
    if opt.check or opt.verify_project or not opt.sessions:
        raise ValueError("请单独使用 --sessions，不要与自检或业务回查组合")
    opt.workspace = opt.workspace.expanduser().resolve(strict=True)
    if not opt.workspace.is_dir() or opt.workspace in (Path("/"), Path.home().resolve()):
        raise ValueError("请选择具体工作区")
    if opt.projects:
        opt.projects = opt.projects.expanduser().resolve()
    journal = Journal(opt.state.expanduser(), opt.url, opt.space, token, timeout=10, passive=True)
    version = "unknown"
    with suppress(OSError, ValueError, KeyError):
        version = str(
            plistlib.loads((opt.app.expanduser() / "Contents/Info.plist").read_bytes())[
                "CFBundleShortVersionString"
            ]
        )
    spec = dict(host="workbuddy", version=version, environment="enterprise")
    if opt.agent or opt.watch:
        stopped = threading.Event()
        for sig in (signal.SIGINT, signal.SIGTERM):
            signal.signal(sig, lambda *_: stopped.set())
        lockfile = journal.root / ("watch-" + fingerprint(str(opt.workspace)) + ".lock")
        with lockfile.open("a") as lock:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
            return watch(opt, journal, spec, stopped)
    epoch = scope(journal)
    if not epoch:
        raise ValueError("请先授权 WorkBuddy、ae-cli 和会话监听")
    if opt.install_agent:
        return install(opt, token)
    link = SessionLinker(journal, dict(spec, sessionEpoch=epoch), opt.workspace, replay=True)
    return history(opt, journal, link, epoch)
