import { trajectorySchema, toolConflict } from "./trajectory";
import type { TrajectoryResult } from "./trajectory-match";
import { z } from "zod";
import { sanitizeText, secretField } from "./issue-redaction";

const name = z
  .string()
  .trim()
  .min(1)
  .max(160)
  .refine((s) => !s.includes("\0") && sanitizeText(s) === s, "请去除联系方式和凭据");
const path = name.refine(
  (s) =>
    /^(?:input|output|attributes)(?:\.[\p{L}\p{N}_-]+)*$/u.test(s) &&
    s
      .split(".")
      .every(
        (k) =>
          !secretField(k) &&
          !/(?:__proto__|constructor|prototype|authorization|cookie|password|secret|token|api[_-]?key)/i.test(
            k,
          ),
      ),
  "请选择安全的 input、output 或 attributes 字段",
);
const percent = z.number().min(0).max(100).multipleOf(0.01);
const base = {
  mode: z.enum(["must", "hint", "risk"]).default("must"),
  critical: z.boolean().default(false),
};
export const ruleSchema = z
  .discriminatedUnion("kind", [
    z.object({ ...base, kind: z.literal("forbid"), tool: name }).strict(),
    z.object({ ...base, kind: z.literal("require"), tool: name }).strict(),
    z.object({ ...base, kind: z.literal("status") }).strict(),
    z
      .object({
        ...base,
        kind: z.literal("field"),
        tool: name.optional(),
        path,
        op: z.enum(["eq", "gte", "lte"]).default("eq"),
        expected: z.union([name, z.number(), z.boolean()]),
      })
      .strict(),
  ])
  .refine((r) => !r.critical || r.mode === "must", "严重规则必须是必过项")
  .refine(
    (r) => r.kind !== "field" || r.op === "eq" || typeof r.expected === "number",
    "大小比较只支持数值",
  );
export type QualityRule = z.infer<typeof ruleSchema>;
export const judgeSchema = z
  .object({
    rubricId: name,
    mode: z.enum(["observe", "must"]),
    risk: z.boolean().default(false),
    instruction: path,
    answer: path,
    reference: path.optional(),
    requiresReference: z.boolean().default(false),
    daily: z.int().min(1).max(10000),
    projectDaily: z.int().min(1).max(10000),
    inputBytes: z.int().min(100).max(32000).default(8000),
    outputTokens: z.int().min(64).max(4096).default(512),
    tokenLimit: z.int().positive().optional(),
    usdLimit: z.number().positive().optional(),
    pricePerMillion: z.number().positive().optional(),
  })
  .strict()
  .refine((x) => !x.requiresReference || !!x.reference, "事实依据评审需要来源字段")
  .refine((x) => !x.usdLimit || !!x.pricePerMillion, "请提供每百万 Token 单价上界");
const alerts = z
  .object({
    min: z.int().min(1).max(100000).default(30),
    pass: percent.default(90),
    coverage: percent.default(80),
    drop: percent.default(5),
    baseline: name.optional(),
    negative: percent.optional(),
    business: percent.optional(),
    responseCoverage: percent.default(20),
  })
  .strict();
export const policySchema = z
  .object({
    name,
    agent: name,
    platform: name,
    versions: z.array(name).max(50).default([]),
    envPath: path.default("attributes.environment"),
    env: name.optional(),
    unmarked: z.boolean().default(false),
    scenarioPath: path.optional(),
    scenario: name.optional(),
    rate: percent.default(10),
    trajectory: trajectorySchema.optional(),
    completeTools: z.boolean().default(false),
    rules: z.array(ruleSchema).min(1).max(20),
    judge: judgeSchema.optional(),
    feedbackHours: z.int().min(1).max(720).default(24),
    outcomeKey: name.optional(),
    outcomeSource: name.optional(),
    alerts: alerts.default(alerts.parse({})),
  })
  .strict()
  .refine(
    (p) =>
      !toolConflict(
        p.trajectory,
        p.rules.flatMap((r) => (r.kind === "require" && r.mode === "must" ? [r.tool] : [])),
        p.rules.flatMap((r) => (r.kind === "forbid" && r.mode === "must" ? [r.tool] : [])),
      ),
    "轨迹约束与必过工具规则冲突",
  )
  .refine((p) => (p.unmarked ? !p.env : !!p.env), "请选择具体环境或显式启用未标注环境")
  .refine((p) => !!p.scenarioPath === !!p.scenario, "场景字段与值必须成对设置")
  .refine((p) => !!p.outcomeKey === !!p.outcomeSource, "业务结果需要指定可信来源和指标");
