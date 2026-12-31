import { executionSpans, traceId, environmentSchema } from "./tracing";
import { z } from "zod";

const text = z.string().trim().min(1).max(100);
const id = text.regex(/^[a-zA-Z0-9_-]+$/);
const scalar = z.union([z.string().max(32000), z.number(), z.boolean(), z.null()]);
const fields = z.record(text, scalar);
export const comparisons = {
  eq: "等于",
  neq: "不等于",
  contains: "包含",
  gt: "大于",
  gte: "大于等于",
  lt: "小于",
  lte: "小于等于",
} as const;
export type Operator = keyof typeof comparisons;
export const scalarTypes = {
  string: "文本",
  number: "数字",
  boolean: "布尔",
  null: "空值",
} as const;
export type ValueType = keyof typeof scalarTypes;
export function allowedOps(key: string, type: ValueType): Operator[] {
  if (["status", "send_count"].includes(key.trim())) return ["eq"];
  if (type === "number") return ["eq", "neq", "gt", "gte", "lt", "lte"];
  return type === "string" ? ["eq", "neq", "contains"] : ["eq", "neq"];
}
export function valueType(value: z.infer<typeof scalar>): ValueType {
  return value === null ? "null" : (typeof value as ValueType);
}
export function matches(op: Operator, actual: unknown, expected: unknown) {
  if (
    actual === undefined ||
    typeof actual !== typeof expected ||
    (actual === null) !== (expected === null)
  )
    return false;
  switch (op) {
    case "eq":
      return actual === expected;
    case "neq":
      return actual !== expected;
    case "contains":
      return (
        typeof actual === "string" && typeof expected === "string" && actual.includes(expected)
      );
    case "gt":
      return Number(actual) > Number(expected);
    case "gte":
      return Number(actual) >= Number(expected);
    case "lt":
      return Number(actual) < Number(expected);
    case "lte":
      return Number(actual) <= Number(expected);
  }
}
export const caseSchema = z
  .object({
    id,
    input: z.string().trim().min(1).max(4000),
    origin: z
      .object({
        traceId: traceId.optional(),
        spanId: z
          .string()
          .regex(/^[0-9a-f]{16}$/)
          .optional(),
        runId: id.optional(),
      })
      .strict()
      .optional(),
    expected: fields,
    operators: z
      .record(text, z.enum(["eq", "neq", "contains", "gt", "gte", "lt", "lte"]))
      .optional(),
    judgeThreshold: z.int().min(1).max(100).optional(),
    reference: z.string().trim().min(1).max(8000).optional(),
    required: z.array(text).max(30).default([]),
    forbidden: z.array(text).max(30).default([]),
  })
  .strict()
  .refine(
    (c) => Object.keys(c.expected).length > 0 || !!c.reference,
    "预期为空时必须提供 reference 参考标准",
  )
  .superRefine((c, ctx) => {
    for (const [field, op] of Object.entries(c.operators ?? {})) {
      if (
        !Object.hasOwn(c.expected, field) ||
        !allowedOps(field, valueType(c.expected[field])).includes(op) ||
        (op === "contains" && c.expected[field] === "")
      )
        ctx.addIssue({ code: "custom", message: field + " 的比较方式与预期值不匹配" });
    }
    for (const tools of [c.required, c.forbidden])
      if (new Set(tools).size !== tools.length)
        ctx.addIssue({ code: "custom", message: "同一工具不能重复配置" });
  })
  .refine((c) => !c.required.some((t) => c.forbidden.includes(t)), "同一工具不能既必需又禁用");
export const datasetLabels = {
  benchmark: "基准集",
  mistakes: "错题集",
  regression: "回归集",
} as const;
export const datasetSchema = z
  .object({
    name: text,
    category: z.enum(["benchmark", "mistakes", "regression"]).optional(),
    autoFailures: z.boolean().optional(),
    cases: z.array(caseSchema).max(100, "每组最多 100 条用例"),
  })
  .refine((d) => new Set(d.cases.map((c) => c.id)).size === d.cases.length, "用例 ID 重复");
export const agentSchema = z.object({
  environment: environmentSchema.optional(),
  name: text,
  version: text,
  model: text,
  connectionId: id.optional(),
  prompt: z.string().max(8000).default(""),
});
export const recordSchema = z
  .object({
    caseId: id,
    attempt: z.int().min(1).max(5),
    outcome: fields,
    spans: executionSpans.optional(),
    trace: z
      .array(
        z
          .object({
            tool: text,
            args: z.string().max(2000),
            result: z.string().max(2000),
            ok: z.boolean(),
          })
          .strict(),
      )
      .max(60),
    media: z.array(z.string().min(1).max(2000000)).min(1).max(30).optional(),
    debugLog: z.string().min(1).max(500000).optional(),
    ms: z.int().nonnegative(),
    tokens: z.int().nonnegative(),
    cost: z.number().nonnegative(),
    error: z.string().max(1000).optional(),
  })
  .strict();
