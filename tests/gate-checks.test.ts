import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "node:http";
import { once } from "node:events";
import { randomUUID } from "node:crypto";
import { cleanupFixture } from "./cleanup";
import { mutate, openProject } from "../lib/store";
import { storage } from "../lib/storage";
import { archive } from "../lib/archive";
import { drain, jobCommand } from "../lib/jobs";
import { template, defaultChange, type GatePolicy } from "../lib/gate";
import { GateConflict, gateCommand, type PolicyRow } from "../lib/gates";
import { checkCommand, checkQuery, type GateCheck } from "../lib/gate-checks";
import { settleGate } from "../lib/gate-worker";

test("门禁队列 · 并发去重、暂停、旧结论、归档与三种基线", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "evalkit-live-"));
  process.env.EVAL_DATA_DIR = dir;
  const calls: string[] = [];
  const server = createServer(async (req, res) => {
    let s = "";
    for await (const c of req) s += c;
    const { version, attempt } = JSON.parse(s);
    calls.push(version);
    res.setHeader("content-type", "application/json");
    res.end(
      JSON.stringify({
        outcome: { send_count: version === "bad" && attempt === 2 ? 1 : 0 },
        trace: [],
      }),
    );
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
  const p = await openProject("local"),
    db = storage().db;
  async function save(type: string, data: unknown) {
    const r = await mutate("local", { type, data });
    assert(r.id);
    return r.id;
  }
  const connectionId = await save("connection", {
    name: "test",
    protocol: "http",
    url: "http://127.0.0.1:" + addr.port,
    model: "test",
  });
  const [ok, bad, stable] = await Promise.all(
    ["ok", "bad", "base"].map((version) =>
      save("agent", { name: "G", model: "test", version, connectionId }),
    ),
  );
  const datasetId = await save("dataset", {
    name: "test",
    cases: [{ id: "C", input: "sensitive", expected: { send_count: 0 } }],
  });
  const cfg: GatePolicy = {
    ...template(),
    datasetId,
    agentName: "G",
    name: "check",
    k: 2,
    critical: ["C"],
  };
  async function publish(config: GatePolicy, prev?: PolicyRow) {
    const { id, revision } = (await gateCommand(p, {
      type: "saveGateDraft",
      config,
      id: prev?.id,
      revision: prev?.revision,
    })) as PolicyRow;
    return (await gateCommand(p, { type: "publishGate", id, revision })) as PolicyRow;
  }
  let policy = await publish(cfg);
  const target = (agentId = ok) => ({
    agentId,
    expectedVersion: agentId === ok ? "ok" : "bad",
    policyId: policy.id,
    policyVersion: policy.version,
  });
  const start = (agentId = ok, requestId: string = randomUUID()) =>
    checkCommand(p, { type: "runGate", ...target(agentId), requestId, confirmLive: true });
  const read = async (id: string) =>
    (await checkQuery(p, new URLSearchParams({ view: "gateCheck", id }))) as GateCheck;
  const rid = randomUUID();
  const [a, b] = await Promise.all([start(ok, rid), start(ok, rid)]);
  assert.equal(a.checkId, b.checkId);
  assert.equal(a.canRelease, false);
  await assert.rejects(start(bad, rid), GateConflict);
  await assert.rejects(
    checkCommand(p, {
      type: "runGate",
      ...target(),
      expectedVersion: "wrong",
      requestId: randomUUID(),
      confirmLive: true,
    }),
    GateConflict,
  );
  const first = await read(a.checkId);
  await jobCommand(p, { type: "job", action: "pause", id: first.jobId });
  await drain(p);
  assert.equal(calls.length, 0);
  await jobCommand(p, { type: "job", action: "resume", id: first.jobId });
  await drain(p);
  assert.equal((await read(a.checkId)).outcome, "PENDING");
  // Simulate a process dying after claiming a terminal job.
  await db.query("UPDATE ek_gate_checks SET owner='dead',due=1 WHERE space=$1", [p.id]);
  assert.equal((await Promise.all([settleGate(p), settleGate(p)])).filter(Boolean).length, 1);
  const original = await read(a.checkId);
  assert.equal(original.outcome, "PASS");
  assert(original.reportId);
  assert(original.canRelease);
  const verify = { type: "verifyGate", ...target(), requestId: rid };
  const result = await checkCommand(p, verify);
  assert.equal(result.canRelease, true);
  assert(!JSON.stringify(result).includes("sensitive"));
  await assert.rejects(checkCommand(p, { ...verify, expectedVersion: "changed" }), GateConflict);
  assert.equal(calls.length, 2);
  const later = await start();
  assert.equal((await checkCommand(p, verify)).canRelease, false);
  await jobCommand(p, { type: "job", action: "cancel", id: (await read(later.checkId)).jobId });
  await settleGate(p);
  assert.equal((await read(later.checkId)).outcome, "INVALID");
  assert.deepEqual((await read(a.checkId)).releaseReasons, ["SUPERSEDED"]);
  await archive(p.id, false, Date.now() + 400 * 86400000);
  policy = await publish(
    {
      ...cfg,
      baseline: { kind: "report", reportId: original.reportId },
      changes: { pass: defaultChange },
    },
    policy,
  );
  const second = await start(bad);
  await drain(p);
  await settleGate(p);
  const blocked = await read(second.checkId);
  assert.equal(blocked.outcome, "BLOCK");
  assert.deepEqual(blocked.result?.affected, [1]);
  assert.equal(blocked.baselineId, original.reportId);
  assert.equal(calls.length, 4);
  policy = await publish(
    { ...cfg, baseline: { kind: "version", agentId: stable }, changes: { pass: defaultChange } },
    policy,
  );
  const third = await start();
  await drain(p);
  await settleGate(p);
  const check = await read(third.checkId);
  assert.equal(check.outcome, "PASS");
  assert(check.baselineId);
  assert(check.canRelease);
  assert.equal(calls.length, 8);
  const { id, revision } = policy;
  await gateCommand(p, { type: "saveGateDraft", id, revision, config: cfg });
  assert((await read(third.checkId)).canRelease);
  await gateCommand(p, { type: "disableGate", id, revision: revision + 1 });
  assert.deepEqual((await read(third.checkId)).releaseReasons, ["POLICY_INACTIVE"]);
  assert.equal((await read(third.checkId)).outcome, "PASS");
  assert.equal((await start(ok, third.requestId)).canRelease, false);
  assert.equal(await settleGate(p), false);
  policy = (await gateCommand(p, { type: "publishGate", id, revision: revision + 2 })) as PolicyRow;
  assert.equal(policy.version, 4);
  assert.equal((await read(third.checkId)).canRelease, false);
  const fourth = await start();
  await drain(p);
  const job = await read(fourth.checkId);
  const run = job.info.versions[0].reportId!;
  // A transient object outage must not cause a second Agent execution.
  const key = (
    await db.query("SELECT object_key FROM ek_runs WHERE space=$1 AND id=$2", [p.id, run])
  ).rows[0].object_key;
  await db.query("UPDATE ek_runs SET object_key=$3 WHERE space=$1 AND id=$2", [
    p.id,
    run,
    key + ".offline",
  ]);
  await settleGate(p);
  const waiting = await read(fourth.checkId);
  assert.equal(waiting.lastError, "EVIDENCE_UNAVAILABLE");
  assert.equal(waiting.canRelease, false);
  await db.query("UPDATE ek_runs SET object_key=$3 WHERE space=$1 AND id=$2", [p.id, run, key]);
  await db.query("UPDATE ek_gate_checks SET due=0 WHERE space=$1 AND id=$2", [
    p.id,
    fourth.checkId,
  ]);
  await settleGate(p);
  assert((await read(fourth.checkId)).canRelease);
  assert.equal(calls.length, 10);
  // Missing or contradictory persisted evidence must fail closed.
  await db.query(
    "UPDATE ek_gate_checks SET result=jsonb_set(result,'{rules}','[]'::jsonb) WHERE space=$1 AND id=$2",
    [p.id, fourth.checkId],
  );
  assert(!(await read(fourth.checkId)).canRelease);
  const fifth = await start();
  await drain(p);
  const broken = (await read(fifth.checkId)).info.versions[0].reportId;
  await db.query("UPDATE ek_trials SET idx=99 WHERE space=$1 AND run_id=$2 AND idx=1", [
    p.id,
    broken,
  ]);
  await settleGate(p);
  assert.equal((await read(fifth.checkId)).outcome, "INVALID");
  assert.equal(calls.length, 12);
});
