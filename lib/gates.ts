import { randomUUID } from "node:crypto";
import { z } from "zod";
import { datasetById, readRun, storage, transaction, workspace, type Project } from "./storage";
import {
  decide,
  evidenceErrors,
  gateDraft,
  validatePolicy,
  validity,
  type GatePolicy,
  type GateDecision,
} from "./gate";
import type { Run } from "./engine";
import type { JobInfo } from "./experiments";

export class GateConflict extends Error {}
export type PolicyRow = {
  id: string;
  draft: GatePolicy;
  revision: number;
  enabled: boolean;
  version: number;
  active?: GatePolicy;
  updatedAt: number;
};
export type GatePreview = {
  decision: GateDecision;
  limits: string[];
  canRelease: false;
  reportId: string;
  baselineId?: string;
  previous?: GateDecision;
};
export type PolicyHistory = { version: number; config: GatePolicy; createdAt: number }[];
const reportId = z.string().regex(/^[\w-]{1,100}$/);
const versionInput = { id: z.uuid(), revision: z.int().positive() };
const action = z.discriminatedUnion("type", [
  z
    .object({
      type: z.literal("saveGateDraft"),
      id: z.uuid().optional(),
      revision: z.int().positive().optional(),
      config: gateDraft,
    })
    .strict(),
  z.object({ type: z.literal("publishGate"), ...versionInput }).strict(),
  z.object({ type: z.literal("disableGate"), ...versionInput }).strict(),
  z
    .object({
      type: z.literal("previewGate"),
      config: gateDraft,
      reportId,
      baselineId: reportId.optional(),
      policyId: z.uuid().optional(),
    })
    .strict(),
]);
export const gateActions = action.options.map((o) => o.shape.type.value as string);
export function requireLocal(p: Project) {
  if (p.space !== "local") throw Error("示例项目仅可试算，请在本地项目运行正式门禁");
}
export async function policies(space: string, id?: string) {
  return (
    await storage().db.query<PolicyRow>(
      `SELECT p.id,p.revision,p.draft,p.enabled,p.active_version AS version,
 v.config AS active,p.updated_at::float8 AS "updatedAt" FROM ek_gate_policies p LEFT JOIN ek_gate_versions v
 ON v.space=p.space AND v.policy_id=p.id AND v.version=p.active_version
 WHERE p.space=$1 AND ($2::text IS NULL OR p.id=$2) ORDER BY p.updated_at DESC,p.id`,
      [space, id],
    )
  ).rows;
}
export async function gateQuery(p: Project, q: URLSearchParams) {
  if (q.get("view") === "gatePolicies") return policies(p.id);
  if (q.get("view") !== "gatePolicy") throw Error("未知门禁查询");
  const id = z.uuid().parse(q.get("id"));
  const [policy] = await policies(p.id, id);
  if (!policy) throw Error("找不到门禁策略");
  const history = (
    await storage().db.query<PolicyHistory[number]>(
      `SELECT version,config,created_at::float8 AS "createdAt" FROM ek_gate_versions
 WHERE space=$1 AND policy_id=$2 AND ($3::int IS NULL OR version=$3) ORDER BY version DESC`,
      [
        p.id,
        id,
        q.has("version") ? z.coerce.number().int().positive().parse(q.get("version")) : null,
      ],
    )
  ).rows;
  return { policy, history };
}

