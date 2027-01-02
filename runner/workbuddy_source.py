"""Read scoped WorkBuddy records. History is explicit and never executes tool calls."""

import json
import os
from pathlib import Path
import re
import stat
import shlex
import hmac
import hashlib

from .ae_task import query_scope, task_facts
from .common import now, encode
from .sessions import Record, valid_id

MAX_LINE = 4 * 1024 * 1024
REMINDER = re.compile(r"<system-reminder\b[^>]*>.*?(?:</system-reminder>|$)", re.I | re.S)


def visible_text(content):
    if isinstance(content, list):
        content = "\n".join(
            x["text"]
            for x in content
            if isinstance(x, dict)
            and x.get("type") in ("text", "input_text", "output_text")
            and isinstance(x.get("text"), str)
        )
    if not isinstance(content, str):
        return ""
    return REMINDER.sub("", content).strip()


def signature(key, argv):
    return hmac.new(key.encode(), encode(argv), hashlib.sha256).hexdigest()


def literal_calls(command):
    """Match literal simple calls only. Never expand variables or run shell text."""
    if len(command) > 65536:
        return ()
    # Common terminal wrappers merge stderr into stdout. This redirection is
    # stripped only at command boundaries, never inside an argument.
    command = re.sub(r"\s+2>&1(?=\s*(?:$|[;|&]))", "", command)
    lexer = shlex.shlex(command, posix=True, punctuation_chars="();<>|&\n")
    lexer.whitespace = " \t\r"
    lexer.whitespace_split = True
    parts = []
    found = []
    try:
        for token in list(lexer) + [";"]:
            if not re.fullmatch(r"[;&|()\n]+", token):
                parts.append(token)
                continue
            # Only a command word is an invocation. In particular "command -v",
            # "which", arguments, patterns and printed examples are not calls.
            i = 0
            while i < len(parts) and (
                re.match(r"^[a-zA-Z_][a-zA-Z0-9_]*=", parts[i])
                or parts[i] in ("command", "exec", "env", "/usr/bin/env", "then", "if", "do", "!")
            ):
                i += 1
            if i < len(parts) and re.fullmatch(r"(?:[./][\w./ -]*/)?ae-cli", parts[i]):
                found.append(parts[i + 1 :])
            parts = []
    except ValueError:
        return ()
    return tuple(found)


def signatures(command, key):
    return tuple(signature(key, argv) for argv in literal_calls(command)) if key else ()


def command_label(argv):
    # Never upload arbitrary terminal text, option values, credentials or shell expansions.
    words = ["ae-cli"]
    for arg in argv:
        if arg == "--no-update-check":
            continue
        if arg in ("--version", "--help", "--validate", "--dry-run"):
            words.append(arg)
            break
        if len(words) >= 4 or not re.fullmatch("[a-z][a-z0-9-]{0,39}", arg):
            break
        if arg in ("login", "auth", "config", "logout", "token", "credentials"):
            break
        words.append(arg)
    return " ".join(words)


def shell_evidence(row, raw):
    # Only record the status envelope. A shell result is not a process receipt.
    out = {}
    code = raw.get("exitCode")
    if type(code) is int:
        out["shellExitCode"] = code
    if raw.get("stdoutBytesTruncated") or raw.get("interrupted") or raw.get("sandboxDenied"):
        return out
    output = row.get("output")
    text = output.get("text") if isinstance(output, dict) else ""
    if not isinstance(text, str) or len(text) > 65536 or not text.startswith("Stdout: "):
        return out
    try:
        value = json.loads(text[8:].partition("\nStderr:")[0].strip())
    except (ValueError, RecursionError):
        return out
    if isinstance(value, dict) and type(value.get("ok")) is bool:
        out["reportedOk"] = value["ok"]
        if code == 0 and (facts := task_facts(value)):
            out["facts"] = facts
    return out


