import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cleanupFixture } from "./cleanup";
import { initialize, project, storage, readRun, readTrial, bucket } from "../lib/storage";
import { load, mutate } from "../lib/store";
import { archive, usage } from "../lib/archive";
import { dayMs, defaults } from "../lib/retention";
import { compact, type ReportIndex, type Run } from "../lib/engine";
import { sampleRuns } from "../lib/examples";

test("归档分批处理、自动和手动策略、长期保留与无损导出", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "evalkit-storage-"));
  process.env.EVAL_DATA_DIR = dir;
  const p = project("local");
  t.after(async () => {
    await cleanupFixture(dir);
    delete process.env.EVAL_DATA_DIR;
    rmSync(dir, { recursive: true, force: true });
  });
  const run: Run = JSON.parse(JSON.stringify(sampleRuns(new Date())[0]));
  const at = (age: number) => run.time + age * dayMs;
  const first = run.trials[0];
  first.passed = true;
  first.spans = [
    {
      traceId: "ab".repeat(16), spanId: "01".repeat(8), name: "example",
      kind: "agent", status: "ok", startTime: 10, endTime: 55, output: {answer: "ok"},
    },
  ];
  first.debugLog = "调试内容";
  first.media = ["data:image/png;base64,AAA"];
  first.judge = { score: 98, details: [{ name: "准确", score: 4, reason: "通过" }], tokens: 20, ms: 14 };
  run.trials[1].passed = false;
  run.trials[2].review = { decision: "认可", note: "复核" };
  await initialize(p, {
    state: {
      datasets: [run.dataset],
      agents: [run.agent],
      connections: [],
      rubrics: [],
      runs: [compact(run)],
    },
    hash: "xyz",
    read: () => run,
  });
  await mutate("local", { type: "pin", id: run.id, index: 3, pinned: true });
  await assert.rejects(mutate("local", { type: "policy", data: { ...defaults, success: 0 } }));
  assert.equal((await usage(p.id, at(6))).due.logs, 0);
  assert.equal((await usage(p.id, at(7))).due.logs, 1);
  assert.equal((await archive(p.id, false, at(7)))?.logs, 1);
  assert.deepEqual(await readTrial(p.id, run.id, 0), first);
  assert.equal((await usage(p.id, at(30) - 1)).due.traces, 0);
  const planned = await usage(p.id, at(30));
  assert.equal(planned.protected, 2);
  assert.equal(planned.due.media, 1);
  assert.ok(planned.due.traces > 0);
  const moved = await archive(p.id, false, at(30));
  assert.equal(moved?.traces, planned.due.traces);
  assert.equal(moved?.media, 1);
  assert.deepEqual(await readRun(p.id, run.id, false), run);
  const cold = (await load("local", run.id, "index")) as ReportIndex;
  assert(!("spans" in cold.trials[0]));
  assert.ok(cold.trials[0].archived && !cold.trials[1].archived && cold.trials[3].pinned);
  assert.equal((await archive(p.id, false, at(179)))?.runs, 0);
  assert.ok((await archive(p.id, false, at(180)))!.traces > 0);
  await mutate("local", { type: "policy", data: { ...defaults, enabled: false } });
  assert.equal(await archive(p.id, false, at(365)), undefined);
  assert.equal((await usage(p.id, at(365))).due.scores, run.trials.length - 2);
  const result = await archive(p.id, true, at(365));
  assert.equal(result?.scores, run.trials.length - 2);
  assert.equal(result?.failed, 0);
  assert.deepEqual(await readRun(p.id, run.id, false), run);
  const index = (await readRun(p.id, run.id, true)) as ReportIndex;
  assert.equal(index.trials[0].judge?.score, 98);
  assert.equal(index.trials[2].scoreArchived, false);
  assert.deepEqual(await readTrial(p.id, run.id, 0), first);
  const info = await usage(p.id, at(366));
  assert.equal(info.archived, run.trials.length - 2);
  assert.equal(info.pending, 0);
  assert.ok(info.cold > 0 && info.hot > 0 && info.database > 0);
  const { s3 } = storage();
  const keys = [];
  for await (const o of s3.listObjectsV2(bucket, p.id + "/", true)) keys.push(o.name);
  assert.equal(keys.length, 2);
  await mutate("local", { type: "pin", id: run.id, index: 3, pinned: false });
  await mutate("local", { type: "policy", data: defaults });
  assert.equal((await archive(p.id, false, at(366)))?.traces, 1);
  assert.deepEqual(await readRun(p.id, run.id, false), run);
});
