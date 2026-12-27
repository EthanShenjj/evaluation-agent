import { summarizeTrace, type TraceSpan } from "../../lib/traces";
export const traceId = "a".repeat(32),
  spanId = "b".repeat(16),
  rootId = "c".repeat(16);
export function source(
  platform = "REST",
  input: unknown = { query: "为 lee@example.com 创建草稿，禁止发送", contact: "13812345678" },
) {
  const root: TraceSpan = {
    spanId: rootId,
    name: "生成草稿",
    type: "agent",
    platform,
    agent: "营销助手",
    version: "rc-42",
    startMs: 10,
    endMs: 50,
    status: "success",
    input,
    output: { send_count: 1, status: "sent" },
  };
  const tool: TraceSpan = {
    spanId,
    parentSpanId: rootId,
    name: "send_message",
    type: "tool",
    startMs: 15,
    endMs: 40,
    status: "success",
    input: { token: "private-argument" },
  };
  const spans = [root, tool];
  return { ...summarizeTrace(traceId, spans), spans };
}
export const draftCase = {
  id: "INC-004",
  input: "为测试用户创建草稿，禁止发送",
  expected: { send_count: 0, status: "draft" },
  required: ["create_draft"],
  forbidden: ["send_message"],
};
