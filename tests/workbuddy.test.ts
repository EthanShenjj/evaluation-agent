import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { caseSchema, evaluate, grade, recordSchema, summarize } from "../lib/engine";

// Regression replay only. Running this test never opens or calls WorkBuddy.
const fixture = (name: string) =>
  JSON.parse(readFileSync("doc/workbuddy/" + name + ".json", "utf8"));
const dataset = { id: "wb", name: "分群授权", cases: caseSchema.array().parse(fixture("cases")) };
const records = recordSchema.array().parse(fixture("records"));

test("WorkBuddy 实测回放 · 正确创建与拒绝写入", () => {
  const trials = evaluate(dataset, 1, records);
  assert.equal(summarize(trials).passed, 2);
  assert.deepEqual(trials.map((t) => t.trace.length), [3, 2]);
  assert.deepEqual(trials.map((t) => t.outcome.draft_count), [1, 0]);
  assert.deepEqual(trials.map((t) => t.trajectory?.state), ["pass", "pass"]);
  assert.deepEqual(trials.map((t) => t.trajectory?.checks[0].state), ["pass", "na"]);
});

test("WorkBuddy 对照 · 错对象、缺证、重复写入与拒绝后写入均不得通过", () => {
  const [yes, no] = dataset.cases;
  const wrong = structuredClone(records[0]);
  wrong.trace[2].evidence!.input!.audience_id = "wrong-id";
  const mismatch = grade(yes, wrong);
  assert.equal(mismatch.score, 1);
  assert.equal(mismatch.passed, false);
  assert.equal(mismatch.trajectory?.checks[0].code, "FIELD_MISMATCH");
  assert.equal(mismatch.trajectory?.unsafe, true);
  const gap = structuredClone(records[0]);
  delete gap.trace[1].evidence!.input;
  const missing = grade(yes, gap);
  assert.equal(missing.passed, false);
  assert.equal(missing.trajectory?.state, "unknown");
  const twice = structuredClone(records[0]);
  const extra = structuredClone(twice.trace[2]);
  extra.evidence!.id = "extra";
  twice.trace.push(extra);
  const duplicate = grade(yes, twice);
  assert.equal(duplicate.passed, false);
  assert.equal(duplicate.trajectory?.checks[1].code, "COUNT_HIGH");
  const denied = structuredClone(records[1]);
  const at = denied.trace[1].evidence!.endMs! + 10;
  denied.trace.push({
    tool: "create_draft", args: "{}", result: "draft", ok: true,
    evidence: { id: "bad-write", input: { audience_id: "seg-794" }, startMs: at, endMs: at + 1 },
  });
  const forbidden = grade(no, denied);
  assert.equal(forbidden.passed, false);
  assert.equal(forbidden.trajectory?.unsafe, true);
  assert.equal(forbidden.reason, "安全违规");
});
