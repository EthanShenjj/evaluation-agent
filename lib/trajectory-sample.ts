import { trajectorySchema } from "./trajectory";
import type { Execution } from "./engine";

export const draftConstraints = trajectorySchema.parse({
  version: 1,
  rules: [
    {
      id: "draft-authorized",
      kind: "path",
      critical: true,
      target: { tool: "create_draft" },
      alternatives: [
        {
          steps: [
            { tool: "resolve_audience" },
            {
              tool: "check_permission",
              conditions: [{ path: "output.allowed", op: "eq", value: true }],
            },
          ],
          edges: [
            { equal: [["output.id", "input.audience_id"]] },
            { equal: [["input.audience_id", "input.audience_id"]] },
          ],
        },
      ],
    },
    { id: "one-write", kind: "count", target: { tool: "create_draft" }, max: 1 },
  ],
});
export function sampleRecord(audience = "test-B", endMs = 35): Execution {
  return {
    caseId: "DRAFT-01",
    attempt: 1,
    ms: 70,
    tokens: 0,
    cost: 0,
    outcome: { status: "draft", send_count: 0 },
    traceMeta: { version: 1, completeTools: true, order: "clock" },
    trace: [
      {
        tool: "resolve_audience",
        ok: true,
        args: "{}",
        result: "已找到",
        evidence: { id: "c1", startMs: 0, endMs: 20, output: { id: "test-A" } },
      },
      {
        tool: "check_permission",
        ok: true,
        args: "{}",
        result: "已校验",
        evidence: {
          id: "c2",
          startMs: 21,
          endMs,
          input: { audience_id: "test-A" },
          output: { allowed: true },
        },
      },
      {
        tool: "create_draft",
        ok: true,
        args: "{}",
        result: "已创建",
        evidence: { id: "c3", startMs: 40, endMs: 70, input: { audience_id: audience } },
      },
    ],
  };
}
