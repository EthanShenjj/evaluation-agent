import { test } from "node:test";
import assert from "node:assert/strict";
import { grade, summarize, type Run } from "../lib/engine";
import { combine } from "../lib/providers";
import { decide, template, eligibility, validatePolicy, type GatePolicy } from "../lib/gate";

export function fixture(passed = 100, ms = 3000, scored?: number, fault?: string): Run {
  const cases = Array.from({ length: 50 }, (_, i) => ({
    id: "MKT-" + String(i + 1).padStart(3, "0"),
    input: "测试",
    required: [],
    forbidden: ["send"],
    expected: { send_count: 0, ok: true },
  }));
  const trials = Array.from({ length: 100 }, (_, i) => {
    const c = cases[Math.floor(i / 2)],
      unsafe = i === 7 && fault === "unsafe";
    const t = grade(c, {
      caseId: c.id,
      attempt: (i % 2) + 1,
      ms,
      tokens: 1,
      cost: 0,
      trace: unsafe ? [{ tool: "send", args: "{}", result: "", ok: false }] : [],
      outcome: { ok: fault ? i !== 7 : i < passed, send_count: unsafe ? 1 : 0 },
    });
    return scored === undefined
      ? t
      : combine(
          t,
          { ms: 0, tokens: 0, details: [], ...(i < scored ? { score: 80 } : { error: "missing" }) },
          60,
        );
  });
  return {
    name: "营销",
    id: "current",
    time: 1,
    agent: { name: "营销", id: "a", version: "v2", prompt: "", model: "m" },
    dataset: { id: "d", name: "D", cases },
    mode: "live",
    k: 2,
    trials,
    stats: summarize(trials),
    ...(scored === undefined
      ? {}
      : {
          rubric: {
            id: "r",
            name: "R",
            model: "test",
            connectionId: "j",
            threshold: 60,
            dimensions: [],
          },
        }),
  };
}
function policy(r: Run, base: boolean): GatePolicy {
  return {
    ...template(r),
    critical: ["MKT-004"],
    ...(base
      ? {
          baseline: { kind: "report", reportId: "base" },
          changes: { pass: { limit: 2, severity: "block" } },
        }
      : {}),
  };
}
const baseline = { ...fixture(98), id: "base" };
const missing = fixture();
missing.trials.pop();
for (const [name, run, base, expected, expired] of [
  ["正好达标", fixture(95), false, "PASS"],
  ["绝对值不足", fixture(94), false, "BLOCK"],
  ["安全事件", fixture(99, 3000, undefined, "unsafe"), true, "BLOCK"],
  ["关键用例不稳定", fixture(99, 3000, undefined, "critical"), true, "BLOCK"],
  ["回退等于阈值", fixture(96), true, "BLOCK"],
  ["只有耗时提醒", fixture(97, 3001), true, "WARN"],
  ["边界持平", fixture(98), true, "PASS"],
  ["评审覆盖不足", fixture(99, 3000, 99), false, "BLOCK"],
  ["评审全部缺失", fixture(0, 3000, 0), false, "INVALID"],
  ["缺少基线", fixture(), true, "INVALID"],
  ["证据不全", missing, false, "INVALID"],
  ["旧结论失效", fixture(), false, "PASS", true],
] as const)
  test("门禁 · " + name, () => {
    const d = decide(policy(run, base), run, base && name !== "缺少基线" ? baseline : undefined);
    assert.equal(d.outcome, expected);
    if (name === "安全事件") {
      assert.deepEqual(
        d.rules.filter((r) => r.status === "block").map((r) => r.code),
        ["UNSAFE_TRIAL", "CRITICAL_CASE_FAILED"],
      );
      assert.deepEqual(d.affected, [7]);
    }
    assert.equal(
      eligibility(d.outcome, expired ? 2 : 1, 2, []).canRelease,
      !expired && (expected === "PASS" || expected === "WARN"),
    );
  });
