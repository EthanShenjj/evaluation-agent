"""Read only new records in a permitted WorkBuddy workspace. No history import."""

import json
import os
from pathlib import Path
import re
import stat
import shlex
import hmac
import hashlib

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


def signatures(command, key):
    """Match literal simple calls only. Never expand variables or run shell text."""
    if not key or len(command) > 65536:
        return ()
    # Common terminal wrappers merge stderr into stdout. This redirection is
    # stripped only at command boundaries, never inside an argument.
    command = re.sub(r"\s+2>&1(?=\s*(?:$|[;|&]))", "", command)
    lexer = shlex.shlex(command, posix=True, punctuation_chars=True)
    lexer.whitespace_split = True
    parts = []
    found = []
    try:
        for token in list(lexer) + [";"]:
            if not re.fullmatch(r"[;&|()]+", token):
                parts.append(token)
                continue
            while parts and re.match(r"^[a-zA-Z_][a-zA-Z0-9_]*=", parts[0]):
                parts = parts[1:]
            if parts and parts[0] == "ae-cli":
                found.append(signature(key, parts[1:]))
            parts = []
    except ValueError:
        return ()
    return tuple(found)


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
            if (
                row.get("isError")
                or row.get("is_error")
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
                # Retain only the expected invocation count. Actual argv comes from PATH.
                rec.signatures = signatures(command, key)
                rec.expected = len(re.findall(r"(?<![\w.-])ae-cli(?=[\s'\";|&)]|$)", command))
        elif name == "AskUserQuestion":
            rec.kind = "question"
    # Unknown records (including reasoning) only connect parent IDs.
    return rec


class WorkBuddySource:
    host = "workbuddy"

    def __init__(self, workspace, root=None, key=""):
        self.key = key
        self.workspace = Path(workspace).resolve()
        self.root = (root or Path.home() / ".workbuddy" / "projects").expanduser().resolve()
        self.prefix = str(self.workspace).strip("/").replace("/", "-")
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
        self.start = now()
        self.offsets = {}
        for path in self.paths():
            try:
                info = path.stat(follow_symlinks=False)
                self.offsets[path] = (info.st_ino, info.st_size, False)
            except OSError:
                continue

    def read(self):
        for path in self.paths():
            try:
                if not path.resolve().is_relative_to(self.root) or not stat.S_ISREG(
                    path.lstat().st_mode
                ):
                    continue
                with os.fdopen(
                    os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK), "rb"
                ) as f:
                    info = os.fstat(f.fileno())
                    inode, pos, skipping = self.offsets.get(path, (info.st_ino, 0, False))
                    if inode != info.st_ino or pos > info.st_size:
                        pos, skipping = 0, False
                    f.seek(pos)
                    while f.tell() < info.st_size:
                        raw = f.readline(MAX_LINE + 1)
                        if not raw:
                            break
                        if not raw.endswith(b"\n") and len(raw) <= MAX_LINE:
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
