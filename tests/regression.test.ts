import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mutate, openProject } from "../lib/store";
import { cleanupFixture } from "./cleanup";
import { scheduleCommand, fireDue, scheduleFeed } from "../lib/schedules";
import { historyPage } from "../lib/plan-history";
import { measure } from "../lib/regression";
import { deliver } from "../lib/notifications";
import { drain, jobCommand } from "../lib/jobs";

test("回退按方向和阈值判定，缺分不作零分，持平不报", () => {
  const a = {
    id: "1",
    agentId: "A",
    agent: "stable",
    pass: 90,
    latency: 200,
    failed: 1,
    unsafe: 0,
    judge: 85,
  };
  const b = {
    ...a,
    id: "2",
    agentId: "B",
    pass: 89,
    latency: 250,
    failed: 2,
    unsafe: 1,
    judge: 82,
  };
  const c = measure(
    a,
    [a, b, { ...a, id: "3", judge: null }, { ...a, id: "4", pass: 99, latency: 150 }],
    { pass: 1, latency: 50, failed: 2, unsafe: 0, judge: 3 },
  );
  assert.deepEqual(
    c.changes.map((r) => r.hits),
    [["pass", "latency", "unsafe", "judge"], [], []],
  );
  assert.equal(c.changes[1].delta.judge, null);
  assert.equal(c.changes[0].delta.pass, -1);
});
test("按计划隔离历史，同轮基线和固定报告可复现，静默时仍对比，通知与 Webhook 只报回退", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "evalkit-live-"));
  process.env.EVAL_DATA_DIR = dir;
  const events: string[] = [];
  const server = createServer(async (req, res) => {
    let text = "";
    for await (const c of req) text += c;
    if (req.url === "/events") {
      events.push(text);
      res.writeHead(204);
      res.end();
      return;
    }
    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify({ outcome: { ok: JSON.parse(text).version === "a" }, trace: [] }));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(async () => {
    server.close();
    await cleanupFixture(dir);
    rmSync(dir, { recursive: true, force: true });
    delete process.env.EVAL_DATA_DIR;
  });
  const addr = server.address();
  assert(addr && typeof addr !== "string");
  const url = "http://127.0.0.1:" + addr.port;
  const p = await openProject("local"),
    other = await openProject("demo");
  async function save(type: string, data: unknown) {
    const r = await mutate("local", { type, data });
    assert(r.id);
    return r.id;
  }
  const connectionId = await save("connection", {
    name: "local",
    url,
    model: "test",
    protocol: "http",
  });
  const versions = await Promise.all(
    ["b", "a"].map((version) => save("agent", { name: "X", model: "test", version, connectionId })),
  );
  const datasetId = await save("dataset", {
    name: "D",
    cases: [{ id: "01", input: "hidden-input", expected: { ok: true } }],
  });
  const start = Date.now() + 1000;
  const data = { name: "定时", mode: "live", agentIds: versions, datasetId, k: 1 };
  const cmd = {
    type: "schedule",
    data: { type: "batch", data },
    timing: { start, frequency: "interval", minutes: 5, days: [], offset: 480 },
    policy: { mode: "alerts" },
    webhook: url + "/events",
    baseline: { kind: "version", agentId: versions[1], limits: { pass: 10 } },
  };
  await assert.rejects(
    scheduleCommand(p, { ...cmd, baseline: { ...cmd.baseline, agentId: "bad" } }),
  );
  const plan = (await scheduleCommand(p, cmd, start - 500)).plans[0];
  await fireDue(p, start);
  const edit = {
    ...cmd,
    id: plan.id,
    revision: plan.revision,
    baseline: { ...cmd.baseline, agentId: versions[0] },
  };
  await scheduleCommand(p, edit, start + 1);
  await drain(p);
  const hist = await historyPage(p, plan.id, null);
  assert.equal(hist.rows.length, 1);
  const r = hist.rows[0];
  assert.equal(r.comparison?.base.agentId, versions[1]);
  assert.equal(r.comparison?.changes[0].delta.pass, -100);
  const n = (await scheduleFeed(p)).notices[0];
  assert.match(n.alerts[0], /指标回退.*X b.*X a.*-100个百分点/);
  await deliver(p);
  assert.equal(events.length, 1);
  assert(!events[0].includes("hidden-input"));
  assert.equal(JSON.parse(events[0]).comparison.base.id, r.results[1].id);
  assert.equal((await historyPage(other, plan.id, null)).rows.length, 0);
  const fixed = { kind: "report", reportId: r.results[1].id, limits: { pass: 0 } };
  const second = (await scheduleCommand(p, cmd, start - 400)).plans.find((x) => x.id !== plan.id)!;
  await assert.rejects(
    scheduleCommand(p, { ...cmd, id: second.id, revision: 1, baseline: fixed }, start + 2),
    /历史基线/,
  );
  const { agentIds, ...rest } = data;
  const single = {
    ...edit,
    revision: 2,
    data: { type: "run", data: { ...rest, agentId: agentIds[0] } },
    baseline: fixed,
    policy: { mode: "off" },
  };
  await assert.rejects(
    scheduleCommand(
      p,
      { ...single, data: { type: "run", data: { ...single.data.data, k: 2 } } },
      start + 2,
    ),
    /历史基线/,
  );
  await scheduleCommand(p, single, start + 2);
  await scheduleCommand(
    p,
    { type: "scheduleAction", action: "run", id: plan.id, revision: 3 },
    start + 3,
  );
  await drain(p);
  const after = await historyPage(p, plan.id, null);
  assert.equal(after.rows.length, 2);
  assert.equal(after.rows[0].comparison?.base.id, r.results[1].id);
  assert.equal(after.rows[0].scheduledAt, undefined);
  assert.deepEqual(after.rows[0].comparison?.changes[0].hits, ["pass"]);
  assert.equal((await scheduleFeed(p)).notices.length, 1);
  // Same project, same plan name, different IDs. Stopped jobs must not produce deltas.
  const run = { type: "scheduleAction", action: "run", id: second.id, revision: 1 };
  for (let i = 0; i < 31; i++) {
    await scheduleCommand(p, run, start + i);
    const latest = (await historyPage(p, second.id, null)).rows[0];
    await jobCommand(p, { type: "job", action: "cancel", id: latest.id });
  }
  const first = await historyPage(p, second.id, null);
  assert.equal(first.rows.length, 30);
  assert(first.before);
  const last = await historyPage(p, second.id, first.before);
  assert.equal(last.rows.length, 1);
  assert.equal(last.before, undefined);
  const all = [...first.rows, ...last.rows];
  assert.equal(new Set(all.map((x) => x.id)).size, 31);
  assert(all.every((x) => x.state === "cancelled" && !x.comparison));
  assert.equal((await historyPage(p, plan.id, null)).rows.length, 2);
  assert.equal((await scheduleFeed(p)).notices.length, 1);
});
