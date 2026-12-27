import { z } from "zod";
import { sanitizeText, secretField } from "./issue-redaction";

const reserved = /^(?:__proto__|constructor|prototype)$/i;
const identifier = z
  .string()
  .trim()
  .min(1)
  .max(100)
  .refine(
    (v) => !reserved.test(v) && !v.includes("\0") && sanitizeText(v) === v,
    "名称不允许敏感信息或保留字",
  );
const path = z
  .string()
  .trim()
  .max(160)
  .refine(
    (p) =>
      /^(input|output|attributes)(\.[\p{L}\p{N}_-]+){1,6}$/u.test(p) &&
      p
        .split(".")
        .every(
          (k) =>
            !reserved.test(k) &&
            !secretField(k) &&
            !/(?:authorization|cookie|password|secret|token|api[_-]?key)/i.test(k),
        ),
    "请选择安全的 input、output 或 attributes 点路径",
  );
export const masked = (v: string) =>
  sanitizeText(v) !== v || /\[(邮箱|手机号|凭据|REDACTED)\]|\*{3,}/i.test(v);
const condition = z
  .object({
    path,
    op: z.enum(["eq", "neq", "gte", "lte"]),
    value: z.union([
      z.boolean(),
      z.number(),
      z
        .string()
        .max(500)
        .refine((s) => !!s.trim() && !s.includes("\0") && !masked(s), "请填写脱敏的非空值"),
    ]),
  })
  .strict()
  .refine(
    (c) => c.op === "eq" || c.op === "neq" || typeof c.value === "number",
    "大小比较需要数字",
  );
const target = z
  .object({ tool: identifier, on: z.enum(["success", "attempt"]).default("attempt") })
  .strict();
const step = target.extend({
  on: z.enum(["success", "attempt"]).default("success"),
  conditions: z.array(condition).max(3).default([]),
});
const edge = z
  .object({
    equal: z
      .array(z.tuple([path, path]))
      .max(3)
      .default([]),
  })
  .strict();
const alternative = z
  .object({ steps: z.array(step).min(1).max(4), edges: z.array(edge).max(4) })
  .strict()
  .refine((a) => a.steps.length === a.edges.length, "每个前置步骤需要一条通往下一步的边");
