import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { cleanupFixture } from "./cleanup";
import { openProject } from "../lib/store";
import { storage, workspace } from "../lib/storage";
import { template } from "../lib/gate";
import {
  gateCommand,
  GateConflict,
  gateQuery,
  type GatePreview,
  type PolicyRow,
} from "../lib/gates";

test("历史试算只读、草稿冲突和跨项目隔离", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "evalkit-live-"));
  process.env.EVAL_DATA_DIR = dir;
  t.after(async () => {
    await cleanupFixture(dir);
    rmSync(dir, { recursive: true, force: true });
    delete process.env.EVAL_DATA_DIR;
  });
  const demo = await openProject("demo"),
    local = await openProject("local");
  const w = await workspace(demo.id),
    r = w.runs[0],
    config = template(r);
  const a = { type: "saveGateDraft", config };
  const { id, revision } = (await gateCommand(demo, a)) as PolicyRow;
  const preview = (await gateCommand(demo, {
    type: "previewGate",
    config,
    reportId: r.id,
  })) as GatePreview;
  assert.equal(preview.canRelease, false);
  assert.notEqual(preview.decision.outcome, "INVALID");
  assert.match(preview.limits[0], /模拟/);
  await assert.rejects(gateCommand(demo, { type: "publishGate", id, revision }), /示例/);
  const results = await Promise.allSettled(
    [1, 2].map(() => gateCommand(demo, { ...a, id, revision })),
  );
  assert.equal(
    results.filter((r) => r.status === "rejected" && r.reason instanceof GateConflict).length,
    1,
  );
  await assert.rejects(gateQuery(local, new URLSearchParams({ view: "gatePolicy", id })));
  await assert.rejects(gateCommand(local, { type: "previewGate", config, reportId: r.id }));
  for (const table of ["ek_jobs", "ek_gate_checks"])
    assert.equal(
      (await storage().db.query("SELECT 1 FROM " + table + " WHERE space=$1", [demo.id])).rowCount,
      0,
    );
});
