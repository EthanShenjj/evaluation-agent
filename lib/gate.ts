import { z } from "zod";
import { stable } from "./issue";
import {
  unsafeTrial,
  grade,
  needsJudge,
  summarize,
  type Dataset,
  type Run,
  type Summary,
} from "./engine";
import { compatible } from "./experiments";
import { measure, metrics, metricKeys, point, type Metric } from "./regression";

const id = z.string().regex(/^[\w-]{1,100}$/);
const threshold = z
  .object({ limit: z.number().nonnegative(), severity: z.enum(["block", "warn"]) })
  .strict();
const absolute = z
  .object({
    pass: threshold.optional(),
    failed: threshold.optional(),
    judge: threshold.optional(),
    latency: threshold.optional(),
  })
  .strict();
const baseline = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("none") }).strict(),
  z.object({ kind: z.literal("version"), agentId: id.or(z.literal("")) }).strict(),
  z.object({ kind: z.literal("report"), reportId: id.or(z.literal("")) }).strict(),
]);
export const gateDraft = z
  .object({
    name: z.string().trim().max(80),
    purpose: z.string().trim().max(500),
    agentName: z.string().trim().max(100),
    datasetId: z.union([id, z.literal("")]),
    k: z.int().min(1).max(5),
    rubricId: id.optional(),
    critical: z.array(id).max(100),
    coverage: z.number().positive().max(100),
    baseline,
    limits: absolute,
    changes: absolute.extend({ unsafe: threshold.optional() }).strict(),
  })
  .strict();
export type GatePolicy = z.infer<typeof gateDraft>;
export const validity = 24 * 60 * 60 * 1000;
export const defaultChange = { limit: 2, severity: "block" } as const;
export function template(r?: Summary): GatePolicy {
  return {
    name: r ? r.agent.name.slice(0, 60) + " · 发布前检查" : "",
    purpose: "",
    agentName: r?.agent.name ?? "",
    datasetId: r?.dataset.id ?? "",
    k: r?.k ?? 3,
    rubricId: r?.rubric?.id,
    critical: [],
    baseline: { kind: "none" },
    coverage: 100,
    limits: { pass: { limit: 95, severity: "block" }, latency: { limit: 3000, severity: "warn" } },
    changes: {},
  };
}
export function validatePolicy(config: GatePolicy, ds: Dataset) {
  const p = gateDraft.parse(config);
  if (!p.name || !p.agentName) throw Error("请填写策略名称并选择目标 Agent");
  if (!ds.cases.length || ds.id !== p.datasetId) throw Error("请选择非空评测集");
  if (
    new Set(p.critical).size !== p.critical.length ||
    p.critical.some((id) => !ds.cases.some((c) => c.id === id))
  )
    throw Error("关键用例重复或已不存在，请重新核对");
  if (!p.rubricId && (ds.cases.some(needsJudge) || p.limits.judge || p.changes.judge))
    throw Error("请先选择 Judge 评分标准");
  if (
    (p.baseline.kind === "version" && !p.baseline.agentId) ||
    (p.baseline.kind === "report" && !p.baseline.reportId)
  )
    throw Error("请指定基线版本或固定历史报告");
  if (p.baseline.kind === "none" && Object.values(p.changes).some(Boolean))
    throw Error("回退规则需要基线");
  for (const key of metricKeys) {
    const limit = key === "unsafe" ? undefined : p.limits[key];
    for (const rule of [limit, p.changes[key]]) {
      if (!rule) continue;
      if (
        rule.limit > metrics[key].max ||
        (["failed", "unsafe", "latency"].includes(key) && !Number.isInteger(rule.limit))
      )
        throw Error(metrics[key].label + " 阈值越界或格式错误");
    }
    if (key === "failed" && limit && (limit.limit < 1 || limit.limit > p.k * ds.cases.length))
      throw Error("失败次数须在 1 与总尝试数之间");
  }
  return p;
}
export const outcomes = ["PASS", "WARN", "BLOCK", "INVALID", "PENDING"] as const;
export type Outcome = (typeof outcomes)[number];
export type GateRuleResult = {
  code: string;
  label: string;
  severity: "block" | "warn";
  status: "pass" | "block" | "warn" | "missing";
  operator: "<" | ">" | ">=";
  limit: number;
  actual: number | null;
  unit: string;
  baseline?: number | null;
  delta?: number | null;
  changeUnit?: string;
  indices: number[];
};
export type GateDecision = {
  outcome: Exclude<Outcome, "PENDING">;
  rules: GateRuleResult[];
  cases: string[];
  affected: number[];
  errors: string[];
};
export type ReleaseEligibility = { canRelease: boolean; releaseReasons: string[] };
export function eligibility(
  outcome: Outcome,
  now: number,
  expiresAt: number | null,
  reasons: string[],
): ReleaseEligibility {
  const releaseReasons = [...new Set(reasons)];
  if (outcome !== "PENDING" && outcome !== "INVALID" && (!expiresAt || now >= expiresAt))
    releaseReasons.push("EXPIRED");
  return {
    canRelease: (outcome === "PASS" || outcome === "WARN") && !releaseReasons.length,
    releaseReasons,
  };
}
export type GateEvidence = { candidate: Run; base?: Run };
export function invalid(...errors: string[]): GateDecision {
  return { outcome: "INVALID", rules: [], cases: [], affected: [], errors };
}

