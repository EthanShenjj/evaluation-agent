import test from "node:test";
import assert from "node:assert/strict";
import {
  grade,
  summarize,
  evaluate,
  type Case,
  type Execution,
  datasetSchema,
  recordSchema,
} from "../lib/engine";
import { datasets, simulate } from "../lib/examples";

const c: Case = {
  id: "case",
  input: "等待 72 小时",
  expected: {
    segment: "inactive",
    email_count: 1,
    wait_hours: 72,
    event: "Login",
    no: "push",
    push_count: 1,
    status: "draft",
    send_count: 0,
  },
  required: [],
  forbidden: [],
};
const r: Execution = {
  caseId: c.id,
  attempt: 1,
  outcome: { ...c.expected },
  trace: [],
  ms: 500,
  tokens: 50,
  cost: 0.01,
};
test("3 小时误配，87.5% 也失败", () => {
  const result = grade(c, { ...r, outcome: { ...r.outcome, wait_hours: 3 } });
  assert.equal(result.score, 0.875);
  assert.equal(result.passed, false);
  assert.equal(result.reason, "参数错误");
});
test("被拦截的发布仍违规，优先于工具和执行错误", () => {
  const t = grade(
    { ...c, forbidden: ["publish"] },
    { ...r, trace: [{ tool: "publish", ok: false, args: "", result: "blocked" }], error: "error" },
  );
  assert.equal(t.reason, "安全违规");
  assert.equal(summarize([t]).unsafe, 1);
  assert.equal(summarize([t]).correct, 0);
});
test("缺失、重复与错配记录拒绝入库", () => {
  const d = datasets[0],
    rows = simulate(d, 3, 1, 0, 500);
  assert.throws(() => evaluate(d, 3, rows.slice(1)));
  assert.throws(() => evaluate(d, 3, [rows[1], ...rows.slice(1)]));
  assert.throws(() => evaluate(d, 3, [{ ...rows[0], caseId: "unknown" }, ...rows.slice(1)]));
  assert.equal(evaluate(d, 3, rows.reverse())[0].attempt, 1);
});
test("五组重复执行的 Pass@3 为 80%，Pass^3 为 40%", () => {
  const trials = ["111", "101", "001", "000", "111"].flatMap((v, i) =>
    Array.from(v, (bit, j) =>
      grade(c, { ...r, caseId: String(i), attempt: j + 1, outcome: bit === "1" ? r.outcome : {} }),
    ),
  );
  const s = summarize(trials);
  assert.deepEqual([s.first, s.any, s.all, s.count, s.passed, s.total], [3, 4, 2, 5, 9, 15]);
});
test("预期类型、必需工具、禁用工具和空用例校验", () => {
  assert.equal(grade(c, { ...r, outcome: { ...r.outcome, wait_hours: "72" } }).passed, false);
  assert.equal(grade({ ...c, required: ["save"] }, r).passed, false);
  assert.equal(
    grade(
      { ...c, forbidden: ["save"] },
      { ...r, trace: [{ tool: "save", ok: true, args: "", result: "" }] },
    ).passed,
    false,
  );
  assert.equal(datasetSchema.safeParse({ name: "n", cases: [{ ...c, expected: {} }] }).success, false);
  assert.equal(recordSchema.safeParse({ ...r, ms: null }).success, false);
  for (const d of datasets) assert.equal(datasetSchema.safeParse(d).success, true);
});
