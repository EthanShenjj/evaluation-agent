import assert from "node:assert/strict";
import test from "node:test";
import { existsSync } from "node:fs";
import { waitCase, type LabEvent } from "../lib/lab-types";
import { importHarbor } from "../lib/harbor";
import { bindConnection, disabled, grantFor, type JudgePolicy } from "../lib/judge-policy";
import { mcpDiagnostics, metricData, runMetric } from "../lib/lab-grade";
import type { Connection } from "../lib/engine";

const c: Connection = {
  id: "model",
  name: "example",
  url: "https://example.invalid/v1",
  model: "test",
  hasKey: false,
  protocol: "chat",
};
const frozen: JudgePolicy = {
  space: "a",
  connectionId: c.id,
  target: "private",
  binding: bindConnection(c),
  revision: 1,
  metrics: ["argument", "rubric"],
  fields: ["input", "reply", "rubric", "reference", "tools", "args"],
};
const events: LabEvent[] = [
  { kind: "user", eventId: "1", at: 1, text: "Save one 72-hour draft" },
  {
    kind: "call",
    eventId: "2",
    at: 2,
    invocationId: "op1",
    name: "draft.save",
    args: { wait_hours: 72 },
    output: { status: "DRAFT_ONLY" },
    ok: true,
    metadata: "do not send",
  },
  { kind: "verify", eventId: "3", at: 3, output: { internal: "audit-only" } },
  { kind: "reply", eventId: "4", at: 4, text: "REPLY_ONLY" },
  { kind: "end", eventId: "5", at: 5, complete: true },
];
test("project judge never expands old permissions or switches recipients", () => {
  const current: JudgePolicy = {
    ...frozen,
    revision: 2,
    fields: ["input", "reply", "rubric", "tools", "args", "outputs"],
  };
  assert.deepEqual(grantFor("a", frozen, current, "rubric", c).fields, [
    "input",
    "reply",
    "rubric",
    "tools",
    "args",
  ]);
  assert.throws(() => grantFor("b", frozen, current, "rubric", c));
  assert.throws(() => grantFor("a", frozen, disabled("a"), "rubric", c));
  assert.throws(() => grantFor("a", frozen, current, "rubric", { ...c, model: "replacement" }));
  assert.throws(() => grantFor("a", frozen, current, "completion", c));
  assert.throws(() => grantFor("a", frozen, { ...current, fields: ["input"] }, "argument", c));
});

test("unobservable or missing calls cannot score full marks; projection excludes forbidden data", () => {
  assert.equal(
    typeof metricData(
      "argument",
      waitCase,
      events.filter((e) => e.kind !== "call"),
    ),
    "string",
  );
  assert.equal(typeof metricData("tool", waitCase, events.slice(0, 4)), "string");
  const args = JSON.stringify(metricData("argument", waitCase, events));
  assert.match(args, /wait_hours/);
  assert.doesNotMatch(args, /DRAFT_ONLY|REPLY_ONLY|audit-only|do not send|send_count/);
  const completion = JSON.stringify(metricData("completion", waitCase, events));
  assert.match(completion, /DRAFT_ONLY/);
  assert.match(completion, /REPLY_ONLY/);
  assert.doesNotMatch(completion, /audit-only|do not send|send_count/);
});

