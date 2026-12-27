import test from "node:test";
import assert from "node:assert/strict";
import { fixture } from "./fixtures/workbuddy/auto";
import { storage } from "../lib/storage";
import { drain, jobCommand } from "../lib/jobs";
import { executeDue } from "../lib/workbuddy/dispatch";
import { reconcile } from "../lib/workbuddy/attempts";
test("自动调度并发互斥、预算、恢复遗留意图和迟到回执", async (t) => {
  const { p, enqueue, current, data, control, report } = await fixture(t);
  await assert.rejects(
    jobCommand(p, {
      type: "enqueue",
      data: { ...data, data: { ...data.data, automation: undefined } },
    }),
    /确认/,
  );
  await enqueue();
  await drain(p);
  const j = await current();
  assert.equal(j.state, "waiting_external");
  await assert.rejects(enqueue(), /已有/);
  await control("pause");
  assert.equal(await executeDue(p, async () => assert.fail()), false);
  await control("resume");
  const db = storage().db;
  let sent = 0;
  const claim = () =>
    executeDue(p, async (ctx) => {
      await ctx.intent("create", 0, {});
      sent++;
      await db.query("UPDATE ek_wb_auto_attempts SET until_ms=0 WHERE ref=$1", [ctx.ref]);
    });
  await Promise.all([claim(), claim()]);
  await executeDue(p, async () => assert.fail());
  assert.equal(sent, 1);
  assert.equal((await current()).desktop?.state, "uncertain");
  await assert.rejects(control("resume"), /核对/);
  await reconcile(p, j.desktop!.ref!, "ack");
  await control("resume");
  const r = await report();
  assert.equal(r.trials[0].workbuddy?.assisted, true);
  assert.equal(r.trials[0].passed, false);
  process.env.WORKBUDDY_DAILY_TASKS = "1";
  await assert.rejects(enqueue(), /预算/);
  process.env.WORKBUDDY_DAILY_TASKS = "20";
  await enqueue();
  await drain(p);
  await executeDue(p, async (ctx) => {
    await ctx.intent("create", 0, {});
    await control("cancel");
    await assert.rejects(ctx.confirm("create", 0, "late"));
  });
  assert.equal((await current()).state, "cancelled");
  assert.equal((await current()).desktop?.state, "uncertain");
});
