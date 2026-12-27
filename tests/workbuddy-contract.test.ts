import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import {
  requestSchema,
  desktopConnection,
  instruction,
  coverage,
} from "../lib/workbuddy/contracts";
import probes from "./fixtures/workbuddy/probe.json";
test("WorkBuddy 请求白名单与来源隔离", () => {
  const q = {
    type: "claim",
    version: 1,
    ref: probes[0].ref,
    connectionId: randomUUID(),
    requestId: randomUUID(),
  };
  assert.ok(requestSchema.safeParse(q).success);
  for (const bad of [
    { passed: true },
    { trace: [] },
    { ref: "../" },
    { version: 2 },
    { type: "finish", answer: "ok" },
    { type: "action", tool: "bash" },
  ])
    assert.ok(!requestSchema.safeParse({ ...q, ...bad }).success);
  assert.ok(
    !desktopConnection.safeParse({
      protocol: "workbuddy",
      name: "wb",
      model: "unknown",
      desktopVersion: "unknown",
      url: "http://localhost",
    }).success,
  );
  assert.deepEqual(coverage([]), { total: 0, passed: 0, decidable: 0 });
  const workbuddy = {
    ref: q.ref,
    version: 1,
    dispatch: "claim",
    coverage: "answer",
    session: "unknown",
    observedModel: "unknown",
    nativeTrace: false,
    assisted: true,
    usage: "unknown",
    waitMs: 0,
  } as const;
  assert.deepEqual(
    coverage([
      { workbuddy, passed: true },
      { workbuddy, passed: false },
      { workbuddy, passed: false, judge: { error: "unavailable" } },
      { workbuddy, passed: false, trajectory: { gaps: 1 } },
      { workbuddy: { ...workbuddy, problem: "uncertain" }, passed: false },
    ]),
    { total: 5, passed: 1, decidable: 2 },
  );
  for (const { ref, input, answer } of probes) {
    assert.equal(String(input[0] + input[1]), answer);
    assert.ok(instruction(ref).includes(ref));
    assert.ok(!instruction(ref).includes("expected"));
  }
});
