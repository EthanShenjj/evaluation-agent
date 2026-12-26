import type { ReportIndex } from "./engine";

export const labels = { pass: "通过", fail: "不通过", unsure: "无法判断" } as const;
export const tags = ["事实错误", "遗漏要求", "表达问题", "证据不足", "标准有歧义", "其他"] as const;
export type Label = keyof typeof labels;
export type Sample = {
  index: number;
  caseId: string;
  attempt: number;
  score: number;
  override?: number;
  held: boolean;
};
export type Scored = Pick<Sample, "index" | "caseId" | "score" | "override"> & { label: Label };
export type Matrix = Record<"TP" | "TN" | "FP" | "FN", number>;

// Reproducible Fisher–Yates shuffle. Use separate draws for case selection and presentation.
function shuffler(seed: number) {
  let state = seed;
  return function shuffle<T>(items: T[]) {
    for (let i = items.length - 1; i > 0; i--) {
      state = (Math.imul(1664525, state) + 1013904223) >>> 0;
      const j = Math.floor((state / 4294967296) * (i + 1));
      [items[i], items[j]] = [items[j], items[i]];
    }
    return items;
  };
}
export const defaultReserve = (count: number) => (count >= 10 ? Math.floor(count / 5) : 0);
export function sample(run: ReportIndex, seed: number, count?: number, reserve?: number) {
  const rubric = run.rubric;
  if (!rubric || (run.mode !== "live" && run.mode !== "import"))
    throw Error("请选择启用了 Judge 的真实调用或导入报告");
  const excluded = { execution: 0, judge: 0, rules: 0, invalid: 0 };
  const groups = new Map<string, Sample[]>();
  run.trials.forEach((t, index) => {
    if (t.error) {
      excluded.execution++;
      return;
    }
    const score = t.judge?.score;
    if (
      t.judge?.error ||
      score === undefined ||
      !Number.isFinite(score) ||
      score < 0 ||
      score > 100
    ) {
      excluded.judge++;
      return;
    }
    // combine() keeps hard failures even when a Judge score exists.
    if (!t.passed && t.reason && t.reason !== "Judge 未通过") {
      excluded.rules++;
      return;
    }
    const c = run.dataset.cases[Math.floor(index / run.k)];
    if (
      !c ||
      c.id !== t.caseId ||
      t.attempt !== (index % run.k) + 1 ||
      t.passed !== score >= (c.judgeThreshold ?? rubric.threshold) ||
      t.reason !== (t.passed ? undefined : "Judge 未通过")
    ) {
      excluded.invalid++;
      return;
    }
    const trials = groups.get(c.id) ?? [];
    trials.push({
      index,
      caseId: c.id,
      attempt: t.attempt,
      score,
      override: c.judgeThreshold,
      held: false,
    });
    groups.set(c.id, trials);
  });
  const size = count ?? groups.size;
  const heldCount = reserve ?? defaultReserve(size);
  if (!Number.isInteger(size) || size < (groups.size ? 1 : 0) || size > groups.size)
    throw Error("抽样用例数超出可用范围");
  if (!Number.isInteger(heldCount) || heldCount < 0 || heldCount > Math.max(0, size - 1))
    throw Error("请至少留一个用例用于调参");
  const shuffle = shuffler(seed);
  const cases = shuffle([...groups.values()]).slice(0, size);
  const items = shuffle(
    cases.flatMap((trials, i) => trials.map((t) => ({ ...t, held: i < heldCount }))),
  );
  const preview = {
    total: run.trials.length,
    excluded,
    availableCases: groups.size,
    available: [...groups.values()].reduce((n, g) => n + g.length, 0),
    count: size,
    reserve: heldCount,
    selected: items.length,
    reservedTrials: items.filter((t) => t.held).length,
    overrides: items.filter((t) => t.override !== undefined).length,
    seed,
  };
  return { items, preview };
}

export function classify(t: Scored, threshold: number): keyof Matrix | undefined {
  if (t.label === "unsure") return;
  const positive = t.score >= (t.override ?? threshold);
  return t.label === "pass" ? (positive ? "TP" : "FN") : positive ? "FP" : "TN";
}
export function analyze(rows: Scored[], original: number, candidate: number) {
  for (const line of [original, candidate])
    if (!Number.isInteger(line) || line < 1 || line > 100) throw Error("及格线应为 1–100 的整数");
  const before: Matrix = { TP: 0, TN: 0, FP: 0, FN: 0 },
    after = { ...before };
  const toPass: number[] = [],
    toFail: number[] = [];
  let valid = 0,
    adjustable = 0;
  for (const t of rows) {
    const a = classify(t, original),
      b = classify(t, candidate);
    if (!a || !b) continue;
    valid++;
    if (t.override === undefined) adjustable++;
    before[a]++;
    after[b]++;
    if (a !== b) (b === "TP" || b === "FP" ? toPass : toFail).push(t.index);
  }
  return {
    before,
    after,
    valid,
    adjustable,
    toPass,
    toFail,
    total: rows.length,
    cases: new Set(rows.map((t) => t.caseId)).size,
  };
}
export type Analysis = ReturnType<typeof analyze>;
export type Preview = ReturnType<typeof sample>["preview"];

export type CalibrationState = "labeling" | "analyzing" | "finalized";
export type Annotation = Pick<Sample, "index" | "caseId" | "attempt"> & {
  revision: number;
  label: Label | null;
  tag: string | null;
  note: string;
};
export type Assessment = Annotation & Scored & { held: boolean };
export type CalibrationSummary = {
  id: string;
  runId: string;
  name: string;
  state: CalibrationState;
  updated: number;
  report: string;
  rubric: string;
  done: number;
  total: number;
};
export type CalibrationPage = { rows: CalibrationSummary[]; before?: string };
export type CalibrationResult = {
  reason: "insufficient" | "original" | "candidate";
  tuning: Analysis;
  validation?: Analysis;
};
export type Calibration = {
  id: string;
  runId: string;
  name: string;
  report: string;
  revision: number;
  dimensions: NonNullable<ReportIndex["rubric"]>["dimensions"];
  rubric: string;
  total: number;
} & (
  | { state: "labeling"; items: Annotation[] }
  | {
      state: "analyzing" | "finalized";
      items: Assessment[];
      threshold: number;
      candidate: number | null;
      result: CalibrationResult | null;
      savedId: string | null;
      reviewed: number;
      reused: boolean;
      reservedTrials: number;
      reserve: number;
    }
);
export type Evidence = {
  task: ReportIndex["dataset"]["cases"][number];
  outcome: import("./engine").Trial["outcome"];
  trace: import("./engine").Trial["trace"];
  details?: NonNullable<import("./engine").Trial["judge"]>["details"];
};
