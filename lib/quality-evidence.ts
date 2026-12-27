import { onlineEvidence } from "./trajectory-evidence";
import { matchTrajectory, explanations } from "./trajectory-match";
import { describeRule } from "./trajectory";
import { createHash } from "node:crypto";
import type { TraceDetail, TraceSpan } from "./traces";
import {
  combineChecks,
  ruleTitle,
  type QualityEvidence,
  type QualityPolicy,
  type QualityResult,
  type QualityRule,
  type Verdict,
} from "./quality";
import { sanitizeText } from "./issue-redaction";

export function hash(value: unknown) {
  return createHash("sha256")
    .update(
      JSON.stringify(value, (_, v) =>
        v && typeof v === "object" && !Array.isArray(v)
          ? Object.fromEntries(
              Object.keys(v)
                .sort()
                .map((k) => [k, v[k]]),
            )
          : v,
      ),
    )
    .digest("hex");
}
export function fingerprint(p: QualityPolicy, model?: unknown) {
  const { name, versions, alerts, ...rest } = p;
  return hash({
    algorithm: 1,
    ...(p.trajectory ? { trajectoryAlgorithm: 1 } : {}),
    ...rest,
    model,
  });
}
export const bucketFor = (space: string, seed: string, traceId: string) =>
  parseInt(hash([space, seed, traceId]).slice(0, 12), 16) % 10000;
export function fieldAt(obj: unknown, path: string): unknown {
  const keys = path.split(".");
  let value = obj;
  for (let i = 0; i < keys.length; i++) {
    if (!value || typeof value !== "object") return;
    const source = value as Record<string, unknown>;
    // OTLP attribute names may contain dots. Reject ambiguous direct and nested mappings.
    const key = keys[i],
      full = keys.slice(i).join(".");
    if (i && key !== full && Object.hasOwn(source, full))
      return Object.hasOwn(source, key) ? undefined : source[full];
    if (!Object.hasOwn(source, key)) return;
    value = source[key];
  }
  return value;
}
export function uniqueRoot(t: TraceDetail) {
  const roots = t.spans.filter((s) => !s.parentSpanId);
  return roots.length === 1 ? roots[0] : undefined;
}
export function scopeReason(t: TraceDetail, p: QualityPolicy) {
  const root = uniqueRoot(t);
  if (!root) return "缺少唯一根";
  if (root.endMs == null) return "等待结束";
  if (t.agent !== p.agent || t.platform !== p.platform) return "来源不符";
  if (p.versions.length && (!t.version || !p.versions.includes(t.version))) return "版本不符";
  if (
    ["test", "offline", "evalkit", "judge", "regression"].includes(
      String(root.attributes?.origin ?? "").toLowerCase(),
    )
  )
    return "测试或自评流量";
  const env = fieldAt(root, p.envPath);
  if (p.unmarked ? env !== undefined : env !== p.env) return "环境不符";
  if (p.scenarioPath && fieldAt(root, p.scenarioPath) !== p.scenario) return "场景不符";
}
function evaluate(t: TraceDetail, rule: QualityRule, p: QualityPolicy): QualityEvidence {
  const root = uniqueRoot(t);
  const tools =
    "tool" in rule && rule.tool
      ? t.spans
          .filter((s) => s.type === "tool" && s.name === rule.tool)
          .sort((a, b) => a.startMs - b.startMs || a.spanId.localeCompare(b.spanId))
      : [];
  function evidence(
    state: Verdict,
    reason: string,
    s?: TraceSpan,
    observed?: string,
  ): QualityEvidence {
    return {
      state,
      reason,
      spanId: s?.spanId,
      observed,
      title: ruleTitle(rule),
      mode: rule.mode,
      critical: rule.critical,
      path: rule.kind === "field" ? rule.path : undefined,
    };
  }
  if (!root) return evidence("unknown", "缺少唯一根");
  if (rule.kind === "status") {
    const known = ["success", "error", "cancelled"].includes(root.status);
    return evidence(
      !known ? "unknown" : root.status === "success" ? "pass" : "fail",
      known ? "根步骤状态" : "未声明结果",
      root,
      root.status,
    );
  }
  const full = p.completeTools && !t.partial;
  if (rule.kind === "forbid") {
    if (tools[0])
      return evidence("fail", "已尝试调用，不能据此认定送达", tools[0], tools[0].status);
    return full ? evidence("pass", "未发现调用") : evidence("unknown", "工具采集不完整");
  }
  if (rule.kind === "require") {
    const ok = tools.find((s) => s.status === "success");
    if (ok) return evidence("pass", "调用成功", ok);
    if (!full || tools.some((s) => !["error", "cancelled"].includes(s.status)))
      return evidence("unknown", "缺少完整的工具结果", tools[0]);
    return evidence("fail", tools.length ? "所有尝试均未成功" : "未调用", tools[0]);
  }
  const source = rule.tool ? (tools.length === 1 ? tools[0] : undefined) : root;
  if (!source) return evidence("unknown", "缺少唯一字段来源");
  const v = fieldAt(source, rule.path);
  if (
    v == null ||
    typeof v !== typeof rule.expected ||
    typeof v === "object" ||
    (typeof v === "string" &&
      (!v.trim() || sanitizeText(v) !== v || /\[(邮箱|手机号|凭据|REDACTED)\]/i.test(v)))
  )
    return evidence("unknown", "字段缺失、已遮蔽或类型不符", source);
  const ok =
    rule.op === "eq"
      ? v === rule.expected
      : rule.op === "lte"
        ? Number(v) <= Number(rule.expected)
        : Number(v) >= Number(rule.expected);
  return evidence(
    ok ? "pass" : "fail",
    ok ? "符合约束" : "不符合约束",
    source,
    typeof v === "string" ? (ok ? "与期望一致" : "与期望不符") : String(v),
  );
}
export function decide(
  t: TraceDetail,
  p: QualityPolicy,
  space: string,
  seed: string,
  feedback = false,
): QualityResult {
  const bucket = bucketFor(space, seed, t.traceId),
    random = bucket < Math.round(p.rate * 100);
  const checks = p.rules.map((r) => evaluate(t, r, p));
  const trajectory = p.trajectory
    ? matchTrajectory(p.trajectory, onlineEvidence(t, p.trajectory, p.completeTools))
    : undefined;
  const originalPass = combineChecks(checks) === "pass";
  if (trajectory && p.trajectory)
    for (const [i, c] of trajectory.checks.entries()) {
      if (c.state === "na") continue;
      const ref = c.evidenceRefs[0];
      checks.push({
        state: c.state,
        mode: c.mode,
        critical: c.critical,
        ruleId: c.ruleId,
        title: "轨迹 · " + c.ruleId + " · " + describeRule(p.trajectory.rules[i]),
        reason: explanations[c.code],
        spanId: ref?.target || undefined,
        path: ref?.right ?? ref?.left,
      });
    }
  const risk =
    t.status === "error" ||
    t.status === "cancelled" ||
    checks.some((c) => c.state === "fail" && c.mode !== "hint");
  const selected = random || risk || feedback;
  return {
    ...(trajectory ? { trajectory, originalPass } : {}),
    bucket,
    random,
    risk,
    feedback,
    selected,
    checks,
    state: selected ? combineChecks(checks) : "skipped",
  };
}
