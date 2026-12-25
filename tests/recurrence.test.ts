import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { openProject, mutate } from "../lib/store";
import { jobs, drain } from "../lib/jobs";
import { scheduleCommand, scheduleFeed, fireDue } from "../lib/schedules";
import { type Timing } from "../lib/planning";
import { cleanupFixture } from "./cleanup";

const start = Date.UTC(2026, 11, 25, 16, 10);
const timing: Timing = { start, offset: 480, frequency: "interval", minutes: 5, days: [1, 3] };

test("多周期离线合并一次，回到原时间表并固定原评测集版本", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "evalkit-live-"));
  process.env.EVAL_DATA_DIR = dir;
  t.after(async () => {
    await cleanupFixture(dir);
    rmSync(dir, { recursive: true, force: true });
    delete process.env.EVAL_DATA_DIR;
  });
  const p = await openProject("demo");
  const name = "回归快照";
  const data = { name, cases: [{ id: "S01", input: "草稿", expected: { saved: true } }] };
  const datasetId = (await mutate("demo", { type: "dataset", data })).id;
  const request = {
    type: "run",
    data: { name, agentId: "agent00", datasetId, mode: "demo", k: 1 },
  };
  const schedule = { type: "schedule", data: request, timing, policy: { mode: "all" } };
  await scheduleCommand(p, schedule, start - 1);
  await mutate("demo", { type: "reviseDataset", id: datasetId, data: { name, cases: [] } });
  const late = start + 3 * 300000 + 34000;
  await fireDue(p, late);
  await drain(p);
  const first = await scheduleFeed(p);
  assert.equal(first.plans[0].nextAt, start + 4 * 300000);
  assert.equal(first.plans[0].lastJob?.info.scheduledAt, start);
  assert.equal(first.notices.length, 1);
  assert.equal(first.notices[0].state, "completed");
  await fireDue(p, late);
  assert.equal((await jobs(p)).length, 1);
  await fireDue(p, start + 4 * 300000);
  await drain(p);
  const second = await scheduleFeed(p);
  assert.equal(second.notices.length, 2);
  assert.equal(second.notices[0].results[0].total, 1);
  assert.notEqual(first.notices[0].jobId, second.notices[0].jobId);
  assert.equal(second.plans[0].nextAt, start + 5 * 300000);
});
