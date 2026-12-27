import { z } from "zod";
import type { PoolClient } from "pg";
import type { JobInfo, JobState } from "./experiments";
import type { Summary } from "./engine";
import type { Plan } from "./planning";
import { storage, type Project } from "./storage";
import { point, type HistoryPage, type Baseline } from "./regression";

export async function validateBaseline(
  db: PoolClient,
  p: Project,
  id: string | undefined,
  request: Plan["request"],
  base: Baseline,
) {
  const a = request.data;
  if (base.limits.judge != null && !a.rubricId) throw Error("Judge 回退告警需选择评分标准");
  if (base.kind === "version") {
    if (!("agentIds" in a) || !a.agentIds.includes(base.agentId))
      throw Error("请选择本轮参与评测的基线版本");
    return;
  }
  if (!id) throw Error("历史基线必须来自当前计划");
  const {
    rows: [row],
  } = await db.query<{ summary: Summary }>(
    `
    SELECT summary FROM ek_runs r WHERE space=$1 AND id=$3
    AND EXISTS (SELECT 1 FROM ek_jobs j WHERE j.space=$1 AND j.info->>'planId'=$2 AND j.state='completed'
      AND j.info->'versions' @> jsonb_build_array(jsonb_build_object('reportId',$3::text)))`,
    [p.id, id, base.reportId],
  );
  const r = row?.summary;
  if (
    !r ||
    !!r.workbuddy ||
    r.source?.protocol === "workbuddy" ||
    r.dataset.id !== a.datasetId ||
    r.k !== a.k ||
    r.mode !== a.mode ||
    r.rubric?.id !== a.rubricId
  )
    throw Error(
      "历史基线必须来自本计划已完成的轮次，且评测集版本、执行次数、执行方式与评分标准一致。请重新选择基线。",
    );
}

export async function historyPage(
  p: Project,
  planId: unknown,
  before: unknown,
): Promise<HistoryPage> {
  const id = z.uuid().parse(planId);
  const cursor = z
    .string()
    .regex(/^[1-9]\d{0,17}$/)
    .nullish()
    .parse(before);
  const { db } = storage();
  const { rows } = await db.query<{ id: string; seq: string; state: JobState; info: JobInfo }>(
    `
    SELECT id,seq,state,info FROM ek_jobs WHERE space=$1 AND info->>'planId'=$2
    AND ($3::bigint IS NULL OR seq<$3) ORDER BY seq DESC LIMIT 31`,
    [p.id, id, cursor],
  );
  const page = rows.slice(0, 30);
  const ids = page.flatMap((j) => j.info.versions.flatMap((v) => (v.reportId ? [v.reportId] : [])));
  const { rows: reports } = await db.query<{ summary: Summary }>(
    "SELECT summary FROM ek_runs WHERE space=$1 AND id=ANY($2::text[])",
    [p.id, ids],
  );
  const index = new Map(reports.map(({ summary: s }) => [s.id, s]));
  return {
    before: rows.length > 30 ? page[29].seq : undefined,
    rows: page.map(({ id, state, info }) => {
      const summaries = info.versions.flatMap((v) =>
        v.reportId && index.has(v.reportId) ? [index.get(v.reportId)!] : [],
      );
      const r = summaries[0];
      return {
        id,
        state,
        time: info.created,
        scheduledAt: info.scheduledAt,
        name: info.name,
        dataset: info.dataset,
        mode: info.mode,
        k: r?.k,
        rubric: r?.rubric?.name,
        condition:
          r && !r.workbuddy && r.source?.protocol !== "workbuddy"
            ? JSON.stringify([r.dataset.id, r.k, r.mode, r.rubric?.id])
            : undefined,
        results: summaries.map(point),
        comparison: info.comparison,
        baseline: info.baseline,
      };
    }),
  };
}
