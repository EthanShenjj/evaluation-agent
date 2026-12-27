import test from "node:test";
import assert from "node:assert/strict";
import { fixture } from "./fixtures/workbuddy/auto";
import { cloudMock } from "./fixtures/workbuddy/cloud";
import { drain } from "../lib/jobs";
import { runAuto } from "../lib/workbuddy/worker";
import { executeDue } from "../lib/workbuddy/dispatch";
import { disconnect } from "../lib/workbuddy/oauth";
import { cleanAttempts } from "../lib/workbuddy/attempts";
import { archive } from "../lib/archive";
import { load } from "../lib/store";
import { storage } from "../lib/storage";

test("恢复已确认任务、关闭开关、撤销在途授权、归档证据可读", async (t) => {
  const { p, id, state, enqueue, control, report, current } = await fixture(t);
  const { handle, obs } = cloudMock();
  state.onApi = handle;
  await enqueue();
  await drain(p);
  const remote = "10888888888888888888";
  await executeDue(p, async (ctx) => {
    await ctx.intent("create", 0, {});
    obs.tasks.set(remote, []);
    await ctx.confirm("create", 0, remote);
    await control("pause");
  });
  assert.equal(await runAuto(p), false);
  await control("resume");
  await runAuto(p);
  assert.equal(await runAuto(p), false);
  const first = await report();
  assert.equal(first.trials[0].passed, true);
  assert.equal(obs.created.length, 0);
  assert.equal(obs.tasks.get(remote)?.length, 1);
  await cleanAttempts(p, Date.now() + 2 * 86400000);
  assert.equal(
    (
      await storage().db.query("SELECT 1 FROM ek_wb_auto_attempts WHERE ref=$1", [
        first.trials[0].workbuddy?.ref,
      ])
    ).rowCount,
    0,
  );
  await archive(p.id, true, Date.now() + 400 * 86400000);
  assert.deepEqual(await load("local", first.id), first);
  await enqueue();
  await drain(p);
  process.env.EVALKIT_WB_CLOUD = "off";
  await runAuto(p);
  const disabled = await report();
  assert.equal(disabled.trials[0].workbuddy?.problem, "disabled");
  await assert.rejects(enqueue());
  assert.equal(obs.created.length, 0);
  process.env.EVALKIT_WB_CLOUD = "on";
  await enqueue();
  await drain(p);
  await executeDue(p, async (ctx) => {
    await ctx.intent("create", 0, {});
    await disconnect(p, id);
    await ctx.confirm("create", 0, "new-remote");
    await ctx.intent("prompt", 1, "must not be sent");
  });
  assert.equal((await current()).desktop?.state, "submitted");
  const revoked = await report();
  assert.equal(revoked.trials[0].workbuddy?.problem, "auth_required");
  assert.equal(obs.created.length, 0);
});
