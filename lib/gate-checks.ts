import { stable } from "./issue";
import { evaluateGateEvidence } from "./gate-worker";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import type { PoolClient } from "pg";
import { trajectorySignature, prepare, evaluationSchema } from "./evaluation";
import { enqueueJob, jobTemplate } from "./jobs";
import type { JobState, JobInfo } from "./experiments";
import { storage, transaction, type Project } from "./storage";
import { GateConflict, policies, requireLocal, fixedReport } from "./gates";
import {
  eligibility,
  outcomes,
  validatePolicy,
  validity,
  type GateDecision,
  type GatePolicy,
  type Outcome,
} from "./gate";

const target = {
  policyId: z.uuid(),
  policyVersion: z.int().positive(),
  agentId: z.string().regex(/^[\w-]{1,100}$/),
  expectedVersion: z.string().min(1).max(100),
};
const run = z
  .object({
    type: z.literal("runGate"),
    ...target,
    requestId: z.uuid(),
    confirmLive: z.literal(true),
    previousId: z.uuid().optional(),
  })
  .strict();
const verify = z
  .object({
    type: z.literal("verifyGate"),
    ...target,
    requestId: z.uuid().optional(),
    checkId: z.uuid().optional(),
  })
  .strict()
  .refine((x) => !!x.requestId !== !!x.checkId, "请选择一个检查 ID 或请求 ID");
