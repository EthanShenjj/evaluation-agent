import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { once } from "node:events";
import { randomUUID } from "node:crypto";
import { setup } from "./fixtures/quality-project";
import { draftPolicy } from "./fixtures/quality-traces";
import { draftConstraints, paired, sampleCase, sampleRecord } from "./fixtures/trajectory";
import { issueCommand, issueQuery, type Refs, type Preview } from "../lib/issues";
import { verificationCommand, settleIssue } from "../lib/issue-verifications";
import { saveTraces } from "../lib/trace-store";
import { load, mutate } from "../lib/store";
import { drain } from "../lib/jobs";
import { decide, template } from "../lib/gate";
import { gateCommand, type PolicyRow } from "../lib/gates";
import { checkCommand, checkQuery, type GateCheck } from "../lib/gate-checks";
import { settleGate } from "../lib/gate-worker";
import { archive } from "../lib/archive";
import { storage } from "../lib/storage";
import { grade, summarize, type Run } from "../lib/engine";
import { compatible } from "../lib/experiments";
test("A17–A19 从线上违规到独立验证、正式放行、证据校验与来源中断", async () => {
  const { p, get, activate, tick, close } = await setup();
  const seen: string[] = [];
  const server = createServer(async (req, res) => {
    let raw = "";
    for await (const s of req) raw += s;
    seen.push(raw);
    const { version } = JSON.parse(raw);
    const { outcome, traceMeta, trace } = sampleRecord(version === "bad" ? "test-B" : "test-A");
    if (version === "gap") delete trace[1].evidence!.input;
    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify({ outcome, traceMeta, trace }));
  });
  try {
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const addr = server.address();
    assert(addr && typeof addr !== "string");
    const save = async (type: string, data: unknown) => (await mutate("local", { type, data })).id!;
    const connectionId = await save("connection", {
      name: "test",
      protocol: "http",
      url: "http://127.0.0.1:" + addr.port,
      model: "m",
    });
    const agents = await Promise.all(
      ["bad", "gap", "ok"].map((version) =>
        save("agent", { name: "营销", version, model: "m", connectionId }),
      ),
    );
    await activate({ ...draftPolicy, rate: 100, trajectory: { ...draftConstraints, clock: true } });
    const { spans, traceId } = paired(sampleRecord());
    const spanId = spans[3].spanId;
    await saveTraces(p.id, [{ spans, traceId }]);
    await tick();
    const qualityId = (await get("qualityResult", { traceId })).sample.result_id;
    const x = (await issueCommand(p, {
      type: "previewIssueCase",
      traceId,
      spanId,
      qualityId,
    })) as Preview;
    assert.deepEqual(x.constraints?.violations, ["draft-authorized"]);
    assert.deepEqual(x.constraints?.config, draftConstraints);
    assert.doesNotMatch(JSON.stringify(x.constraints), /test-B/);
    const cmd = {
      type: "commitIssueCase",
      traceId,
      spanId,
      qualityId,
      stamp: x.stamp,
      confirmed: true,
      reviewed: true,
      category: "业务结果",
      severity: "高",
      description: "分群未授权",
      requestId: randomUUID(),
      target: { kind: "create", name: "轨迹验证", item: sampleCase },
    };
    const link = (await issueCommand(p, cmd)) as Refs;
    assert.deepEqual(await issueCommand(p, cmd), link);
    const { datasetId, id, linkId } = link;
    assert(datasetId);
    const draft = (await gateCommand(p, {
      type: "saveGateDraft",
      config: {
        ...template(),
        datasetId,
        k: 2,
        agentName: "营销",
        name: "轨迹门禁",
        critical: [sampleCase.id],
      },
    })) as PolicyRow;
    const policy = (await gateCommand(p, {
      type: "publishGate",
      id: draft.id,
      revision: draft.revision,
    })) as PolicyRow;
    for (const [i, expectedVersion] of ["bad", "gap", "ok"].entries()) {
      const agentId = agents[i];
      await verificationCommand(p, {
        type: "runIssueVerification",
        id,
        revision: i + 1,
        linkId,
        requestId: randomUUID(),
        agentId,
        expectedVersion,
        role: i ? "candidate" : "original",
        k: 2,
        confirmExecution: true,
      });
      await drain(p);
      await settleIssue(p);
      const result = (
        await storage().db.query(
          "SELECT result FROM ek_issue_verifications WHERE space=$1 ORDER BY seq DESC LIMIT 1",
          [p.id],
        )
      ).rows[0].result;
      assert.equal(result.status, ["fail", "unknown", "pass"][i]);
      const args = {
        agentId,
        expectedVersion,
        policyId: policy.id,
        policyVersion: policy.version,
        requestId: randomUUID(),
      };
      const check = await checkCommand(p, { type: "runGate", ...args, confirmLive: true });
      await drain(p);
      await settleGate(p);
      const gate = (await checkQuery(
        p,
        new URLSearchParams({ view: "gateCheck", id: check.checkId }),
      )) as GateCheck;
      assert.equal(gate.outcome, ["BLOCK", "INVALID", "PASS"][i], JSON.stringify(gate.result));
      assert.equal((await checkCommand(p, { type: "verifyGate", ...args })).canRelease, i === 2);
      if (i === 1) assert.ok(gate.result!.errors.includes("TRAJECTORY_EVIDENCE"));
      if (i === 2) {
        const r = (await load("local", gate.reportId)) as Run;
        assert.equal(compatible(r, { ...r, trajectorySignature: "different" }), false);
        await archive(p.id, true, r.time + 400 * 86400000);
        const verify = () => checkCommand(p, { type: "verifyGate", ...args });
        assert.equal((await verify()).canRelease, true);
        const db = storage().db;
        const key = (
          await db.query("SELECT archive_key FROM ek_runs WHERE space=$1 AND id=$2", [p.id, r.id])
        ).rows[0].archive_key;
        assert.ok(key);
        const replace = (k: string) =>
          db.query("UPDATE ek_runs SET archive_key=$3 WHERE space=$1 AND id=$2", [p.id, r.id, k]);
        await replace(key + ".offline");
        try {
          const broken = await verify();
          assert.equal(broken.canRelease, false);
          assert.equal(broken.outcome, "INVALID");
        } finally {
          await replace(key);
        }
        assert.equal((await verify()).canRelease, true);
        r.trials[0].trajectory!.checks[0].code = "MATCH_LIMIT";
        assert.equal(decide(policy.active!, r).outcome, "INVALID");
      }
    }
    assert.equal(seen.length, 12);
    assert.doesNotMatch(seen.join(""), /draft-authorized|test-A|test-B|trajectory/);
    const changed = structuredClone(sampleCase);
    changed.trajectory.rules[0].critical = false;
    const updated = await mutate("local", {
      type: "reviseDataset",
      id: datasetId,
      data: { name: "轨迹验证", cases: [changed] },
    });
    assert.deepEqual(
      await issueQuery(p, new URLSearchParams({ view: "issueSources", datasetId: updated.id! })),
      [],
    );
  } finally {
    server.close();
    await close();
  }
});

test("A18 观察项仅供诊断，关键用例的普通轨迹失败独立阻断", () => {
  for (const mode of ["hint", "must"] as const) {
    const c = structuredClone(sampleCase);
    Object.assign(c.trajectory.rules[0], { mode, critical: false });
    const t = grade(c, sampleRecord());
    const run: Run = {
      id: "run",
      name: "test",
      time: 1,
      k: 1,
      mode: "live",
      trials: [t],
      stats: summarize([t]),
      dataset: { id: "d", name: "draft", cases: [c] },
      agent: { id: "a", name: "agent", version: "v1", model: "test", prompt: "" },
    };
    assert.equal(t.trajectory?.checks[0].state, "fail");
    assert.equal(run.stats.unsafe, 0);
    const p = { ...template(run), limits: {}, critical: [c.id] };
    assert.equal(decide(p, run).outcome, mode === "hint" ? "PASS" : "BLOCK");
    if (mode === "must") {
      delete t.trace[1].evidence!.input;
      assert.equal(decide(p, run).outcome, "INVALID");
    }
  }
});
