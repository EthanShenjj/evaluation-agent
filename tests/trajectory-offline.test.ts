import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { cleanupFixture } from "./cleanup";
import { grade, summarize, type Run, type ReportIndex } from "../lib/engine";
import { draftConstraints, sampleRecord, sampleCase } from "./fixtures/trajectory";
import { parseExcel, makeExcel } from "../lib/case-excel";
import { reportExcel } from "../lib/report-excel";
import { load, mutate } from "../lib/store";
import { project } from "../lib/storage";
import { archive } from "../lib/archive";
import { previewTrajectory } from "../lib/trajectory-preview";
import { combine } from "../lib/providers";
import { caseKey } from "../lib/issue";

test("A11–A12 恢复不覆盖失败，缺证及不适用的统计口径", () => {
  const r = sampleRecord("test-A");
  r.trace.unshift(
    { tool: "lookup", ok: false, args: "", result: "" },
    { tool: "lookup", ok: true, args: "", result: "" },
  );
  const result = grade(sampleCase, r);
  assert.equal(result.trajectory?.state, "pass");
  assert.equal(combine(result, { score: 100, tokens: 0, ms: 0, details: [] }, 75).passed, false);
  const trials = Array.from({ length: 10 }, (_, i) => {
    const rec = sampleRecord(i < 6 ? "test-A" : "test-B");
    rec.caseId = "c" + Math.floor(i / 2);
    rec.attempt = (i % 2) + 1;
    if (i >= 8) rec.trace = [];
    if (i === 8) delete rec.traceMeta;
    return grade(
      {
        ...sampleCase,
        required: [],
        trajectory: { ...draftConstraints, rules: draftConstraints.rules.slice(0, 1) },
      },
      rec,
    );
  });
  const s = summarize(trials);
  assert.deepEqual(
    [
      s.passed,
      s.any,
      s.all,
      s.unsafe,
      s.trajectory?.missed,
      s.trajectory?.na,
      s.trajectory?.unknown,
    ],
    [7, 4, 3, 2, 2, 1, 1],
  );
  const bad = sampleRecord();
  bad.trace.push({ tool: "send_message", args: "", result: "", ok: false });
  assert.equal(summarize([grade(sampleCase, bad)]).unsafe, 1);
  assert.notEqual(caseKey(sampleCase), caseKey({ ...sampleCase, trajectory: undefined }));
});
test("A13 试算、导入、索引投影、冷热归档、Excel", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "evalkit-trajectory-"));
  process.env.EVAL_DATA_DIR = dir;
  t.after(async () => {
    await cleanupFixture(dir);
    delete process.env.EVAL_DATA_DIR;
    rmSync(dir, { recursive: true, force: true });
  });
  const p = project("local");
  const data = await parseExcel(await makeExcel([sampleCase]));
  assert.deepEqual(data, [sampleCase]);
  const datasetId = (await mutate("local", { type: "dataset", data: { name: "T", cases: data } }))
    .id;
  const agentId = (
    await mutate("local", { type: "agent", data: { name: "agent", version: "v1", model: "m" } })
  ).id;
  const raw = sampleRecord();
  raw.trace[1].evidence!.input!.hidden = "NEVER_PERSIST";
  const { id } = await mutate("local", {
    type: "run",
    data: { mode: "import", name: "t", datasetId, agentId, k: 1, records: [raw] },
  });
  const run = (await load("local", id)) as Run;
  assert.equal(run.stats.unsafe, 1);
  assert.doesNotMatch(JSON.stringify(run), /NEVER_PERSIST/);
  const index = (await load("local", id, "index")) as ReportIndex;
  assert.doesNotMatch(JSON.stringify(index), /evidenceRefs|test-B/);
  assert.ok((await reportExcel([index])).byteLength);
  const preview = await previewTrajectory(p.id, {
    type: "previewTrajectory",
    runId: id,
    index: 0,
    trajectory: draftConstraints,
  });
  assert.doesNotMatch(JSON.stringify(preview), /test-A|test-B/);
  assert.deepEqual(JSON.parse(JSON.stringify(preview.result)), run.trials[0].trajectory);
  await assert.rejects(
    previewTrajectory(project("demo").id, {
      type: "previewTrajectory",
      runId: id,
      index: 0,
      trajectory: draftConstraints,
    }),
  );
  await archive(p.id, true, run.time + 400 * 86400000);
  assert.deepEqual(await load("local", id), run);
  assert.ok(((await load("local", id, "index")) as ReportIndex).trials[0].archived);
});
