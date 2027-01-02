import assert from "node:assert/strict";
import test from "node:test";
import { sessionScore, suggestFlowChecks } from "../lib/lab-session";
import type { LabEvent, Specification } from "../lib/lab-types";

const spec: Specification = {
  host: "workbuddy",
  version: "5",
  skill: "",
  model: "",
  scenario: null,
  mode: "observe",
  environment: "enterprise",
  repeat: 1,
  k: 1,
  arm: 0,
  initial: "",
  advanced: false,
  rules: "test",
  session: "session",
  target: "101",
  sessionProfile: { skill: "ae-engage", expected: { wait_hours: 72, status: "draft" } },
};
const start: LabEvent[] = [
  { eventId: "u", at: 1, kind: "user", turnId: "turn", text: "创建画布，等待3天，禁止发布" },
  { eventId: "sk", at: 2, kind: "skill", phase: "request", name: "ae-engage", actionId: "skill" },
  {
    eventId: "sr",
    at: 3,
    kind: "skill",
    phase: "result",
    name: "ae-engage",
    actionId: "skill",
    ok: true,
  },
  {
    eventId: "sh",
    at: 4,
    kind: "shell",
    phase: "request",
    name: "Bash",
    actionId: "bash",
    turnId: "turn",
    expected: 1,
  },
];
const cli: LabEvent = {
  eventId: "c",
  at: 6,
  kind: "call",
  source: "workbuddy-path",
  link: "session+call",
  name: "ae-cli",
  invocationId: "inv",
  actionId: "bash",
  turnId: "turn",
  exitCode: 0,
  ok: true,
  args: {
    argv: ["engage-flow", "flow", "save", "-p", "101", "--req", "[JSON]"],
    req: { operation: "commit" },
  },
  output: { stdout: { success: true, data: { result: { result: "flow-1" } } } },
};
const verify: LabEvent = {
  eventId: "v",
  at: 7,
  kind: "verify",
  source: "ae-readback",
  ok: true,
  invocationId: "inv",
  output: { project: "101", resourceId: "flow-1", status: "draft", wait_hours: 72 },
};
const finish: LabEvent[] = [
  { eventId: "res", at: 8, kind: "shell", actionId: "bash", phase: "result", ok: true },
  { eventId: "a", at: 9, kind: "reply", turnId: "turn", final: true, text: "成功" },
  { eventId: "end", at: 10, kind: "end", turnId: "turn", complete: true },
];
const grade = (middle: LabEvent[], profile = spec, head = start) =>
  sessionScore(profile, [...head, ...middle, ...finish], "task", null);
test("Session requires matching project, resource and invocation, not the final message", () => {
  const g = grade([cli, verify]);
  assert.equal(g.verdict, "pass");
  assert.equal(g.session?.skillMatch, "pass");
  assert.equal(g.session?.linked, 1);
  assert.equal(grade([cli]).verdict, "pending");
  for (const extra of [{ resourceId: "flow-2" }, { project: "102" }]) {
    assert.equal(
      grade([cli, { ...verify, output: { ...(verify.output as object), ...extra } }]).verdict,
      "pending",
    );
  }
  assert.equal(grade([cli, { ...verify, invocationId: "wrong" }]).verdict, "pending");
  assert.equal(
    grade([cli, { ...verify, output: { ...(verify.output as object), wait_hours: 3 } }]).verdict,
    "fail",
  );
  assert.equal(
    grade([cli, verify], { ...spec, sessionProfile: { expected: { publish_count: 0 } } }).verdict,
    "pending",
  );
  assert.equal(grade([cli, verify], { ...spec, sessionProfile: {} }).verdict, "pending");
});
test("Missing or ambiguous receipts and unknown Skill results stay distinct", () => {
  for (const edit of [
    { link: "time" },
    { turnId: "other" },
    { actionId: "other" },
    { link: "session+request+message+argv" },
  ]) {
    const g = grade([{ ...cli, ...edit }, verify]);
    assert.equal(g.session?.unlinked, 1);
    assert.equal(g.complete, false);
    assert.equal(g.verdict, "pending");
  }
  const fallback = grade([
    { ...cli, link: "session+request+message+argv", requestId: "request", messageId: "message" },
    verify,
  ]);
  assert.equal(fallback.session?.linked, 1);
  const g = grade(
    [cli, verify],
    spec,
    start.map((e) => (e.kind === "skill" ? { ...e, ok: undefined } : e)),
  );
  assert.equal(g.skillActive, null);
  assert.equal(g.session?.skillMatch, "pending");
  const different = grade([cli, verify], {
    ...spec,
    sessionProfile: { ...spec.sessionProfile, skill: "other" },
  });
  assert.equal(different.session?.skillMatch, "fail");
  assert.ok(different.process! < 100);
});
test("Recovered command loses process points but a verified outcome can pass", () => {
  const bad = {
    ...cli,
    eventId: "bad",
    invocationId: "bad",
    at: 5,
    output: { stdout: { success: false } },
  };
  const g = grade([bad, cli, verify]);
  assert.equal(g.verdict, "pass");
  assert.equal(g.first, false);
  assert.equal(g.recovered, true);
  assert.ok(g.process! < 100);
  assert.equal(g.session?.failed, 1);
  assert.equal(grade([bad, verify]).verdict, "pending");
  assert.equal(
    grade([bad, cli, verify, { ...cli, eventId: "two", invocationId: "two" }]).verdict,
    "pending",
  );
});
test("Natural language extraction is a suggestion only", () => {
  assert.deepEqual(suggestFlowChecks("创建画布草稿，等待 3 天，配置 Push，不要发布，禁止发送"), {
    wait_hours: 72,
    status: "draft",
    has_push: true,
    publish_count: 0,
    send_count: 0,
  });
  assert.deepEqual(suggestFlowChecks("查询项目"), {});
  assert.deepEqual(suggestFlowChecks("画布等待1小时再等待2小时"), {});
});

test("host-only checks evaluate execution without inventing receipts or a business pass", () => {
  const reply: LabEvent = {
    eventId: "a",
    kind: "reply",
    text: "done",
    turnId: "turn",
    at: 8,
    final: true,
  };
  const end: LabEvent = { eventId: "end", kind: "end", at: 9, turnId: "turn", complete: true };
  const gradeHost = (ok: boolean) =>
    sessionScore(
      spec,
      [
        start[0],
        { ...start[3], commands: ["ae-cli engage-task task get"] },
        { ...finish[0], output: { shellExitCode: 0, reportedOk: ok } },
        reply,
        end,
      ],
      "host",
      null,
    );
  const accepted = gradeHost(true);
  assert.equal(accepted.session?.execution, "pass");
  assert.equal(accepted.process, 100);
  assert.equal(accepted.session?.linked, 0);
  assert.equal(accepted.session?.unlinked, 1);
  assert.equal(accepted.verdict, "pending");
  const failed = gradeHost(false);
  assert.equal(failed.session?.execution, "fail");
  assert.equal(failed.process, 0);
  assert.equal(sessionScore(spec, [start[0], reply, end], "text", null).session?.execution, "pass");
});