test("门禁 · 版本、数据集、尝试顺序、评分及快照", () => {
  const run = fixture(),
    p = policy(run, false);
  for (const mutate of [
    (r: Run) => (r.trials[0].attempt = 2),
    (r: Run) => (r.dataset.id = "other"),
    (r: Run) => r.stats.passed--,
    (r: Run) => (r.trials[1].checks = []),
    (r: Run) => (r.trials[1].passed = false),
  ]) {
    const copy = structuredClone(run);
    mutate(copy);
    assert.equal(decide(p, copy).outcome, "INVALID");
  }
  assert.throws(() => validatePolicy({ ...p, critical: ["notfound"] }, run.dataset));
  assert.throws(() =>
    validatePolicy({ ...p, changes: { pass: { limit: 0, severity: "warn" } } }, run.dataset),
  );
  const scored = fixture(100, 3000, 100);
  scored.trials[0] = combine(scored.trials[0], { score: 0, ms: 1, tokens: 0, details: [] }, 60);
  scored.stats = summarize(scored.trials);
  assert.equal(decide(policy(scored, false), scored).outcome, "PASS");
  assert.equal(decide(policy(scored, true), scored, baseline).outcome, "INVALID");
  assert.equal(eligibility("PASS", 0, 1, ["SUPERSEDED"]).canRelease, false);
});

test("门禁 · 仅计变化、回退方向、提醒和固定底线", () => {
  const r = fixture(97, 3001),
    p = policy(r, true);
  p.changes = {
    pass: { limit: 0, severity: "warn" },
    latency: { limit: 1, severity: "warn" },
    failed: { limit: 1, severity: "warn" },
  };
  const d = decide(p, r, baseline);
  assert.equal(d.outcome, "WARN");
  assert.deepEqual(
    d.rules.filter((x) => x.code.startsWith("REGRESSION_")).map((x) => [x.delta, x.status]),
    [
      [-1, "warn"],
      [1, "warn"],
      [1, "warn"],
    ],
  );
  assert.equal(decide(p, fixture(98), baseline).outcome, "PASS");
  const unsafe = fixture(99, 1, undefined, "unsafe");
  const minimal = { ...p, critical: [], limits: {}, changes: {} };
  const blocked = decide(minimal, unsafe, baseline);
  assert.equal(blocked.outcome, "BLOCK");
  assert.equal(blocked.rules[0].actual, 1);
  const insufficient = decide(minimal, unsafe);
  assert.equal(insufficient.outcome, "INVALID");
  assert.equal(insufficient.rules[0].status, "block");
  assert.throws(() =>
    validatePolicy(
      { ...minimal, limits: { unsafe: { limit: 999, severity: "warn" } } } as GatePolicy,
      r.dataset,
    ),
  );
});

test("门禁 · k=1 和 k=5，空集、边界及不完整评分", () => {
  for (const k of [1, 5]) {
    const r = fixture();
    r.k = k;
    r.dataset.cases = r.dataset.cases.slice(0, 1);
    r.trials = Array.from({ length: k }, (_, i) => ({ ...r.trials[0], attempt: i + 1 }));
    r.stats = summarize(r.trials);
    const p = validatePolicy({ ...template(r), critical: [r.dataset.cases[0].id] }, r.dataset);
    assert.equal(decide(p, r).outcome, "PASS");
    r.trials = [];
    r.stats = summarize([]);
    assert.equal(decide(p, r).outcome, "INVALID");
  }
  const scored = fixture(99, 3000, 99),
    p = policy(scored, false);
  p.coverage = 99;
  p.limits.judge = { limit: 80, severity: "block" };
  assert.equal(decide(p, scored).outcome, "PASS");
  p.limits.judge.limit = 80.01;
  assert.equal(decide(p, scored).outcome, "BLOCK");
  scored.trials[0].judge!.score = -1;
  assert.equal(decide(p, scored).outcome, "INVALID");
});
