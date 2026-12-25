import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { openProject, mutate } from "../lib/store";
import { storage } from "../lib/storage";
import { jobs, drain, jobCommand } from "../lib/jobs";
import { scheduleCommand, scheduleFeed, fireDue } from "../lib/schedules";
import { anomalies, deliver, protectHook } from "../lib/notifications";
import { nextTime, type Timing } from "../lib/planning";
import { cleanupFixture } from "./cleanup";

const start = Date.UTC(2026, 11, 25, 16, 10);
const timing: Timing = { start, offset: 480, frequency: "interval", minutes: 5, days: [1, 3] };
test("一次、跨日、固定间隔和每周多选均锚定计划时区", () => {
  assert.equal(nextTime({ ...timing, frequency: "once" }, start), null);
  assert.equal(nextTime(timing, start - 1), start);
  assert.equal(nextTime(timing, start + 620000), start + 900000);
  assert.equal(nextTime({ ...timing, frequency: "daily" }, start), start + 86400000);
  const monday = Date.UTC(2026, 11, 27, 16, 10);
  assert.equal(nextTime({ ...timing, frequency: "weekly" }, start - 1), monday);
  assert.equal(nextTime({ ...timing, frequency: "weekly" }, monday), monday + 2 * 86400000);
});
test("逐版本判断告警，区分低于、超过、达到和 Judge 分数缺失", () => {
  const good = { agent: "A", passed: 9, total: 10, avgMs: 1000, unsafe: 0, judge: 80, id: "1" };
  const policy = {
    mode: "alerts" as const,
    pass: 90,
    failed: 2,
    latency: 1000,
    unsafe: 1,
    judge: 80,
  };
  assert.deepEqual(anomalies(policy, [good]), []);
  const bad = { ...good, agent: "B", passed: 8, avgMs: 1001, unsafe: 1, judge: null };
  const alerts = anomalies(policy, [good, bad]);
  assert.equal(alerts.length, 5);
  assert(alerts.every((s) => s.startsWith("B")));
});
test("调度抢占、跨项目、重叠跳过、通知事务和 Webhook 脱敏重试", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "evalkit-live-"));
  process.env.EVAL_DATA_DIR = dir;
  const events: string[] = [];
  const server = createServer(async (req, res) => {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    events.push(raw);
    res.statusCode = events.length === 1 ? 502 : 204;
    res.end();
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
  const webhook = "http://127.0.0.1:" + addr.port + "/private?key=local-test-only";
  const p = await openProject("demo"),
    other = await openProject("local");
  assert.throws(() => protectHook(p, "http://example.org/hook"));
  const datasetId = (
    await mutate("demo", {
      type: "dataset",
      data: {
        name: "验证",
        cases: [
          { id: "01", input: "private-input", expected: { score: 1 }, operators: { score: "gt" } },
        ],
      },
    })
  ).id;
  const data = {
    type: "batch",
    data: { name: "定时", agentIds: ["agent00", "agent01"], datasetId, mode: "demo", k: 1 },
  };
  const command = {
    type: "schedule",
    data,
    concurrency: 2,
    timing,
    policy: { mode: "alerts", pass: 90 },
    webhook,
  };
  const feed = await scheduleCommand(p, command, start - 1000);
  const plan = feed.plans[0];
  assert(!JSON.stringify(feed).includes("local-test-only"));
  assert.equal(plan.nextAt, start);
  const control = { type: "scheduleAction", id: plan.id, revision: plan.revision };
  await assert.rejects(scheduleCommand(other, { ...control, action: "delete" }));
  await fireDue(p, start - 1);
  assert.equal((await jobs(p)).length, 0);
  await Promise.all([fireDue(p, start), fireDue(p, start)]);
  assert.equal((await jobs(p)).length, 1);
  await fireDue(p, start + 300000);
  assert.equal((await scheduleFeed(p)).plans[0].skipped, 1);
  await drain(p);
  const result = await scheduleFeed(p);
  assert.equal(result.unread, 1);
  const notice = result.notices[0];
  assert.equal(notice.results.length, 2);
  assert.equal(notice.alerts.length, 2);
  assert.equal(notice.delivery, "pending");
  const now = Date.now() + 10;
  await Promise.all([deliver(p, now), deliver(p, now)]);
  assert.equal(events.length, 1);
  await deliver(p, now + 31000);
  assert.equal(events.length, 2);
  assert.equal(events[0], events[1]);
  assert(!events[0].includes("local-test-only") && !events[0].includes("private-input"));
  assert.equal((await scheduleFeed(p)).notices[0].delivery, "sent");
  await scheduleCommand(p, { type: "readNotice", id: notice.id });
  assert.equal((await scheduleFeed(p)).unread, 0);
  const disabled = await scheduleCommand(p, { ...control, action: "disable" }, start + 400000);
  await fireDue(p, start + 900000);
  assert.equal((await jobs(p)).length, 1);
  await assert.rejects(scheduleCommand(p, { ...control, action: "enable" }));
  const edited = await scheduleCommand(
    p,
    {
      ...command,
      id: plan.id,
      revision: disabled.plans[0].revision,
      webhook: "",
      timing: { ...timing, start: start + 1200000, frequency: "once" },
    },
    start + 900000,
  );
  assert(!edited.plans[0].enabled);
  const enabled = await scheduleCommand(
    p,
    { ...control, revision: edited.plans[0].revision, action: "enable" },
    start + 950000,
  );
  await fireDue(p, start + 1500000);
  await fireDue(p, start + 1900000);
  assert.equal((await jobs(p)).length, 2);
  assert.equal((await scheduleFeed(p)).plans[0].nextAt, null);
  await scheduleCommand(p, { ...control, action: "delete", revision: enabled.plans[0].revision });
  await drain(p);
  const final = await scheduleFeed(p);
  assert.equal(final.plans.length, 0);
  assert.equal(final.notices[0].delivery, "local");
  await jobCommand(p, { type: "enqueue", data, policy: { mode: "alerts", pass: 0 } });
  await drain(p);
  assert.equal((await scheduleFeed(p)).notices.length, 2);
  assert.equal((await scheduleFeed(other)).notices.length, 0);
  assert.equal(
    (await storage().db.query("SELECT 1 FROM ek_jobs WHERE space=$1 AND hook IS NOT NULL", [p.id]))
      .rowCount,
    0,
  );
});