const base = {
  id: identifier.refine((x) => /^[\w-]{1,60}$/.test(x), "规则 ID 仅限字母、数字、短横线与下划线"),
  mode: z.enum(["must", "hint", "risk"]).default("must"),
  critical: z.boolean().default(false),
  target,
};
const conditional = { ...base, when: condition.optional() };
export const trajectoryRuleSchema = z.discriminatedUnion("kind", [
  z
    .object({
      ...conditional,
      kind: z.literal("path"),
      alternatives: z.array(alternative).min(1).max(3),
    })
    .strict(),
  z.object({ ...conditional, kind: z.literal("field"), condition }).strict(),
  z
    .object({
      ...base,
      kind: z.literal("count"),
      min: z.int().min(0).max(1024).optional(),
      max: z.int().min(0).max(1024).optional(),
      groupBy: path.optional(),
    })
    .strict(),
  z.object({ ...conditional, kind: z.literal("forbidPair"), before: step, edge }).strict(),
]);
export type TrajectoryRule = z.infer<typeof trajectoryRuleSchema>;
export type Target = z.infer<typeof target>;
export type Prerequisite = z.infer<typeof step>;
export type Condition = z.infer<typeof condition>;
export type Edge = z.infer<typeof edge>;
const bindings = z.record(
  identifier,
  z.object({ tool: identifier, fields: z.record(path, path).optional() }).strict(),
);
function conflicts(cs: Condition[]) {
  return cs.some((a) =>
    cs.some(
      (b) =>
        a.path === b.path &&
        (typeof a.value !== typeof b.value ||
          (a.op === "eq" &&
            (b.op === "eq"
              ? a.value !== b.value
              : b.op === "neq"
                ? a.value === b.value
                : b.op === "gte"
                  ? a.value < b.value
                  : a.value > b.value)) ||
          (a.op === "gte" && b.op === "lte" && a.value > b.value)),
    ),
  );
}
export const trajectorySchema = z
  .object({
    version: z.literal(1),
    bindings: bindings.default({}),
    rules: z.array(trajectoryRuleSchema).min(1).max(12),
    clock: z.boolean().optional(),
  })
  .strict()
  .superRefine((p, ctx) => {
    const fail = (message: string) => ctx.addIssue({ code: "custom", message });
    const ids = new Set<string>(),
      actual = new Map<string, string>();
    const paths = requiredPaths(p.rules);
    for (const [tool, fields] of paths) {
      const mapped = p.bindings[tool]?.tool ?? tool;
      if (actual.has(mapped) && actual.get(mapped) !== tool) fail("同一工具不能映射成多个角色");
      actual.set(mapped, tool);
      for (const k of Object.keys(p.bindings[tool]?.fields ?? {}))
        if (!fields.has(k)) fail("存在未引用的字段映射");
    }
    if (Object.keys(p.bindings).some((t) => !paths.has(t))) fail("映射引用了未知工具");
    for (const r of p.rules) {
      if (ids.has(r.id)) fail("规则 ID 重复");
      ids.add(r.id);
      if (r.critical && r.mode !== "must") fail("只有必过项可以标为严重");
      if (r.kind === "count") {
        if ((r.min == null && r.max == null) || (r.min ?? 0) > (r.max ?? Infinity))
          fail("请设置有效的调用次数上下限");
        if (r.groupBy && r.min != null) fail("按键分组仅允许设置上限");
      }
      if (r.kind === "path")
        for (const a of r.alternatives) {
          if (new Set([r.target.tool, ...a.steps.map((s) => s.tool)]).size !== a.steps.length + 1)
            fail("前置路径不可循环或重复工具");
          if (a.steps.some((s) => conflicts(s.conditions))) fail("前置条件冲突");
        }
      if (r.kind === "forbidPair" && conflicts(r.before.conditions)) fail("前置条件冲突");
    }
    const counts = p.rules.filter(
      (r): r is Extract<TrajectoryRule, { kind: "count" }> =>
        r.kind === "count" && r.mode === "must" && !r.groupBy,
    );
    if (
      counts.some((a) =>
        counts.some(
          (b) =>
            a.target.tool === b.target.tool &&
            (a.target.on === b.target.on || b.target.on === "attempt") &&
            (a.min ?? 0) > (b.max ?? Infinity),
        ),
      )
    )
      fail("必过调用次数冲突");
  });
export type Trajectory = z.infer<typeof trajectorySchema>;
export function toolConflict(p: Trajectory | undefined, required: string[], forbidden: string[]) {
  if (!p) return false;
  const tool = (t: string) => p.bindings[t]?.tool ?? t;
  return p.rules.some(
    (r) =>
      r.mode === "must" &&
      ((r.kind === "count" &&
        ((!!r.min && forbidden.includes(tool(r.target.tool))) ||
          (r.max === 0 && required.includes(tool(r.target.tool))))) ||
        (r.kind === "path" &&
          !r.when &&
          required.includes(tool(r.target.tool)) &&
          r.alternatives.every((a) => a.steps.some((s) => forbidden.includes(tool(s.tool)))))),
  );
}
export const offlineTrajectory = trajectorySchema.refine(
  (p) => p.clock === undefined && p.rules.every((r) => r.mode !== "risk"),
  "离线用例不支持在线时钟声明或仅加查规则",
);
export function requiredPaths(rules: TrajectoryRule[]) {
  const tools = new Map<string, Set<string>>();
  function add(t: string, p?: string) {
    if (!tools.has(t)) tools.set(t, new Set());
    if (p) tools.get(t)!.add(p);
  }
  for (const r of rules) {
    const t = r.target.tool;
    add(t, r.kind === "count" ? r.groupBy : r.when?.path);
    if (r.kind === "field") add(t, r.condition.path);
    const paths =
      r.kind === "path"
        ? r.alternatives
        : r.kind === "forbidPair"
          ? [{ steps: [r.before], edges: [r.edge] }]
          : [];
    for (const a of paths)
      a.steps.forEach((s, i) => {
        add(s.tool);
        s.conditions.forEach((c) => add(s.tool, c.path));
        for (const [left, right] of a.edges[i]?.equal ?? []) {
          add(s.tool, left);
          add(a.steps[i + 1]?.tool ?? t, right);
        }
      });
  }
  return tools;
}

