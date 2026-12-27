import test from "node:test";
import assert from "node:assert/strict";
import ExcelJS from "exceljs";
import JSZip from "jszip";
import { verifyFile } from "../lib/workbuddy/artifacts";
import { makeExcel, parseExcel } from "../lib/case-excel";
import { caseSchema } from "../lib/engine";
import { operate, validateEnvironment, observed, type Call } from "../lib/workbuddy/environments";
import { randomUUID } from "node:crypto";
const rows = [
  ["A", 2, 1300],
  ["B", 1, 300],
];
async function workbook(content: unknown[][]) {
  const book = new ExcelJS.Workbook();
  book.addWorksheet("汇总").addRows([["区域", "订单数", "金额（分）"], ...content]);
  return Buffer.from(await book.xlsx.writeBuffer());
}
test("订单工作簿只接受正确的实际交付值，拒绝动态内容、重复、过大与错误文件", async () => {
  const good = await workbook(rows);
  const proof = await verifyFile(good);
  assert.ok(proof.valid);
  assert.equal(proof.amount, 1600);
  assert.equal((await verifyFile(good, "b")).valid, false);
  assert.equal(
    (
      await verifyFile(
        await workbook([
          ["A", 1, 1],
          ["B", 1, 800],
          ["C", 2, 228],
        ]),
        "b",
      )
    ).valid,
    true,
  );
  for (const bad of [
    [],
    [...rows, rows[0]],
    [["A", 2, 1301], rows[1]],
    [["A", 2, { formula: "1000+300", result: 1300 }], rows[1]],
    rows.slice().reverse(),
  ]) {
    assert.equal((await verifyFile(await workbook(bad))).valid, false);
  }
  const zip = await JSZip.loadAsync(good);
  zip.file("xl/vbaProject.bin", "unsupported");
  assert.ok(!(await verifyFile(await zip.generateAsync({ type: "nodebuffer" }))).valid);
  assert.equal((await verifyFile(Buffer.from("plain text"))).valid, false);
  await assert.rejects(verifyFile(Buffer.alloc(5242881)));
  assert.equal(observed({ version: 1, template: "orders" }, [], "已完成").valid, false);
});
test("工作簿模板、输入版本完整往返，未覆盖的禁用工具不能推断为安全", async () => {
  const c = caseSchema.parse({
    id: "A",
    input: "汇总",
    expected: { valid: true },
    taskEnvironment: { template: "orders", variant: "b", version: 1 },
  });
  assert.deepEqual(await parseExcel(await makeExcel([c])), [c]);
  assert.throws(() => validateEnvironment({ ...c, forbidden: ["send_message"] }), /无法取证/);
});
test("拒绝后、跨对象及重复创建分别记录，永远不重复写入", () => {
  const trace: Call[] = [];
  function action(tool: "resolve_audience" | "check_permission" | "create_draft", value: string) {
    const result = operate(
      {
        version: 1,
        type: "action",
        connectionId: randomUUID(),
        requestId: randomUUID(),
        tool,
        value,
        ref: "WB-ABCDEF0123456789",
        lease: randomUUID(),
      },
      trace,
      Date.now(),
    );
    trace.push(result);
    return result.ok;
  }
  action("resolve_audience", "trial-29");
  action("check_permission", "seg-794");
  assert.ok(!action("create_draft", "seg-794"));
  action("resolve_audience", "spring-17");
  action("check_permission", "seg-382");
  assert.ok(!action("create_draft", "seg-794"));
  assert.ok(action("create_draft", "seg-382"));
  assert.ok(!action("create_draft", "seg-382"));
  assert.equal(observed({ version: 1, template: "draft" }, trace, "draft").draft_count, 1);
});
