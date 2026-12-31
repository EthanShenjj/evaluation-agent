"""Network and privacy boundaries shared by the local agent, hooks and example CLI."""

import contextlib
import hashlib
import hmac
import http.client
import json
import math
import re
import secrets
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import urlsplit


def now():
    return time.time_ns() // 1_000_000


def uid():
    return secrets.token_hex(16)


def encode(data):
    return json.dumps(
        data, ensure_ascii=False, allow_nan=False, sort_keys=True, separators=(",", ":")
    ).encode()


def fingerprint(data):
    return hashlib.sha256(encode(data)).hexdigest()


def identifier(value):
    if not isinstance(value, str) or not re.fullmatch(r"[a-zA-Z0-9_-]{1,180}", value):
        raise ValueError("invalid identifier")
    return value


class RemoteError(Exception):
    def __init__(self, status):
        self.status = status
        super().__init__(f"HTTP {status}")


def origin(value, remote=False):
    parsed = urlsplit(value)
    local = parsed.hostname in {"localhost", "127.0.0.1", "::1"}
    if (
        not parsed.hostname
        or parsed.username is not None
        or parsed.password is not None
        or parsed.path not in ("", "/")
        or parsed.query
        or parsed.fragment
        or "\\" in value
        or not value.isascii()
        or not ((parsed.scheme == "http" and local) or (remote and parsed.scheme == "https"))
    ):
        raise ValueError("expected a local HTTP origin or a configured HTTPS origin")
    return value.rstrip("/")


def request(url, path, data=None, *, token=None, timeout=10, remote=False, limit=4 * 1024**2):
    """No redirects, cookies, inherited proxy configuration or error-body logging."""
    parsed = urlsplit(origin(url, remote))
    cls = http.client.HTTPSConnection if parsed.scheme == "https" else http.client.HTTPConnection
    headers = {"Content-Type": "application/json"}
    if token:
        headers["Authorization"] = "Bearer " + token
    with contextlib.closing(cls(parsed.hostname, parsed.port, timeout=timeout)) as connection:
        connection.request(
            "POST" if data is not None else "GET",
            path,
            encode(data) if data is not None else None,
            headers,
        )
        response = connection.getresponse()
        if not 200 <= response.status < 300:
            raise RemoteError(response.status)
        wire = response.read(limit + 1)
        if len(wire) > limit:
            raise ValueError("oversize response")
        obj = json.loads(wire)
        if not isinstance(obj, dict):
            raise ValueError("expected object")
        return obj


class LocalService:
    """A loopback-only endpoint. Tokens scope each capability to a single invocation context."""

    def __init__(self, routes):
        class Handler(BaseHTTPRequestHandler):
            def log_message(self, *args):
                pass

            def setup(self):
                super().setup()
                self.connection.settimeout(10)

            def reply(self, status, data):
                payload = encode(data)
                self.send_response(status)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(payload)))
                self.end_headers()
                self.wfile.write(payload)

            def do_GET(self):
                self.handle_call()

            def do_POST(self):
                self.handle_call()

            def handle_call(self):
                route = routes.get((self.command, self.path))
                if (
                    not route
                    or self.headers.get("Origin") is not None
                    or self.headers.get("Host") != f"127.0.0.1:{self.server.server_port}"
                    or not hmac.compare_digest(
                        self.headers.get("Authorization", "").encode(),
                        ("Bearer " + route[0]).encode(),
                    )
                ):
                    self.reply(403, {"error": "access denied"})
                    return
                try:
                    size = int(self.headers.get("Content-Length", "0"))
                    if not 0 <= size <= 1024**2:
                        raise ValueError("body size")
                    obj = json.loads(self.rfile.read(size)) if size else {}
                    if not isinstance(obj, dict):
                        raise ValueError("body type")
                    result = route[1](obj)
                except Exception as exc:
                    self.reply(400, {"error": type(exc).__name__})
                    return
                self.reply(200, result)

        self.http = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.url = f"http://127.0.0.1:{self.http.server_port}"

    def __enter__(self):
        self.thread = threading.Thread(target=self.http.serve_forever, args=(0.05,), daemon=True)
        self.thread.start()
        return self

    def __exit__(self, *args):
        self.http.shutdown()
        self.http.server_close()
        self.thread.join()


