import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import ExcelJS from "exceljs";
import { makeExcel, parseExcel } from "../lib/case-excel";
import { mergeCases } from "../lib/case-fields";
import { caseSchema, grade, type Case, type Run } from "../lib/engine";
import { datasets } from "../lib/examples";
import { load, mutate } from "../lib/store";
import { cleanupFixture } from "./cleanup";

const example: Case = {
  id: "001",
  input: "=测试\n第二行",
  reference: "不要夸大",
  judgeThreshold: 92,
  expected: { wait_hours: 72, flag: false, count: "003", empty: null, answer: "欢迎", blank: "" },
  operators: { answer: "contains", wait_hours: "gte" },
  required: ["save_canvas"],
  forbidden: ["publish_canvas"],
};
test("Excel 往返保留前导零、换行、空值、布尔、操作符与 Judge 设置", async () => {
  const cases = [example, ...datasets.flatMap((d) => d.cases)];
  const file = await makeExcel(cases);
  assert.deepEqual(await parseExcel(file), cases);
  assert.equal((await parseExcel(await makeExcel())).length, 2);
});
test("Excel 错误项不允许部分提交，拒绝公式、重复用例和孤立字段", async () => {
  const book = new ExcelJS.Workbook();
  await book.xlsx.load(await makeExcel([example]));
  const a = book.getWorksheet("评测用例")!,
    b = book.getWorksheet("预期结果")!;
  b.getCell("A2").value = "ghost";
  await assert.rejects(parseExcel(await book.xlsx.writeBuffer()), /预期结果.*第 2 行.*ghost/);
  b.getCell("A2").value = "001";
  a.getCell("A3").value = "001";
  await assert.rejects(parseExcel(await book.xlsx.writeBuffer()), /第 3 行.*重复/);
  a.getCell("A3").value = null;
  a.getCell("B2").value = { formula: "1+2", result: 3 };
  await assert.rejects(parseExcel(await book.xlsx.writeBuffer()), /公式/);
  assert.throws(() => mergeCases([example], [example], false), /已存在/);
  const updated = { ...example, input: "修改" };
  assert.deepEqual(mergeCases([example], [updated], true), [updated]);
});
test("评分严格区分数值类型，安全字段不可放宽", () => {
  const r = {
    caseId: "001",
    attempt: 1,
    ms: 20,
    cost: 0,
    tokens: 0,
    outcome: { ...example.expected, wait_hours: 74, answer: "欢迎回来" },
    trace: [{ tool: "save_canvas", ok: true, args: "", result: "ok" }],
  };
  assert(grade(example, r).passed);
  assert(!grade(example, { ...r, outcome: { ...r.outcome, wait_hours: "74" } }).passed);
  assert(!grade(example, { ...r, outcome: { ...r.outcome, answer: "再见" } }).passed);
  assert(!caseSchema.safeParse({ ...example, operators: { flag: "gt" } }).success);
  assert(
    !caseSchema.safeParse({ ...example, expected: { status: "draft" }, operators: { status: "neq" } })
      .success,
  );
  assert(!caseSchema.safeParse({ ...example, operators: { missing: "eq" } }).success);
});
test("用例版本保留旧报告，拒绝并发覆盖，空集停用，可复测历史版", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "evalkit-storage-"));
  process.env.EVAL_DATA_DIR = dir;
  t.after(async () => {
    await cleanupFixture(dir);
    delete process.env.EVAL_DATA_DIR;
    rmSync(dir, { recursive: true, force: true });
  });
  const action = (type: string, data: unknown, id?: string) => mutate("local", { type, data, id });
  const item = { ...example, judgeThreshold: undefined };
  const agentId = (await action("agent", { name: "A", version: "v1", model: "test" })).id;
  const datasetId = (await action("dataset", { name: "D", cases: [item] })).id;
  const data = {
    datasetId,
    agentId,
    k: 1,
    mode: "import",
    name: "baseline",
    records: [
      {
        caseId: "001",
        attempt: 1,
        outcome: { ...item.expected, answer: "欢迎回来", wait_hours: 73 },
        trace: [{ tool: "save_canvas", ok: true, args: "", result: "ok" }],
        ms: 10,
        tokens: 1,
        cost: 0,
      },
    ],
  };
  const reportId = (await action("run", data)).id;
  const before = (await load("local", reportId)) as Run;
  assert.equal(before.stats.passed, 1);
  const change = () => action("reviseDataset", { name: "D", cases: [] }, datasetId);
  const [x, y] = await Promise.allSettled([change(), change()]);
  assert.notEqual(x.status, y.status);
  const head = await load("local");
  assert("datasets" in head);
  assert.equal(head.datasets.filter((d) => d.name === "D").length, 1);
  assert.equal(head.datasets[0].version, 2);
  await assert.rejects(action("run", { ...data, datasetId: head.datasets[0].id }), /空评测集/);
  assert.deepEqual(await load("local", reportId), before);
  const result = await action("run", data);
  assert.equal(((await load("local", result.id)) as Run).stats.passed, 1);
});
