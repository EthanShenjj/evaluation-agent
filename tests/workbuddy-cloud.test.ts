import test from "node:test";
import assert from "node:assert/strict";
import { fixture } from "./fixtures/workbuddy/auto";
import { cloudMock } from "./fixtures/workbuddy/cloud";
import { drain } from "../lib/jobs";
import { runAuto } from "../lib/workbuddy/worker";
import { reconcile } from "../lib/workbuddy/attempts";

test("云端授权、独立任务、ACP 分片与回放隔离、失效票据、审批和丢包", async (t) => {
  const { p, enqueue, current, report, state, control } = await fixture(t);
  const { handle, obs } = cloudMock();
  state.onApi = handle;
  const run = async () => {
    await enqueue();
    await drain(p);
    assert.equal(await runAuto(p), true);
    return current();
  };
  obs.expire = true;
  await run();
  const r = await report();
  assert.equal(r.trials[0].passed, true, JSON.stringify(r.trials[0]));
  assert.equal(r.trials[0].tokens, 42);
  assert.equal(r.workbuddy?.version, 2);
  assert.equal(obs.created.length, 1);
  assert.doesNotMatch(obs.created[0], /say OK/);
  assert.match([...obs.tasks.values()][0][0], /say OK/);
  assert.doesNotMatch(
    JSON.stringify(r),
    /fixture-ticket|fixture-access|私密思考|历史内容|2076261663968759808/,
  );
  obs.stop = "refusal";
  await run();
  assert.equal((await report()).trials[0].passed, false);
  obs.permission = true;
  const blocked = await run();
  assert.equal(obs.cancelled, 1);
  assert.equal(blocked.desktop?.state, "uncertain");
  await reconcile(p, blocked.desktop!.ref!, "ack");
  await control("resume");
  await report();
  obs.drop = true;
  obs.permission = false;
  const lost = await run();
  assert.equal(lost.desktop?.state, "uncertain");
  assert.equal(await runAuto(p), false);
  assert.equal(obs.created.length, 4);
  assert.ok(Array.from(obs.tasks.values()).every((x) => x.length === 1));
});
