import test from "node:test";
import assert from "node:assert/strict";
import { setup } from "./fixtures/quality-project";
import { draftPolicy } from "./fixtures/quality-traces";
import { draftConstraints, paired, sampleRecord } from "./fixtures/trajectory";
import { saveTraces } from "../lib/trace-store";
import { decide, fingerprint } from "../lib/quality-evidence";
import { policySchema } from "../lib/quality";
import { grade } from "../lib/engine";
import { sampleCase } from "./fixtures/trajectory";

const config = policySchema.parse({
  ...draftPolicy,
  rate: 100,
  trajectory: { ...draftConstraints, clock: true },
});
test("A14 本地与在线一致，风险、仅观察与反馈入选互不污染", () => {
  const r = sampleRecord(),
    t = paired(r);
  const d = decide(t, { ...config, rate: 0 }, "space", "seed", true);
  assert.equal(d.random, false);
  assert.ok(d.risk && d.feedback && d.selected);
  assert.equal(d.trajectory?.state, grade(sampleCase, r).trajectory?.state);
  assert.equal(d.checks.at(-2)?.spanId, t.spans[3].spanId);
  assert.doesNotMatch(JSON.stringify(d), /test-A|test-B/);
  for (const mode of ["risk", "hint"] as const) {
    const c = policySchema.parse({
      ...config,
      rate: 0,
      trajectory: {
        ...config.trajectory,
        rules: draftConstraints.rules.map((rule) => ({ ...rule, mode, critical: false })),
      },
    });
    const x = decide(t, c, "s", "s");
    assert.equal(x.selected, mode === "risk");
    assert.equal(x.state, mode === "risk" ? "pass" : "skipped");
    assert.notEqual(fingerprint(c), fingerprint(config));
  }
});
test("A15–A16 本地试算、迟到校验、重复写入、盲审、窗口和规则级下钻", async () => {
  const { p, send, get, activate, tick, close } = await setup();
  try {
    const { id } = await activate(config);
    const { spans, traceId } = paired(sampleRecord("test-A"));
    const append = (xs: typeof spans) => saveTraces(p.id, [{ traceId, spans: xs }]);
    const overview = () => get("qualityOverview", { id });
    await append([spans[0], spans[1], spans[3]]);
    await tick();
    assert.equal((await overview()).trajectory.fail, 1);
    await append([spans[2]]);
    const pending = await overview();
    assert.equal(pending.trajectory.pending, 1);
    assert.equal(pending.trajectory.fail, 0);
    await Promise.all([tick(), tick()]);
    assert.equal((await overview()).trajectory.pass, 1);
    const more = [{ ...spans[3], spanId: "0000000000000008" }];
    await append(more);
    await append(more);
    await tick();
    const d = await get("qualityResult", { traceId });
    assert.equal(d.calls.length, 4);
    assert.doesNotMatch(JSON.stringify(d.calls), /test-A|audience_id/);
    assert.equal(d.history.length, 3);
    assert.equal(d.sample.decision.trajectory.checks[1].code, "COUNT_HIGH");
    const x = await overview();
    assert.equal(x.metrics.fail, 1);
    assert.equal(x.trajectory.missed, 1);
    assert.equal((await get("qualitySamples", { id, rule: "one-write" })).rows.length, 1);
    assert.equal((await get("qualitySamples", { id, filter: "trajectoryFail" })).rows.length, 1);
    const preview = await send("previewQualityPolicy", { config });
    assert.equal(preview.trajectoryCoverage[1].fail, 1);
    assert.deepEqual(preview.trajectoryImpact, { extra: 0, unseen: [] });
    await send("startQualityReview", { id, cohort: "random" });
    const review = await get("qualityReviews", { id });
    assert.ok(review.task.observations.length);
    assert.doesNotMatch(JSON.stringify(review.task), /COUNT_HIGH|test-A|one-write/);
  } finally {
    await close();
  }
});
