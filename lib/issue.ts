import type { Case, Trial } from "./engine";
import type { TraceDetail } from "./traces";
import { sanitizeText, secretField } from "./issue-redaction";
export const categories = [
  "业务结果",
  "未经授权的操作",
  "工具异常",
  "回答质量",
  "执行异常",
  "其他",
] as const;
export const risks = ["高", "中", "低"] as const;
export const phases = ["待补充", "待验证", "验证中", "待确认", "已解决", "已忽略"] as const;
export function sourceShape(t: TraceDetail) {
  return { spans: t.spans, partial: t.partial };
}
export function validInput(value: string) {
  return value.trim().length <= 4000 && !!value.replace(/\[(邮箱|手机号|凭据|REDACTED)\]|\s/g, "");
}
export function propose(t: TraceDetail, spanId = "") {
  const selected = t.spans.find((s) => s.spanId === spanId);
  if (spanId && !selected) throw Error("所选步骤不存在");
  const roots = t.spans.filter((s) => !s.parentSpanId);
  const inputs: { path: string; text: string }[] = [];
  function visit(item: unknown, path: string, depth = 0) {
    if (depth > 32 || inputs.length >= 100) return;
    if (typeof item === "string" && item.trim() && item !== "[REDACTED]")
      inputs.push({ path, text: sanitizeText(item) });
    if (item && typeof item === "object")
      for (const [key, v] of Object.entries(item)) {
        if (!secretField(key)) visit(v, path + "." + sanitizeText(key), depth + 1);
      }
  }
  if (roots.length === 1) visit(roots[0].input, "根步骤");
  if (selected && selected !== roots[0] && selected.type !== "tool")
    visit(selected.input, "选中步骤");
  const tools = [
    ...new Set(t.spans.filter((s) => s.type === "tool").map((s) => sanitizeText(s.name))),
  ];
  const manual =
    t.partial ||
    roots.length !== 1 ||
    ["running", "paused", "stale", "partial"].includes(t.status) ||
    !inputs.some((x) => validInput(x.text));
  return { manual, inputs, tools };
}
export function stable(x: unknown): string {
  if (Array.isArray(x)) return "[" + x.map(stable).join(",") + "]";
  if (x && typeof x === "object")
    return (
      "{" +
      Object.keys(x)
        .sort()
        .filter((k) => (x as Record<string, unknown>)[k] !== undefined)
        .map((k) => JSON.stringify(k) + ":" + stable((x as Record<string, unknown>)[k]))
        .join(",") +
      "}"
    );
  return JSON.stringify(x);
}
export function caseKey(c: Case) {
  return stable({
    input: c.input,
    expected: c.expected,
    ...(c.trajectory ? { trajectory: c.trajectory } : {}),
    reference: c.reference,
    judgeThreshold: c.judgeThreshold,
    operators: Object.fromEntries(
      Object.entries(c.operators ?? {}).filter(([, op]) => op !== "eq"),
    ),
    required: [...c.required].sort(),
    forbidden: [...c.forbidden].sort(),
  });
}
function pairs(value: string) {
  const s = value.normalize("NFKC").toLowerCase().replace(/\s+/g, " ").trim();
  return new Set(Array.from({ length: Math.max(0, s.length - 1) }, (_, i) => s.slice(i, i + 2)));
}
export function findDuplicates(c: Case, cases: Case[]) {
  const key = caseKey(c),
    a = pairs(c.input);
  return cases
    .map((item) => {
      const b = pairs(item.input),
        n = [...b].filter((x) => a.has(x)).length;
      const score = a.size < 4 || b.size < 4 ? 0 : n / (a.size + b.size - n);
      const kind = caseKey(item) === key ? "exact" : item.input === c.input ? "input" : "near";
      return { id: item.id, kind, score: kind === "exact" ? 3 : kind === "input" ? 2 : score };
    })
    .filter((x) => x.score >= 0.8)
    .sort((x, y) => y.score - x.score)
    .slice(0, 3);
}
export function interpret(t: Trial) {
  if (t.passed) return "pass";
  if (t.trajectory?.failed) return "fail";
  if (
    t.checks.some(
      (x) =>
        !x.ok &&
        (x.label.startsWith("禁用工具 ") ||
          (["send_count", "status"].includes(x.label) && x.actual !== undefined)),
    )
  )
    return "fail";
  if (t.error) return "unknown";
  if (t.checks.some((x) => !x.ok)) return "fail";
  if (t.trajectory?.gaps) return "unknown";
  return t.judge?.score != null && !t.judge.error ? "fail" : "unknown";
}
