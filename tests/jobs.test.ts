import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { setTimeout as wait } from "node:timers/promises";
import { jobs, jobCommand, drain } from "../lib/jobs";
import { project, storage } from "../lib/storage";
import { mutate, load } from "../lib/store";
import { cleanupFixture } from "./cleanup";
import type { Run } from "../lib/engine";

test("后台队列互斥、并发上限、暂停让位、恢复去重、取消与项目隔离", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "evalkit-live-"));
  process.env.EVAL_DATA_DIR = dir;
  const p = project("local"),
    calls: string[] = [];
  let max = 0,
    inflight = 0;
  const server = createServer(async (req, res) => {
    let text = "";
    for await (const chunk of req) text += chunk;
    const { version, attempt } = JSON.parse(text);
    calls.push(version + attempt);
    max = Math.max(max, ++inflight);
    await wait(180);
    inflight--;
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ outcome: { ok: version !== "C" || attempt !== 2 }, trace: [] }));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(async () => {
    server.close();
    await cleanupFixture(dir);
    rmSync(dir, { recursive: true, force: true });
    delete process.env.EVAL_DATA_DIR;
  });
  const addr = server.address();
  assert(addr && typeof addr !== "string");
  async function save(type: string, data: unknown) {
    const result = await mutate("local", { type, data, apiKey: "fixture-secret" });
    assert(result.id);
    return result.id;
  }
  const connectionId = await save("connection", {
    name: "fixture",
    model: "m",
    protocol: "http",
    url: "http://127.0.0.1:" + addr.port,
  });
  const agentIds = await Promise.all(
    ["A", "B", "C"].map((version) =>
      save("agent", { name: "x", model: "m", connectionId, version }),
    ),
  );
  const datasetId = await save("dataset", {
    name: "D",
    cases: [{ id: "001", input: "text", expected: { ok: true } }],
  });
  const enqueue = {
    type: "enqueue",
    concurrency: 2,
    data: { type: "batch", data: { agentIds, datasetId, k: 3, name: "x", mode: "live" } },
  };
  const control = (id: string, action: string) => jobCommand(p, { type: "job", id, action });
  await assert.rejects(jobCommand(p, { ...enqueue, concurrency: 5 }));
  const { job } = await jobCommand(p, enqueue);
  const second = await jobCommand(p, {
    type: "enqueue",
    data: {
      type: "run",
      data: {
        mode: "import",
        k: 1,
        name: "import",
        datasetId,
        agentId: agentIds[0],
        records: [
          {
            outcome: { ok: true },
            trace: [],
            ms: 1,
            tokens: 0,
            cost: 0,
            attempt: 1,
            caseId: "001",
          },
        ],
      },
    },
  });
  const third = await jobCommand(p, enqueue);
  await control(third.job.id, "pause");
  await control(third.job.id, "cancel");
  await assert.rejects(control(third.job.id, "resume"));
  await assert.rejects(jobCommand(project("demo"), { type: "job", id: job.id, action: "cancel" }));
  const worker = drain(p);
  for (let n = 0; n < 200 && calls.length < 2; n++) await wait(10);
  await drain(p);
  assert.equal((await control(job.id, "pause")).job.state, "pausing");
  await worker;
  const list = await jobs(p);
  assert.equal(list.find((j) => j.id === second.job.id)?.state, "completed");
  const paused = list.find((j) => j.id === job.id)!;
  assert.equal(paused.state, "paused");
  assert.deepEqual(
    paused.versions.map((v) => v.done),
    [1, 1, 0],
  );
  assert(!JSON.stringify(list).includes("fixture-secret"));
  await mutate("local", { type: "reviseDataset", id: datasetId, data: { name: "D", cases: [] } });
  await control(job.id, "resume");
  await Promise.all([drain(p), drain(p)]);
  const done = (await jobs(p)).find((j) => j.id === job.id)!;
  assert.equal(done.state, "completed");
  assert.equal(max, 2);
  assert.deepEqual(calls.sort(), ["A1", "A2", "A3", "B1", "B2", "B3", "C1", "C2", "C3"]);
  for (const [index, v] of done.versions.entries()) {
    const report = (await load("local", v.reportId)) as Run;
    assert.equal(report.batch?.index, index);
    assert.equal(report.dataset.id, datasetId);
    assert.equal(report.stats.total, 3);
  }
  const retry = await jobCommand(p, {
    type: "enqueue",
    data: { type: "retry", id: done.versions[2].reportId },
  });
  assert.equal(retry.job.each, 1);
  await drain(p);
  assert.equal(calls.length, 10);
  assert.equal(calls[9], "C2");
  assert.equal(
    (await storage().db.query("SELECT * FROM ek_job_steps WHERE space=$1", [p.id])).rowCount,
    0,
  );
  assert.equal(
    (
      await storage().db.query("SELECT * FROM ek_jobs WHERE space=$1 AND request IS NOT NULL", [
        p.id,
      ])
    ).rowCount,
    0,
  );
  const lost = await jobCommand(p, enqueue);
  await storage().db.query("UPDATE ek_jobs SET state='running' WHERE space=$1 AND id=$2", [
    p.id,
    lost.job.id,
  ]);
  await drain(p);
  assert.equal((await jobs(p))[0].state, "paused");
  assert.equal(calls.length, 10);
});
