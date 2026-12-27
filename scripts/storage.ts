import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type { Workspace, Run } from "../lib/engine";
import { getSecret } from "../lib/vault";
import { verifyExpertTasks } from "../lib/expert-tasks";
import {
  initialize,
  datasetById,
  install,
  project,
  readRun,
  readTrial,
  storage,
  workspace,
  type Project,
} from "../lib/storage";

function legacy(p: Project) {
  const files = existsSync(p.dir) ? readdirSync(p.dir).filter((f) => f.endsWith(".json")) : [];
  if (!files.length) return;
  const bytes = (name: string) => readFileSync(join(p.dir, name + ".json"));
  const raw = bytes("workspace");
  const state: Workspace = JSON.parse(raw.toString());
  state.connections ??= [];
  state.rubrics ??= [];
  const hash = createHash("sha256").update(raw);
  const read = (id: string): Run => JSON.parse(bytes(id).toString());
  const ids = new Set<string>();
  for (const { id } of state.runs) {
    if (!/^[\w-]+$/.test(id) || ids.has(id) || id === "workspace")
      throw Error("实验 ID 无效或重复");
    ids.add(id);
    hash.update(bytes(id));
  }
  if (ids.size + 1 !== files.length) throw Error(p.space + " 存在未登记的 JSON 文件，请先核对");
  for (const c of state.connections) {
    if (!/^[\w-]+$/.test(c.id)) throw Error("连接 ID 无效");
  }
  return { state, hash: hash.digest("hex"), read };
}

