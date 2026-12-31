import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import ExcelJS from "exceljs";
import { load, mutate } from "../lib/store";
import type { ReportIndex, Workspace } from "../lib/engine";
import { caseResults, type Progress } from "../lib/experiments";
import { reportExcel } from "../lib/report-excel";
import { cleanupFixture } from "./cleanup";

test("批次预检、流式进度、用例对比、失败重试、Excel 和中断保留", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "evalkit-live-"));
  process.env.EVAL_DATA_DIR = dir;
  const calls: string[] = [];
  let fixed = false;
  const server = createServer(async (req, res) => {
    let text = "";
    for await (const chunk of req) text += chunk;
    const { version, attempt } = JSON.parse(text);
    calls.push(version + "-" + attempt);
    res.setHeader("content-type", "application/json");
    if (!fixed && version === "b" && attempt === 2) {
      res.writeHead(503);
      res.end("{}");
      return;
    }
    res.end(JSON.stringify({ outcome: { ok: true }, trace: [], tokens: 10, cost: 0.1 }));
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
    const result = await mutate("local", { type, data });
    assert(result.id);
    return result.id;
  }
  const connectionId = await save("connection", {
    name: "fixture",
    model: "test",
    url: "http://127.0.0.1:" + addr.port,
    protocol: "http",
  });
  const a = await save("agent", { name: "mail", model: "test", version: "a", connectionId });
  const b = await save("agent", { name: "mail", model: "test", version: "b", connectionId });
  const datasetId = await save("dataset", {
    name: "d",
    cases: [{ id: "001", input: "=1+1", expected: { ok: true } }],
  });
  const data = { name: "run", mode: "live", k: 2, agentIds: [a, b], datasetId };
  for (const agentIds of [[a, a], [a, "missing"], [a]])
    await assert.rejects(save("batch", { ...data, agentIds }));
  assert.deepEqual(calls, []);
  const events: Progress[] = [];
  const result = await mutate("local", { type: "batch", data }, undefined, (_d, _t, e) =>
    events.push(e),
  );
  assert(result.ids);
  const read = async (id: string) => (await load("local", id, "index")) as ReportIndex;
  const [base, other] = await Promise.all(result.ids.map(read));
  assert.equal(base.batch?.id, other.batch?.id);
  assert.equal(other.batch?.index, 1);
  assert.deepEqual(calls, ["a-1", "a-2", "b-1", "b-2"]);
  assert.deepEqual(
    events.filter((e) => e.stage === "执行").map((e) => e.done),
    [0, 1, 2, 3],
  );
  assert.equal(events.at(-1)?.failed, 1);
  assert.equal(events.at(-1)?.done, 4);
  assert.equal(caseResults([base, other])[0].regressed, true);
  await assert.rejects(mutate("local", { type: "retry", id: base.id }));
  await mutate("local", { type: "reviseDataset", id: datasetId, data: { name: "d", cases: [] } });
  fixed = true;
  const retry = await mutate("local", { type: "retry", id: other.id });
  assert(retry.id);
  const after = await read(retry.id);
  assert.equal(after.stats.passed, 2);
  assert.equal(after.dataset.id, datasetId);
  assert.equal((await read(other.id)).stats.passed, 1);
  assert.deepEqual(after.retry, { of: other.id, indices: [1] });
  assert.deepEqual(after.trials[0], other.trials[0]);
  assert.deepEqual(calls.slice(4), ["b-2"]);
  const book = new ExcelJS.Workbook();
  await book.xlsx.load(await reportExcel([base, other, after]));
  assert.equal(book.getWorksheet("版本对比")?.getCell("G3").value, -0.5);
  assert.equal(book.getWorksheet("版本对比")?.getCell("D3").value, "b");
  assert.equal(book.getWorksheet("版本对比")?.getCell("AE3").value, "test");
  assert.equal(book.getWorksheet("执行明细")?.getCell("U7").value, "test");
  assert.equal(book.getWorksheet("用例对比")?.getCell("B2").value, "=1+1");
  assert.equal(book.getWorksheet("执行明细")?.rowCount, 7);
  assert.equal(book.getWorksheet("执行明细")?.getCell("T7").value, "是");
  await assert.rejects(reportExcel([base, { ...after, k: 1 }]));
  const controller = new AbortController();
  await assert.rejects(
    mutate(
      "local",
      { type: "batch", data: { ...data, name: "partial" } },
      controller.signal,
      (_d, _t, e) => {
        if (e.stage === "已保存") controller.abort();
      },
    ),
  );
  const workspace = (await load("local")) as Workspace;
  assert.equal(workspace.runs.filter((r) => r.name === "partial").length, 1);
});
