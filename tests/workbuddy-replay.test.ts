import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import ExcelJS from "exceljs";
import { grade, recordSchema, summarize, type Run } from "../lib/engine";
import { parseExcel } from "../lib/case-excel";
import { randomUUID } from "node:crypto";
import { coverage, refSchema, requestSchema } from "../lib/workbuddy/contracts";
import { observed, operate, environmentFor, type Call } from "../lib/workbuddy/environments";

const folder = "doc/workbuddy/connector-";
test("桌面领取真机样本 · 重算九条结论并交叉核对 Excel、任务引用和费用来源", async () => {
  const pilot: Run[] = JSON.parse(readFileSync(folder + "pilot.json", "utf8"));
  const batch: Run = JSON.parse(readFileSync(folder + "report.json", "utf8"));
  const cases = await parseExcel(Uint8Array.from(readFileSync(folder + "cases.xlsx")).buffer);
  assert.deepEqual(cases, batch.dataset.cases);
  const refs = new Set<string>();
  for (const run of [...pilot, batch]) {
    assert.equal(run.source?.protocol, "workbuddy");
    assert.equal(run.workbuddy?.eligible, false);
    assert.equal(run.trials.length, run.dataset.cases.length * run.k);
    assert.deepEqual(coverage(run.trials), {
      decidable: run.stats.total,
      total: run.stats.total,
      passed: run.stats.passed,
    });
    const graded = run.trials.map((t, i) => {
      const c = run.dataset.cases[Math.floor(i / run.k)];
      const p = t.workbuddy!;
      assert.equal(t.caseId, c.id);
      assert.equal(t.attempt, (i % run.k) + 1);
      assert.equal(p.usage, "unknown");
      assert.equal(p.assisted, true);
      assert.equal(p.nativeTrace, false);
      assert.ok(!refs.has(refSchema.parse(p.ref)));
      refs.add(p.ref);
      const record = recordSchema.parse({
        caseId: t.caseId,
        attempt: t.attempt,
        ms: t.ms,
        trace: t.trace,
        traceMeta: t.traceMeta,
        outcome: t.outcome,
        cost: t.cost,
        tokens: t.tokens,
      });
      // Trajectory projection preserves only selected fields. Rebuild the sandbox from the
      // recorded arguments, cross-check each business response, then derive the outcome.
      const replay: Call[] = [];
      for (const call of t.trace) {
        const args = JSON.parse(call.args);
        const q = requestSchema.parse({
          version: 1,
          connectionId: run.source!.id,
          requestId: randomUUID(),
          lease: randomUUID(),
          ref: p.ref,
          type: "action",
          tool: call.tool,
          value: args.code ?? args.audience_id,
        });
        assert.ok(q.type === "action");
        const event = operate(q, replay, call.evidence!.startMs!);
        assert.equal(event.result, call.result);
        assert.equal(event.ok, call.ok);
        replay.push(event);
      }
      assert.deepEqual(
        observed(
          environmentFor(c),
          replay,
          String(t.outcome.answer ?? t.outcome.decision),
          p.artifact,
        ),
        t.outcome,
      );
      const result = grade(c, record);
      assert.equal(result.passed, t.passed);
      assert.deepEqual(result.checks, t.checks);
      assert.equal(result.trajectory?.state, t.trajectory?.state);
      return result;
    });
    assert.deepEqual(JSON.parse(JSON.stringify(summarize(graded))), run.stats);
  }
  assert.equal(refs.size, 9);
  const book = new ExcelJS.Workbook();
  await book.xlsx.readFile(folder + "report.xlsx");
  const tab = book.getWorksheet("WorkBuddy")!;
  assert.equal(tab.rowCount, 7);
  assert.equal(book.getWorksheet("版本对比")!.getCell("R2").value, null);
  assert.equal(book.getWorksheet("版本对比")!.getCell("T2").value, null);
  batch.trials.forEach((t, i) => {
    const r = tab.getRow(i + 2);
    assert.equal(r.getCell(3).value, t.workbuddy!.ref);
    assert.equal(r.getCell(9).value, t.ms);
    assert.equal(r.getCell(16).value, "不可放行");
    if (t.caseId === "WB-03") {
      assert.equal(r.getCell(14).value, 1600);
      assert.equal(r.getCell(15).value, t.workbuddy!.artifact!.sha256);
    }
  });
});