def parse(row, workspace, session, key=""):
    if not isinstance(row, dict) or row.get("sessionId") != session:
        return
    cwd = row.get("cwd")
    if (
        not isinstance(cwd, str)
        or not os.path.isabs(cwd)
        or not Path(cwd).resolve().is_relative_to(workspace)
    ):
        return
    ident, parent, at = row.get("id"), row.get("parentId"), row.get("timestamp")
    if not valid_id(ident) or type(at) is not int or not 0 < at < 10**14:
        return
    rec = Record(session, ident, parent if valid_id(parent) else "", at)
    provider = row.get("providerData")
    if not isinstance(provider, dict):
        provider = {}
    for value in (
        provider.get("conversationRequestId"),
        row.get("conversationRequestId"),
        row.get("requestId"),
        row.get("generation_id"),
    ):
        if valid_id(value):
            rec.request = value
            break
    if valid_id(provider.get("messageId")):
        rec.message = provider["messageId"]
    kind = row.get("type")
    status = row.get("status")
    if kind == "message" and row.get("role") in ("user", "assistant"):
        text = visible_text(row.get("content"))
        if not text:
            return rec
        rec.text = text[:24000]
        rec.truncated = len(text) > 24000
        rec.kind = "user" if row["role"] == "user" else "reply"
        rec.final = status == "completed"
        rec.cancelled = status in ("cancelled", "canceled", "aborted", "failed", "interrupted")
    elif kind in ("function_call", "function_call_result"):
        name, call = row.get("name"), row.get("callId")
        if not valid_id(call):
            return rec
        rec.call = call
        if kind == "function_call_result":
            rec.kind = "result"
            rec.name = name if isinstance(name, str) else ""
            tool = provider.get("toolResult")
            tool = tool if isinstance(tool, dict) else {}
            raw = tool.get("rawResponse")
            raw = raw if isinstance(raw, dict) else {}
            rec.evidence = shell_evidence(row, raw)
            if (
                row.get("isError")
                or row.get("is_error")
                or tool.get("error")
                or raw.get("sandboxDenied")
                or raw.get("interrupted")
                or rec.evidence.get("shellExitCode", 0) != 0
                or status in ("failed", "error", "cancelled", "aborted")
            ):
                rec.ok = False
            elif status in ("completed", "success", "succeeded") or row.get("isError") is False:
                rec.ok = True
            # Never ingest the contents of a loaded Skill, or duplicate the entire terminal output.
            return rec
        args = row.get("arguments", {})
        if isinstance(args, str):
            try:
                args = json.loads(args)
            except (ValueError, RecursionError):
                args = {}
        if not isinstance(args, dict):
            args = {}
        if name == "Skill":
            rec.kind = "skill"
            label = args.get("skill") or args.get("name")
            rec.name = label if valid_id(label) else "未知 Skill"
        elif name in ("Bash", "RunCommand", "PowerShell", "Shell"):
            rec.kind = "shell"
            rec.name = name
            command = args.get("command")
            if isinstance(command, str):
                # Retain a bounded read-only target, never the command or arbitrary options.
                calls = literal_calls(command)
                rec.signatures = tuple(signature(key, argv) for argv in calls) if key else ()
                rec.commands = tuple(command_label(argv) for argv in calls[:32])
                rec.expected = len(calls)
                if rec.expected == 1 and (scope := query_scope(command)):
                    rec.evidence["query"] = scope
        elif name == "AskUserQuestion":
            rec.kind = "question"
    # Unknown records (including reasoning) only connect parent IDs.
    return rec


class WorkBuddySource:
    host = "workbuddy"

    def __init__(self, workspace, root=None, key="", *, history=None, since=None, baseline=None):
        self.key = key
        self.workspace = Path(workspace).resolve()
        self.root = (root or Path.home() / ".workbuddy" / "projects").expanduser().resolve()
        self.prefix = str(self.workspace).strip("/").replace("/", "-")
        self.history = history
        self.since = since
        self.baseline = baseline or {}
        self.reset()

    def paths(self):
        if not self.root.is_dir():
            return
        for folder in self.root.iterdir():
            if folder.name != self.prefix and not folder.name.startswith(self.prefix + "-"):
                continue
            if folder.is_symlink() or not folder.is_dir():
                continue
            for path in folder.glob("*.jsonl"):
                if valid_id(path.stem) and not path.is_symlink():
                    yield path

    def reset(self):
        self.start = now() if self.history is None else 0
        self.offsets = {}
        if self.since is not None:
            self.start = self.since
            return
        if self.history is not None:
            return
        for path in self.paths():
            try:
                info = path.stat(follow_symlinks=False)
                self.offsets[path] = (info.st_ino, info.st_size, False)
            except OSError:
                continue

    def read(self):
        for path in self.paths():
            try:
                if self.history is not None and path.stem not in self.history:
                    continue
                if not path.resolve().is_relative_to(self.root) or not stat.S_ISREG(
                    path.lstat().st_mode
                ):
                    continue
                with os.fdopen(
                    os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK), "rb"
                ) as f:
                    info = os.fstat(f.fileno())
                    if not stat.S_ISREG(info.st_mode) or info.st_nlink > 1:
                        continue
                    if self.since is not None and info.st_mtime_ns // 1000000 < self.since:
                        continue
                    initial = self.baseline.get(hashlib.sha256(os.fsencode(path)).hexdigest())
                    inode, pos, skipping = self.offsets.get(
                        path, initial or (info.st_ino, 0, False)
                    )
                    if inode != info.st_ino or pos > info.st_size:
                        pos, skipping = 0, False
                    f.seek(pos)
                    while f.tell() < info.st_size:
                        raw = f.readline(MAX_LINE + 1)
                        if not raw:
                            break
                        if (
                            self.history is None
                            and not raw.endswith(b"\n")
                            and len(raw) <= MAX_LINE
                        ):
                            break  # unfinished line, read again after the writer appends
                        skip = skipping or len(raw) > MAX_LINE
                        skipping = not raw.endswith(b"\n")
                        self.offsets[path] = (info.st_ino, f.tell(), skipping)
                        if skip:
                            if not skipping:
                                yield None
                            continue
                        try:
                            rec = parse(json.loads(raw), self.workspace, path.stem, self.key)
                            if rec and rec.at >= self.start:
                                yield rec
                        except (ValueError, RecursionError, OSError, RuntimeError):
                            yield None
            except OSError:
                yield None
