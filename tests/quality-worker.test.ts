import { cleanQuality, previewCleanup } from "../lib/quality-retention";
import { hour } from "../lib/quality";
import test from "node:test";
import assert from "node:assert/strict";
import { setup } from "./fixtures/quality-project";
import { draftPolicy, qualityTrace } from "./fixtures/quality-traces";
import { storage } from "../lib/storage";
import { saveTraces } from "../lib/trace-store";
import { openProject } from "../lib/store";
import { qualityQuery } from "../lib/quality-store";
import { setTimeout as wait } from "node:timers/promises";

test("预览隔离、窗口绑定、双消费者、补报换版、旧任务恢复和暂停", async () => {
  const { p, send, get, activate, tick, ingest, close } = await setup();
  try {
    const legacy = await ingest(1);
    await wait(5);
    const preview = await send("previewQualityPolicy", { config: draftPolicy });
    assert.equal(preview.examined, 1);
    const { id } = await activate();
    await assert.rejects(activate(), /已有生效/);
    const t = await ingest(2);
    const detail = () => get("qualityResult", { traceId: t.traceId });
    const totals = async () => (await get("qualityOverview", { id })).metrics;
    assert.equal((await totals()).total, 0);
    await Promise.all([tick(), tick()]);
    assert.equal((await get("qualityResult", { traceId: legacy.traceId })).reason, "非生效时段");
    assert.equal((await totals()).pass, 1);
    const orig = await detail();
    const spans = qualityTrace(2, 1, true).spans.slice(1);
    await saveTraces(p.id, [{ traceId: t.traceId, spans }]);
    assert.equal((await totals()).pending, 1);
    await saveTraces(p.id, [{ traceId: t.traceId, spans }]);
    await storage().db.query("UPDATE ek_traces SET q_owner='expired' WHERE space=$1 AND id=$2", [
      p.id,
      t.traceId,
    ]);
    await Promise.all([tick(), tick()]);
    const result = await detail();
    assert.equal(result.history.length, 2);
    assert.equal(result.sample.at, orig.sample.at);
    assert.equal(result.sample.decision.bucket, orig.sample.decision.bucket);
    assert.equal(result.sample.decision.state, "fail");
    assert.equal((await totals()).pass, 0);
    assert.equal((await totals()).critical, 1);
    assert.equal((await get("qualitySamples", { id, filter: "critical" })).rows.length, 1);
    await assert.rejects(
      qualityQuery(await openProject("demo"), new URLSearchParams({ view: "qualityOverview", id })),
    );
    await send("pauseQualityPolicy", { id });
    await ingest(3);
    await tick();
    assert.equal((await totals()).total, 1);
    const future = Date.now() + 91 * 24 * hour;
    assert.equal((await previewCleanup(p.id, future)).eligible, 0, "未处理告警保留证据");
    await cleanQuality(p, future);
    assert.equal((await detail()).history.length, 2);
    await storage().db.query("UPDATE ek_quality_alerts SET closed=1 WHERE space=$1", [p.id]);
    assert.equal((await previewCleanup(p.id, future)).eligible, 1);
    await cleanQuality(p, future);
    assert.equal((await detail()).history.length, 0);
    assert.equal((await detail()).sample.cleaned, true);
    const versions = await get("qualityPolicies");
    assert.ok(versions.versions[0].ends);
    await assert.rejects(
      send("saveQualityPolicy", { config: draftPolicy, id: versions.drafts[0].id, revision: 55 }),
    );
  } finally {
    await close();
  }
});