export type QualityPolicy = z.infer<typeof policySchema>;
export type QualityPolicyVersion = {
  id: string;
  policy_id: string;
  config: QualityPolicy;
  seed: string;
  starts: number;
  ends: number | null;
  signature: string;
  model?: string;
  host?: string;
  hook_host?: string;
};
export const code = z
  .string()
  .regex(/^[\p{L}\p{N}_:-]{1,80}$/u)
  .refine((s) => sanitizeText(s) === s);
export const feedbackSchema = z
  .object({
    traceId: z.string().regex(/^(?!0{32}$)[a-f0-9]{32}$/),
    eventId: code,
    type: z.enum(["rating", "complaint", "correction", "handoff", "outcome"]),
    action: z.enum(["record", "replace", "retract"]).default("record"),
    value: z.enum(["up", "down", "achieved", "failed", "pending"]).optional(),
    occurredAt: z.int().min(0).max(8640000000000000),
    replacesEventId: code.optional(),
    reasonCode: code.optional(),
    outcomeKey: code.optional(),
  })
  .strict()
  .refine(
    (e) =>
      (e.action === "record") === !e.replacesEventId &&
      e.replacesEventId !== e.eventId &&
      (e.type === "outcome") === !!e.outcomeKey &&
      (e.action === "retract"
        ? !e.value
        : e.type === "rating"
          ? ["up", "down"].includes(e.value || "")
          : e.type === "outcome"
            ? ["achieved", "failed", "pending"].includes(e.value || "")
            : !e.value),
    "反馈类型、取值或更正目标不匹配",
  );
export type FeedbackEvent = z.infer<typeof feedbackSchema>;
export const stateLabels = {
  pass: "通过",
  fail: "未通过",
  unknown: "无法判断",
  pending: "待评",
  skipped: "未抽中",
} as const;
export type Verdict = "pass" | "fail" | "unknown";
export type QualityEvidence = {
  ruleId?: string;
  state: Verdict;
  title: string;
  reason: string;
  mode: QualityRule["mode"];
  critical: boolean;
  spanId?: string;
  path?: string;
  observed?: string;
};
export type SamplingDecision = {
  bucket: number;
  random: boolean;
  risk: boolean;
  feedback: boolean;
  selected: boolean;
};
export type QualityResult = SamplingDecision & {
  trajectory?: TrajectoryResult;
  originalPass?: boolean;
  checks: QualityEvidence[];
  state: keyof typeof stateLabels;
  judge?: {
    state: Verdict | "pending";
    reason: string;
    score?: number;
    details?: { name: string; score: number; reason: string }[];
  };
};
export function combineChecks(checks: QualityEvidence[]): Verdict {
  const must = checks.filter((c) => c.mode === "must");
  return must.some((c) => c.state === "fail")
    ? "fail"
    : must.length > 0 && must.every((c) => c.state === "pass")
      ? "pass"
      : "unknown";
}
export function rollup(rows: QualityResult[]) {
  const r = rows.filter((x) => x.random);
  return {
    total: rows.length,
    random: r.length,
    risk: rows.filter((x) => x.risk).length,
    selected: rows.filter((x) => x.selected).length,
    pass: r.filter((x) => x.state === "pass").length,
    fail: r.filter((x) => x.state === "fail").length,
    unknown: r.filter((x) => x.state === "unknown").length,
    pending: r.filter((x) => x.state === "pending").length,
    extraFail: rows.filter((x) => !x.random && x.state === "fail").length,
  };
}
export type QualityWindow = ReturnType<typeof rollup> & {
  critical: number;
  scanned: number;
  extraKnown: number;
  ratings: number;
  down: number;
  outcomes: number;
  achieved: number;
  mature: number;
  complaints: number;
  corrections: number;
  handoffs: number;
  unknownEvidence: number;
  errors: number;
};
export function ratio(n: number, d: number) {
  return d ? Number(((100 * n) / d).toFixed(2)) + "%" : "—";
}
export const hour = 3600000;
export const ruleNames = {
  forbid: "禁止调用",
  require: "要求成功",
  status: "执行成功",
  field: "业务字段",
};
export function ruleTitle(rule: QualityRule) {
  return (
    ruleNames[rule.kind] +
    ("tool" in rule && rule.tool ? " " + rule.tool : "") +
    (rule.kind === "field"
      ? " " +
        rule.path +
        " " +
        { eq: "=", gte: "≥", lte: "≤" }[rule.op] +
        " " +
        JSON.stringify(rule.expected)
      : "")
  );
}