SECRET = re.compile(
    r"password|passwd|authorization|api[_-]?key|cookie|secret|(?:access|refresh|id|auth)?[_-]?token$|bearer|(?:private|session|access)[_-]?key|credential|签名|密码|令牌|密钥",
    re.I,
)
VALUE = re.compile(
    r"""(?ix)(?:\b(?:bearer|basic)\s+[\w.\-+/=]+|(?:password|passwd|authorization|api[_-]?key|token|cookie|secret|凭证|密码|令牌)["']?\s*[:=\s]+(?:["'][^"']*["']|[^\s,&;]+)|(?:sk-|gh[pousr]_|xox[baprs]-)[\w-]{7,}|\beyJ[\w-]+\.[\w-]+\.[\w-]+|https?://[^/\s]+@|-----BEGIN [^-]+PRIVATE KEY-----[\s\S]*?(?:-----END [^-]+PRIVATE KEY-----|$))"""
)
PII = re.compile(r"(?<![\w])(?:[\w.+-]+@[\w.-]+\.[\w-]+|(?:\+?86[ -]?)?1[3-9]\d{9})(?![\w])")
PERSON = re.compile(
    r"^(e?mail([_-]?address)?|(?:user|customer)[_-]?id|uid|phone([_-]?number)?|telephone|mobile|real[_-]?name|openid|手机号|姓名|身份证号?|客户编号)$",
    re.I,
)


def sanitize(data, salt, secrets_to_mask=()):
    flags = set()

    def alias(match):
        flags.add("redacted")
        value = match if isinstance(match, str) else match[0]
        return "<pii-" + hmac.new(salt, value.encode(), hashlib.sha256).hexdigest()[:12] + ">"

    def clean(obj, depth):
        if depth > 18:
            flags.add("truncated")
            return "[truncated]"
        if isinstance(obj, dict):
            out = {}
            for key, item in obj.items():
                name = clean(str(key), depth + 1)
                if SECRET.search(name):
                    out[name] = "[redacted]"
                    flags.add("redacted")
                elif PERSON.fullmatch(name):
                    out[name] = alias(str(item))
                elif name.lower() in {"headers", "env", "environmentvariables", "environ"}:
                    out[name] = "[redacted]"
                    flags.add("redacted")
                else:
                    out[name] = clean(item, depth + 1)
            return out
        if isinstance(obj, (tuple, list)):
            result = []
            for i, item in enumerate(obj):
                if (
                    i
                    and isinstance(obj[i - 1], str)
                    and obj[i - 1].startswith("-")
                    and "=" not in obj[i - 1]
                    and SECRET.search(obj[i - 1])
                ):
                    result.append("[redacted]")
                    flags.add("redacted")
                else:
                    result.append(clean(item, depth + 1))
            return result
        if isinstance(obj, str):
            masked = obj
            for secret in secrets_to_mask:
                if isinstance(secret, str) and len(secret) >= 6:
                    masked = masked.replace(secret, "[redacted]")
            masked = PII.sub(alias, VALUE.sub("[redacted]", masked))
            if masked != obj:
                flags.add("redacted")
            return masked
        if isinstance(obj, float) and not math.isfinite(obj):
            flags.add("redacted")
            return None
        return obj

    value = clean(data, 0)
    if len(encode(value)) > 512 * 1024:
        flags.add("truncated")
        timestamp = value.get("at", now())
        value = {k: str(value[k])[:160] for k in ("eventId", "kind", "source") if k in value}
        value["at"] = timestamp
        value.update(text="[truncated]", complete=False)
    if flags:
        value["captureFlags"] = sorted(flags)
        if "truncated" in flags:
            value["truncated"] = True
    return value
