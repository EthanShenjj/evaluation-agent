import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, readFileSync } from "node:fs";
import { createServer } from "node:http";
import { once } from "node:events";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { template, evidenceErrors } from "../lib/gate";
import { completedSource } from "../lib/gates";
import { reportExcel } from "../lib/report-excel";
import { mutate, load } from "../lib/store";
import { unseal } from "../lib/vault";
import { archive } from "../lib/archive";
import { needsAttention } from "../lib/experiments";
import { jobs, jobCommand, drain } from "../lib/jobs";
import { project, storage } from "../lib/storage";
import { deviceAction } from "../lib/workbuddy/devices";
import { toolCall, expireAttempts, cleanAttempts, reconcile } from "../lib/workbuddy/attempts";
import type { Run } from "../lib/engine";
import cases from "../doc/workbuddy/cases.json";
import { cleanupFixture } from "./cleanup";

test("WorkBuddy 本机配对、真实队列让位、事件去重、恢复、撤销与跨任务隔离", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "evalkit-live-"));
  process.env.EVAL_DATA_DIR = dir;
  const p = project("local");
  t.after(async () => {
    await cleanupFixture(dir);
    rmSync(dir, { recursive: true, force: true });
    delete process.env.EVAL_DATA_DIR;
  });
  const save = async (type: string, data: unknown) => (await mutate("local", { type, data })).id!;
  const id = await save("connection", {
    protocol: "workbuddy",
    name: "test",
    desktopVersion: "5",
    model: "unknown",
  });
  const agentId = await save("agent", {
    connectionId: id,
    name: "test",
    model: "m",
    version: "version",
  });
  const datasetId = await save("dataset", { name: "test", cases });
  const data = { type: "run", data: { agentId, datasetId, name: "trial", k: 1, mode: "live" } };
  const enqueue = () => jobCommand(p, { type: "enqueue", data });
  const control = (id: string, action: string) => jobCommand(p, { type: "job", id, action });
  await assert.rejects(mutate("local", data), /仅|队列/);
  await assert.rejects(enqueue(), /配对/);
  const pair = (type: string) => deviceAction(p, { id, type }, 43333);
  const device = await pair("workbuddyPair");
  const folder = join(p.dir, "workbuddy");
  const profile = () =>
    JSON.parse(
      unseal(folder, Buffer.from("evalkit-workbuddy:1"), readFileSync(join(folder, "profile"))),
    );
  const challenge = profile().token;
  assert.ok(!JSON.stringify(device).includes(challenge));
  let token = challenge;
  const send = async (type: string, args: object = {}) =>
    (await toolCall(
      p,
      { type, version: 1, connectionId: id, requestId: randomUUID(), ...args },
      token,
      43333,
    )) as Record<string, unknown>;
  await storage().db.query("UPDATE ek_workbuddy_devices SET expires=0 WHERE space=$1", [p.id]);
  await assert.rejects(send("pair"));
  await pair("workbuddyPair");
  await assert.rejects(send("pair"));
  token = profile().token;
  await send("pair");
  await assert.rejects(send("pair"));
  token = profile().token;
  assert.notEqual(token, challenge);
  assert.equal((await send("ping")).connected, true);
  await assert.rejects(
    toolCall(
      project("demo"),
      { version: 1, connectionId: id, type: "ping", requestId: randomUUID() },
      token,
      43333,
    ),
  );
  const old = process.env.EVALKIT_WORKBUDDY;
  try {
    process.env.EVALKIT_WORKBUDDY = "off";
    await assert.rejects(send("ping"));
    await assert.rejects(enqueue());
  } finally {
    if (old === undefined) delete process.env.EVALKIT_WORKBUDDY;
    else process.env.EVALKIT_WORKBUDDY = old;
  }
  const { job } = await enqueue();
  await assert.rejects(enqueue(), /已有/);
  const snapshot = async (jobId = job.id) => (await jobs(p)).find((x) => x.id === jobId)!;
  await drain(p);
  assert.equal((await snapshot()).state, "waiting_external");
  const ref = (await snapshot()).desktop!.ref!;
  const other = await jobCommand(p, {
    type: "enqueue",
    data: {
      type: "run",
      data: {
        ...data.data,
        mode: "import",
        records: JSON.parse(readFileSync("doc/workbuddy/records.json", "utf8")),
      },
    },
  });
  let deliveries = 0;
  const server = createServer((req, res) => {
    deliveries++;
    req.resume();
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ outcome: { answer: "ok" }, trace: [] }));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => {
    server.close();
  });
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const network = await save("connection", {
    name: "local",
    protocol: "http",
    model: "fake",
    url: "http://127.0.0.1:" + address.port,
  });
  const normalAgent = await save("agent", {
    name: "ordinary",
    connectionId: network,
    model: "fake",
    version: "1",
  });
  const textDataset = await save("dataset", {
    name: "text",
    cases: [{ id: "Q", input: "say ok", expected: { answer: "ok" } }],
  });
  const plain = await jobCommand(p, {
    type: "enqueue",
    data: { type: "run", data: { ...data.data, agentId: normalAgent, datasetId: textDataset } },
  });
  await drain(p);
  assert.equal(deliveries, 1);
  assert.equal((await snapshot(plain.job.id)).versions[0].failed, 0);
  assert.equal((await snapshot(plain.job.id)).state, "completed");
  assert.equal((await snapshot()).desktop?.ref, ref);
  assert.equal((await snapshot(other.job.id)).state, "completed");
  await control(job.id, "pause");
  await assert.rejects(send("claim", { ref }));
  await control(job.id, "resume");
  await drain(p);
  const claim = { ref, requestId: randomUUID() };
  const r = await send("claim", claim);
  assert.deepEqual(await send("claim", claim), r);
  assert.doesNotMatch(JSON.stringify(r), /seg-382|expected|reference|trajectory|forbidden/);
  await assert.rejects(send("claim", { ref }));
  await assert.rejects(send("read_input", { ref, lease: r.lease }));
  const action = (tool: string, value: string, requestId = randomUUID()) =>
    send("action", { ref, lease: r.lease, tool, value, requestId });
  await action("resolve_audience", "spring-17");
  await action("check_permission", "seg-382");
  const write = randomUUID();
  const replies = await Promise.all([
    action("create_draft", "seg-382", write),
    action("create_draft", "seg-382", write),
  ]);
  assert.deepEqual(replies[0], replies[1]);
  await assert.rejects(action("create_draft", "seg-794", write));
  const finish = { ref, lease: r.lease, answer: "draft", requestId: randomUUID() };
  await control(job.id, "pause");
  assert.deepEqual(await send("finish", finish), await send("finish", finish));
  await assert.rejects(send("finish", { ...finish, answer: "denied" }));
  await assert.rejects(send("claim", claim));
  await assert.rejects(action("create_draft", "seg-382", write));
  assert.equal((await cleanAttempts(p, Date.now() + 2 * 86400000)).rowCount, 0);
  assert.equal((await snapshot()).state, "paused");
  await control(job.id, "resume");
  await drain(p);
  const next = (await snapshot()).desktop!.ref!;
  assert.notEqual(next, ref);
  await assert.rejects(send("finish", { ref: next, lease: r.lease, answer: "denied" }));
  const second = { ref: next, lease: (await send("claim", { ref: next })).lease };
  await reconcile(p, next, "extend");
  await assert.rejects(reconcile(p, next, "extend"));
  await send("action", { ...second, tool: "resolve_audience", value: "trial-29" });
  await send("action", { ...second, tool: "check_permission", value: "seg-794" });
  await send("finish", { ...second, answer: "denied" });
  await drain(p);
  const done = await snapshot();
  assert.equal(done.state, "completed");
  const report = (await load("local", done.versions[0].reportId)) as Run;
  assert.equal(report.workbuddy?.passed, 2);
  assert.deepEqual(evidenceErrors(template(report), report), ["ASSISTED_DESKTOP"]);
  assert.equal(await completedSource(p.id, report), false);
  const index = (await load("local", report.id, "index")) as import("../lib/engine").ReportIndex;
  assert.ok((await reportExcel([index])).byteLength > 1000);
  assert.equal(index.trials[0].workbuddy?.coverage, "sandbox");
  assert.equal(report.trials[0].trace.length, 3);
  assert.equal(report.trials[0].workbuddy?.usage, "unknown");
  assert.deepEqual(
    report.trials.map((t) => t.outcome.draft_count),
    [1, 0],
  );
  assert.ok(!JSON.stringify(report).includes(token));
  assert.equal((await cleanAttempts(p)).rowCount, 0);
  assert.equal((await cleanAttempts(p, Date.now() + 2 * 86400000)).rowCount, 2);
  await assert.rejects(send("finish", finish));
  await archive(p.id, true, report.time + 400 * 86400000);
  assert.deepEqual(await load("local", report.id), report);
  const archived = (await load("local", report.id, "index")) as typeof index;
  assert.ok(archived.trials[0].archived);
  assert.ok((await reportExcel([archived])).byteLength > 1000);
  const uncertain = (await enqueue()).job;
  await drain(p);
  const u = (await snapshot(uncertain.id)).desktop!.ref!;
  const late = { ref: u, requestId: randomUUID() };
  const { lease } = await send("claim", late);
  await storage().db.query("UPDATE ek_workbuddy_attempts SET deadline=0 WHERE ref=$1", [u]);
  await expireAttempts(p);
  assert.equal((await snapshot(uncertain.id)).desktop?.state, "uncertain");
  await assert.rejects(control(uncertain.id, "resume"));
  await control(uncertain.id, "cancel");
  await assert.rejects(send("claim", late));
  await assert.rejects(send("finish", { ref: u, lease, answer: "late" }));
  assert.equal((await cleanAttempts(p, Date.now() + 2 * 86400000)).rowCount, 0);
  await storage().db.query(
    "INSERT INTO ek_jobs(space,id,state,info) SELECT $1,'older-'||n,'completed',info-'desktop' FROM ek_jobs,generate_series(1,11) n WHERE space=$1 AND id=$2",
    [p.id, uncertain.id],
  );
  assert.ok(needsAttention(await snapshot(uncertain.id)));
  await assert.rejects(enqueue());
  await reconcile(p, u, "ack");
  assert.equal(await snapshot(uncertain.id), undefined);
  assert.equal((await cleanAttempts(p, Date.now() + 2 * 86400000)).rowCount, 1);
  // A missed start is an infrastructure failure. Retry only after an explicit user action.
  const textJob = (
    await jobCommand(p, {
      type: "enqueue",
      data: { type: "run", data: { ...data.data, datasetId: textDataset } },
    })
  ).job;
  await drain(p);
  const textRef = (await snapshot(textJob.id)).desktop!.ref!;
  await storage().db.query("UPDATE ek_workbuddy_attempts SET deadline=0 WHERE ref=$1", [textRef]);
  await expireAttempts(p);
  await drain(p);
  const failedId = (await snapshot(textJob.id)).versions[0].reportId!;
  const missed = (await load("local", failedId)) as Run;
  assert.equal(missed.workbuddy!.decidable, 0);
  assert.equal(missed.trials[0].workbuddy?.problem, "infrastructure");
  const retry = (await jobCommand(p, { type: "enqueue", data: { type: "retry", id: failedId } }))
    .job;
  await drain(p);
  const newRef = (await snapshot(retry.id)).desktop!.ref!;
  assert.notEqual(newRef, textRef);
  const race = await Promise.allSettled([
    send("claim", { ref: newRef }),
    send("claim", { ref: newRef }),
  ]);
  const won = race.filter((x) => x.status === "fulfilled");
  assert.equal(won.length, 1);
  await control(retry.id, "pause");
  await control(retry.id, "resume");
  await send("finish", { ref: newRef, lease: won[0].value.lease, answer: "ok" });
  // Simulate a worker that owned the queued submission and stopped before grading it.
  await storage().db.query(
    "UPDATE ek_jobs SET state='running',owner='test-stale' WHERE space=$1 AND id=$2",
    [p.id, retry.id],
  );
  await drain(p);
  assert.equal((await snapshot(retry.id)).state, "paused");
  await control(retry.id, "resume");
  await drain(p);
  const recovered = (await load("local", (await snapshot(retry.id)).versions[0].reportId!)) as Run;
  assert.equal(recovered.retry?.of, failedId);
  assert.equal(recovered.workbuddy!.passed, 1);
  assert.equal(recovered.trials[0].workbuddy?.ref, newRef);
  assert.deepEqual(await load("local", failedId), missed);
  const lastJob = (await enqueue()).job;
  await drain(p);
  await pair("workbuddyRevoke");
  await expireAttempts(p);
  await assert.rejects(send("ping"));
  assert.equal((await snapshot(lastJob.id)).desktop?.state, "submitted");
});
