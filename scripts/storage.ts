import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type { Workspace, Run } from "../lib/engine";
import { getSecret } from "../lib/vault";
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
  console.log(p.space, {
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
