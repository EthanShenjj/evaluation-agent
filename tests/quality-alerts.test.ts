import assert from "node:assert/strict";
import test from "node:test";
import { createServer } from "node:http";
import { once } from "node:events";
import { setup } from "./fixtures/quality-project";
import { draftPolicy } from "./fixtures/quality-traces";
import { storage } from "../lib/storage";
import { assess, processWindows, serviceAlerts, deliverQuality } from "../lib/quality-alerts";
import { hour, type QualityWindow } from "../lib/quality";

test("样本不足、覆盖不足、相对基线和持续下降", () => {
  const w = { random: 40, pass: 38, fail: 2, pending: 0 } as QualityWindow;
  assert.equal(assess({ ...w, pass: 0 }, draftPolicy).rate, "insufficient");
  assert.equal(assess({ ...w, pass: 0 }, draftPolicy).coverage, "bad");
  assert.equal(assess({ ...w, pass: 36, fail: 4 }, draftPolicy, w).drift, "bad");
  assert.equal(assess({ ...w, random: 0 }, draftPolicy).coverage, "insufficient");
});
test("严重违规、窗口告警、投递重试、双窗恢复与盲审冻结", async () => {
  const { p, get, send, activate, ingest, tick, close } = await setup();
  const bodies: string[] = [],
    ids: string[] = [];
  const server = createServer(async (req, res) => {
    ids.push(String(req.headers["x-evalkit-event"]));
    let text = "";
    for await (const chunk of req) text += chunk;
    bodies.push(text);
    res.statusCode = ids.length === 1 ? 500 : 200;
    res.end();
  }).listen(0, "127.0.0.1");
  try {
    await once(server, "listening");
    const addr = server.address();
    assert(addr && typeof addr !== "string");
    const config = { ...draftPolicy, rate: 100, alerts: { ...draftPolicy.alerts, min: 1 } };
    const { id } = await activate(config, {
      webhook: { address: "http://127.0.0.1:" + addr.port + "/private", confirmed: true },
    });
    const data = await Promise.all([ingest(1, true), ingest(2, true), ingest(3), ingest(4)]);
    await tick();
    const alerts = async () => (await get("qualityAlerts", { id })).rows;
    assert.equal((await alerts()).length, 2);
    const start = Date.now() + 60000;
    for (let i = 0; i < 3; i++) assert(await deliverQuality(p, start + 35000 * i));
    assert.equal(new Set(ids).size, 2);
    assert(!bodies.join("").includes("send_message"));
    const { rows } = await get("qualityTrend", { id });
    assert.equal(
      rows.reduce((a: number, b: QualityWindow) => a + b.fail, 0),
      2,
    );
    const cohort = "random";
    await send("startQualityReview", { id, cohort });
    const task = (await get("qualityReviews", { id })).task;
    assert(task);
    assert(!JSON.stringify(task).includes('"state"'));
    const label = { id: task.id, resultId: task.resultId, decision: "pass", reason: "人工判断" };
    await send("reviewQualityResult", label);
    await send("reviewQualityResult", label);
    await assert.rejects(send("reviewQualityResult", { ...label, decision: "fail" }));
    await assert.rejects(send("startQualityReview", { id, cohort }));
    const db = storage().db,
      base = Math.floor(Date.now() / hour) * hour - 4 * hour;
    for (const [i, t] of data.entries()) {
      await db.query("UPDATE ek_quality_samples SET at=$3 WHERE space=$1 AND trace_id=$2", [
        p.id,
        t.traceId,
        base + i * hour,
      ]);
      await db.query(
        "INSERT INTO ek_quality_windows(space,version_id,version,at) VALUES($1,$2,'rc-42',$3) ON CONFLICT DO NOTHING",
        [p.id, id, base + i * hour],
      );
    }
    const time = (i: number) => base + i * hour + 360000;
    await processWindows(p, time(1));
    assert.equal((await alerts()).length, 2);
    await processWindows(p, time(2));
    await processWindows(p, time(2));
    const rate = async () => (await alerts()).find((r: { kind: string }) => r.kind === "rate");
    const a = await rate();
    assert(a && !a.closed);
    await send("ackQualityAlert", { id: a.id, revision: a.revision });
    assert((await rate()).ack);
    await processWindows(p, time(3));
    assert(!(await rate()).closed);
    await processWindows(p, time(4));
    assert((await rate()).closed);
    await serviceAlerts(p);
    assert.equal((await alerts()).length, 3);
  } finally {
    server.close();
    await close();
  }
});
