// Only pass JSON payloads through this boundary. Identifiers, status and business numbers
// stay usable for rule checks. Never use a sanitized field to grant access.
import { createHmac, randomBytes } from "node:crypto";
const secret =
  /^(?:.*(?:password|passwd|secret|api[_-]?key|access[_-]?key|auth(?:orization)?|credential|cookie|private[_-]?key|session[_-]?key)|(?:.*[_-])?(?:access|refresh|auth|id|bearer)?[_-]?token|密码|密钥|令牌)$/i;
const personal =
  /^(?:e?mail|email_address|mobile|phone|telephone|customer[_-]?id|user[_-]?id|phone_number|手机号|客户编号|身份证)$/i;
const key = randomBytes(32);
export function redact<T>(value: T, scope = "local", salt: Buffer | string = key): T {
  const alias = (x: string) =>
    "〈匿名" +
    createHmac("sha256", salt)
      .update(scope + "\0" + x)
      .digest("hex")
      .slice(0, 12) +
    "〉";
  const clean = (s: string) =>
    s
      .replace(
        /-----BEGIN [^-]*PRIVATE KEY-----[\s\S]*?(?:-----END [^-]*PRIVATE KEY-----|$)/gi,
        "[隐藏]",
      )
      .replace(/\b(?:bearer|basic)\s+[\w.~+/=-]+/gi, "[隐藏]")
      .replace(/([a-z]+:\/\/)[^\s/@]+:[^\s/@]+@/gi, "$1[隐藏]@")
      .replace(
        /(?:--)?(?:x-api-key|api[_-]?key|passw(?:or)?d|(?:access[_-]?|refresh[_-]?)?token|secret|authorization|cookie|密码|密钥)(?:"|')?(?:\s*[:=]\s*|\s+)(?:"[^"]*"|'[^']*'|[^\s,;&}]+)/gi,
        "[隐藏]",
      )
      .replace(/\b(?:sk-|ghp_|github_pat_)[\w-]{8,}/g, "[隐藏]")
      .replace(/[\w%+.-]+@[\w.-]+\.[a-z]{2,}|\b1[3-9]\d{9}\b/gi, alias);
  function visit(v: unknown, depth: number): unknown {
    if (depth > 40) return "[层级过深]";
    if (typeof v === "string") return clean(v);
    if (Array.isArray(v))
      return v.map((item, i) =>
        i &&
        typeof v[i - 1] === "string" &&
        /^--(?:token|api-key|secret|password|authorization)$/i.test(v[i - 1])
          ? "[隐藏]"
          : visit(item, depth + 1),
      );
    if (v && typeof v === "object")
      return Object.fromEntries(
        Object.entries(v).map(([k, x]) => [
          clean(k),
          secret.test(k)
            ? "[隐藏]"
            : personal.test(k) && x != null && !String(x).startsWith("〈匿名")
              ? alias(String(x))
              : visit(x, depth + 1),
        ]),
      );
    return v;
  }
  return visit(value, 0) as T;
}