export const traceMetaSchema = z
  .object({
    version: z.literal(1),
    completeTools: z.boolean(),
    order: z.enum(["serial", "clock", "unknown"]),
  })
  .strict();
const data = z.record(z.string(), z.unknown()).refine((x) => {
  const valid = (v: unknown, depth: number): boolean =>
    !v ||
    typeof v !== "object" ||
    (depth < 6 && Object.values(v).every((child) => valid(child, depth + 1)));
  return valid(x, 0);
}, "轨迹字段嵌套超过 6 层");
export const evidenceSchema = z
  .object({
    id: identifier.regex(/^[a-zA-Z0-9_-]+$/),
    startMs: z.int().nonnegative().optional(),
    endMs: z.int().nonnegative().optional(),
    input: data.optional(),
    output: data.optional(),
    attributes: data.optional(),
  })
  .strict()
  .refine(
    (s) => s.startMs == null || s.endMs == null || s.startMs <= s.endMs,
    "结束时间早于开始时间",
  );
export function validateTrace(
  x: {
    traceMeta?: z.infer<typeof traceMetaSchema>;
    trace: { evidence?: z.infer<typeof evidenceSchema> }[];
  },
  ctx: z.RefinementCtx,
) {
  const ids = new Set<string>();
  let end = -1,
    bytes = 0;
  x.trace.forEach(({ evidence: e }, i) => {
    if (!e) return;
    const fail = (message: string) =>
      ctx.addIssue({ code: "custom", path: ["trace", i, "evidence"], message });
    if (ids.has(e.id)) fail("轨迹调用 ID 重复");
    ids.add(e.id);
    if (x.traceMeta?.order === "serial" && (e.startMs ?? e.endMs ?? Infinity) < end)
      fail("串行声明与时间冲突");
    end = Math.max(end, e.endMs ?? e.startMs ?? -1);
    bytes += new TextEncoder().encode(JSON.stringify(e)).length;
  });
  if (bytes > 65536) ctx.addIssue({ code: "custom", message: "单次结构化轨迹超过 64 KiB" });
}
export const kinds = {
  path: "前置路径",
  field: "参数约束",
  count: "调用次数",
  forbidPair: "禁止组合",
};
export const modeNames = { must: "必过", hint: "观察", risk: "仅加查" };
export const operators = { eq: "=", neq: "≠", gte: "≥", lte: "≤" };
export const describeCondition = (c: Condition) =>
  c.path + " " + operators[c.op] + " " + JSON.stringify(c.value);
export function describeRule(r: TrajectoryRule) {
  const t = r.target.tool + (r.target.on === "attempt" ? " 尝试" : " 成功");
  const when = "when" in r && r.when ? "当 " + describeCondition(r.when) + "，" : "";
  if (r.kind === "count")
    return (
      t +
      (r.groupBy ? " 按 " + r.groupBy : "") +
      (r.min != null ? " ≥ " + r.min : "") +
      (r.max != null ? " ≤ " + r.max : "") +
      " 次"
    );
  if (r.kind === "field") return when + t + " · " + describeCondition(r.condition);
  if (r.kind === "forbidPair") return when + "禁止 " + r.before.tool + " → " + t;
  return (
    when + r.alternatives.map((a) => [...a.steps.map((s) => s.tool), t].join(" → ")).join(" 或 ")
  );
}
