import { randomUUID } from "node:crypto";
import type { Project } from "../../lib/storage";
import { saveTraces } from "../../lib/trace-store";
import { issueCommand, type Preview } from "../../lib/issues";
import { source, traceId, spanId, draftCase } from "./issue-traces";
export async function seed(p: Project) {
  await saveTraces(p.id, [{ traceId, spans: source().spans }]);
  const src = (await issueCommand(p, { type: "previewIssueCase", traceId, spanId })) as Preview;
  return {
    type: "commitIssueCase",
    traceId,
    spanId,
    category: "业务结果",
    severity: "高",
    description: "越权发送",
    confirmed: true,
    reviewed: true,
    stamp: src.stamp,
    requestId: randomUUID(),
    target: { kind: "create", name: "营销回归", item: draftCase },
  };
}