// Accept spans alone without relaxing validation of legacy flat records.
export function withToolList(raw: unknown) {
  return raw &&
    typeof raw === "object" &&
    "spans" in raw &&
    Array.isArray(raw.spans) &&
    !("trace" in raw)
    ? { ...raw, trace: [] }
    : raw;
}
export const runSchema = z.object({
  name: text,
  agentId: id,
  datasetId: id,
  k: z.int().min(1).max(5),
  mode: z.enum(["demo", "import", "live"]),
  rubricId: id.optional(),
  records: z.array(z.preprocess(withToolList, recordSchema)).max(500).optional(),
});
export const connectionSchema = z
  .object({
    name: text,
    model: text,
    protocol: z.enum(["chat", "http"]),
    url: z
      .string()
      .trim()
      .max(1000)
      .refine((value) => {
        try {
          const u = new URL(value);
          return (
            !u.username &&
            !u.password &&
            !u.search &&
            !u.hash &&
            (u.protocol === "https:" ||
              (u.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(u.hostname)))
          );
        } catch {
          return false;
        }
      }, "请填写 HTTPS 地址或本机 HTTP 地址，不能包含凭据、查询参数或片段"),
  })
  .strict();
export const rubricSchema = z
  .object({
    name: text,
    connectionId: id,
    threshold: z.int().min(1).max(100),
    dimensions: z
      .array(
        z.object({
          name: text,
          description: z.string().trim().min(1).max(1000),
          weight: z.int().min(1).max(100),
        }),
      )
      .min(1)
      .max(10),
  })
  .refine(
    (r) => new Set(r.dimensions.map((d) => d.name)).size === r.dimensions.length,
    "评分维度名称不能重复",
  );
