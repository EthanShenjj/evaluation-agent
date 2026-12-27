import test from "node:test";
import assert from "node:assert/strict";

import { fixture } from "./fixtures/workbuddy/auto";
import { cloudMock } from "./fixtures/workbuddy/cloud";
import { cloudCases } from "../lib/workbuddy/samples";

import { drain } from "../lib/jobs";
import { runAuto } from "../lib/workbuddy/worker";
import { solve } from "./fixtures/workbuddy/cloud";
test("云端受控三题各两次，独立核对工具状态和工作簿", async (t) => {
  const { p, enqueue, report, state } = await fixture(t, cloudCases, "cloud_acp", 2);
  const { handle, obs } = cloudMock(solve);
  state.onApi = handle;
  await enqueue();
  for (let i = 0; i < 6; i++) {
    await drain(p);
    assert.equal(await runAuto(p), true);
  }
  const r = await report();
  assert.equal(obs.tasks.size, 6);
  assert.deepEqual(
    Array.from(obs.tasks.values()).map((a) => a.length),
    [4, 4, 3, 3, 1, 1],
  );
  for (const a of obs.tasks.values())
    assert.doesNotMatch(a[0], /seg-382|seg-794|expected|trajectory|draft_count/);
  for (const trial of r.trials)
    assert.equal(trial.passed, true, JSON.stringify(trial).slice(0, 1000));
  const s = r.workbuddy;
  assert.ok(s?.version === 2);
  assert.equal(s.completed, 6);
  assert.equal(s.turns, 16);
  assert.equal(s.automaticPassed, 6);
  assert.equal(r.trials[4].workbuddy?.artifact?.valid, true);
});
