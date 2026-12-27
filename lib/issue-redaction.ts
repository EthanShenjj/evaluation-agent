// Allow only reviewed text to cross the boundary between monitoring and evaluation assets.
const credential =
  /(?:^|[._-])(?:authorization|cookie|set.cookie|passw(?:or)?d|api.?key|secret|(?:access|refresh|auth|id|bearer)[._-]?token|token|private.?key)$/i;
export function sanitizeText(value: string) {
  return value
    .replace(/ekx_[a-f0-9]{48}/gi, "[凭据]")
    .replace(/(?:[a-z0-9._%+-]{1,128})@(?:[a-z0-9-]{1,63}\.)+[a-z]{2,}/gi, "[邮箱]")
    .replace(
      /(?:\bBearer\s+[\w.+\/=~-]+|ekf?_[a-f0-9]{64}|\bsk-[\w-]{8,}|(?:password|api[_-]?key|token|secret|cookie|authorization)["']?\s*[:=]\s*["']?[^\s"'，,;]+)/gi,
      "[凭据]",
    )
    .replace(
      /(?<!\d)(?:\+?86[ -]?)?1[3-9]\d[ -]?\d{4}[ -]?\d{4}(?!\d)|\+\d[\d ().-]{7,17}\d/g,
      "[手机号]",
    );
}
export function secretField(key: string) {
  // Keep word boundaries in sync with the Python SDK. Do not hide usage counts.
  const normalized = key
    .trim()
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .replace(/([A-Z])([A-Z][a-z])/g, "$1_$2");
  return credential.test(normalized) || credential.test(key.trim());
}
export function assertClean(x: unknown, path = "内容"): void {
  const fail = () => {
    throw Error(path + " 含联系方式或疑似凭据，请替换为测试数据");
  };
  if (typeof x === "string" && (sanitizeText(x) !== x || x.includes("\0"))) fail();
  if (x && typeof x === "object") {
    if ("key" in x && typeof x.key === "string" && secretField(x.key)) fail();
    for (const [key, value] of Object.entries(x)) {
      if (secretField(key) || sanitizeText(key) !== key) fail();
      assertClean(value, path + "." + (/^[a-zA-Z_0-9]{1,30}$/.test(key) ? key : "字段"));
    }
  }
}