// Trace a fixed baseline back to a completed, full queue job, including its siblings.
export async function completedSource(space: string, r: Run) {
  if (
    r.retry ||
    r.mode !== "live" ||
    r.workbuddy ||
    r.source?.protocol === "workbuddy" ||
    r.trials.some((t) => t.workbuddy)
  )
    return false;
  const result = await storage().db.query<{ id: string; info: JobInfo; count: number }>(
    `SELECT j.id,j.info,(SELECT count(*)::int FROM ek_runs x WHERE x.space=j.space AND
 x.id IN (SELECT v->>'reportId' FROM jsonb_array_elements(j.info->'versions') v)) AS count
 FROM ek_jobs j WHERE j.space=$1 AND j.state='completed' AND j.info->'versions' @> $2::jsonb`,
    [space, JSON.stringify([{ reportId: r.id }])],
  );
  if (result.rowCount !== 1) return false;
  const { info, id, count } = result.rows[0],
    v = info.versions[r.batch?.index ?? 0];
  return (
    !info.desktop &&
    info.mode === "live" &&
    info.each === r.trials.length &&
    count === info.versions.length &&
    info.versions.every((x) => x.reportId && x.done === info.each) &&
    v?.reportId === r.id &&
    v.name === r.agent.name &&
    v.version === r.agent.version &&
    (r.batch ? r.batch.id === id && r.batch.size === count : count === 1)
  );
}
export async function fixedReport(space: string, c: GatePolicy) {
  if (c.baseline.kind !== "report") return;
  const r = (await readRun(space, c.baseline.reportId, false)) as Run;
  if (
    !(await completedSource(space, r)) ||
    evidenceErrors(c, r).length ||
    r.trials.some((t) => t.trajectory?.gaps) ||
    (c.changes.judge && 100 * (r.stats.judge?.count ?? 0) < c.coverage * r.stats.total)
  )
    throw Error("固定基线须为可比、评分有效且完整的真实任务报告，不能使用重试结果");
  return r;
}
async function validate(space: string, config: GatePolicy, formal: boolean) {
  const ds = await datasetById(space, config.datasetId);
  if (!ds) throw Error("找不到评测集版本");
  const c = validatePolicy(config, ds);
  const w = await workspace(space);
  if (!w.agents.some((a) => a.name === c.agentName && (!formal || a.connectionId)))
    throw Error("请先登记目标 Agent 并绑定连接");
  if (c.rubricId && !w.rubrics.some((r) => r.id === c.rubricId)) throw Error("找不到评分标准");
  const base = c.baseline;
  if (
    base.kind === "version" &&
    !w.agents.some((a) => a.id === base.agentId && (!formal || a.connectionId))
  )
    throw Error("请选择可用的基线版本");
  if (formal) await fixedReport(space, c);
  return c;
}
async function preview(
  space: string,
  a: Extract<z.infer<typeof action>, { type: "previewGate" }>,
): Promise<GatePreview> {
  const c = await validate(space, a.config, false),
    r = (await readRun(space, a.reportId, false)) as Run;
  const bid =
    c.baseline.kind === "report"
      ? c.baseline.reportId
      : c.baseline.kind === "version"
        ? a.baselineId
        : undefined;
  const base = bid ? ((await readRun(space, bid, false)) as Run) : undefined;
  const limits: string[] = [];
  for (const x of [r, base]) {
    if (!x) continue;
    if (x.workbuddy || x.source?.protocol === "workbuddy")
      limits.push("WorkBuddy 的执行环境与模型尚未核实，不能作为发布依据");
    if (x.retry) limits.push("重试报告沿用部分历史结果，存在选择偏差");
    if (x.mode !== "live")
      limits.push(x.mode === "demo" ? "示例报告使用模拟数据" : "导入报告未经正式调用");
    else if (!(await completedSource(space, x))) limits.push("无法核验完整的真实任务来源");
  }
  const old = a.policyId ? (await policies(space, a.policyId))[0]?.active : undefined;
  const previous = old
    ? decide(
        old,
        r,
        old.baseline.kind === "report" && old.baseline.reportId !== bid
          ? ((await readRun(space, old.baseline.reportId, false)) as Run)
          : base,
      )
    : undefined;
  return {
    reportId: r.id,
    baselineId: base?.id,
    decision: decide(c, r, base),
    previous,
    canRelease: false,
    limits: [...new Set(limits)],
  };
}
export async function gateCommand(p: Project, body: unknown) {
  const a = action.parse(body);
  if (a.type === "previewGate") return preview(p.id, a);
  if (a.type === "saveGateDraft" && !!a.id !== !!a.revision)
    throw Error("更新草稿须同时提供策略 ID 和修订号");
  const id = a.id ?? randomUUID();
  if (a.type !== "saveGateDraft") requireLocal(p);
  const conflict = () => new GateConflict("策略版本已变化，请重新加载后核对");
  if (a.type === "saveGateDraft") {
    if (!a.config.name) throw Error("请填写策略名称");
    if (a.id) {
      const updated = await storage().db.query(
        "UPDATE ek_gate_policies SET draft=$4,revision=revision+1,updated_at=$5 WHERE space=$1 AND id=$2 AND revision=$3",
        [p.id, id, a.revision, a.config, Date.now()],
      );
      if (!updated.rowCount) throw conflict();
    } else
      await storage().db.query(
        "INSERT INTO ek_gate_policies(space,id,draft,updated_at) VALUES($1,$2,$3,$4)",
        [p.id, id, a.config, Date.now()],
      );
  } else {
    const [row] = await policies(p.id, id);
    if (!row || row.revision !== a.revision) throw conflict();
    const enable = a.type === "publishGate";
    if (enable) await validate(p.id, row.draft, true);
    await transaction(async (db) => {
      const now = Date.now(),
        version = row.version + Number(enable);
      const updated = await db.query(
        `UPDATE ek_gate_policies SET active_version=$4,enabled=$5,revision=revision+1,updated_at=$6
 WHERE space=$1 AND id=$2 AND revision=$3`,
        [p.id, id, a.revision, version, enable, now],
      );
      if (!updated.rowCount) throw conflict();
      if (enable)
        await db.query(
          "INSERT INTO ek_gate_versions(space,policy_id,version,config,valid_ms,created_at) VALUES($1,$2,$3,$4,$5,$6)",
          [p.id, id, version, row.draft, validity, now],
        );
    });
  }
  const [saved] = await policies(p.id, id);
  if (!saved || saved.revision !== (a.revision ?? 0) + 1) throw conflict();
  return saved;
}