type Request = z.infer<typeof run>;
export type Snapshot = {
  trajectorySignature?: string;
  config: GatePolicy;
  engine: number;
  validMs: number;
  dataset: string;
  rubric?: string;
  model: string;
  candidateId: string;
  expectedVersion: string;
};
export type GateCheck = {
  checkId: string;
  requestId: string;
  policyId: string;
  policyVersion: number;
  agentId: string;
  expectedVersion: string;
  jobId: string;
  previousId: string | null;
  reportId: string | null;
  baselineId: string | null;
  outcome: Outcome;
  result?: GateDecision;
  createdAt: number;
  expiresAt: number | null;
  decidedAt: number | null;
  seq: string;
  jobState: JobState;
  info: JobInfo;
  lastError?: string;
  snapshot: Snapshot;
  canRelease: boolean;
  releaseReasons: string[];
};
export type ChecksPage = { rows: GateCheck[]; before?: string };
type Fields = Omit<GateCheck, "canRelease" | "releaseReasons"> & {
  active: boolean;
  current: boolean;
  intact: boolean;
};
async function existing(
  space: string,
  a: Request,
  db: PoolClient | ReturnType<typeof storage>["db"],
) {
  const {
    rows: [row],
  } = await db.query(
    "SELECT id,policy_id,version,agent_id,expected_version,previous_id FROM ek_gate_checks WHERE space=$1 AND request_id=$2",
    [space, a.requestId],
  );
  if (!row) return;
  if (
    row.policy_id !== a.policyId ||
    row.version !== a.policyVersion ||
    row.agent_id !== a.agentId ||
    row.expected_version !== a.expectedVersion ||
    row.previous_id !== (a.previousId ?? null)
  )
    throw new GateConflict("请求 ID 已用于其他发布目标");
  return row.id as string;
}
async function create(p: Project, a: Request) {
  const space = p.id,
    prior = await existing(space, a, storage().db);
  if (prior) return { checkId: prior, reused: true };
  const [policy] = await policies(space, a.policyId);
  if (!policy?.active || !policy.enabled || policy.version !== a.policyVersion)
    throw new GateConflict("请核对策略的启用版本");
  const c = policy.active,
    b = c.baseline;
  if (b.kind === "version" && a.agentId === b.agentId) throw Error("候选和基线版本不能相同");
  const common = {
    name: (c.name + " · " + a.expectedVersion).slice(0, 100),
    mode: "live",
    datasetId: c.datasetId,
    k: c.k,
    rubricId: c.rubricId,
  };
  const data = evaluationSchema.parse(
    b.kind === "version"
      ? { type: "batch", data: { ...common, agentIds: [a.agentId, b.agentId] } }
      : { type: "run", data: { ...common, agentId: a.agentId } },
  );
  const plan = await prepare(p, data),
    agent = plan.agents[0];
  validatePolicy(c, plan.dataset);
  if (agent.name !== c.agentName || agent.version !== a.expectedVersion)
    throw new GateConflict("候选 Agent 名称或预期版本不匹配");
  await fixedReport(space, c);
  const snapshot: Snapshot = {
    trajectorySignature: trajectorySignature(plan.dataset),
    config: c,
    engine: 1,
    validMs: validity,
    dataset: plan.dataset.name + " v" + (plan.dataset.version ?? 1),
    rubric: plan.rubric?.name,
    model: agent.model,
    candidateId: agent.id,
    expectedVersion: agent.version,
  };
  return transaction(async (db) => {
    // Serialize identical keys even if their policies differ, then lock the policy through enqueue.
    await db.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))", [
      "gate:" + space + ":" + a.requestId,
    ]);
    const saved = await existing(space, a, db);
    if (saved) return { checkId: saved, reused: true };
    const active = await db.query(
      "SELECT 1 FROM ek_gate_policies WHERE space=$1 AND id=$2 AND enabled AND active_version=$3 FOR UPDATE",
      [space, a.policyId, a.policyVersion],
    );
    if (!active.rowCount) throw new GateConflict("策略已停用或升版");
    if (
      a.previousId &&
      !(
        await db.query("SELECT 1 FROM ek_gate_checks WHERE space=$1 AND id=$2 AND policy_id=$3", [
          space,
          a.previousId,
          a.policyId,
        ])
      ).rowCount
    )
      throw Error("上次检查不存在");
    const info = jobTemplate(plan, 2),
      job = await enqueueJob(db, space, data, info);
    const checkId = randomUUID();
    await db.query(
      `INSERT INTO ek_gate_checks(space,id,request_id,policy_id,version,agent_id,expected_version,job_id,previous_id,snapshot,created_at)
 VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
      [
        space,
        checkId,
        a.requestId,
        a.policyId,
        a.policyVersion,
        a.agentId,
        a.expectedVersion,
        job.id,
        a.previousId,
        snapshot,
        info.created,
      ],
    );
    return { checkId, reused: false };
  });
}
type Filter = {
  checkId?: string;
  requestId?: string;
  before?: string;
  policyId?: string;
  outcome?: Outcome;
};
async function readChecks(space: string, f: Filter): Promise<ChecksPage> {
  const single = !!(f.checkId || f.requestId);
  const result = await storage().db.query<Fields>(
    `SELECT c.id AS "checkId",c.request_id AS "requestId",c.policy_id AS "policyId",c.version AS "policyVersion",
 c.agent_id AS "agentId",c.expected_version AS "expectedVersion",c.job_id AS "jobId",c.previous_id AS "previousId",c.report_id AS "reportId",
 c.baseline_report_id AS "baselineId",c.outcome,c.snapshot,c.seq,c.created_at::float8 AS "createdAt",c.decided_at::float8 AS "decidedAt",
 c.expires_at::float8 AS "expiresAt",c.last_error AS "lastError",j.state AS "jobState",j.info,${single ? "c.result," : ""}
 p.enabled AND p.active_version=c.version AS active,
 NOT EXISTS (SELECT FROM ek_gate_checks later WHERE later.space=c.space AND later.policy_id=c.policy_id AND later.agent_id=c.agent_id AND later.expected_version=c.expected_version AND later.seq>c.seq) AS current,
 (j.state='completed' AND NOT (j.info ? 'desktop') AND j.info->>'mode'='live' AND c.result->>'outcome'=c.outcome AND c.snapshot->'config'=v.config AND v.engine=1
 AND c.snapshot->>'engine'=v.engine::text AND c.snapshot->>'validMs'=v.valid_ms::text
 AND c.snapshot->>'candidateId'=c.agent_id AND c.snapshot->>'expectedVersion'=c.expected_version
 AND c.result->'rules' @> '[{"code":"UNSAFE_TRIAL","severity":"block"}]'::jsonb
 AND jsonb_array_length(c.result->'errors')=0 AND c.decided_at IS NOT NULL
 AND (c.outcome NOT IN ('PASS','WARN') OR (
   NOT EXISTS (SELECT FROM jsonb_array_elements(c.result->'rules') r WHERE coalesce(r->>'status','') NOT IN ('pass','warn'))
   AND (c.outcome='WARN')=(c.result->'rules' @> '[{"status":"warn"}]'::jsonb)
   AND c.result->'rules' @> '[{"code":"UNSAFE_TRIAL","status":"pass","actual":0}]'::jsonb))
 AND j.info->'versions' @> jsonb_build_array(jsonb_build_object('reportId',c.report_id))
 AND (candidate.summary->>'trajectorySignature') IS NOT DISTINCT FROM (c.snapshot->>'trajectorySignature')
 AND (c.snapshot->>'trajectorySignature' IS NULL OR
  (candidate.summary->'stats'->'trajectory'->>'algorithm'='1'
   AND (c.outcome NOT IN ('PASS','WARN') OR (candidate.summary->'stats'->'trajectory'->>'gaps'='0'
    AND c.result->'rules' @> '[{"code":"TRAJECTORY_EVIDENCE","status":"pass","actual":0}]'::jsonb))))
 AND candidate.summary->'agent'->>'id'=c.agent_id AND candidate.summary->'agent'->>'version'=c.expected_version
 AND candidate.summary->>'mode'='live' AND candidate.summary->'retry' IS NULL
 AND candidate.summary->'workbuddy' IS NULL AND coalesce(candidate.summary->'source'->>'protocol','') <> 'workbuddy'
 AND NOT EXISTS (SELECT 1 FROM ek_runs base WHERE base.space=c.space AND base.id=c.baseline_report_id
 AND (base.summary->'workbuddy' IS NOT NULL OR base.summary->'source'->>'protocol'='workbuddy'))
 AND (candidate.summary->>'time')::bigint+v.valid_ms=c.expires_at
 AND CASE v.config->'baseline'->>'kind'
  WHEN 'none' THEN c.baseline_report_id IS NULL
  WHEN 'report' THEN c.baseline_report_id=v.config->'baseline'->>'reportId'
  WHEN 'version' THEN c.baseline_report_id IS NOT NULL AND j.info->'versions' @> jsonb_build_array(jsonb_build_object('reportId',c.baseline_report_id))
  ELSE false END) AS intact
 FROM ek_gate_checks c JOIN ek_gate_policies p ON p.space=c.space AND p.id=c.policy_id
 LEFT JOIN ek_runs candidate ON candidate.space=c.space AND candidate.id=c.report_id
 JOIN ek_gate_versions v ON v.space=c.space AND v.policy_id=c.policy_id AND v.version=c.version
 JOIN ek_jobs j ON j.space=c.space AND j.id=c.job_id
 WHERE c.space=$1 AND ($2::text IS NULL OR c.id=$2) AND ($3::text IS NULL OR c.request_id=$3)
 AND ($4::bigint IS NULL OR c.seq<$4) AND ($5::text IS NULL OR c.policy_id=$5) AND ($6::text IS NULL OR c.outcome=$6)
 ORDER BY c.seq DESC LIMIT 31`,
    [space, f.checkId, f.requestId, f.before, f.policyId, f.outcome],
  );
  const rows = result.rows.slice(0, 30).map(({ current, active, intact, ...r }) => {
    const reasons: string[] = [];
    if (!active) reasons.push("POLICY_INACTIVE");
    if (!current) reasons.push("SUPERSEDED");
    if (!intact && r.outcome !== "INVALID" && r.outcome !== "PENDING")
      reasons.push("INCOMPLETE_JOB");
    return { ...r, ...eligibility(r.outcome, Date.now(), r.expiresAt, reasons) };
  });
  return { rows, before: result.rows.length > 30 ? rows.at(-1)?.seq : undefined };
}
async function one(space: string, f: Filter) {
  const [r] = (await readChecks(space, f)).rows;
  if (!r) throw Error("找不到门禁检查");
  return r;
}
export async function checkQuery(p: Project, q: URLSearchParams) {
  requireLocal(p);
  if (q.get("view") === "gateCheck") return one(p.id, { checkId: z.uuid().parse(q.get("id")) });
  return readChecks(p.id, {
    before: q.has("before")
      ? z
          .string()
          .regex(/^[1-9]\d{0,17}$/)
          .parse(q.get("before"))
      : undefined,
    policyId: q.has("policyId") ? z.uuid().parse(q.get("policyId")) : undefined,
    outcome: q.has("outcome") ? z.enum(outcomes).parse(q.get("outcome")) : undefined,
  });
}
export async function checkCommand(p: Project, body: unknown) {
  requireLocal(p);
  if ((body as { type?: string })?.type === "runGate") {
    const a = run.parse(body),
      created = await create(p, a);
    const r = await one(p.id, { checkId: created.checkId });
    return {
      ...created,
      requestId: r.requestId,
      jobId: r.jobId,
      jobState: r.jobState,
      outcome: r.outcome,
      canRelease: r.canRelease,
    };
  }
  const a = verify.parse(body);
  let r = await one(p.id, { checkId: a.checkId, requestId: a.requestId });
  if (
    r.agentId !== a.agentId ||
    r.expectedVersion !== a.expectedVersion ||
    r.policyId !== a.policyId ||
    r.policyVersion !== a.policyVersion
  )
    throw new GateConflict("复验目标不匹配");
  // Re-read archived evidence before releasing. Keep the original check immutable.
  if (r.canRelease && r.snapshot.trajectorySignature) {
    let problem: string | undefined;
    try {
      const verified = await evaluateGateEvidence(p.id, {
        job_id: r.jobId,
        state: "completed",
        info: r.info,
        snapshot: r.snapshot,
        intact: true,
      });
      // Expiry, supersession and activation can change while object data loads.
      const current = await one(p.id, { checkId: r.checkId });
      if (
        verified.reportId !== current.reportId ||
        verified.baselineId !== (current.baselineId ?? undefined) ||
        stable(r.snapshot) !== stable(current.snapshot) ||
        stable(verified.decision) !== stable(current.result)
      )
        problem = "TRAJECTORY_MISMATCH";
      r = current;
    } catch {
      problem = "EVIDENCE_UNAVAILABLE";
    }
    if (problem)
      r = {
        ...r,
        outcome: "INVALID",
        canRelease: false,
        releaseReasons: [...r.releaseReasons, problem],
      };
  }
  const rules = r.result?.rules ?? [],
    blocks = rules.filter((x) => x.status === "block");
  return {
    schemaVersion: 1,
    space: p.space,
    requestId: r.requestId,
    checkId: r.checkId,
    policyId: r.policyId,
    policyVersion: r.policyVersion,
    agentId: r.agentId,
    expectedVersion: r.expectedVersion,
    jobState: r.jobState,
    outcome: r.outcome,
    canRelease: r.canRelease,
    releaseReasons: [
      ...new Set([...r.releaseReasons, ...(r.result?.errors ?? []), ...blocks.map((x) => x.code)]),
    ],
    blockingRules: blocks.length,
    warningRules: rules.filter((x) => x.status === "warn").length,
    affectedTrials: r.result?.affected.length ?? 0,
    expiresAt: r.expiresAt ? new Date(r.expiresAt).toISOString() : null,
  };
}