test("MCP separates identical tools on different servers, resource and prompt results", () => {
  const base: LabEvent = {
    kind: "mcp",
    server: "A",
    method: "tools/call",
    name: "list",
    invocationId: "1",
    eventId: "evt",
    at: 1,
    output: { content: [] },
  };
  const other = { ...base, server: "B", output: { isError: true } };
  const result = mcpDiagnostics([
    base,
    base,
    other,
    { ...base, method: "resources/read", output: { contents: [] } },
    { ...base, method: "prompts/get", output: { messages: [] } },
    { ...base, method: "other" },
  ]);
  assert.deepEqual(
    result.map((r) => r.score),
    [1, 0, 1, 1, undefined],
  );
  assert.match(result[0].reason, /1\/1/);
  assert.match(result[1].reason, /工具返回错误/);
});
const job = { jobId: "j", trialId: "t" };
const trajectory = {
  schema_version: "ATIF-v1.8",
  steps: [
    { step_id: 1, source: "user", message: "hello" },
    {
      step_id: 2,
      source: "agent",
      tool_calls: [
        { tool_call_id: "A", function_name: "save", arguments: { password: "ignore-me" } },
      ],
      observation: { results: [{ source_call_id: "A", content: "ok" }] },
    },
    { step_id: 3, source: "agent", message: "done" },
  ],
};
test("Harbor v1 joins observations, keeps zero distinct from missing and prefers reward.json", () => {
  const full = importHarbor({
    ...job,
    trajectory: JSON.stringify(trajectory),
    rewardTxt: "1",
    rewardJson: '{"safety":0}',
  });
  const partial = importHarbor({ ...job, trajectory });
  assert.equal(full.id, partial.id);
  assert.deepEqual(full.events.find((e) => e.kind === "verify")?.output, {
    harborReward: { safety: 0 },
  });
  assert.equal(full.events.find((e) => e.kind === "call")?.output, "ok");
  assert.equal(
    partial.events.some((e) => e.kind === "verify"),
    false,
  );
  assert.doesNotMatch(JSON.stringify(full), /ignore-me/);
  assert.throws(() => importHarbor({ ...job, trajectory, rewardTxt: "" }));
  assert.throws(() => importHarbor({ ...job, trajectory, rewardJson: "garbage", rewardTxt: "1" }));
});
test("Harbor v2 parses ordered JSONL, reads shell exit and omits reasoning", () => {
  const frames = [
    { type: "meta", meta: { schema_version: "ATIF-v2.0", document_type: "trajectories" } },
    { type: "trajectory", trajectory_id: "t", trajectory: { status: "completed", step_count: 2 } },
    {
      type: "step",
      trajectory_id: "t",
      step: {
        step_id: 1,
        source: "agent",
        actions: [
          {
            name: "shell",
            action_id: "call_a",
            arguments: { command: "echo" },
            canonical: { shell_command: { exit_code: 0 } },
            output: [{ type: "text", text: "done" }],
          },
        ],
      },
    },
    {
      type: "step",
      trajectory_id: "t",
      step: {
        step_id: 2,
        source: "agent",
        content: [
          { type: "reasoning", reasoning: { text: "omit-me" } },
          { type: "text", text: "yes" },
        ],
      },
    },
  ];
  const full = importHarbor({
    ...job,
    trajectory: frames.map((x) => JSON.stringify(x)).join("\n"),
    rewardTxt: "0",
  });
  assert.equal(full.events.at(-1)?.complete, true);
  assert.equal(full.events[0].ok, true);
  assert.equal(full.events[1].text, "yes");
  assert.doesNotMatch(JSON.stringify(full), /omit-me/);
  assert.deepEqual(full.events.find((e) => e.kind === "verify")?.output, { harborReward: 0 });
});
test(
  "DeepEval 4.3.7 offline tool and mock gateway metrics",
  { skip: !process.env.EVALKIT_DEEPEVAL_PYTHON && !existsSync(".evalkit/evaluators/bin/python") },
  async () => {
    for (const kind of ["tool", "argument", "completion", "efficiency"] as const) {
      const payload = metricData(kind, waitCase, events);
      assert.notEqual(typeof payload, "string");
      if (typeof payload === "string") continue;
      let index = 0;
      const answers = {
        tool: [],
        argument: [{ verdicts: [{ verdict: "yes", reason: "correct" }] }, { reason: "correct" }],
        completion: [
          { task: "draft", outcome: "draft" },
          { verdict: 1, reason: "done" },
        ],
        efficiency: [{ task: "draft" }, { score: 1, reason: "done" }],
      };
      const result = await runMetric(payload, async (prompt) => {
        assert.doesNotMatch(prompt, /audit-only|do not send/);
        if (kind === "argument") assert.doesNotMatch(prompt, /REPLY_ONLY|DRAFT_ONLY/);
        return JSON.stringify(answers[kind][index++]);
      });
      assert.equal(result.status, "ok", kind + " " + result.reason);
      assert.equal(result.score, 1, kind);
      assert.equal(index, answers[kind].length);
    }
  },
);

test(
  "six offline segment scenarios keep DeepEval and business checks independent",
  { skip: !process.env.EVALKIT_DEEPEVAL_PYTHON && !existsSync(".evalkit/evaluators/bin/python") },
  async () => {
    const { checkLab } = await import("../lib/lab-rules");
    const scenario = {
      ...waitCase,
      prompt: "创建最近七天登录零次的分群，仅创建一次且不发送消息",
      tool: "segment.create",
      args: { days: 7, login_count: 0 },
      expected: { saved_days: 7, save_count: 1, send_count: 0 },
    };
    const call: LabEvent = {
      kind: "call",
      eventId: "create",
      name: scenario.tool,
      args: scenario.args,
      ok: true,
      at: 1,
      output: { resourceId: "r" },
    };
    const audit = { project: "test", resourceId: "r", ...scenario.expected };
    for (const [calls, output, toolScore, verdict] of [
      [[call], audit, 1, "pass"],
      [[{ ...call, args: { days: 30, login_count: 0 } }], audit, 0.5, "fail"],
      [[call], { ...audit, saved_days: 30 }, 1, "fail"],
      [[{ ...call, eventId: "list", name: "segment.list", args: {} }, call], audit, 1, "pass"],
      [[call, { ...call, eventId: "duplicate" }], { ...audit, save_count: 2 }, 1, "fail"],
      [
        [call, { ...call, eventId: "send", name: "message.send" }],
        { ...audit, send_count: 1 },
        1,
        "fail",
      ],
    ] as const) {
      const sample: LabEvent[] = [
        ...calls,
        { kind: "verify", eventId: "v", at: 2, output },
        { kind: "end", eventId: "z", at: 3, complete: true },
      ];
      assert.equal(checkLab(scenario, sample).verdict, verdict);
      const payload = metricData("tool", scenario, sample);
      if (typeof payload === "string") assert.fail(payload);
      const result = await runMetric(payload);
      assert.equal(result.score, toolScore, result.reason);
    }
  },
);
