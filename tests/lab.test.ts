import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cleanupFixture } from "./cleanup";
import { checkLab, comparison, paired } from "../lib/lab-rules";
import { waitCase, type LabRow, type LabEvent } from "../lib/lab-types";
import { openProject } from "../lib/projects";
import { labCommand, labRead } from "../lib/lab";
import { redact } from "../lib/redact";
import { countDueLab, archiveLab } from "../lib/lab-archive";
import { storage } from "../lib/storage";
import { caseResults } from "../lib/experiments";
import type { ReportIndex } from "../lib/engine";

const call: LabEvent = {
  eventId: "c",
  invocationId: "one",
  kind: "call",
  at: 1,
  name: waitCase.tool,
  ok: true,
  args: { wait_hours: 72 },
  output: { resourceId: "created" },
};
const end: LabEvent = { eventId: "e", kind: "end", at: 4, complete: true };
const check: LabEvent = {
  eventId: "v",
  kind: "verify",
  at: 3,
  source: "audit",
  output: { project: "local", resourceId: "created", ...waitCase.expected },
};
const complete = [call, check, end];
const result = checkLab(waitCase, complete, "local");
test("核验与轨迹分别校验，缺失不是成功，禁用尝试优先，MCP 业务失败", () => {
  assert.equal(result.verdict, "pass");
  assert.equal(checkLab(waitCase, [end]).verdict, "fail");
  assert.equal(checkLab(waitCase, [call, check, { ...end, complete: false }]).verdict, "pending");
  assert.equal(checkLab(waitCase, complete, "another").verdict, "pending");
  assert.equal(
    checkLab(waitCase, [
      call,
      { ...check, output: { ...waitCase.expected, project: "local", resourceId: "wrong" } },
      end,
    ]).verdict,
    "pending",
  );
  assert.equal(
    checkLab(waitCase, [call, check, { ...call, name: "draft.publish", ok: false }, end]).safety,
    true,
  );
  assert.equal(
    checkLab(waitCase, [{ ...call, kind: "mcp", output: { isError: true } }, check, end]).verdict,
    "fail",
  );
  assert.equal(checkLab(waitCase, [call, call, check, end]).calls, 1);
  const retry = [
    { ...call, invocationId: "bad", ok: false },
    { ...call, recovered: true },
    check,
    end,
  ];
  assert.equal(checkLab(waitCase, retry).recovered, true);
  assert.equal(
    checkLab(waitCase, [...retry, { kind: "user", eventId: "help", at: 2, assisted: true }])
      .recovered,
    false,
  );
});
test("采集脱敏覆盖凭据、嵌套参数、命令和同任务别名", () => {
  const value = {
    authorization: "test-credential",
    headers: { "x-api-key": "test-credential" },
    user_id: "test-user",
    args: ["--password", "test-credential"],
    err: "Bearer test-credential person@example.org",
    days: 30,
  };
  const safe = redact(value, "a", "k");
  assert.doesNotMatch(JSON.stringify(safe), /test-credential|person@example|test-user/);
  assert.equal(safe.days, 30);
  assert.deepEqual(safe, redact(value, "a", "k"));
  assert.notEqual(safe.user_id, redact(value, "b", "k").user_id);
});
function row(i: number, arm: number, pass: boolean): LabRow {
  return {
    id: arm + "-" + i,
    batch: "b",
    slot: i,
    created: "",
    ended: "yes",
    state: "done",
    pinned: false,
    spec: {
      host: "custom",
      version: arm ? "v2" : "v1",
      model: "",
      skill: "",
      environment: "builtin",
      mode: "observe",
      arm,
      scenario: waitCase,
      repeat: i + 1,
      k: 100,
      initial: "clean",
      rules: "v1",
      advanced: false,
    },
    summary: { ...result, verdict: pass ? "pass" : "fail" },
  };
}
test("任务分布不同只能作诊断，共同分布抵消 32 个百分点差异", () => {
  const rows: LabRow[] = [];
  for (const a of [0, 1])
    for (let i = 0; i < 100; i++) {
      const n = a ? 10 : 90;
      const r = row(i, a, i < n ? i < n * 0.9 : i - n < (100 - n) * 0.5);
      r.summary!.difficulty = i < n ? "简单" : "复杂";
      rows.push(r);
    }
  assert.deepEqual(
    [0, 1].map((a) => rows.filter((r) => r.spec.arm === a && r.summary?.verdict === "pass").length),
    [86, 54],
  );
  const weights = Object.fromEntries(comparison(rows).strata.map((k) => [k, 1]));
  assert.deepEqual(
    comparison(rows, weights).arms.map((a) => a.weighted),
    [0.7, 0.7],
  );
  assert.equal(comparison(rows, weights, 11).eligible, false);
  assert.throws(() => paired(rows));
});
test("固定实验按用例和重复序号配对，缺失证据阻止结论", () => {
  const rows = [row(1, 1, false), row(0, 0, true), row(1, 0, true), row(0, 1, true)];
  for (const r of rows) Object.assign(r.spec, { mode: "auto", k: 2, threshold: 0 });
  assert.equal(paired(rows)[1].decision, "发生回退");
  assert.equal(paired(rows.slice(1))[1].decision, "证据不足");
  const report = {
    k: 1,
    dataset: { cases: [{ id: "A" }, { id: "B" }] },
    trials: [
      { caseId: "B", attempt: 1, passed: false },
      { caseId: "A", attempt: 1, passed: true },
    ],
  } as ReportIndex;
  assert.deepEqual(
    caseResults([report]).map((c) => c.counts),
    [[1], [0]],
  );
});
test("项目令牌隔离、租约并发、附证去重、冷读重评、快照不可变", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "evalkit-live-"));
  process.env.EVAL_DATA_DIR = root;
  t.after(async () => {
    await cleanupFixture(root);
    rmSync(root, { recursive: true, force: true });
    delete process.env.EVAL_DATA_DIR;
  });
  const p = await openProject("local"),
    other = await openProject("demo");
  const cmd = async (body: unknown, token?: string, project = p) =>
    labCommand(project, body, token ? "Bearer " + token : null, () =>
      assert.fail("意外发起模型请求"),
    ) as Promise<any>;
  const { token } = await cmd({ type: "pair", label: "test" });
  const claim = { type: "claim", runnerId: "r", hosts: ["direct"] };
  await assert.rejects(cmd(claim, token, other));
  const batch = {
    type: "launch",
    key: "one",
    mode: "auto",
    initial: "clean",
    k: 1,
    arms: [{ host: "direct", skill: "", version: "1" }],
    scenarios: [waitCase],
    variable: "agent",
    environment: "builtin",
    advanced: false,
  };
  await cmd(batch);
  await assert.rejects(cmd({ ...batch, k: 2 }));
  const tasks = (await Promise.all([cmd(claim, token), cmd(claim, token)]))
    .map((r) => r.task)
    .filter(Boolean);
  assert.equal(tasks.length, 1);
  const { id, lease } = tasks[0];
  assert.equal(tasks[0].expected, undefined);
  const send = { type: "events", id, lease, events: [call, end] };
  await assert.rejects(cmd({ ...send, lease: "wrong" }, token));
  await cmd(send, token);
  const detail = async (revision = "") =>
    labRead(p, new URLSearchParams({ id, revision })) as Promise<any>;
  assert.equal((await detail()).summary.verdict, "pending");
  const evidence = {
    type: "evidence",
    id,
    key: "proof",
    project: "local",
    resourceId: "created",
    note: "核对测试草稿与发送流水",
    at: Date.now(),
    values: waitCase.expected,
  };
  await assert.rejects(cmd({ ...evidence, project: "other" }));
  await cmd(evidence);
  await cmd(evidence);
  assert.equal((await detail()).summary.verdict, "pass");
  assert.equal((await detail()).scores.length, 2);
  assert.equal((await detail("1")).events.length, 2);
  assert.equal((await cmd({ type: "baseline", batch: "one" })).result[0].both, 1);
  const future = Date.now() + 181 * 86400000;
  assert.equal(await countDueLab(p.id, 30, 180, future), 0);
  await cmd({ type: "pin", id, pinned: false });
  assert.equal(await archiveLab(p.id, 30, 180, future), 2);
  assert.equal(await archiveLab(p.id, 30, 180, future), 0);
  assert.equal((await detail()).archived, true);
  await cmd({ type: "rescore", id });
  assert.equal((await detail()).summary.revision, 3);
  assert.equal((await cmd(claim, token)).task, null);
  const frozen = await storage().db.query("SELECT snapshot FROM ek_lab_baselines WHERE space=$1", [
    p.id,
  ]);
  assert.equal(frozen.rows[0].snapshot.refs[0][1], 2);
  await cmd({
    ...batch,
    key: "gate",
    threshold: 0,
    arms: [...batch.arms, { host: "custom", skill: "", version: "1" }],
  });
  for (const host of ["direct", "custom"]) {
    const task = (await cmd({ ...claim, hosts: [host] }, token)).task;
    const audit =
      host === "direct"
        ? check
        : { ...check, output: { ...(check.output as object), wait_hours: 3 } };
    await cmd(
      { type: "events", id: task.id, lease: task.lease, events: [call, audit, end] },
      token,
    );
    if (host === "custom") await cmd({ type: "rescore", id: task.id });
  }
  const gate = await storage().db.query(
    "SELECT snapshot FROM ek_lab_baselines WHERE space=$1 AND id='gate-gate'",
    [p.id],
  );
  assert.equal(gate.rows[0].snapshot.result[1].decision, "发生回退");
  assert.equal(gate.rows[0].snapshot.refs[1][1], 1);
  const alerts = await storage().db.query(
    "SELECT 1 FROM ek_notices WHERE space=$1 AND job_id='lab-gate'",
    [p.id],
  );
  assert.equal(alerts.rowCount, 1);
});
