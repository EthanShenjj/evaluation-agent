import test from "node:test";
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { fixture } from "./fixtures/workbuddy/auto";
import { cloudMock, solve } from "./fixtures/workbuddy/cloud";
import { cloudCases } from "../lib/workbuddy/samples";
import { drain } from "../lib/jobs";
import { runAuto } from "../lib/workbuddy/worker";
import { certify, health } from "../lib/workbuddy/access";
import { load } from "../lib/store";
import { historyPage } from "../lib/plan-history";
import { scheduleCommand, scheduleFeed, fireDue } from "../lib/schedules";
import { reportExcel } from "../lib/report-excel";
import { evidenceErrors, template } from "../lib/gate";
import type { ReportIndex } from "../lib/engine";

test("模拟灰度 A + B，限次定时、独立材料、公开证据及发布隔离", async (t) => {
  const { p, save, c, id, data, enqueue, report, state } = await fixture(
    t,
    cloudCases,
    "cloud_acp",
    2,
  );
  const { handle, obs } = cloudMock(solve);
  state.onApi = handle;
  const binding = (await health(p, c)).binding!;
  assert.ok(binding.simulated);
  await certify(p, id, {
    account: binding.account,
    generation: binding.generation,
    capabilities: ["text", "controlled", "batch", "timed_pilot"],
    evidence: { P1: "mock", P2: "mock", P3: "mock", P4: "mock", P5: "mock" },
  });
  await enqueue();
  async function complete(count: number) {
    for (let i = 0; i < count; i++) {
      await drain(p);
      assert.equal(await runAuto(p), true);
    }
    const r = await report();
    const wb = r.workbuddy;
    assert.ok(wb?.version === 2 && wb.simulated);
    assert.equal(wb.automaticPassed, count);
    assert.equal(wb.interventions, 0);
    assert.deepEqual(evidenceErrors(template(r), r), ["ASSISTED_DESKTOP"]);
    const index = (await load("local", r.id, "index")) as ReportIndex;
    assert.deepEqual(index.workbuddy, wb);
    const safe = {
      source: "EvalKit isolated simulation",
      summary: wb,
      results: r.trials.map((t) => ({
        id: t.caseId,
        attempt: t.attempt,
        outcome: t.outcome,
        passed: t.passed,
        proof: t.workbuddy,
        trace: t.trace,
      })),
    };
    const json = JSON.stringify(safe, null, 2);
    assert.doesNotMatch(json, /fixture-ticket|fixture-access|fixture-refresh|http:|207626166/);
    if (process.env.EVALKIT_WB_EXPORT_SIMULATION === "on") {
      const name = "doc/workbuddy/openapi-simulated-" + (count === 6 ? "a" : "b");
      writeFileSync(name + ".json", json + "\n");
      writeFileSync(name + ".xlsx", Buffer.from(await reportExcel([index])));
    }
    return wb;
  }
  const a = await complete(6);
  const datasetId = await save("dataset", {
    name: "B",
    cases: [
      ...cloudCases.slice(0, 2),
      { ...cloudCases[2], taskEnvironment: { version: 1, template: "orders", variant: "b" } },
      { id: "WB-T04", input: "CHECK_TEXT 只回复 OK", expected: { answer: "OK" } },
    ],
  });
  const start = Date.now() + 1000;
  const spec = {
    type: "schedule",
    timing: { frequency: "once", minutes: 5, offset: 480, start, days: [] },
    policy: { mode: "all" },
    data: {
      type: "run",
      data: {
        ...data.data,
        datasetId,
        k: 1,
        name: "Simulated B",
        automation: { ...data.data.automation, maxTasks: 4 },
      },
    },
  };
  await assert.rejects(
    scheduleCommand(p, { ...spec, timing: { ...spec.timing, frequency: "daily" } }, start - 500),
  );
  const b = (await scheduleCommand(p, spec, start - 500)).plans[0];
  await assert.rejects(
    scheduleCommand(p, { type: "scheduleAction", action: "run", id: b.id, revision: b.revision }),
  );
  await Promise.all([fireDue(p, start), fireDue(p, start)]);
  const second = await complete(4);
  assert.equal(second.trigger, "schedule");
  assert.equal(a.trigger, "experiment");
  assert.equal(obs.tasks.size, 10);
  assert.equal((await scheduleFeed(p)).notices[0].state, "completed");
  assert.equal((await historyPage(p, b.id, null)).rows[0].condition, undefined);
  await assert.rejects(scheduleCommand(p, spec, start - 500));
  assert.equal((await health(p, c)).canSchedule, false);
});