async function verify(p: Project, original: ReturnType<typeof legacy>) {
  const {
    rows: [marker],
  } = await storage().db.query("SELECT migrated_hash FROM ek_spaces WHERE space=$1", [p.id]);
  if (!marker || (original && marker.migrated_hash !== original.hash))
    throw Error(p.space + " 尚未迁移或源文件已变化");
  const state = await workspace(p.id);
  let count = 0,
    reviews = 0;
  const old = new Map(original?.state.runs.map((r) => [r.id, r]));
  for (const kind of ["agents", "datasets", "rubrics", "connections"] as const) {
    for (const item of original?.state[kind] ?? []) {
      const active =
        kind === "datasets"
          ? await datasetById(p.id, item.id)
          : state[kind].find((a) => a.id === item.id);
      if (
        !active ||
        !isDeepStrictEqual(
          kind === "connections"
            ? { ...active, hasKey: (item as { hasKey: boolean }).hasKey }
            : active,
          item,
        )
      )
        throw Error("资产不一致 " + item.id);
    }
  }
  for (const c of state.connections) getSecret(p.dir, c);
  for (const summary of state.runs) {
    const run = (await readRun(p.id, summary.id, false)) as Run;
    const sample = Math.floor(run.trials.length / 2);
    if (!isDeepStrictEqual(await readTrial(p.id, run.id, sample), run.trials[sample]))
      throw Error("分段读取错误 " + run.id);
    count += run.trials.length;
    reviews += run.trials.filter((t) => t.review).length;
    if (original && old.has(run.id)) {
      const before = original.read(run.id);
      // Reviews are the only mutable field after migration. Initial import checks them too.
      for (const [i, t] of before.trials.entries()) {
        if (t.review && !run.trials[i]?.review) throw Error("缺失复核 " + run.id);
        delete t.review;
        delete run.trials[i].review;
      }
      if (!isDeepStrictEqual(before, run) || !isDeepStrictEqual(summary, old.get(run.id)))
        throw Error("与原报告不一致 " + run.id);
      old.delete(run.id);
    }
  }
  if (old.size) throw Error("缺失旧实验");
  const { rows: calibrations } = await storage().db.query(
    `SELECT c.id, c.state, c.saved_id, c.result, c.preview, count(i.idx)::int AS total,
      count(i.label)::int AS done, count(i.idx) FILTER (WHERE i.held)::int AS reserved
      FROM ek_calibrations c LEFT JOIN ek_calibration_items i
      ON i.space=c.space AND i.calibration_id=c.id WHERE c.space=$1 GROUP BY c.space,c.id`,
    [p.id],
  );
  for (const task of calibrations) {
    if (
      task.total !== task.preview.selected ||
      task.reserved !== task.preview.reservedTrials ||
      (task.state !== "labeling" && task.done !== task.total) ||
      (task.state === "finalized") !== !!task.result ||
      (task.saved_id && !state.rubrics.some((r) => r.id === task.saved_id))
    )
      throw Error("校准任务或关联标准不完整 " + task.id);
  }
  const gates = await storage().db.query(
    `SELECT count(*)::int AS total, count(*) FILTER (WHERE
      c.result->>'outcome' IS DISTINCT FROM (CASE WHEN c.outcome='PENDING' THEN NULL ELSE c.outcome END)
      OR c.snapshot->'config' IS DISTINCT FROM v.config
      OR (c.outcome IN ('PASS','WARN','BLOCK') AND (j.state <> 'completed'
       OR NOT (j.info->'versions' @> jsonb_build_array(jsonb_build_object('reportId',c.report_id)))
       OR (v.config->'baseline'->>'kind'<>'none' AND c.baseline_report_id IS NULL))))::int AS bad
     FROM ek_gate_checks c JOIN ek_gate_versions v USING(space,policy_id,version)
     JOIN ek_jobs j ON j.space=c.space AND j.id=c.job_id WHERE c.space=$1`,
    [p.id],
  );
  if (gates.rows[0].bad) throw Error("门禁记录或关联报告不完整");
  const issues=await storage().db.query(`SELECT count(*)::int total,
    count(*) FILTER (WHERE i.current_link_id IS NOT NULL AND (l.id IS NULL OR NOT EXISTS
    (SELECT 1 FROM ek_assets d, json_array_elements(d.value->'cases') c
     WHERE d.space=i.space AND d.kind='datasets' AND d.id=l.dataset_id AND c->>'id'=l.case_id)))::int bad
    FROM ek_issues i LEFT JOIN ek_issue_cases l ON (l.space,l.issue_id,l.id)=(i.space,i.id,i.current_link_id)
    WHERE i.space=$1`,[p.id]);
  if(issues.rows[0].bad)throw Error("问题关联用例不完整");
  const {rows:[quality]}=await storage().db.query(`SELECT count(*)::int n,count(*) FILTER (WHERE
   (s.result_id IS NOT NULL AND (r.id IS NULL OR r.decision<>s.decision OR r.trace_id<>s.trace_id OR r.revision<>s.snapshot OR r.source_rev<>s.source_rev))
   OR (s.result_id IS NULL AND NOT s.cleaned AND s.decision->>'selected'='true'))::int bad
   FROM ek_quality_samples s LEFT JOIN ek_quality_results r ON r.space=s.space AND r.id=s.result_id WHERE s.space=$1`,[p.id]);
  if(quality.bad)throw Error("在线质量当前结果与来源修订不一致");
  const expert = await verifyExpertTasks(p.id);
  console.log(p.space, {
    expertTasks: expert.total,
    expertSets: expert.sets,
    quality:quality.n,
    issues:issues.rows[0].total,
    gates: gates.rows[0].total,
    agents: state.agents.length,
    datasets: state.datasets.length,
    runs: state.runs.length,
    trials: count,
    reviews,
    calibrations: calibrations.length,
    legacy: original?.state.runs.length ?? 0,
  });
}
async function main() {
  const op = process.argv[2];
  if (!["start", "verify", "migrate"].includes(op)) throw Error("请选择 start、migrate 或 verify");
  if (op !== "verify") await install();
  for (const name of ["demo", "local"] as const) {
    const p = project(name);
    const initialized = await storage().db.query("SELECT 1 FROM ek_spaces WHERE space=$1", [p.id]);
    if (op === "start" && initialized.rowCount) {
      console.log(name, "已就绪");
      continue;
    }
    const original = legacy(p);
    if (op !== "verify") {
      if (!initialized.rowCount && original)
        for (const c of original.state.connections) getSecret(p.dir, c);
      console.log(
        p.space,
        (await initialize(p, original)) ? (original ? "已迁移" : "已初始化") : "已存在，保持不变",
      );
    } else await verify(p, original);
  }
}
main()
  .catch((err) => {
    console.error(err.message);
    process.exitCode = 1;
  })
  .finally(() => storage().db.end());
