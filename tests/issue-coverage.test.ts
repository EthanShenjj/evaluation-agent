import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { issueCommand, issueQuery, type Preview, type Refs } from "../lib/issues";
import { openProject, mutate } from "../lib/store";
import { saveTraces } from "../lib/trace-store";
import { storage, datasetById } from "../lib/storage";
import { source, draftCase } from "./fixtures/issue-traces";
import { issueCoverage } from "../lib/issue-coverage";
import { gateCommand, type PolicyRow } from "../lib/gates";
import { template } from "../lib/gate";
import { cleanupFixture } from "./cleanup";
import { seed } from "./fixtures/issue-seed";
test("99 条追加至 100，门禁覆盖须显式升版，满集仍可关联，缺少来源支持手工确认", async () => {
  const dir = (process.env.EVAL_DATA_DIR = mkdtempSync(join(tmpdir(), "evalkit-storage-")));
  try {
    const p = await openProject("local"),
      a = await seed(p);
    const connectionId = (
      await mutate("local", {
        type: "connection",
        data: { name: "演练", model: "demo", protocol: "http", url: "http://127.0.0.1:40171" },
      })
    ).id!;
    await mutate("local", {
      type: "agent",
      data: { connectionId, name: "营销助手", version: "rc-42", model: "demo" },
    });
    const old = (
      await mutate("local", {
        type: "dataset",
        data: {
          name: "大集合",
          cases: Array.from({ length: 99 }, (_, i) => ({
            ...draftCase,
            id: "S" + i,
            input: "sample " + i,
          })),
        },
      })
    ).id!;
    const config = { ...template(), name: "门禁", agentName: "营销助手", datasetId: old, k: 2 };
    const init = (await gateCommand(p, { type: "saveGateDraft", config })) as PolicyRow;
    const active = (await gateCommand(p, {
      type: "publishGate",
      id: init.id,
      revision: init.revision,
    })) as PolicyRow;
    const x = (await issueCommand(p, {
      ...a,
      target: { kind: "append", datasetId: old, item: draftCase },
    })) as Refs;
    assert.equal((await datasetById(p.id, x.datasetId!))!.cases.length, 100);
    const coverage = async () => (await issueCoverage(p, x.id)).rules[0];
    assert.equal((await coverage()).coverage, "未包含");
    const next = (await gateCommand(p, {
      type: "saveGateDraft",
      id: init.id,
      revision: active.revision,
      config: { ...config, datasetId: x.datasetId, critical: [draftCase.id] },
    })) as PolicyRow;
    assert.equal((await coverage()).draft, "关键用例");
    assert.equal((await coverage()).coverage, "未包含");
    await gateCommand(p, { type: "publishGate", id: next.id, revision: next.revision });
    assert.equal((await coverage()).coverage, "关键用例");
    assert.equal((await coverage()).last, undefined);
    const retry = { ...a, requestId: randomUUID(), category: "其他" };
    await assert.rejects(
      issueCommand(p, {
        ...retry,
        target: {
          kind: "append",
          datasetId: x.datasetId,
          item: { ...draftCase, input: "more", id: "new" },
        },
      }),
      /已满/,
    );
    await issueCommand(p, {
      ...retry,
      target: { kind: "link", datasetId: x.datasetId, caseId: draftCase.id },
    });
    const t = source("Dify", null);
    t.spans[0].partial = true;
    const traceId = "d".repeat(32);
    await saveTraces(p.id, [{ traceId, spans: t.spans }]);
    const preview = (await issueCommand(p, { type: "previewIssueCase", traceId })) as Preview;
    assert(preview.manual);
    const manual = {
      ...a,
      traceId,
      spanId: "",
      requestId: randomUUID(),
      stamp: preview.stamp,
      target: { kind: "link", datasetId: x.datasetId, caseId: draftCase.id },
    };
    await assert.rejects(issueCommand(p, manual), /手工重建/);
    const r = (await issueCommand(p, {
      ...manual,
      manualReason: "来源缺失，手工复核预期",
    })) as Refs;
    await storage().db.query("DELETE FROM ek_traces WHERE space=$1 AND id=$2", [p.id, traceId]);
    const detail = await issueQuery(p, new URLSearchParams({ view: "issue", id: r.id }));
    assert("sourceAvailable" in detail && !detail.sourceAvailable);
  } finally {
    await cleanupFixture(dir);
    rmSync(dir, { force: true, recursive: true });
  }
});