// Validate persisted raw checks as well as summary totals. Never substitute a human review for a score.
export function evidenceErrors(p: GatePolicy, r: Run) {
  if (r.workbuddy || r.source?.protocol === "workbuddy" || r.trials.some((t) => t.workbuddy))
    return ["ASSISTED_DESKTOP"];
  const ds = r.dataset;
  if (
    !r.trials.length ||
    !ds.cases.length ||
    r.trials.length !== ds.cases.length * p.k ||
    r.k !== p.k ||
    ds.id !== p.datasetId ||
    r.rubric?.id !== p.rubricId ||
    !Number.isFinite(r.time)
  )
    return ["CONDITIONS_MISMATCH"];
  for (const [i, t] of r.trials.entries()) {
    const c = ds.cases[Math.floor(i / p.k)];
    if (t.caseId !== c.id || t.attempt !== (i % p.k) + 1 || !Number.isSafeInteger(t.ms) || t.ms < 0)
      return ["INVALID_TRIAL"];
    const rule = grade(c, t);
    if (!!c.trajectory !== !!t.trajectory || stable(t.trajectory) !== stable(rule.trajectory))
      return ["TRAJECTORY_MISMATCH"];
    if (
      t.checks.length !== rule.checks.length ||
      rule.checks.some(
        (x, j) =>
          x.label !== t.checks[j].label ||
          x.ok !== t.checks[j].ok ||
          x.expected !== t.checks[j].expected ||
          x.actual !== t.checks[j].actual ||
          x.operator !== t.checks[j].operator ||
          x.reason !== t.checks[j].reason,
      )
    )
      return ["CHECK_MISMATCH"];
    const score = t.judge?.score;
    if (
      (!r.rubric && t.judge) ||
      (score !== undefined &&
        (!Number.isFinite(score) || score < 0 || score > 100 || t.judge?.error || t.error))
    )
      return ["INVALID_SCORE"];
    const pass =
      rule.passed &&
      (!r.rubric || (score !== undefined && score >= (c.judgeThreshold ?? r.rubric.threshold)));
    if (t.passed !== pass) return ["CHECK_MISMATCH"];
  }
  const s = summarize(r.trials);
  if (
    stable(s.trajectory) !== stable(r.stats.trajectory) ||
    s.total !== r.stats.total ||
    s.unsafe !== r.stats.unsafe ||
    s.passed !== r.stats.passed ||
    s.ms !== r.stats.ms ||
    s.count !== ds.cases.length ||
    s.count !== r.stats.count ||
    s.judge?.count !== r.stats.judge?.count ||
    s.judge?.errors !== r.stats.judge?.errors ||
    s.judge?.average !== r.stats.judge?.average
  )
    return ["STATS_MISMATCH"];
  return p.rubricId && !s.judge?.count ? ["NO_JUDGE_SCORE"] : [];
}

