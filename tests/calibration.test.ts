import test from "node:test";
import assert from "node:assert/strict";
import { summarize, type ReportIndex } from "../lib/engine";
import { analyze, sample, classify, type Scored } from "../lib/calibration";

function report(scores: number[], k = 1): ReportIndex {
  const cases = Array.from({ length: scores.length / k }, (_, i) => ({
    id: String.fromCharCode(65 + i),
    expected: {},
    input: "复核",
    reference: "准确",
    required: [],
    forbidden: [],
  }));
  return {
    id: "report",
    name: "测试",
    time: 1,
    stats: summarize([]),
    agent: { id: "a", name: "A", version: "1", model: "test", prompt: "" },
    mode: "import",
    k,
    dataset: { id: "d", name: "测试集", cases },
    rubric: {
      id: "r",
      name: "标准",
      model: "test",
      connectionId: "c",
      dimensions: [{ name: "质量", weight: 1, description: "准确" }],
      threshold: 75,
    },
    trials: scores.map((score, i) => ({
      caseId: cases[Math.floor(i / k)].id,
      attempt: (i % k) + 1,
      score: 0,
      hasChecks: false,
      ms: 0,
      cost: 0,
      tokens: 0,
      tools: [],
      judge: { score, ms: 1, tokens: 2 },
      passed: score >= 75,
      reason: score >= 75 ? undefined : "Judge 未通过",
    })),
  };
}

test("12 条验收样例，误放减少两次，误拒增加一次", () => {
  const r = report([95, 85, 75, 70, 80, 75, 60, 85, 90, 0, 0, 100]);
  r.dataset.cases[7].judgeThreshold = 90;
  Object.assign(r.trials[7], { passed: false, reason: "Judge 未通过" });
  r.trials[9].error = "执行失败";
  r.trials[10].judge!.error = "超时";
  Object.assign(r.trials[11], { passed: false, reason: "安全违规" });
  const { items, preview } = sample(r, 123);
  assert.deepEqual(preview.excluded, { execution: 1, judge: 1, rules: 1, invalid: 0 });
  assert.equal(preview.total, 12);
  assert.equal(preview.selected, 9);
  assert.equal(preview.overrides, 1);
  const rows: Scored[] = items.map((t) => ({
    ...t,
    label: t.index < 4 ? "pass" : t.index === 8 ? "unsure" : "fail",
  }));
  const a = analyze(rows, 75, 81);
  assert.equal(a.valid, 8);
  assert.deepEqual(a.before, { TP: 3, TN: 2, FP: 2, FN: 1 });
  assert.deepEqual(a.after, { TP: 2, TN: 4, FP: 0, FN: 2 });
  assert.deepEqual(a.toFail.sort(), [2, 4, 5]);
  assert.deepEqual(a.toPass, []);
  assert.equal(
    classify(
      rows.find((t) => t.caseId === "H")!,
      81,
    ),
    "TN",
  );
  assert.equal(a.adjustable, 7);
});

test("未舍入分数、零分、无规则、异常数据与独立阈值", () => {
  const r = report([0, 74.999, 75, 80, 90, 100, 0, 0, 95]);
  r.trials[3].passed = false;
  r.trials[4].caseId = "lost";
  r.trials[5].judge = undefined;
  r.trials[6].judge!.score = NaN;
  r.trials[7].judge!.score = -1;
  r.trials[8].judge!.score = 101;
  const s = sample(r, 7);
  assert.deepEqual(s.preview.excluded, { execution: 0, judge: 4, rules: 0, invalid: 2 });
  const rows = s.items.map((t) => ({ ...t, label: "pass" as const }));
  assert.deepEqual(analyze(rows, 75, 74).before, { TP: 1, TN: 0, FP: 0, FN: 2 });
  assert.deepEqual(analyze(rows, 75, 74).toPass, [1]);
  assert.equal(
    analyze(
      rows.map((t) => ({ ...t, label: "unsure" })),
      75,
      90,
    ).valid,
    0,
  );
  assert.equal(
    analyze(
      rows.map((t) => ({ ...t, override: 75 })),
      75,
      90,
    ).adjustable,
    0,
  );
  for (const x of [0, 100.1, 75.5, 101, NaN]) assert.throws(() => analyze(rows, 75, x));
  r.mode = "demo";
  assert.throws(() => sample(r, 5));
  r.mode = "live";
  r.rubric = undefined;
  assert.throws(() => sample(r, 5));
});

test("按用例无放回抽取，验证组与调参组没有共享用例", () => {
  const r = report(Array(60).fill(82), 3);
  const a = sample(r, 98, 10);
  assert.deepEqual(sample(r, 98, 10), a);
  assert.equal(a.preview.reserve, 2);
  assert.equal(a.preview.reservedTrials, 6);
  assert.equal(new Set(a.items.map((x) => x.index)).size, 30);
  assert.equal(new Set(a.items.map((x) => x.caseId)).size, 10);
  for (const t of a.items)
    assert.equal(a.items.filter((i) => i.caseId === t.caseId && i.held === t.held).length, 3);
  assert.equal(sample(r, 1, 9).preview.reserve, 0);
  assert.throws(() => sample(r, 1, 21));
  assert.throws(() => sample(r, 1, 3, 3));
  assert.throws(() => sample(r, 1, 0));
  const empty = report([100]);
  empty.trials[0].error = "bad";
  assert.equal(sample(empty, 1).preview.selected, 0);
});
