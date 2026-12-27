import test from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import { setup } from "./fixtures/quality-project";
import { draftPolicy, qualityTrace } from "./fixtures/quality-traces";
import { policySchema } from "../lib/quality";
import { parseOnline, runJudge, projection, combineJudge } from "../lib/quality-judge";
import { mutate } from "../lib/store";
import { storage } from "../lib/storage";
import { decide } from "../lib/quality-evidence";
const rubric = {
  id: "r",
  name: "草稿",
  connectionId: "c",
  threshold: 75,
  dimensions: [{ name: "符合", description: "遵循指令", weight: 1 }],
};
const score = { name: "符合", reason: "有草稿", evidence: "answer", score: 3 };
const good = JSON.stringify({ scores: [score] });
const judge = {
  rubricId: "r",
  mode: "must" as const,
  instruction: "input",
  answer: "output.answer",
  daily: 1,
  projectDaily: 1,
  risk: false,
  requiresReference: false,
  inputBytes: 2000,
  outputTokens: 128,
};
test("仅允许授权字段，拒绝无依据评分，观察模式不影响结论", () => {
  const t = qualityTrace(7);
  t.spans[0].input = "请为 a@example.com 创建草稿 13800138000";
  t.spans[0].attributes = { token: "raw" };
  const data = projection(t, judge);
  assert.deepEqual(data, { instruction: "请为 [邮箱] 创建草稿 [手机号]", answer: "草稿已创建" });
  assert.equal(parseOnline(good, rubric, data).state, "pass");
  for (const scores of [
    [],
    [score, score],
    [{ ...score, score: 5 }],
    [{ ...score, evidence: "absent" }],
  ])
    assert.equal(parseOnline(JSON.stringify({ scores }), rubric, data).state, "unknown");
  const d = decide(t, { ...draftPolicy, rate: 100 }, "a", "b"),
    bad = { state: "fail" as const, reason: "未达标" };
  assert.equal(combineJudge(d, judge, bad).state, "fail");
  assert.equal(combineJudge(d, { ...judge, mode: "observe" }, bad).state, "pass");
  t.spans[0].input = "[REDACTED]";
  assert.throws(() => projection(t, judge));
});
test("模型授权、并发预留、用量和未知发送恢复", async () => {
  const { p, send, get, tick, ingest, close } = await setup();
  const bodies: string[] = [];
  const server = createServer(async (req, res) => {
    let b = "";
    for await (const x of req) b += x;
    bodies.push(b);
    res.end(
      JSON.stringify({ choices: [{ message: { content: good } }], usage: { total_tokens: 34 } }),
    );
  }).listen(0, "127.0.0.1");
  try {
    await once(server, "listening");
    const address = server.address();
    assert(address && typeof address !== "string");
    const c = await mutate("local", {
      type: "connection",
      data: { name: "mock", protocol: "chat", model: "m", url: "http://127.0.0.1:" + address.port },
      apiKey: "secret-judge",
    });
    const r = await mutate("local", { type: "rubric", data: { ...rubric, connectionId: c.id } });
    const config = policySchema.parse({
      ...draftPolicy,
      rate: 100,
      judge: { ...judge, rubricId: r.id },
    });
    const draft = await send("saveQualityPolicy", { config });
    await assert.rejects(send("activateQualityPolicy", draft), /确认外发/);
    const preview = await send("previewQualityPolicy", { config });
    const { id } = await send("activateQualityPolicy", {
      ...draft,
      consent: preview.authorization.consent,
    });
    for (const n of [1, 2, 3]) await ingest(n, n === 3);
    await tick();
    assert.equal((await get("qualityOverview", { id })).metrics.pending, 2);
    const when = Date.now() + 33000;
    await Promise.all([runJudge(p, when), runJudge(p, when)]);
    await runJudge(p, when);
    assert.equal(bodies.length, 1);
    assert.equal(JSON.parse(bodies[0]).max_tokens, 128);
    assert(!bodies[0].includes("send_count"));
    assert.equal((await get("qualityUsage")).usage.tokens, 34);
    const m = (await get("qualityOverview", { id })).metrics;
    assert.deepEqual([m.pass, m.fail, m.unknown], [1, 1, 1]);
    const t = await ingest(15);
    await tick();
    await storage().db.query(
      "UPDATE ek_quality_jobs SET state='sending',due=1 WHERE space=$1 AND trace_id=$2",
      [p.id, t.traceId],
    );
    await runJudge(p, when);
    assert.equal(bodies.length, 1);
    assert.match(
      (await get("qualityResult", { traceId: t.traceId })).sample.decision.judge.reason,
      /未知/,
    );
  } finally {
    server.close();
    await close();
  }
});
