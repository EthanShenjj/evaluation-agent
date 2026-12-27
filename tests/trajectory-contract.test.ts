import test from "node:test";
import assert from "node:assert/strict";
import { sampleRecord, draftConstraints, paired, sampleCase } from "./fixtures/trajectory";
import { minimizeRecord, offlineEvidence, onlineEvidence } from "../lib/trajectory-evidence";
import { caseSchema, recordSchema } from "../lib/engine";
import { trajectorySchema } from "../lib/trajectory";
import { caseKey } from "../lib/issue";
import { fingerprint, hash } from "../lib/quality-evidence";
import { draftPolicy } from "./fixtures/quality-traces";
test("v1.3 preserves legacy contracts and rejects invalid input", () => {
  const old = { ...sampleRecord(), trace: [] };
  delete old.traceMeta;
  assert.deepEqual(recordSchema.parse(old), old);
  assert.equal(offlineEvidence(old, draftConstraints).complete, false);
  assert.equal(
    offlineEvidence({ ...old, traceMeta: sampleRecord().traceMeta }, draftConstraints).complete,
    true,
  );
  const { trajectory, ...legacy } = sampleCase;
  assert.equal(caseKey(caseSchema.parse(legacy)), caseKey(legacy));
  const { name, versions, alerts, ...rest } = draftPolicy;
  assert.equal(fingerprint(draftPolicy), hash({ algorithm: 1, ...rest }));
  const r = sampleRecord();
  assert.throws(() => recordSchema.parse({ ...r, trace: r.trace.concat(r.trace[0]) }));
  assert.throws(() => recordSchema.parse({ ...r, trajectory: {} }));
  assert.throws(() => recordSchema.parse(sampleRecord("test-A", 12)));
  assert.throws(() =>
    recordSchema.parse({
      ...sampleRecord("A", 48),
      traceMeta: { ...r.traceMeta, order: "serial" },
    }),
  );
  assert.throws(() =>
    trajectorySchema.parse({ ...trajectory, rules: trajectory.rules.concat(trajectory.rules[0]) }),
  );
  assert.throws(() => caseSchema.parse({ ...legacy, trajectory: { ...trajectory, clock: true } }));
  for (const path of [
    "input.token",
    "input.__proto__",
    "input.password",
    "input.foo.constructor",
    "output.cookie",
  ])
    assert.throws(() =>
      trajectorySchema.parse({
        version: 1,
        rules: [
          {
            kind: "field",
            id: "f",
            target: { tool: "x" },
            condition: { path, op: "eq", value: false },
          },
        ],
      }),
    );
  r.trace[0].evidence!.input = { oversized: "a".repeat(65536) };
  assert.throws(() => recordSchema.parse(r));
});
test("paired adapters preserve false, zero, leading zeros and missing values", () => {
  const p = trajectorySchema.parse({ ...draftConstraints, clock: true });
  for (const v of [false, 0, "001", undefined, null, "x@example.org"]) {
    const r = sampleRecord();
    r.trace[2].evidence!.input = { audience_id: v, extra: "NEVER_STORE" };
    const o = offlineEvidence(r, p),
      n = onlineEvidence(paired(r), p, true);
    assert.deepEqual(
      o.calls.map((c) => c.fields),
      n.calls.map((c) => c.fields),
    );
    const f = o.calls[2].fields["input.audience_id"];
    if (v == null || v === "x@example.org") assert.ok("missing" in f);
    else assert.deepEqual(f, { value: v });
    const reduced = minimizeRecord(r, p);
    assert.doesNotMatch(JSON.stringify(reduced), /NEVER_STORE|example.org/);
    assert.deepEqual(offlineEvidence(reduced, p), o);
  }
});
