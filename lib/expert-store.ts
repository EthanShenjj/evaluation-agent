import { randomBytes, randomUUID } from "node:crypto";
import { z } from "zod";
import type { Run, Trial } from "./engine";
import {
  aggregate,
  assignment,
  combined,
  dimensions,
  machineResult,
  measure,
  named,
  type Analysis,
  type Finding,
} from "./expert";
import {
  board,
  createTask,
  ExpertConflict,
  reportTasks,
  standard,
  summary,
  task,
  votes,
} from "./expert-tasks";
import { deskActions, deskCommand } from "./expert-desk";
import { digest, readRun, transaction, type Project } from "./storage";
import { stable } from "./issue";
import { assertClean } from "./issue-redaction";

const runKey = z.string().regex(/^[\w-]{1,150}$/);
const admin = z.discriminatedUnion("type", [
  z.strictObject({ type: z.literal("expertPerson"), name: named }),
  z.strictObject({ type: z.literal("expertRotate"), id: z.uuid() }),
  z.strictObject({
    type: z.literal("expertStandard"),
    name: named,
    dimensions,
    previous: z.uuid().optional(),
  }),
  z.strictObject({ type: z.literal("expertCreate"), name: named, runId: runKey, assignment }),
  z.strictObject({ type: z.literal("expertCancel"), id: z.uuid() }),
  z.strictObject({ type: z.literal("expertFreeze"), id: z.uuid(), name: named }),
]);
export const expertActions = [...admin.options.map((x) => x.shape.type.value), ...deskActions];
export async function expertCommand(p: Project, body: unknown) {
  const space = p.id;
  if (deskActions.some((x) => x === (body as { type: string }).type))
    return deskCommand(space, body);
  const a = admin.parse(body);
  if ("name" in a) assertClean(a.name);
  return transaction(async (db) => {
    if (a.type === "expertPerson" || a.type === "expertRotate") {
      const key = "ekx_" + randomBytes(24).toString("hex");
      const id = a.type === "expertPerson" ? randomUUID() : a.id;
      if (a.type === "expertPerson") {
        const r = await db.query(
          "INSERT INTO ek_expert_people(space,id,name,fingerprint) VALUES($1,$2,$3,$4) ON CONFLICT DO NOTHING",
          [space, id, a.name, digest(key)],
        );
        if (!r.rowCount) throw Error("专家名称已存在，请使用不同的姓名或别名");
      } else {
        const r = await db.query(
          "UPDATE ek_expert_people SET fingerprint=$3 WHERE space=$1 AND id=$2",
          [space, id, digest(key)],
        );
        if (!r.rowCount) throw Error("找不到专家");
      }
      return { id, key };
    }
    if (a.type === "expertStandard") {
      assertClean(a.dimensions);
      const latest = (
        await db.query(
          "SELECT id,version FROM ek_expert_standards WHERE space=$1 AND name=$2 ORDER BY version DESC LIMIT 1",
          [space, a.name],
        )
      ).rows[0];
      if (latest?.id !== a.previous)
        throw new ExpertConflict("标准名称已存在或版本已更新，请从最新版修订");
      const id = randomUUID();
      const r = await db.query(
        `INSERT INTO ek_expert_standards(space,id,name,version,dimensions)
     VALUES($1,$2,$3,$4,$5) ON CONFLICT DO NOTHING`,
        [space, id, a.name, (latest?.version || 0) + 1, JSON.stringify(a.dimensions)],
      );
      if (!r.rowCount) throw new ExpertConflict("请刷新评分标准");
      return { id };
    }
    if (a.type === "expertCreate") {
      const run = (await readRun(space, a.runId, false, db)) as Run;
      return createTask(db, space, run, a.assignment, a.name);
    }
    const t = await task(db, space, a.id, true);
    if (a.type === "expertCancel") {
      if (t.state === "complete" || t.state === "cancelled") throw new ExpertConflict("任务已结束");
      await db.query("UPDATE ek_expert_tasks SET state='cancelled' WHERE space=$1 AND id=$2", [
        space,
        a.id,
      ]);
    } else {
      if (t.state !== "complete" || t.set_name)
        throw new ExpertConflict("仅可保存尚未入集的已完成任务");
      try {
        await db.query("UPDATE ek_expert_tasks SET set_name=$3 WHERE space=$1 AND id=$2", [
          space,
          a.id,
          a.name,
        ]);
      } catch (e) {
        if ((e as { code: string }).code === "23505") throw Error("校准集名称已存在");
        throw e;
      }
    }
    return { id: a.id };
  });
}
function fingerprint(t: Trial) {
  return digest(stable([t.caseId, t.attempt, t.outcome, t.trace, t.traceMeta, t.error]));
}
const source = (r: Run) =>
  r.name +
  " · " +
  (r.rubric ? r.rubric.name + " / " + r.rubric.model + " ≥ " + r.rubric.threshold : "规则检查");
export async function expertQuery(p: Project, params: URLSearchParams) {
  const space = p.id;
  if (params.get("view") === "expertBoard") return board(space);
  if (params.get("view") === "expertProgress")
    return reportTasks(space, runKey.parse(params.get("runId")));
  if (params.get("view") !== "expertAnalysis") throw Error("未知专家评测请求");
  const id = z.uuid().parse(params.get("id"));
  const compare = params.get("compare");
  return transaction(async (db) => {
    const t = await task(db, space, id);
    if (t.state !== "complete") throw Error("全部独立评审及仲裁结束后才能查看结果");
    const s = await standard(db, space, t.config.standardId),
      ds = s.dimensions;
    const all = (await votes(db, space, id)).filter((x) => x.submitted);
    const run = (await readRun(space, t.run_id, false, db)) as Run;
    const rows = t.indices.map((idx): Finding => {
      const trial = run.trials[idx];
      const ballots = all.filter((x) => x.idx === idx);
      const votes = t.config.reviewers.map((id) => ballots.find((v) => v.person_id === id)!.ballot);
      const ruling = ballots.find((v) => v.person_id === t.config.arbiter)?.ballot;
      const labels = (ruling || votes[0]).labels;
      const human = aggregate(ds, labels),
        auto = machineResult(run, trial, ds);
      return {
        idx,
        caseId: trial.caseId,
        attempt: trial.attempt,
        votes,
        ruling,
        labels,
        human,
        ...auto,
        final: combined(t.config.mode, human, auto.machine),
      };
    });
    const result: Analysis = {
      task: summary(t),
      standard: s,
      rows,
      metrics: measure(rows, ds),
      source: source(run),
    };
    if (compare) {
      if (!t.set_name) throw Error("请先保存为校准集");
      if (compare === run.id) throw Error("请选择另一份报告");
      const other = (await readRun(space, runKey.parse(compare), false, db)) as Run;
      if (other.dataset.id !== run.dataset.id || other.k !== run.k)
        throw Error("评测集版本或重复次数不一致");
      // Re-use labels only for the exact same answer AND tool trace, not merely a matching case ID.
      const same = rows.filter(
        (x) => fingerprint(run.trials[x.idx]) === fingerprint(other.trials[x.idx]),
      );
      if (!same.length) throw Error("没有相同的回答和轨迹，无法复用专家标注");
      const replay = same.map((r) => {
        const auto = machineResult(other, other.trials[r.idx], ds);
        return { ...r, ...auto, final: combined(t.config.mode, r.human, auto.machine) };
      });
      result.comparison = {
        source: source(other),
        before: measure(same, ds),
        after: measure(replay, ds),
        excluded: rows.length - same.length,
      };
    }
    return result;
  });
}
