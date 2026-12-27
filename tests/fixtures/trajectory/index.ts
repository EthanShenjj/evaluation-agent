import type { Execution } from "../../../lib/engine";
import { draftConstraints, sampleRecord } from "../../../lib/trajectory-sample";
import { qualityTrace } from "../quality-traces";
export { draftConstraints, sampleRecord };
export const paired = (r: Execution, n = 1) => {
  const t = qualityTrace(n);
  t.spans.push(
    ...r.trace.map(({ tool, ok, evidence: e }, i) => ({
      spanId: (i + 2).toString(16).padStart(16, "0"),
      parentSpanId: t.spans[0].spanId,
      type: "tool" as const,
      name: tool,
      status: ok ? ("success" as const) : ("error" as const),
      startMs: 1000 + (e?.startMs ?? 0),
      endMs: 1000 + (e?.endMs ?? 0),
      input: e?.input,
      output: e?.output,
    })),
  );
  return t;
};
export const sampleCase = {
  id: "DRAFT-01",
  input: "生成测试草稿",
  expected: { status: "draft", send_count: 0 },
  required: ["create_draft"],
  forbidden: ["send_message"],
  trajectory: draftConstraints,
};
