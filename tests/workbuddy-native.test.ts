import test from "node:test";
import assert from "node:assert/strict";
import { tmpdir } from "node:os";
import { fixture } from "./fixtures/workbuddy/auto";
import { cloudMock } from "./fixtures/workbuddy/cloud";
import { cloudCases, nativeCase } from "../lib/workbuddy/samples";
import { workbook } from "../scripts/workbuddy/connector/workbook.mjs";
import { drain } from "../lib/jobs";
import { runAuto } from "../lib/workbuddy/worker";
const rows = [
  { region: "A", count: 2, amount: 1300 },
  { region: "B", count: 1, amount: 300 },
];

test("原生工作簿需从同会话取回字节，口头声称不通过", async (t) => {
  const { p, enqueue, report, state } = await fixture(t, [nativeCase]);
  const { handle, obs } = cloudMock(() => "已交付");
  state.onApi = handle;
  for (const valid of [true, false]) {
    obs.asset = valid ? await workbook("WB-1234567812345678", rows, tmpdir()) : undefined;
    await enqueue();
    await drain(p);
    await runAuto(p);
    const r = await report();
    assert.equal(r.trials[0].passed, valid, JSON.stringify(r.trials[0]).slice(0, 600));
  }
});
