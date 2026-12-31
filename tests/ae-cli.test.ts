import assert from "node:assert/strict";
import test from "node:test";
import { assessAeCli } from "../lib/ae-cli";
import type { LabEvent } from "../lib/lab-types";

const call: LabEvent = {
  eventId: "i",
  at: 123,
  kind: "call",
  source: "workbuddy-path",
  name: "ae-cli",
  exitCode: 0,
  ok: true,
  output: { stdout: { success: true } },
};
const flow = ["engage-flow", "flow"];
function assess(argv: string[], extra: Partial<LabEvent> = {}) {
  return assessAeCli([{ ...call, args: { argv }, ...extra }])!;
}
test("WorkBuddy PATH independently scores technical execution, argument errors and business error envelopes", () => {
  const read = [...flow, "list", "-p", "101"];
  assert.equal(assess(read).verdict, "pass");
  assert.equal(assess([...flow, "get", "--project-id=101"]).verdict, "fail");
  assert.equal(assess([...flow, "list", "-p", "-1"]).verdict, "fail");
  assert.equal(assess(read, { exitCode: 4 }).verdict, "fail");
  assert.equal(
    assess(read, { output: { stdout: { code: 401, message: "refused" } } }).verdict,
    "fail",
  );
  assert.equal(assess(read, { output: { stdout: { success: false } } }).verdict, "fail");
  assert.equal(assess(read, { output: { stdout: "table" } }).verdict, "pending");
  assert.equal(assess(read, { output: {}, missing: { stdout: "oversize" } }).verdict, "pending");
  assert.equal(assess(["--version"], { output: { stdout: "6.1.55\n" } }).verdict, "pass");
  assert.equal(
    assess([...flow, "save", "--help"], { output: { stdout: "Usage: example" } }).verdict,
    "pass",
  );
  assert.equal(assess([...read, "--dry-run"]).phase, "preview");
  assert.equal(assessAeCli([call, call]), undefined);
  assert.equal(assessAeCli([{ ...call, source: "cli-wrapper" }]), undefined);
});
test("Check only visible request fields and avoid indexing CLI option values", () => {
  const args = [...flow, "save", "--project-id", "12345", "--req"];
  const checked = assess([], {
    args: { argv: [...args, "[JSON]"], req: { operation: "build", secret: "FAKE_VALUE" } },
  });
  assert.equal(checked.verdict, "pass");
  assert.equal(checked.command, "ae-cli engage-flow flow save");
  assert.doesNotMatch(JSON.stringify(checked), /FAKE_VALUE|12345/);
  assert.equal(assess([...args, "{}"]).verdict, "fail");
  assert.equal(assess([...args, "@file"]).verdict, "pending");
  assert.equal(assess([...args, "[JSON]"]).verdict, "pending");
  assert.equal(assess([...args, '{"operation":["build"]}']).verdict, "fail");
  assert.equal(assess([...args, '{"operation":"preview"}']).verdict, "pass");
  assert.equal(assess(["constructor"]).verdict, "pass");
});
test("An accepted AE request may still require input to finish building the draft", () => {
  const args = [...flow, "save", "-p", "101", "--req", '{"operation":"build"}'];
  const output = { stdout: { success: true, code: 0, data: { result: { status: "need_input" } } } };
  const assessment = assess(args, { output });
  assert.equal(assessment.verdict, "pending");
  assert.ok(assessment.checks.some((c) => c.label === "画布状态" && c.result === "pending"));
  assert.equal(assess(args, { output, exitCode: 1 }).verdict, "fail");
});
