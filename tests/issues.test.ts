import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { issueCommand, issueQuery, IssueConflict, type Preview, type Refs } from "../lib/issues";
import { openProject, mutate } from "../lib/store";
import { saveTraces } from "../lib/trace-store";
import { storage, datasetById } from "../lib/storage";
import { source, traceId, spanId, draftCase } from "./fixtures/issue-traces";
import { cleanupFixture } from "./cleanup";
import { seed } from "./fixtures/issue-seed";
test("来源验证、并发幂等、错误回滚、跨版本追踪与隔离", async () => {
  const dir = (process.env.EVAL_DATA_DIR = mkdtempSync(join(tmpdir(), "evalkit-storage-")));
  try {
    const p = await openProject("local"),
      demo = await openProject("demo"),
      a = await seed(p);
    const call = (patch: object = {}) => issueCommand(p, { ...a, ...patch }) as Promise<Refs>;
    await assert.rejects(issueCommand(demo, a), /来源/);
    await assert.rejects(call({ description: "w@abc.net" }), /联系方式/);
    await assert.rejects(
      call({ target: { ...a.target, item: { ...draftCase, input: "[邮箱]" } } }),
      /独立/,
    );
    const [x, y] = await Promise.all([call(), call()]);
    assert.deepEqual(x, y);
    await assert.rejects(call({ description: "覆盖" }), IssueConflict);
    await assert.rejects(call({ requestId: randomUUID() }), IssueConflict);
    const links = async (datasetId: string) =>
      issueQuery(p, new URLSearchParams({ view: "issueSources", datasetId })) as Promise<unknown[]>;
    assert.equal((await links(x.datasetId!)).length, 1);
    const res = await issueQuery(p, new URLSearchParams({ view: "issue", id: x.id }));
    assert(!JSON.stringify(res).includes("private-argument"));
    await assert.rejects(issueQuery(demo, new URLSearchParams({ view: "issue", id: x.id })));
    const phoneLikeId = "ffffffff-abcd-4321-866e-13812345678a";
    await assert.rejects(
      call({
        requestId: randomUUID(),
        target: { kind: "link", datasetId: phoneLikeId, caseId: "13812345678" },
      }),
      /联系方式/,
    );
    const late = { ...source().spans[1], spanId: "d".repeat(16) };
    await saveTraces(p.id, [{ traceId, spans: [late] }]);
    await assert.rejects(
      call({
        requestId: randomUUID(),
        target: { kind: "link", datasetId: phoneLikeId, caseId: x.caseId },
      }),
      /补报/,
    );
    await assert.rejects(
      call({
        requestId: randomUUID(),
        category: "其他",
        target: { kind: "link", datasetId: x.datasetId, caseId: x.caseId },
      }),
      /补报/,
    );
    const stamp = (
      (await issueCommand(p, { type: "previewIssueCase", traceId, spanId })) as Preview
    ).stamp;
    const more = { requestId: randomUUID(), category: "其他", stamp };
    await call({ ...more, target: { kind: "link", datasetId: x.datasetId, caseId: x.caseId } });
    const revise = async (id: string, cases: unknown[]) =>
      (await mutate("local", { type: "reviseDataset", id, data: { name: "营销回归", cases } })).id!;
    const v2 = await revise(x.datasetId!, [draftCase]);
    assert.equal((await links(v2)).length, 2);
    await assert.rejects(
      call({
        stamp,
        requestId: randomUUID(),
        category: "回答质量",
        target: { kind: "append", datasetId: x.datasetId, item: { ...draftCase, id: "NEW" } },
      }),
      IssueConflict,
    );
    const v3 = await revise(v2, []),
      v4 = await revise(v3, [draftCase]);
    assert.equal((await links(v4)).length, 0);
    assert.equal((await datasetById(p.id, v4))?.version, 4);
    assert.equal(
      (await storage().db.query("SELECT count(*)::int n FROM ek_issues WHERE space=$1", [p.id]))
        .rows[0].n,
      2,
    );
  } finally {
    await cleanupFixture(dir);
    rmSync(dir, { force: true, recursive: true });
  }
});
