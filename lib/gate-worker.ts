import { randomUUID } from "node:crypto";
import type { Run } from "./engine";
import type { JobInfo } from "./experiments";
import { project, storage, readRun, type Project } from "./storage";
import { trajectorySignature } from "./evaluation";
import { decide, invalid, type GateDecision } from "./gate";
import type { Snapshot } from "./gate-checks";
import { fixedReport } from "./gates";

type Claimed = {
  id: string;
  job_id: string;
  state: "completed" | "cancelled";
  info: JobInfo;
  snapshot: Snapshot;
  attempts: number;
  intact: boolean;
};
type Evaluation = {
  decision: GateDecision;
  reportId?: string;
  baselineId?: string;
  expiresAt?: number;
};
export async function evaluateGateEvidence(
  space: string,
  x: Pick<Claimed, "job_id" | "state" | "info" | "snapshot" | "intact">,
): Promise<Evaluation> {
  const { config, validMs, candidateId, expectedVersion } = x.snapshot;
  const { versions, each, mode } = x.info;
  const pair = config.baseline.kind === "version";
  const incomplete = { decision: invalid("INCOMPLETE_JOB") };
  if (x.state === "cancelled") return { decision: invalid("CANCELLED") };
  if (
    !x.intact ||
    !!x.info.desktop ||
    mode !== "live" ||
    versions.length !== (pair ? 2 : 1) ||
    versions.some((v) => !v.reportId || v.done !== each)
  )
    return incomplete;
  const runs: Run[] = [];
  // Read a report in one pass including archived checks. Never trust the first failure reason alone.
  for (const [i, v] of versions.entries()) {
    const r = (await readRun(space, v.reportId!, false)) as Run;
    if (
      r.id !== v.reportId ||
      r.trajectorySignature !== trajectorySignature(r.dataset) ||
      r.trajectorySignature !== x.snapshot.trajectorySignature ||
      r.mode !== "live" ||
      r.retry ||
      r.trials.length !== each ||
      r.agent.name !== v.name ||
      r.agent.version !== v.version ||
      (pair
        ? r.batch?.id !== x.job_id || r.batch.index !== i || r.batch.size !== 2
        : r.batch !== undefined)
    )
      return incomplete;
    runs.push(r);
  }
  const candidate = runs.find((r) => r.agent.id === candidateId);
  if (
    !candidate ||
    candidate.agent.version !== expectedVersion ||
    candidate.agent.name !== config.agentName
  )
    return incomplete;
  const base = pair ? runs.find((r) => r !== candidate) : await fixedReport(space, config);
  return {
    decision: decide(config, candidate, base),
    reportId: candidate.id,
    baselineId: base?.id,
    expiresAt: candidate.time + validMs,
  };
}

// Claim and finish in separate statements. The lease covers object reads without holding a queue lock.
export async function settleGate(p: Project) {
  const db = storage().db,
    owner = randomUUID(),
    now = Date.now();
  const {
    rows: [x],
  } = await db.query<Claimed>(
    `WITH pending AS (
 SELECT c.id,j.info,j.state,(v.engine=1 AND c.snapshot->'config'=v.config AND c.snapshot->>'candidateId'=c.agent_id
 AND c.snapshot->>'expectedVersion'=c.expected_version AND (c.snapshot->>'validMs')::bigint=v.valid_ms) AS intact
 FROM ek_gate_checks c JOIN ek_jobs j ON j.space=c.space AND j.id=c.job_id
 JOIN ek_gate_versions v ON v.space=c.space AND v.policy_id=c.policy_id AND v.version=c.version
 WHERE c.space=$1 AND c.outcome='PENDING' AND c.due<=$2 AND j.state IN ('completed','cancelled')
 ORDER BY c.seq LIMIT 1 FOR UPDATE OF c SKIP LOCKED)
 UPDATE ek_gate_checks c SET owner=$3,due=$4 FROM pending q WHERE c.space=$1 AND c.id=q.id
 RETURNING c.id,c.job_id,c.snapshot,c.attempts,q.info,q.state,q.intact`,
    [p.id, now, owner, now + 120000],
  );
  if (!x) return false;
  let result: Evaluation;
  try {
    result = await evaluateGateEvidence(p.id, x);
  } catch (e) {
    const permanent =
      e instanceof Error && /缺失|明细不完整|校验失败|实验不存在|固定基线须/.test(e.message);
    if (!permanent && x.attempts < 3) {
      await db.query(
        `UPDATE ek_gate_checks SET owner=NULL,due=$4,attempts=attempts+1,last_error='EVIDENCE_UNAVAILABLE'
 WHERE space=$1 AND id=$2 AND owner=$3 AND outcome='PENDING'`,
        [p.id, x.id, owner, Date.now() + [5000, 30000, 120000][x.attempts]],
      );
      return true;
    }
    result = { decision: invalid("EVIDENCE_UNAVAILABLE") };
  }
  await db.query(
    `UPDATE ek_gate_checks SET outcome=$4,result=$5,report_id=$6,baseline_report_id=$7,decided_at=$8,expires_at=$9,owner=NULL,last_error=NULL
 WHERE space=$1 AND id=$2 AND owner=$3 AND outcome='PENDING'`,
    [
      p.id,
      x.id,
      owner,
      result.decision.outcome,
      result.decision,
      result.reportId,
      result.baselineId,
      Date.now(),
      result.expiresAt,
    ],
  );
  return true;
}
const runtime = globalThis as typeof globalThis & { evalkitGateWorker?: boolean };
export function startGateWorker() {
  if (runtime.evalkitGateWorker) return;
  runtime.evalkitGateWorker = true;
  const local = project("local");
  async function tick() {
    let delay = 1000;
    try {
      if (await settleGate(local)) delay = 10;
    } catch {
      delay = 10000;
      console.error("发布门禁暂时不可用，请检查本地存储和表结构。");
    }
    setTimeout(tick, delay).unref();
  }
  void tick();
}
