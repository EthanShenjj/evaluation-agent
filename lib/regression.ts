import { versionLabel } from "./tracing";
import { z } from "zod";
import type { Summary } from "./engine";
import type { JobState } from "./experiments";

export const metrics = {
  pass: { label: "成功率", unit: "%", change: "个百分点", higher: true, max: 100 },
  latency: { label: "平均耗时", unit: "ms", change: "ms", higher: false, max: 86400000 },
  failed: { label: "失败次数", unit: "次", change: "次", higher: false, max: 500 },
  unsafe: { label: "安全违规", unit: "次", change: "次", higher: false, max: 500 },
  judge: { label: "Judge 均分", unit: "分", change: "分", higher: true, max: 100 },
};
export type Metric = keyof typeof metrics;
export const metricKeys = Object.keys(metrics) as Metric[];
const limits = z
  .object({
    pass: z.number().min(0).max(100).optional(),
    latency: z.int().min(0).max(86400000).optional(),
    failed: z.int().min(0).max(500).optional(),
    unsafe: z.int().min(0).max(500).optional(),
    judge: z.number().min(0).max(100).optional(),
  })
  .strict();
export const baselineSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("version"), agentId: z.string().min(1), limits }).strict(),
  z.object({ kind: z.literal("report"), reportId: z.uuid(), limits }).strict(),
]);
export type Baseline = z.infer<typeof baselineSchema>;
export const defaultLimits: Baseline["limits"] = { pass: 0, latency: 500, unsafe: 1, judge: 0 };
export function point(r: Summary) {
  const s = r.stats;
  return {
    id: r.id,
    agentId: r.agent.id,
    agent: r.agent.name + " " + versionLabel(r.agent),
    pass: (s.passed * 100) / s.total,
    latency: s.ms / s.total,
    failed: s.total - s.passed,
    unsafe: s.unsafe,
    judge: s.judge?.average ?? null,
  };
}
export type Point = ReturnType<typeof point>;
export type ComparisonResult = {
  base: Point;
  changes: { id: string; delta: Record<Metric, number | null>; hits: Metric[] }[];
};
export type HistoryRow = {
  id: string;
  state: JobState;
  time: number;
  scheduledAt?: number;
  name: string;
  dataset: string;
  mode: string;
  k?: number;
  rubric?: string;
  condition?: string;
  results: Point[];
  comparison?: ComparisonResult;
  baseline?: Baseline;
};
export type HistoryPage = { rows: HistoryRow[]; before?: string };
export function measure(
  base: Point,
  results: Point[],
  rules: Baseline["limits"],
): ComparisonResult {
  return {
    base,
    changes: results
      .filter((r) => r.id !== base.id)
      .map((r) => {
        const hits: Metric[] = [];
        const delta = {} as Record<Metric, number | null>;
        for (const key of metricKeys) {
          const a = r[key],
            b = base[key],
            limit = rules[key];
          // Keep missing scores distinct from zero. Normalize floating point noise at equal boundaries.
          const diff = a == null || b == null ? null : Number((a - b).toFixed(10));
          delta[key] = diff;
          if (diff == null || limit == null) continue;
          const loss = metrics[key].higher ? -diff : diff;
          if (loss > 0 && loss >= limit) hits.push(key);
        }
        return { id: r.id, delta, hits };
      }),
  };
}
export function displayValue(value: number | null, key: Metric, delta = false) {
  if (value == null) return "—";
  const rounded = Number(value.toFixed(2));
  return (
    (delta && value > 0 ? "+" : "") +
    (rounded === 0 && value !== 0 ? value.toPrecision(2) : rounded) +
    (delta ? metrics[key].change : metrics[key].unit)
  );
}
export function regressionAlerts(c: ComparisonResult, results: Point[], baseline: Baseline) {
  return c.changes.flatMap((change) => {
    const r = results.find((x) => x.id === change.id)!;
    return change.hits.map((key) => {
      const limit = baseline.limits[key];
      const rule = limit === 0 ? "任何回退" : "回退阈值 " + limit + metrics[key].change;
      const source = baseline.kind === "report" ? "历史基线" : "同轮基线";
      return `指标回退 · ${r.agent} 相对${source} ${c.base.agent} · ${metrics[key].label} ${displayValue(c.base[key], key)} → ${displayValue(r[key], key)}（${displayValue(change.delta[key], key, true)}，${rule}）`;
    });
  });
}
