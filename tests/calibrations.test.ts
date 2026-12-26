import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { once } from "node:events";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cleanupFixture } from "./cleanup";
import { mutate, openProject } from "../lib/store";
import { readRun, workspace } from "../lib/storage";
import { scheduleCommand, scheduleFeed } from "../lib/schedules";
import { archive } from "../lib/archive";
import { dayMs } from "../lib/retention";
import {
  calibrationCommand,
  calibrationQuery,
  calibrationList,
  calibrationDetail,
  calibrationItem,
  CalibrationConflict,
} from "../lib/calibrations";
import type { Preview } from "../lib/calibration";

test("校准任务隔离、无提示标注、归档、验证组和原始报告保护", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "evalkit-live-"));
  process.env.EVAL_DATA_DIR = dir;
  let calls = 0;
  const server = createServer(async (req, res) => {
    calls++;
    for await (const _ of req) {
      /* drain */
    }
    res.setHeader("Content-Type", "application/json");
    const scores = [{ name: "质量", score: 3, reason: "机器依据" }];
    res.end(
      JSON.stringify(
        req.url === "/agent"
          ? {
              outcome: { answer: "欢迎回来" },
              trace: [],
              debugLog: "内部日志",
              media: ["机密附件"],
            }
          : { choices: [{ message: { content: JSON.stringify({ scores }) } }] },
      ),
    );
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(async () => {
    server.close();
    await cleanupFixture(dir);
    delete process.env.EVAL_DATA_DIR;
    rmSync(dir, { recursive: true, force: true });
  });
  const addr = server.address();
  assert(addr && typeof addr !== "string");
  const url = "http://127.0.0.1:" + addr.port;
  const p = await openProject("local"),
    other = await openProject("demo");
  async function save(type: string, data: unknown) {
    const r = await mutate("local", { type, data });
    assert(r.id);
    return r.id;
  }
  const connectionId = await save("connection", {
    name: "评审",
    model: "model",
    url: url + "/judge",
    protocol: "chat",
  });
  const agent = await save("connection", {
    name: "真实",
    model: "a",
    url: url + "/agent",
    protocol: "http",
  });
  const agentId = await save("agent", { name: "A", version: "1", connectionId: agent, model: "a" });
  const agentV2 = await save("agent", { name: "A", version: "2", connectionId: agent, model: "a" });
  const cases = ["A", "B", "C", "D"].map((id) => ({
    id,
    input: id,
    expected: {},
    reference: "准确",
  }));
  const datasetId = await save("dataset", { name: "旧版", cases });
  const rubricId = await save("rubric", {
    name: "标准",
    connectionId,
    dimensions: [{ name: "质量", weight: 1, description: "准确" }],
    threshold: 75,
  });
  const data = { agentId, datasetId, rubricId, k: 1, mode: "live", name: "实验" };
  const runId = await save("run", data);
  const imported = await save("run", {
    ...data,
    mode: "import",
    records: cases.map((c) => ({
      caseId: c.id,
      attempt: 1,
      outcome: { answer: "导入" },
      trace: [],
      tokens: 0,
      cost: 0,
      ms: 0,
    })),
  });
  await mutate("local", {
    type: "review",
    id: runId,
    index: 0,
    decision: "异议",
    note: "历史复核",
  });
  await scheduleCommand(p, {
    type: "schedule",
    data: {
      type: "batch",
      data: {
        name: data.name,
        datasetId,
        rubricId,
        k: 1,
        mode: "live",
        agentIds: [agentId, agentV2],
      },
    },
    baseline: { kind: "version", agentId, limits: { pass: 10 } },
    timing: { start: Date.now() + 3600000, frequency: "once", minutes: 5, days: [], offset: 480 },
    policy: { mode: "off" },
    webhook: "",
  });
  const plans = await scheduleFeed(p);
  await mutate("local", {
    type: "reviseDataset",
    id: datasetId,
    data: { name: "旧版", cases: [{ ...cases[0], input: "已更改" }] },
  });
  const original = await readRun(p.id, runId, false);
  const before = calls;
  const preview = new URLSearchParams({
    view: "calibrationPreview",
    id: runId,
    seed: "11",
    count: "4",
    reserve: "1",
  });
  const snap = (await calibrationQuery(p, preview)) as Preview;
  assert.equal(snap.reservedTrials, 1);
  const id = randomUUID();
  const cmd = {
    type: "createCalibration",
    id,
    runId,
    name: "月度",
    seed: 11,
    count: 4,
    reserve: 1,
  };
  const post = (body: unknown) => calibrationCommand(p, body);
  await Promise.all([post(cmd), post(cmd)]);
  assert.equal((await calibrationList(p)).rows.length, 1);
  await assert.rejects(post({ ...cmd, name: "其他" }), CalibrationConflict);
  await assert.rejects(post({ ...cmd, score: 80 }));
  await assert.rejects(calibrationDetail(other, id));
  await assert.rejects(calibrationItem(other, id, 1));
  await assert.rejects(calibrationCommand(other, cmd));
  assert.equal((await calibrationList(other)).rows.length, 0);
  const task = await calibrationDetail(p, id);
  assert.equal(task.state, "labeling");
  const ev = await calibrationItem(p, id, 0);
  assert.equal(ev.task.input, "A");
  assert.deepEqual(Object.keys(ev).sort(), ["outcome", "task", "trace"]);
  assert.doesNotMatch(
    JSON.stringify([task, ev]),
    /score|review|judge|held|passed|details|threshold|机器依据|历史复核|内部日志|机密附件|127\.0\.0\.1/i,
  );
  await archive(p.id, true, Date.now() + 400 * dayMs);
  assert.deepEqual(await calibrationQuery(p, preview), { ...snap, active: id });
  assert.equal((await calibrationItem(p, id, 2)).outcome.answer, "欢迎回来");
  const label = {
    type: "labelCalibration",
    id,
    index: 0,
    revision: 1,
    label: "fail",
    note: "  不完整  ",
    tag: "遗漏要求",
  };
  const submit = { type: "submitCalibration", id, revision: 1 };
  await assert.rejects(post(submit), /全部标注/);
  await assert.rejects(post({ ...label, note: " " }));
  await assert.rejects(post({ ...label, tag: "任意标签" }));
  const race = await Promise.allSettled([post(label), post(label)]);
  assert.equal(race.filter((r) => r.status === "fulfilled").length, 1);
  assert(race.some((r) => r.status === "rejected" && r.reason instanceof CalibrationConflict));
  assert.equal((await calibrationDetail(p, id)).items.find((x) => x.index === 0)?.note, "不完整");
  for (const index of [1, 2, 3]) await post({ ...label, index, label: "pass", note: "" });
  await assert.rejects(post(submit), CalibrationConflict);
  await post({ ...submit, revision: 5 });
  await assert.rejects(post({ ...label, revision: 2 }), CalibrationConflict);
  const analysis = await calibrationDetail(p, id);
  assert.equal(analysis.state, "analyzing");
  assert.equal(analysis.reviewed, 1);
  assert.equal(analysis.items.length, 3);
  const hidden = [0, 1, 2, 3].find((i) => !analysis.items.some((x) => x.index === i))!;
  await assert.rejects(calibrationItem(p, id, hidden), /可见/);
  assert.equal(
    (await calibrationItem(p, id, analysis.items[0].index)).details?.[0].reason,
    "机器依据",
  );

  const finalize = { type: "finalizeCalibration", id, revision: analysis.revision, candidate: 81 };
  const copy = { type: "saveCalibratedRubric", id, revision: analysis.revision, name: "校准后" };
  await assert.rejects(post(copy), /尚未确定/);
  await assert.rejects(post({ ...finalize, candidate: 75.5 }));
  await assert.rejects(post({ ...finalize, revision: 2 }), CalibrationConflict);
  await post(finalize);
  await assert.rejects(post({ ...finalize, candidate: 73 }), CalibrationConflict);
  const locked = await calibrationDetail(p, id);
  assert.equal(locked.state, "finalized");
  assert.equal(locked.candidate, 81);
  assert.equal(locked.result?.tuning.toFail.length, 3);
  assert.deepEqual(locked.result?.validation?.toFail, [hidden]);
  assert.equal((await calibrationItem(p, id, hidden)).details?.[0].reason, "机器依据");
  copy.revision = locked.revision;
  await assert.rejects(post({ ...copy, threshold: 55 }));
  await assert.rejects(post({ ...copy, name: "标准" }), /新名称/);
  assert.deepEqual(await calibrationDetail(p, id), locked);
  const [saved, again] = await Promise.all([post(copy), post(copy)]);
  assert.deepEqual(saved, again);
  const { rubrics } = await workspace(p.id);
  assert.equal(rubrics.length, 2);
  assert.equal(rubrics[1].threshold, 75);
  assert.equal(rubrics[1].id, rubricId);
  assert.deepEqual(saved, { id, savedId: rubrics[0].id });
  assert.deepEqual(rubrics[0], {
    ...rubrics[1],
    id: rubrics[0].id,
    threshold: 81,
    name: copy.name,
  });

  const second = randomUUID();
  await post({ ...cmd, id: second, runId: imported, count: 1, reserve: 0 });
  const idx = (await calibrationDetail(p, second)).items[0].index;
  await post({ ...label, id: second, index: idx, label: "unsure", note: "证据不足" });
  const finish = { ...submit, id: second, revision: 2 };
  assert.deepEqual(await post(finish), { id: second, needsConfirmation: true });
  await post({ ...finish, finishInsufficient: true });
  const insufficient = await calibrationDetail(p, second);
  assert.equal(insufficient.state, "finalized");
  assert.equal(insufficient.result?.reason, "insufficient");
  await assert.rejects(post({ ...copy, id: second, revision: insufficient.revision }), /尚未确定/);
  const unchanged = randomUUID();
  await post({ ...cmd, id: unchanged, count: 1, reserve: 0 });
  const single = await calibrationDetail(p, unchanged);
  await post({ ...label, id: unchanged, index: single.items[0].index });
  await post({ ...submit, id: unchanged, revision: 2 });
  await post({ ...finalize, id: unchanged, revision: 3, candidate: 75 });
  const kept = await calibrationDetail(p, unchanged);
  assert.equal(kept.state, "finalized");
  assert.equal(kept.reused, true);
  assert.equal(kept.result?.reason, "original");
  assert.equal(kept.result?.validation, undefined);
  await assert.rejects(post({ ...copy, id: unchanged, revision: 4 }), /尚未确定/);

  // Even a labeled holdout must stay hidden when no tuning decision was possible.
  const sparse = randomUUID();
  await post({ ...cmd, id: sparse });
  for (const index of [0, 1, 2, 3])
    await post({ ...label, id: sparse, index, label: index === hidden ? "pass" : "unsure" });
  await post({ ...submit, id: sparse, revision: 5, finishInsufficient: true });
  const incomplete = await calibrationDetail(p, sparse);
  assert.equal(incomplete.state, "finalized");
  assert.equal(incomplete.items.length, 3);
  await assert.rejects(calibrationItem(p, sparse, hidden), /可见/);

  for (let i = 0; i < 27; i++) await post({ ...cmd, id: randomUUID(), count: 1, reserve: 0 });
  const page = await calibrationList(p);
  assert.equal(page.rows.length, 30);
  assert(page.before);
  const older = await calibrationList(p, page.before);
  assert.equal(older.rows.length, 1);
  assert.equal(new Set([...page.rows, ...older.rows].map((t) => t.id)).size, 31);
  assert.equal(older.before, undefined);
  assert.deepEqual(await scheduleFeed(p), plans);
  assert.deepEqual(await readRun(p.id, runId, false), original);
  assert.equal(calls, before);
});
