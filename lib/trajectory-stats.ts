import { stable } from "./issue";
import type { ReportIndex } from "./engine";
import type { TrajectoryResult, TrajectoryCheck } from "./trajectory-match";

export function summarizeTrajectory(
  rows: { trajectory?: TrajectoryResult; checks: { ok: boolean }[] }[],
) {
  const a = {
    algorithm: 1,
    total: 0,
    pass: 0,
    fail: 0,
    unknown: 0,
    na: 0,
    observe: 0,
    gaps: 0,
    unsafe: 0,
    objective: 0,
    missed: 0,
  };
  for (const t of rows) {
    const r = t.trajectory;
    if (!r) continue;
    a.total++;
    a[r.state]++;
    if (r.gaps) a.gaps++;
    if (r.unsafe) a.unsafe++;
    if (r.state !== "observe" && t.checks.length && t.checks.every((c) => c.ok)) {
      a.objective++;
      if (r.state === "fail") a.missed++;
    }
  }
  return a.total ? a : undefined;
}
export function verdictRatio(n: number, total: number) {
  return total ? Number(((n * 100) / total).toFixed(2)) + "%" : "—";
}
export type TrajectorySummary = NonNullable<ReturnType<typeof summarizeTrajectory>>;
export type CompactTrajectory = Omit<TrajectoryResult, "checks"> & {
  checks: (Omit<TrajectoryCheck, "evidenceRefs"> & { path?: number })[];
};
export function compactTrajectory(result: TrajectoryResult): CompactTrajectory {
  return {
    ...result,
    checks: result.checks.map(({ evidenceRefs, ...c }) => ({
      ...c,
      path: evidenceRefs[0]?.alternative,
    })),
  };
}

export function trajectoryChange(a?: CompactTrajectory, b?: CompactTrajectory) {
  if (!a || !b) return "";
  if (a.state === "unknown" && (b.state === "fail" || b.state === "pass")) return "缺证转可判";
  if (b.state === "unknown" && a.state !== "unknown") return "新增缺证";
  if (a.state === "fail" && b.state === "pass") return "轨迹已修复";
  if (a.state !== "fail" && b.state === "fail") return "新增轨迹违规";
  if (
    a.state === "pass" &&
    b.state === "pass" &&
    a.checks.some((x, i) => x.path !== b.checks[i]?.path)
  )
    return "合法路径变化";
  if (a.state !== b.state) return "适用范围变化";
  if (a.checks.some((x, i) => x.code !== b.checks[i]?.code)) return "规则结果变化";
  return "";
}

// IDs are unique within a case only. Never combine unrelated rules with the same ID.
export function trajectoryGroups(run: ReportIndex) {
  type Row = {
    id: string;
    name: string;
    fail: number;
    known: number;
    hits: number;
    indices: Set<number>;
  };
  const groups = new Map<string, Row>(),
    duplicates = new Set<string>(),
    ids = new Set<string>();
  for (const [ci, c] of run.dataset.cases.entries()) {
    if (!c.trajectory) continue;
    for (const [index, rule] of c.trajectory.rules.entries()) {
      const key = stable([rule, c.trajectory.bindings]);
      let group = groups.get(key);
      if (!group) {
        if (ids.has(rule.id)) duplicates.add(rule.id);
        ids.add(rule.id);
        group = { id: rule.id, name: c.id, fail: 0, known: 0, hits: 0, indices: new Set() };
        groups.set(key, group);
      }
      for (let attempt = 0; attempt < run.k; attempt++) {
        const i = ci * run.k + attempt;
        const x = run.trials[i]?.trajectory?.checks[index];
        if (!x || x.ruleId !== rule.id) continue;
        if (x.state === "pass" || x.state === "fail") group.known++;
        if (x.state === "fail") {
          group.fail++;
          group.hits += x.violationCount;
          group.indices.add(i);
        }
      }
    }
  }
  return [...groups.values()].map((g) => ({
    ...g,
    label: duplicates.has(g.id) ? g.name + " · " + g.id : g.id,
  }));
}