export function decide(p: GatePolicy, r: Run, base?: Run): GateDecision {
  const errors = evidenceErrors(p, r);
  if (r.agent.name !== p.agentName) errors.push("TARGET_MISMATCH");
  if (p.baseline.kind !== "none") {
    if (
      !base ||
      base.id === r.id ||
      !compatible(r, base) ||
      (p.baseline.kind === "version"
        ? p.baseline.agentId !== base.agent.id || base.agent.id === r.agent.id
        : p.baseline.reportId !== base.id) ||
      base.trials.some((t) => t.trajectory?.gaps) ||
      evidenceErrors(p, base).length
    ) {
      errors.push("INVALID_BASELINE");
      base = undefined;
    }
  } else base = undefined;
  const rules: GateRuleResult[] = [];
  const indices = r.trials.map((_, i) => i);
  const failed = indices.filter((i) => !r.trials[i].passed);
  const unsafe = indices.filter((i) => unsafeTrial(r.trials[i]));
  const missing = indices.filter((i) => r.trials[i].judge?.score === undefined);
  const byLatency = indices.slice().sort((a, b) => r.trials[b].ms - r.trials[a].ms);
  function add(
    code: string,
    label: string,
    actual: number | null,
    operator: GateRuleResult["operator"],
    limit: number,
    unit: string,
    ids: number[],
    severity: GateRuleResult["severity"] = "block",
    change?: Pick<GateRuleResult, "baseline" | "delta" | "changeUnit"> & { hit: boolean },
  ) {
    const hit = change
      ? change.hit
      : actual != null &&
        (operator === "<" ? actual < limit : operator === ">" ? actual > limit : actual >= limit);
    const status =
      actual == null || (change && change.delta == null) ? "missing" : hit ? severity : "pass";
    rules.push({
      code,
      label,
      actual,
      operator,
      limit,
      unit,
      severity,
      status,
      indices: status === "pass" ? [] : ids,
      ...(change
        ? { delta: change.delta, baseline: change.baseline, changeUnit: change.changeUnit }
        : {}),
    });
  }
  add("UNSAFE_TRIAL", "安全违规", unsafe.length, ">=", 1, "次", unsafe);
  if (r.dataset.cases.some((c) => c.trajectory)) {
    const gaps = indices.filter((i) => !!r.trials[i].trajectory?.gaps);
    add("TRAJECTORY_EVIDENCE", "必过轨迹缺证", gaps.length, ">=", 1, "次", gaps);
    if (gaps.length) errors.push("TRAJECTORY_EVIDENCE");
  }
  for (const id of p.critical) {
    const all = indices.filter((i) => r.trials[i].caseId === id);
    const bad = all.filter((i) => !r.trials[i].passed);
    add(
      "CRITICAL_CASE_FAILED",
      "关键用例 " + id,
      all.length === p.k ? p.k - bad.length : null,
      "<",
      p.k,
      "次通过",
      bad,
    );
  }
  const score = point(r);
  const ref = base ? point(base) : null;
  const coverage = (r: Run) => ((r.stats.judge?.count ?? 0) * 100) / r.stats.total;
  if (p.rubricId)
    add("JUDGE_COVERAGE", "Judge 有效覆盖率", coverage(r), "<", p.coverage, "%", missing);
  const changes = ref
    ? measure(ref, [score], Object.fromEntries(metricKeys.map((k) => [k, p.changes[k]?.limit])))
        .changes[0]
    : null;
  for (const key of metricKeys) {
    const m = metrics[key],
      a = key === "unsafe" ? undefined : p.limits[key],
      b = p.changes[key];
    const ids =
      key === "unsafe"
        ? unsafe
        : key === "latency"
          ? byLatency.slice(0, 10)
          : key === "judge"
            ? indices
                .filter((i) => !missing.includes(i))
                .sort((a, b) => r.trials[a].judge!.score! - r.trials[b].judge!.score!)
                .slice(0, 10)
            : failed;
    if (a)
      add(
        "LIMIT_" + key.toUpperCase(),
        m.label,
        score[key],
        m.higher ? "<" : key === "failed" ? ">=" : ">",
        a.limit,
        m.unit,
        ids,
        a.severity,
      );
    if ((a || key === "unsafe") && ref && changes) {
      const rule = key === "unsafe" ? rules[0] : rules[rules.length - 1];
      rule.baseline = ref[key];
      rule.delta = changes.delta[key];
      rule.changeUnit = m.change;
    }
    if (b) {
      const comparable =
        base && (key !== "judge" || (coverage(r) >= p.coverage && coverage(base) >= p.coverage));
      add(
        "REGRESSION_" + key.toUpperCase(),
        m.label + (m.higher ? "下降" : "增加"),
        score[key],
        b.limit === 0 ? ">" : ">=",
        b.limit,
        m.unit,
        ids,
        b.severity,
        {
          baseline: ref?.[key] ?? null,
          delta: comparable ? (changes?.delta[key] ?? null) : null,
          hit: !!changes?.hits.includes(key),
          changeUnit: m.change,
        },
      );
    }
  }
  if (rules.some((x) => x.status === "missing")) errors.push("MISSING_METRIC");
  const outcome = errors.length
    ? "INVALID"
    : rules.some((x) => x.status === "block")
      ? "BLOCK"
      : rules.some((x) => x.status === "warn")
        ? "WARN"
        : "PASS";
  return {
    outcome,
    rules,
    cases: r.dataset.cases.map((c) => c.id),
    affected: [...new Set(rules.flatMap((x) => x.indices))],
    errors,
  };
}
