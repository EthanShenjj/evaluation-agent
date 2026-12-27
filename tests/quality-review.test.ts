import assert from "node:assert/strict";
import test from "node:test";
import { hash } from "../lib/quality-evidence";
import { previewCleanup, cleanQuality } from "../lib/quality-retention";
import { storage } from "../lib/storage";
import { saveTraces } from "../lib/trace-store";
import { setup } from "./fixtures/quality-project";
import { qualityTrace } from "./fixtures/quality-traces";

test("复核名单在同一项目内隔离会话和修订", async (t) => {
  const { p, send, get, activate, tick, close } = await setup();
  t.after(close);
  const draw = (id: string, cohort = "random") => send("startQualityReview", { id, cohort });
  const read = (id: string) => get("qualityReviews", { id });
  const submit = (task: { id: string; resultId: string }) =>
    send("reviewQualityResult", {
      id: task.id, resultId: task.resultId, decision: "pass", reason: "证据核对",
    });
  const future = Date.now() + 91 * 86400000;
  const eligible = async () => (await previewCleanup(p.id, future)).eligible;
  const late = (traceId: string, key: string) =>
    saveTraces(p.id, [{ traceId, spans: [{
      spanId: key.repeat(16), name: "query", type: "tool", parentSpanId: "1000000000000000",
      status: "success", startMs: 1100, endMs: 1200,
    }] }]);

  await t.test("失效任务不锁定清理，刷新仅换本条证据，旧判定不被搬用", async () => {
    const { id } = await activate();
    const { traceId, spans } = qualityTrace(1);
    await saveTraces(p.id, [{ traceId, spans }]);
    await tick();
    await draw(id);
    const old = (await read(id)).task;
    assert.equal(await eligible(), 0);
    await late(traceId, "e");
    await assert.rejects(submit(old), /证据已变化/);
    await tick();
    const stale = await read(id);
    assert.equal(stale.task, undefined);
    assert.equal(stale.rows[0].renewable, true);
    assert.equal(await eligible(), 1);
    await draw(id);
    const current = (await read(id)).task;
    assert.equal(current.id, old.id);
    assert.notEqual(current.resultId, old.resultId);
    assert.equal(await eligible(), 0);
    await assert.rejects(submit(old), /证据已变化/);
    await submit(current);
    await late(traceId, "f");
    await tick();
    await assert.rejects(draw(id), /已固定/);
    assert.equal((await read(id)).rows[0].stale, true);
    assert.equal(await eligible(), 1);
    await cleanQuality(p, future);
    assert.equal(await eligible(), 0);
    await send("pauseQualityPolicy", { id });
  });

  function sample(n: number, held: boolean) {
    let i = 0;
    while ("012".includes(hash([p.id, "group" + i])[0]) !== held) i++;
    const { traceId, spans } = qualityTrace(n, 1);
    return { traceId, spans, sessionId: "group" + i };
  }
  await t.test("先抽风险样本，不得占用预留会话或再抽同一条随机样本", async () => {
    const { id } = await activate();
    await saveTraces(p.id, [sample(2, true), sample(3, true), sample(4, false)]);
    await tick();
    assert.equal((await draw(id, "risk")).count, 1);
    assert.equal((await draw(id)).count, 2);
    const first = (await read(id)).task;
    assert.equal(first.cohort, "risk");
    assert.equal(first.held, false);
    await submit(first);
    const second = (await read(id)).task;
    assert.equal(second.held, true);
    assert.notEqual(first.resultId, second.resultId);
    await send("pauseQualityPolicy", { id });
  });
  await t.test("先抽随机样本，阻止重复，并隔离历史交叉验证会话", async () => {
    const { id } = await activate();
    await saveTraces(p.id, [sample(5, true), sample(6, true), sample(7, false)]);
    await tick();
    assert.equal((await draw(id)).count, 3);
    await assert.rejects(draw(id, "risk"), /暂无可复核样本/);
    await submit((await read(id)).task);
    const held = (await read(id)).task;
    assert.equal(held.held, true);
    // Simulate a pre-fix decision already exposed in the risk list.
    await storage().db.query(
      `INSERT INTO ek_quality_reviews(space,id,result_id,version_id,cohort,held,selected,decision)
       VALUES($1,gen_random_uuid()::text,$2,$3,'risk',false,1,'fail')`,
      [p.id, held.resultId, id],
    );
    const after = await read(id);
    assert.equal(after.task, undefined);
    assert.equal(after.rows.filter((x: { conflict: boolean }) => x.conflict).length, 3);
    await assert.rejects(submit(held), /证据已变化/);
  });
});
