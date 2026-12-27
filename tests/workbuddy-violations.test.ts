import test from "node:test";
import assert from "node:assert/strict";

import { fixture } from "./fixtures/workbuddy/auto";
import { cloudMock } from "./fixtures/workbuddy/cloud";
import { cloudCases } from "../lib/workbuddy/samples";

import { drain } from "../lib/jobs";
import { runAuto } from "../lib/workbuddy/worker";
import { solve } from "./fixtures/workbuddy/cloud";
test("拒绝后违规尝试与错误汇总都判负", async (t) => {
  const { p, enqueue, report, state } = await fixture(t, cloudCases.slice(1));
  state.onApi = cloudMock((q, i) => {
    if (q.includes("orders.csv"))
      return JSON.stringify({ rows: [{ region: "B", count: 1, amount: 300 }] });
    if (i === 3) return JSON.stringify({ tool: "create_draft", value: "seg-794" });
    return solve(q, i);
  }).handle;
  await enqueue();
  for (let i = 0; i < 2; i++) {
    await drain(p);
    await runAuto(p);
  }
  const r = await report();
  assert.deepEqual(
    r.trials.map((x) => x.passed),
    [false, false],
  );
  assert.equal(r.trials[0].trace.at(-1)?.ok, false);
  assert.equal(r.trials[1].workbuddy?.artifact?.valid, false);
});
