import { z } from "zod";

export const environments = ["development", "test", "production"] as const;
export const environmentSchema = z.string().trim().min(1).max(64);
export function environmentLabel(value = "test") {
  switch (value) {
    case "development":
      return "开发";
    case "test":
      return "测试";
    case "production":
      return "生产";
    default:
      return value;
  }
}
export function versionLabel(agent: { version: string; environment?: string }) {
  return agent.version + " · " + environmentLabel(agent.environment);
}

export const traceId = z
  .string()
  .regex(/^(?!0+$)[a-f\d]{32}$/i)
  .toLowerCase();
const spanId = z
  .string()
  .regex(/^(?!0+$)[a-f\d]{16}$/i)
  .toLowerCase();
const name = z.string().trim().min(1).max(256);
const timestamp = z.number().nonnegative().max(8640000000000000);
export const spanSchema = z
  .object({
    traceId,
    spanId,
    parentSpanId: spanId.optional(),
    name,
    kind: z.enum(["agent", "llm", "tool", "retriever", "chain", "other"]).default("other"),
    startTime: timestamp,
    endTime: timestamp,
    status: z.enum(["ok", "error", "unset"]).default("ok"),
    agent: name.optional(),
    version: name.optional(),
    environment: environmentSchema.optional(),
    input: z.json().optional(),
    output: z.json().optional(),
    error: z.string().max(8000).optional(),
    tokens: z.int().nonnegative().optional(),
    cost: z.number().nonnegative().optional(),
    attributes: z.record(z.string().max(256), z.json()).optional(),
  })
  .strict()
  .refine((s) => s.endTime >= s.startTime, "节点结束时间早于开始时间");
export type Span = z.infer<typeof spanSchema>;
export const ingestSchema = z.object({ spans: z.array(spanSchema).min(1).max(1000) }).strict();

// Remote parents may be exported later, including in another resource batch.
export function graphError(spans: Span[]) {
  const nodes = new Map(spans.map((s) => [s.spanId, s]));
  if (nodes.size !== spans.length) return "节点 ID 重复";
  if (spans.some((s) => s.traceId !== spans[0].traceId)) return "执行记录中只能包含一个 Trace";
  for (const s of spans) {
    let at: Span | undefined = s;
    const seen = new Set<string>();
    while (at) {
      if (seen.has(at.spanId)) return "父子节点存在循环";
      if (seen.size >= 128) return "执行树最多 128 层";
      seen.add(at.spanId);
      at = at.parentSpanId ? nodes.get(at.parentSpanId) : undefined;
    }
  }
}
export const executionSpans = z
  .array(spanSchema)
  .min(1)
  .max(1000)
  .superRefine((spans, ctx) => {
    const message = graphError(spans);
    if (message) ctx.addIssue({ code: "custom", message });
  });
export function summarizeTrace(spans: Span[]) {
  const root = spans.find((s) => !s.parentSpanId) ?? spans[0];
  return {
    traceId: root.traceId,
    name: root.name,
    agent: root.agent,
    version: root.version,
    environment: root.environment ?? "test",
    startTime: Math.min(...spans.map((s) => s.startTime)),
    endTime: Math.max(...spans.map((s) => s.endTime)),
    failed: spans.some((s) => s.status === "error" || !!s.error),
    ...(root.attributes?.usageAvailable === false && root.attributes?.session
      ? { usageMissing: true, pending: root.status === "unset" }
      : {}),
    count: spans.length,
    tokens: spans.reduce((n, s) => n + (s.tokens ?? 0), 0),
    cost: spans.reduce((n, s) => n + (s.cost ?? 0), 0),
  };
}
export type TraceSummary = ReturnType<typeof summarizeTrace>;
