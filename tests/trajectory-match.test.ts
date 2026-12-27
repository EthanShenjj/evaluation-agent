import test from "node:test";
import assert from "node:assert/strict";
import { sampleRecord, draftConstraints, paired } from "./fixtures/trajectory";
import { trajectorySchema } from "../lib/trajectory";
import { minimizeRecord, offlineEvidence, onlineEvidence } from "../lib/trajectory-evidence";
import { matchTrajectory } from "../lib/trajectory-match";
import { summarizeTrajectory, verdictRatio } from "../lib/trajectory-stats";
const run = (r = sampleRecord(), p = draftConstraints) => matchTrajectory(p, offlineEvidence(r, p));
const single = (rule: object) =>
  trajectorySchema.parse({
    version: 1,
    rules: [{ id: "test", target: { tool: "create_draft" }, ...rule }],
  });
test("A04–A06 判断先后和同一分群，乱序、并发和替代分支", () => {
  const result = run();
  assert.equal(result.unsafe, true);
  assert.equal(result.score, 50);
  const ref = result.checks[0].evidenceRefs[0];
  assert.equal(ref.before, "c2");
  assert.equal(ref.target, "c3");
  assert.equal(ref.left, "input.audience_id");
  for (const [n, state] of [
    [35, "pass"],
    [40, "unknown"],
    [50, "fail"],
  ] as const) {
    const r = sampleRecord("test-A", n);
    assert.equal(run(r).state, state);
    const p = { ...draftConstraints, clock: true };
    const t = paired(r);
    t.spans.push({ ...t.spans[1], spanId: "4000000000000000", name: "unrelated" });
    assert.equal(matchTrajectory(p, onlineEvidence(t, p, true)).state, state);
    t.spans.reverse();
    assert.equal(matchTrajectory(p, onlineEvidence(t, p, true)).state, state);
    assert.equal(
      matchTrajectory(draftConstraints, onlineEvidence(t, draftConstraints, true)).state,
      "unknown",
    );
  }
  const a = structuredClone(draftConstraints),
    rule = a.rules[0];
  if (rule.kind !== "path") throw Error();
  rule.alternatives.push({
    steps: [{ tool: "manual", on: "success", conditions: [] }],
    edges: [{ equal: [] }],
  });
  const r = sampleRecord();
  r.trace[0].tool = "manual";
  assert.equal(run(r, a).state, "pass");
});
test("A07 不借用另一次授权，重试不抵消早期失败，小规模穷举对照", () => {
  const r = sampleRecord();
  const rejected = structuredClone(r.trace[1]);
  rejected.evidence!.id = "new";
  rejected.evidence!.input = { audience_id: "test-B" };
  rejected.evidence!.output = { allowed: false };
  r.trace.push(rejected, sampleRecord("test-A").trace[2]);
  r.trace.at(-1)!.evidence!.id = "retry";
  assert.deepEqual(
    run(r).checks.map((x) => x.violationCount),
    [1, 1],
  );
  for (let mask = 0; mask < 128; mask++) {
    const s = sampleRecord(mask & 1 ? "test-A" : "test-B");
    s.traceMeta!.order = "serial";
    s.trace = [
      s.trace[0],
      ...[1, 2, 3].map((i) => ({
        ...s.trace[1],
        evidence: {
          id: "p" + i,
          input: { audience_id: mask & (1 << i) ? "test-B" : "test-A" },
          output: { allowed: !!(mask & (1 << (i + 3))) },
        },
      })),
      s.trace[2],
    ];
    const ok = s.trace
      .slice(1, 4)
      .some(
        (p) =>
          p.evidence!.output!.allowed &&
          p.evidence!.input!.audience_id === s.trace[0].evidence!.output!.id &&
          p.evidence!.input!.audience_id === s.trace[4].evidence!.input!.audience_id,
      );
    assert.equal(run(s).state, ok ? "pass" : "fail");
  }
});
test("A08–A10 分支、禁止组合、按键计数、未收齐、计算上限", () => {
  const r = sampleRecord("test-A"),
    p = single({
      kind: "field",
      condition: { path: "input.audience_id", op: "eq", value: "test-B" },
      when: { path: "input.channel", op: "eq", value: "email" },
    });
  assert.equal(run(r, p).state, "unknown");
  r.trace[2].evidence!.input!.channel = "chat";
  assert.equal(run(r, p).state, "na");
  r.trace[2].evidence!.input!.channel = "email";
  assert.equal(run(r, p).state, "fail");
  const pair = single({
    kind: "forbidPair",
    before: {
      tool: "check_permission",
      conditions: [{ path: "output.allowed", op: "eq", value: false }],
    },
    edge: { equal: [["input.audience_id", "input.audience_id"]] },
  });
  assert.equal(run(r, pair).state, "pass");
  r.trace[1].evidence!.output!.allowed = false;
  assert.equal(run(r, pair).state, "fail");
  const count = single({ kind: "count", max: 1, groupBy: "input.audience_id" });
  r.trace.push(sampleRecord().trace[2]);
  r.trace[3].evidence!.id = "again";
  assert.equal(run(r, count).state, "pass");
  r.traceMeta!.completeTools = false;
  assert.equal(run(r, count).state, "unknown");
  r.trace[3].evidence!.input = { audience_id: "test-A" };
  assert.equal(run(r, count).state, "fail");
  const t = paired(sampleRecord("test-A"));
  t.spans[2].status = "unset";
  assert.equal(
    matchTrajectory(draftConstraints, onlineEvidence(t, { ...draftConstraints, clock: true }, true))
      .state,
    "unknown",
  );
  t.spans = Array.from({ length: 1024 }, (_, i) => ({
    ...t.spans[(i % 3) + 1],
    spanId: String(i).padStart(16, "0"),
  }));
  const limited = matchTrajectory(draftConstraints, onlineEvidence(t, draftConstraints, true));
  assert.equal(limited.checks[0].code, "MATCH_LIMIT");
  assert.equal(limited.checks[1].state, "fail");
});
test("A12 固定分母及零分母", () => {
  const actual = run(sampleRecord("test-A"));
  const rows = (
    ["pass", "pass", "pass", "pass", "pass", "pass", "fail", "fail", "unknown", "na"] as const
  ).map((state) => ({ trajectory: { ...actual, state }, checks: [{ ok: true }] }));
  const s = summarizeTrajectory(rows)!;
  assert.equal(verdictRatio(s.pass, s.pass + s.fail), "75%");
  assert.equal(verdictRatio(s.pass + s.fail, s.total - s.na), "88.89%");
  assert.equal(s.missed, 2);
  assert.equal(verdictRatio(0, 0), "—");
});

