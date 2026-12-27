import test from "node:test";
import assert from "node:assert/strict";
import { fixture } from "./fixtures/workbuddy/auto";
import { cloudMock } from "./fixtures/workbuddy/cloud";
import { drain, jobs, jobCommand } from "../lib/jobs";
import { load } from "../lib/store";
import { runAuto } from "../lib/workbuddy/worker";
import { disconnect } from "../lib/workbuddy/oauth";
import { fireDue, scheduleFeed, scheduleCommand } from "../lib/schedules";
import { compatible } from "../lib/experiments";
import { reportExcel } from "../lib/report-excel";
import type { Run, ReportIndex } from "../lib/engine";
test("定时去重、重叠跳过、失败重试、失效停用与同轮普通实验", async (t) => {
  const { p, data, id, state, origin, save, report } = await fixture(t);
  const start = Date.now() + 1000;
  const spec = {
    type: "schedule",
    timing: { frequency: "interval", minutes: 1, start, days: [], offset: 480 },
    policy: { mode: "all" },
    data,
  };
  const plan = (await scheduleCommand(p, spec, start - 100)).plans[0];
  let answer = "wrong";
  const cloud = cloudMock(() => answer);
  state.onApi = cloud.handle;
  await Promise.all([fireDue(p, start), fireDue(p, start)]);
  assert.equal((await jobs(p)).length, 1);
  await drain(p);
  await fireDue(p, start + 60000);
  assert.equal((await scheduleFeed(p)).plans[0].skipped, 1);
  await runAuto(p);
  const r = await report();
  assert.ok(r.workbuddy?.version === 2 && r.workbuddy.trigger === "schedule");
  assert.equal(r.trials[0].passed, false);
  assert.ok(
    (await reportExcel([(await load("local", r.id, "index")) as ReportIndex])).byteLength > 1000,
  );
  await assert.rejects(
    jobCommand(p, { type: "enqueue", data: { type: "retry", id: r.id } }),
    /确认/,
  );
  await jobCommand(p, {
    type: "enqueue",
    data: { type: "retry", id: r.id, automation: data.data.automation },
  });
  answer = "OK";
  await drain(p);
  await runAuto(p);
  const retry = await report();
  assert.equal(retry.trials[0].passed, true);
  assert.equal(compatible(r, retry), false);
  await disconnect(p, id);
  await assert.rejects(
    scheduleCommand(p, {
      type: "scheduleAction",
      id: plan.id,
      revision: plan.revision,
      action: "run",
    }),
    /授权/,
  );
  const connectionId = await save("connection", {
    name: "ordinary",
    protocol: "http",
    model: "m",
    url: origin,
  });
  const agentId = await save("agent", { name: "normal", model: "m", version: "v1", connectionId });
  const normal = await scheduleCommand(
    p,
    {
      ...spec,
      data: { ...data, data: { ...data.data, automation: undefined, name: "ordinary", agentId } },
    },
    start + 119000,
  );
  assert.equal(normal.plans.length, 2);
  state.onApi = (_u, _body, res) => {
    res.end(JSON.stringify({ outcome: { answer: "OK" }, trace: [], tokens: 1, cost: 0 }));
  };
  await fireDue(p, start + 120000);
  await drain(p);
  const feed = await scheduleFeed(p);
  assert.equal(feed.plans.find((x) => x.id === plan.id)?.enabled, false);
  assert.ok(feed.notices.some((n) => n.state === "paused" && n.planId === plan.id));
  const ordinary = (await jobs(p)).find((j) => j.name === "ordinary")!;
  assert.equal(ordinary.state, "completed");
  assert.ok(((await load("local", ordinary.versions[0].reportId)) as Run).trials[0].passed);
});
