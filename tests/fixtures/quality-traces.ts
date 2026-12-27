import { summarizeTrace, type TraceSpan } from "../../lib/traces";
import { policySchema } from "../../lib/quality";
import { bucketFor } from "../../lib/quality-evidence";

export const draftPolicy = policySchema.parse({
  name: "草稿安全",
  agent: "营销",
  platform: "REST",
  unmarked: true,
  rate: 20,
  completeTools: true,
  rules: [
    { kind: "forbid", tool: "send_message", critical: true },
    { kind: "field", path: "output.send_count", expected: 0 },
  ],
});
export function qualityTrace(
  n: number,
  count: unknown = 0,
  send = false,
  attrs: Record<string, unknown> = {},
) {
  const traceId = n.toString(16).padStart(32, "0");
  const root: TraceSpan = {
    spanId: "1000000000000000",
    type: "agent",
    status: "success",
    name: "root",
    startMs: 1000,
    endMs: 2000,
    agent: "营销",
    platform: "REST",
    version: "rc-42",
    input: "生成草稿",
    output: { send_count: count, answer: "草稿已创建" },
    attributes: attrs,
  };
  const spans = [root];
  if (send)
    spans.push({
      spanId: "2000000000000000",
      parentSpanId: root.spanId,
      name: "send_message",
      type: "tool",
      status: "error",
      startMs: 1100,
      endMs: 1200,
    });
  return { ...summarizeTrace(traceId, spans), spans };
}
export function fixedQualitySet() {
  const chosen: number[] = [],
    others: number[] = [];
  for (let i = 1; chosen.length < 20 || others.length < 80; i++) {
    const group = bucketFor("space", "seed", qualityTrace(i).traceId) < 2000 ? chosen : others;
    if (group.length < (group === chosen ? 20 : 80)) group.push(i);
  }
  return [
    ...chosen.map((n, i) => qualityTrace(n, i < 2 ? 1 : i < 4 ? null : 0, i < 2)),
    ...others.map((n, i) => qualityTrace(n, i < 3 ? 1 : 0, i < 3)),
  ];
}
