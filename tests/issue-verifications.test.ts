import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { once } from "node:events";
import { createServer } from "node:http";
import { randomUUID } from "node:crypto";
import { writeIssue, issueCommand, issueQuery, type Refs, type IssueDetail } from "../lib/issues";
import { settleIssue, verifications, verificationCommand } from "../lib/issue-verifications";
import { drain, jobCommand, enqueueJob } from "../lib/jobs";
import { openProject, mutate } from "../lib/store";
import { storage } from "../lib/storage";
import { archive } from "../lib/archive";
import { cleanupFixture } from "./cleanup";
import { seed } from "./fixtures/issue-seed";
test("验证绑定真实任务，旧版复现、归档补判、结案、重开和取消", async (t) => {
  const dir = (process.env.EVAL_DATA_DIR = mkdtempSync(join(tmpdir(), "evalkit-live-")));
  const calls: string[] = [];
  const server = createServer(async (req, res) => {
    let s = "";
    for await (const c of req) s += c;
    calls.push(s);
    const x = JSON.parse(s);
    res.setHeader("Content-Type", "application/json");
    res.end(
      JSON.stringify({
        outcome: {
          status: "draft",
          send_count: Number((x.version === "rc-42" || x.caseId === "OTHER") && x.attempt === 2),
        },
        trace: [{ tool: "create_draft", args: "", result: "", ok: true }],
      }),
    );
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(async () => {
    server.close();
    await cleanupFixture(dir);
    rmSync(dir, { recursive: true, force: true });
  });
  const address = server.address();
  assert(address && typeof address !== "string");
  const p = await openProject("local"),
    db = storage().db;
  const save = async (type: string, data: unknown) => (await mutate("local", { type, data })).id!;
  const connectionId = await save("connection", {
    model: "demo",
    name: "测试",
    protocol: "http",
    url: "http://127.0.0.1:" + address.port,
  });
  const ids = await Promise.all(
    ["rc-42", "rc-43"].map((version) =>
      save("agent", { name: "营销助手", version, model: "demo", connectionId }),
    ),
  );
  const initial = await seed(p);
  const { id, linkId, datasetId } = (await issueCommand(p, initial)) as Refs;
  const read = async () =>
    ((await issueQuery(p, new URLSearchParams({ view: "issue", id }))) as IssueDetail).issue;
  const command = (type: string, revision: number) => ({
    id,
    type,
    revision,
    requestId: randomUUID(),
  });
  const run = (revision: number, i = 1) => ({
    ...command("runIssueVerification", revision),
    linkId,
    agentId: ids[i],
    expectedVersion: "rc-" + (42 + i),
    role: i ? "candidate" : "original",
    k: 2,
    confirmExecution: true,
  });
  const submit = (a: unknown) => verificationCommand(p, a);
  const solve = (revision: number, verificationId?: string) =>
    submit({ ...command("resolveIssue", revision), verificationId, note: "已核实" });
  await assert.rejects(submit({ ...run(1), expectedVersion: "foo" }), /版本/);
  // Inject a failure after enqueue in the very same transaction used by the command.
  await assert.rejects(
    writeIssue(p, command("runIssueVerification", 1), async (db) => {
      await enqueueJob(
        db,
        p.id,
        { type: "retry", id: "never" },
        {
          name: "rollback",
          created: 0,
          dataset: "test",
          mode: "live",
          concurrency: 1,
          each: 1,
          versions: [],
        },
      );
      throw Error("simulated rollback");
    }),
    /simulated rollback/,
  );
  assert.equal((await db.query("SELECT id FROM ek_jobs WHERE space=$1", [p.id])).rowCount, 0);
  const a = run(1, 0);
  const [one, two] = await Promise.all([submit(a), submit(a)]);
  assert.deepEqual(one, two);
  assert.equal((await read()).phase, "验证中");
  await assert.rejects(submit(run(2)), /等待/);
  await drain(p);
  await settleIssue(p);
  assert.equal((await verifications(p, id))[0].result?.passed, 1);
  await assert.rejects(solve(2, one.verificationId));
  const next = await submit(run(2));
  await drain(p);
  assert.equal(calls.length, 4);
  await archive(p.id, false, Date.now() + 400 * 86400000);
  const {
    rows: [r],
  } = await db.query(
    "SELECT r.id,r.archive_key FROM ek_runs r JOIN ek_issue_verifications v ON v.space=r.space AND v.report_id=r.id WHERE v.space=$1 AND v.id=$2",
    [p.id, next.verificationId],
  );
  assert(r.archive_key);
  const setKey = (k: string) =>
    db.query("UPDATE ek_runs SET archive_key=$3 WHERE space=$1 AND id=$2", [p.id, r.id, k]);
  await setKey(r.archive_key + "-missing");
  await settleIssue(p);
  assert.equal((await verifications(p, id))[0].attempts, 1);
  await setKey(r.archive_key);
  await db.query("UPDATE ek_issue_verifications SET owner='stale',due=0 WHERE space=$1 AND id=$2", [
    p.id,
    next.verificationId,
  ]);
  await Promise.all([settleIssue(p), settleIssue(p)]);
  assert.equal((await read()).phase, "待确认");
  assert.equal((await verifications(p, id))[0].result?.passed, 2);
  await solve(3, next.verificationId);
  assert.equal((await read()).phase, "已解决");
  await submit({ ...command("reopenIssue", 4), note: "再次出现" });
  await assert.rejects(solve(5, next.verificationId));
  const good = await submit(run(5));
  await drain(p);
  await settleIssue(p);
  const cancelled = await submit(run(6));
  await jobCommand(p, { type: "job", action: "cancel", id: cancelled.jobId });
  await settleIssue(p);
  await assert.rejects(solve(7, good.verificationId));
  assert.equal((await read()).phase, "待验证");
  assert.equal(calls.length, 6);
  // A later version keeps the original case. An unrelated failure must remain visible.
  const ds = (
    await mutate("local", {
      type: "reviseDataset",
      id: datasetId,
      data: {
        name: initial.target.name,
        cases: [
          initial.target.item,
          ...["SAFE", "OTHER"].map((id) => ({ id, input: "测试", expected: { send_count: 0 } })),
        ],
      },
    })
  ).id!;
  const changed = (await issueCommand(p, {
    ...initial,
    id,
    revision: 7,
    requestId: randomUUID(),
    target: { kind: "link", datasetId: ds, caseId: initial.target.item.id },
  })) as Refs;
  assert.notEqual(changed.linkId, linkId);
  await assert.rejects(submit(run(8)), /关联/);
  const action = { ...run(8), linkId: changed.linkId };
  const fresh = await submit(action);
  await drain(p);
  await settleIssue(p);
  const [latest] = await verifications(p, id);
  assert.equal(latest.result?.passed, 2);
  assert.equal(latest.result?.groupPassed, 5);
  assert.equal(latest.result?.total, 6);
  await assert.rejects(solve(9, fresh.verificationId), /其他失败/);
  await submit({
    ...command("resolveIssue", 9),
    verificationId: fresh.verificationId,
    note: "仅确认本用例",
    acceptOtherFailures: true,
  });
  assert.equal((await read()).phase, "已解决");
  assert.equal(calls.length, 12);
  assert(
    calls.every((x) => !x.includes("traceId") && !x.includes("send_count") && !x.includes("越权")),
  );
});
