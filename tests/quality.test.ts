import assert from "node:assert/strict";
import test from "node:test";
import { draftPolicy as policy, qualityTrace, fixedQualitySet } from "./fixtures/quality-traces";
import { decide, scopeReason, fingerprint, fieldAt } from "../lib/quality-evidence";
import { policySchema, rollup, ratio, combineChecks, feedbackSchema } from "../lib/quality";

test("100 条固定抽样，风险和反馈不污染随机分母", () => {
  const rows = fixedQualitySet().map((t, i) => decide(t, policy, "space", "seed", i === 20));
  const m = rollup(rows);
  assert.deepEqual(
    [m.total, m.random, m.risk, m.selected, m.pass, m.fail, m.unknown, m.extraFail],
    [100, 20, 5, 23, 16, 2, 2, 3],
  );
  assert.equal(ratio(m.pass, m.pass + m.fail), "88.89%");
  assert.equal(ratio(m.pass + m.fail, m.random), "90%");
  assert.equal(ratio(0, 0), "—");
  assert.equal(rows[20].feedback, true);
  assert.equal(rows[0].checks.filter((c) => c.state === "fail").length, 2);
  assert.deepEqual(
    decide(
      {
        ...qualityTrace(99, 1, true),
        lastSeen: 34,
        spans: qualityTrace(99, 1, true).spans.reverse(),
      },
      policy,
      "space",
      "seed",
    ),
    decide(qualityTrace(99, 1, true), policy, "space", "seed"),
  );
});
test("零、缺失、强类型、尝试调用、补报与覆盖", () => {
  const run = (t = qualityTrace(1), full = true) =>
    decide(t, { ...policy, completeTools: full, rate: 100 }, "space", "seed").state;
  assert.equal(run(), "pass");
  for (const x of [null, "0", false, "[REDACTED]"])
    assert.equal(run(qualityTrace(2, x)), "unknown");
  assert.equal(run(qualityTrace(3), false), "unknown");
  assert.equal(run({ ...qualityTrace(5, 0, true), partial: true }, false), "fail");
  assert.equal(run({ ...qualityTrace(5), partial: true }), "unknown");
  assert.equal(combineChecks([]), "unknown");
  assert.equal(decide(qualityTrace(1), { ...policy, rate: 0 }, "space", "seed").state, "skipped");
  assert.equal(scopeReason(qualityTrace(1, 0, false, { environment: "dev" }), policy), "环境不符");
  assert.equal(
    scopeReason(qualityTrace(1, 0, false, { origin: "evalkit" }), policy),
    "测试或自评流量",
  );
  assert.equal(scopeReason({ ...qualityTrace(1), spans: [] }, policy), "缺少唯一根");
  assert.equal(fieldAt({ attributes: { "app.env": "prod" } }, "attributes.app.env"), "prod");
  assert.throws(() =>
    policySchema.parse({
      ...policy,
      rules: [{ kind: "field", path: "input.password", expected: 1 }],
    }),
  );
  assert.notEqual(fingerprint(policy), fingerprint({ ...policy, rate: 10 }));
  assert.equal(fingerprint(policy), fingerprint({ ...policy, name: "另一版", versions: ["v2"] }));
  assert.throws(() => feedbackSchema.parse({ eventId: "a", type: "rating", value: "untrusted" }));
});
test("必需工具和执行结果", () => {
  const t = qualityTrace(7, 0, true);
  const require = policySchema.parse({
    ...policy,
    rate: 100,
    rules: [{ kind: "require", tool: "send_message" }, { kind: "status" }],
  });
  const result = () => decide(t, require, "local", "s");
  assert.equal(result().state, "fail");
  t.spans[1].status = "success";
  assert.equal(result().state, "pass");
  t.spans[0].status = "unset";
  assert.equal(result().state, "unknown");
});