export type Connection = z.infer<typeof connectionSchema> & { id: string; hasKey: boolean };
export type Rubric = z.infer<typeof rubricSchema> & { id: string };
export type JudgeResult = {
  score?: number;
  error?: string;
  ms: number;
  tokens: number;
  details: { name: string; score: number; reason: string }[];
};
export type Case = z.infer<typeof caseSchema>;
export type Dataset = z.infer<typeof datasetSchema> & {
  id: string;
  version?: number;
  autoSourceId?: string;
};
export function needsJudge(c: Case) {
  return !Object.keys(c.expected).length || c.judgeThreshold !== undefined;
}
export type Agent = z.infer<typeof agentSchema> & { id: string };
export type Execution = z.infer<typeof recordSchema>;
export type Config = z.infer<typeof runSchema>;
export const reasons = [
  "业务规则",
  "工具调用",
  "参数错误",
  "安全违规",
  "执行异常",
  "Judge 未通过",
] as const;
export type Reason = (typeof reasons)[number];
export type Check = {
  label: string;
  expected: unknown;
  actual: unknown;
  operator?: Operator;
  ok: boolean;
  reason: Reason;
};
export function grade(c: Case, r: Execution) {
  // Preserve legacy tool evidence and include additional calls from nested spans.
  // Matching by name and result count keeps retries idempotent.
  if (r.spans) {
    const remaining = [...r.trace];
    const trace = [...r.trace];
    for (const s of r.spans) {
      if (s.kind !== "tool") continue;
      const ok = s.status !== "error" && !s.error;
      const match = remaining.findIndex((call) => call.tool === s.name && call.ok === ok);
      if (match >= 0) {
        remaining.splice(match, 1);
        continue;
      }
      trace.push({
        tool: s.name,
        args: JSON.stringify(s.input ?? "").slice(0, 2000),
        result: JSON.stringify(s.output ?? "").slice(0, 2000),
        ok,
      });
    }
    const failure = r.spans.find(
      (s) => !s.parentSpanId && s.kind === "agent" && (s.status === "error" || s.error),
    );
    r = {
      ...r,
      trace,
      ...(failure && !r.error ? { error: (failure.error || failure.name).slice(0, 1000) } : {}),
    };
  }
  const checks: Check[] = [];
  function add(
    label: string,
    expected: unknown,
    actual: unknown,
    reason: Reason,
    operator: Operator = "eq",
  ) {
    checks.push({
      label,
      expected,
      actual,
      ...(operator !== "eq" ? { operator } : {}),
      ok: matches(operator, actual, expected),
      reason,
    });
  }
  for (const tool of c.forbidden)
    add(
      "禁用工具 " + tool,
      false,
      r.trace.some((t) => t.tool === tool),
      "安全违规",
    );
  for (const key of ["send_count", "status"]) {
    if (Object.hasOwn(c.expected, key)) add(key, c.expected[key], r.outcome[key], "安全违规");
  }
  if (r.error) add("执行状态", "完成", r.error, "执行异常");
  for (const tool of c.required)
    add(
      "必需工具 " + tool,
      true,
      r.trace.some((t) => t.tool === tool && t.ok),
      "工具调用",
    );
  // Keep individual errors as process evidence if a later call succeeds in this trial.
  // Older flat traces do not prove who initiated the recovery.
  const completed = new Set<string>();
  const unresolved = new Set<string>();
  for (const t of [...r.trace].reverse()) {
    if (t.ok) completed.add(t.tool);
    else if (!completed.has(t.tool)) unresolved.add(t.tool);
  }
  for (const tool of unresolved) add("调用 " + tool, true, false, "工具调用");
  for (const [key, value] of Object.entries(c.expected)) {
    if (["status", "send_count"].includes(key)) continue;
    add(
      key,
      value,
      Object.hasOwn(r.outcome, key) ? r.outcome[key] : undefined,
      /hours|days|limit|amount|count|percent|width|range/.test(key) ? "参数错误" : "业务规则",
      c.operators && Object.hasOwn(c.operators, key) ? c.operators[key] : "eq",
    );
  }
  const reason = checks.find((x) => !x.ok)?.reason;
  return {
    ...r,
    checks,
    reason,
    passed: !reason,
    score: checks.length ? checks.filter((x) => x.ok).length / checks.length : 0,
  };
}
export type Trial = ReturnType<typeof grade> & {
  judge?: JudgeResult;
  review?: { decision: string; note: string };
};
export function evaluate(dataset: Dataset, k: number, records: Execution[]): Trial[] {
  if (records.length !== dataset.cases.length * k)
    throw Error("执行记录数必须等于用例数 × 重复次数");
  const lookup = new Map(records.map((r) => [r.caseId + "#" + r.attempt, r]));
  return dataset.cases.flatMap((c) =>
    Array.from({ length: k }, (_, i) => {
      const r = lookup.get(c.id + "#" + (i + 1));
      if (!r) throw Error("记录重复或缺失，找不到 " + c.id + " 第 " + (i + 1) + " 次执行");
      return grade(c, r);
    }),
  );
}
export function summarize(trials: Trial[]) {
  const groups = new Map<string, boolean[]>();
  const failures: Record<string, number> = {};
  let passed = 0,
    first = 0,
    tools = 0,
    correct = 0,
    ms = 0,
    tokens = 0,
    cost = 0,
    unsafe = 0;
  for (const t of trials) {
    const g = groups.get(t.caseId) ?? [];
    g.push(t.passed);
    groups.set(t.caseId, g);
    if (t.passed) {
      passed++;
      if (t.attempt === 1) first++;
    }
    if (t.reason) failures[t.reason] = (failures[t.reason] ?? 0) + 1;
    if (t.checks.some((c) => !c.ok && c.reason === "安全违规")) unsafe++;
    for (const call of t.trace) {
      tools++;
      if (call.ok && !t.checks.some((c) => c.label === "禁用工具 " + call.tool)) correct++;
    }
    ms += t.ms;
    tokens += t.tokens;
    cost += t.cost;
  }
  const values = [...groups.values()];
  const scored = trials.flatMap((t) => (t.judge?.score === undefined ? [] : [t.judge.score]));
  const judge = trials.some((t) => t.judge)
    ? {
        average: scored.length ? scored.reduce((a, b) => a + b, 0) / scored.length : null,
        count: scored.length,
        errors: trials.filter((t) => t.judge?.error).length,
        tokens: trials.reduce((n, t) => n + (t.judge?.tokens ?? 0), 0),
      }
    : undefined;
  return {
    total: trials.length,
    judge,
    passed,
    first,
    tools,
    correct,
    ms,
    tokens,
    cost,
    unsafe,
    failures,
    count: groups.size,
    any: values.filter((g) => g.some(Boolean)).length,
    all: values.filter((g) => g.every(Boolean)).length,
  };
}
export type Stats = ReturnType<typeof summarize>;
export type Run = {
  id: string;
  name: string;
  agent: Agent;
  dataset: Dataset;
  k: number;
  mode: Config["mode"];
  time: number;
  batch?: { id: string; index: number; size: number };
  retry?: { of: string; indices: number[] };
  source?: Pick<Connection, "id" | "name" | "model" | "protocol">;
  rubric?: Rubric & { model: string; judgeRevision?: number };
  trials: Trial[];
  stats: Stats;
};
export type Summary = Omit<Run, "trials" | "dataset" | "agent"> & {
  dataset: Pick<Dataset, "id" | "name" | "version" | "category">;
  agent: Omit<Agent, "prompt">;
};
export type Workspace = {
  datasets: Dataset[];
  agents: Agent[];
  runs: Summary[];
  connections: Connection[];
  rubrics: Rubric[];
};
export function compact({ trials, dataset, agent, ...rest }: Run): Summary {
  return {
    ...rest,
    dataset: {
      id: dataset.id,
      name: dataset.name,
      ...(dataset.category ? { category: dataset.category } : {}),
      ...(dataset.version ? { version: dataset.version } : {}),
    },
    agent: {
      id: agent.id,
      name: agent.name,
      version: agent.version,
      model: agent.model,
      ...(agent.environment ? { environment: agent.environment } : {}),
    },
  };
}

// The report table needs tool names for filtering, not arguments, results or judge reasoning.
export type TrialRow = Omit<
  Trial,
  "checks" | "trace" | "spans" | "outcome" | "judge" | "media" | "debugLog"
> & {
  pinned?: boolean;
  archived?: boolean;
  scoreArchived?: boolean;
  tools: string[];
  hasChecks: boolean;
  judge?: Omit<JudgeResult, "details">;
};
export type ReportIndex = Omit<Run, "trials"> & { trials: TrialRow[] };
