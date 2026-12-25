import { cleanupFixture } from "./cleanup";
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { compact, type Run, type Workspace, type ReportIndex } from "../lib/engine";
import { sampleRuns } from "../lib/examples";
import { initialize, storage, project, readRun, readTrial } from "../lib/storage";
import { load, mutate } from "../lib/store";

test("迁移校验、独立范围读取、跨项目隔离和并发复核", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "evalkit-storage-"));
  process.env.EVAL_DATA_DIR = root;
  const p = project("local");
  const { db, s3 } = storage();
  t.after(async () => {
    await cleanupFixture(root);
    delete process.env.EVAL_DATA_DIR;
    rmSync(root, { recursive: true, force: true });
  });
  const run: Run = JSON.parse(JSON.stringify(sampleRuns(new Date())[0]));
  run.trials[0].review = { decision: "认可", note: "原始复核" };
  const state: Workspace = {
    agents: [run.agent],
    datasets: [run.dataset],
    connections: [],
    rubrics: [],
    runs: [compact(run)],
  };
  const original = { state, hash: "source-1", read: () => run };
  mkdirSync(p.dir);
  writeFileSync(join(p.dir, "workspace.json"), JSON.stringify(state));
  await assert.rejects(load("local"), /storage:migrate/);
  // Introduce a workspace discrepancy after the object write to exercise rollback.
  await assert.rejects(
    initialize(p, { ...original, state: { ...state, runs: [{ ...state.runs[0], name: "错误摘要" }] } }),
    /不一致/,
  );
  assert.equal((await db.query("SELECT 1 FROM ek_spaces WHERE space=$1", [p.id])).rowCount, 0);
  assert.equal(await initialize(p, original), true);
  assert.deepEqual(await load("local", run.id), run);
  const table = (await load("local", run.id, "index")) as ReportIndex;
  assert.equal(table.trials.length, run.trials.length);
  assert.ok(
    !("trace" in table.trials[0]) && !("outcome" in table.trials[0]) && !("checks" in table.trials[0]),
  );
  for (const i of [0, 3, run.trials.length - 1])
    assert.deepEqual(await readTrial(p.id, run.id, i), run.trials[i]);
  await assert.rejects(readTrial(project("demo").id, run.id, 0), /不存在/);
  await assert.rejects(readTrial(p.id, run.id, run.trials.length), /不存在/);
  const key = async () =>
    (await db.query("SELECT object_key FROM ek_runs WHERE space=$1", [p.id])).rows[0].object_key;
  const object = await key();
  const { etag } = await s3.statObject("evalkit-traces", object);
  await Promise.all(
    [0, 1].map((index) =>
      mutate("local", { type: "review", id: run.id, index, decision: "异议", note: "复核" + index }),
    ),
  );
  assert.equal(await initialize(p, original), false);
  await assert.rejects(initialize(p, { ...original, hash: "source-2" }), /已变更/);
  const result = await readRun(p.id, run.id, false);
  for (const i of [0, 1]) assert.equal(result.trials[i].review?.note, "复核" + i);
  assert.equal(await key(), object);
  assert.equal((await s3.statObject("evalkit-traces", object)).etag, etag);
  assert.deepEqual(result.stats, run.stats);
});
