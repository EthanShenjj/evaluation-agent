// Runtime observations stay independent of graded experiments and their flat tool records.
export const statusLabels = {
  running: "运行中",
  paused: "已暂停",
  stale: "失去联系",
  success: "成功",
  error: "失败",
  cancelled: "已取消",
  unset: "已结束",
  partial: "链路不全",
};
export type TraceStatus = keyof typeof statusLabels;
export const spanLabels = {
  agent: "Agent",
  llm: "模型",
  tool: "工具",
  retrieval: "检索",
  rerank: "重排",
  embedding: "向量化",
  guardrail: "安全检查",
  handoff: "交接",
  memory: "记忆",
  custom: "自定义",
};
export type TraceSpan = {
  spanId: string;
  parentSpanId?: string;
  name: string;
  type: keyof typeof spanLabels;
  status: Exclude<TraceStatus, "partial" | "stale">;
  revision?: number;
  startMs: number;
  endMs?: number;
  input?: unknown;
  output?: unknown;
  error?: string;
  model?: string;
  inputTokens?: number;
  outputTokens?: number;
  totalTokens?: number;
  costUsd?: number;
  attributes?: Record<string, unknown>;
  events?: { name: string; timeMs: number; attributes?: Record<string, unknown> }[];
  agent?: string;
  version?: string;
  sessionId?: string;
  platform?: string;
  sourceRunId?: string;
  partial?: boolean;
};
export type TraceSummary = {
  traceId: string;
  agent: string;
  version?: string;
  sessionId?: string;
  platform: string;
  sourceRunId?: string;
  name: string;
  startMs: number;
  duration: number;
  lastSeen?: number;
  current?: string[];
  status: TraceStatus;
  partial: boolean;
  count: number;
  errors: number;
  tokens?: number;
  costUsd?: number;
};
export type TraceDetail = TraceSummary & { spans: TraceSpan[] };

// A finished root may precede its children. Only new data extends the catch-up window.
export function detailInterval(row: TraceSummary, now = Date.now()) {
  if (row.status === "running") return 1000;
  if (row.status === "paused" || row.status === "stale") return 2000;
  if (!row.partial && row.status !== "partial") return 0;
  const age = now - (row.lastSeen ?? row.startMs);
  if (age >= 300_000) return 0;
  return age < 30_000 ? 2000 : age < 120_000 ? 5000 : 15_000;
}

export type TracePage = {
  rows: TraceSummary[];
  total: number;
  running: number;
  failed: number;
  p95: number | null;
  tokens: number | null;
  more: boolean;
};

// Missing parents are visible top-level entries until a later OTLP batch supplies them.
export function spanTree(spans: TraceSpan[]) {
  const byId = new Map(spans.map((s) => [s.spanId, s]));
  const children = new Map<string, TraceSpan[]>();
  for (const span of spans) {
    const parent = span.parentSpanId && byId.has(span.parentSpanId) ? span.parentSpanId : "";
    if (!children.has(parent)) children.set(parent, []);
    children.get(parent)!.push(span);
  }
  const result: { span: TraceSpan; depth: number; missing: boolean; branch: boolean }[] = [];
  function visit(parent: string, depth: number) {
    for (const span of children.get(parent) ?? []) {
      result.push({
        span,
        depth,
        missing: !parent && !!span.parentSpanId,
        branch: children.has(span.spanId),
      });
      visit(span.spanId, depth + 1);
    }
  }
  visit("", 0);
  return result;
}

export function spanTokens(span: TraceSpan) {
  if (span.totalTokens != null) return span.totalTokens;
  if (span.inputTokens != null || span.outputTokens != null)
    return (span.inputTokens ?? 0) + (span.outputTokens ?? 0);
}

// An enclosing agent may report the same totals as its model spans. Use the outermost
// reported value per branch, independently for each metric.
export function summarizeTrace(traceId: string, spans: TraceSpan[]): TraceSummary {
  const tree = spanTree(spans);
  const roots = tree.filter((row) => !row.depth && !row.missing);
  const root = roots[0]?.span ?? spans[0];
  const active = tree.filter(({ span }) => span.endMs == null);
  const partial =
    roots.length !== 1 ||
    tree.some((row) => row.missing || row.span.partial) ||
    (root.endMs != null && active.length > 0);
  const parents = new Set(active.map(({ span }) => span.parentSpanId));
  function sum(get: (s: TraceSpan) => number | undefined) {
    let total: number | undefined,
      skip = Infinity;
    for (const { depth, span } of tree) {
      if (depth > skip) continue;
      skip = Infinity;
      const value = get(span);
      if (value != null) {
        total = (total ?? 0) + value;
        skip = depth;
      }
    }
    return total;
  }
  const startMs = Math.min(...spans.map((s) => s.startMs));
  return {
    traceId,
    agent: root.agent ?? root.name,
    version: root.version,
    sessionId: root.sessionId ?? spans.find((s) => s.sessionId)?.sessionId,
    platform: root.platform ?? "REST",
    sourceRunId: root.sourceRunId,
    name: root.name,
    startMs,
    duration: Math.max(...spans.map((s) => s.endMs ?? s.startMs)) - startMs,
    current:
      root.endMs == null
        ? active
            .filter(({ span }) => !parents.has(span.spanId))
            .map(({ span }) => span.name)
            .slice(0, 6)
        : [],
    status: roots.length === 1 ? root.status : "partial",
    partial,
    count: spans.length,
    errors: spans.filter((s) => s.status === "error").length,
    tokens: sum(spanTokens),
    costUsd: sum((s) => s.costUsd),
  };
}