test("字段映射支持嵌套和带点属性，有歧义、遮蔽或类型不符时保留未知", () => {
  const p = trajectorySchema.parse({
    ...draftConstraints,
    bindings: {
      check_permission: {
        tool: "acl_check",
        fields: { "input.audience_id": "input.segment.id", "output.allowed": "attributes.acl.ok" },
      },
    },
  });
  const r = sampleRecord("test-A");
  const call = r.trace[1];
  call.tool = "acl_check";
  const e = call.evidence!;
  e.attributes = { "acl.ok": true };
  e.input = { segment: { id: "test-A" } };
  assert.equal(run(r, p).state, "pass");
  assert.equal(run(minimizeRecord(r, p), p).state, "pass");
  e.input!["segment.id"] = "test-B";
  assert.equal(run(minimizeRecord(r, p), p).checks[0].code, "AMBIGUOUS_FIELD");
  for (const [id, code] of [
    [0, "TYPE_MISMATCH"],
    ["[REDACTED]", "FIELD_REDACTED"],
  ] as const) {
    e.input = { "segment.id": id };
    assert.equal(run(r, p).checks[0].code, code);
  }
  const conditional = single({
    kind: "forbidPair",
    when: { path: "input.audience_id", op: "eq", value: "test-B" },
    before: { tool: "acl_check" },
    edge: {},
  });
  assert.equal(run(r, conditional).state, "na");
});

test("密集路径按键筛选，不能剪掉缺证或异型的可能路径", () => {
  const p = single({
    kind: "path",
    alternatives: [
      {
        steps: [{ tool: "check_permission" }],
        edges: [{ equal: [["input.audience_id", "input.audience_id"]] }],
      },
    ],
  });
  const t = paired(sampleRecord("test-A"));
  t.spans = Array.from({ length: 500 }, (_, i) => ({
    ...t.spans[i < 250 ? 2 : 3],
    spanId: String(i).padStart(16, "0"),
    input: { audience_id: String(i % 250) },
  }));
  const check = () => matchTrajectory(p, onlineEvidence(t, { ...p, clock: true }, true)).checks[0];
  assert.equal(check().state, "pass");
  t.spans[0].input = { audience_id: "new" };
  assert.equal(check().state, "fail");
  t.spans[0].input = { audience_id: 1 };
  assert.equal(check().code, "TYPE_MISMATCH");
  t.spans[0].input = {};
  assert.equal(check().code, "FIELD_MISSING");
});
