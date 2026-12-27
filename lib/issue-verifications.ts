import { randomUUID } from "node:crypto";
import { z } from "zod";
import type { PoolClient } from "pg";
import { parseAction, pending, writeIssue, IssueConflict, type Refs } from "./issues";
import { digest, project, readRun, storage, transaction, type Project } from "./storage";
import { trajectorySignature, prepare, evaluationSchema } from "./evaluation";
import { enqueueJob, jobTemplate } from "./jobs";
import type { Run } from "./engine";
import { template, evidenceErrors } from "./gate";
import type { JobState, JobInfo } from "./experiments";
import { caseKey, interpret, stable } from "./issue";
import { assertClean } from "./issue-redaction";

const base = { id: z.uuid(), revision: z.int().positive(), requestId: z.uuid() };
const note = z.string().trim().min(1).max(1000);
const schema = z.discriminatedUnion("type", [
  z
    .object({
      ...base,
      type: z.literal("runIssueVerification"),
      linkId: z.uuid(),
      agentId: z.string().min(1).max(100),
      expectedVersion: z.string().min(1).max(100),
      role: z.enum(["original", "candidate"]),
      rubricId: z.string().min(1).max(100).optional(),
      k: z.int().min(1).max(5),
      confirmExecution: z.literal(true),
    })
    .strict(),
  z
    .object({
      ...base,
      type: z.literal("resolveIssue"),
      verificationId: z.uuid(),
      note,
      acceptOtherFailures: z.boolean().optional(),
    })
    .strict(),
  z.object({ ...base, type: z.literal("ignoreIssue"), note }).strict(),
  z.object({ ...base, type: z.literal("reopenIssue"), note }).strict(),
  z.object({ ...base, type: z.literal("retryIssueEvidence"), verificationId: z.uuid() }).strict(),
]);
export const verificationActions = schema.options.map((x) => x.shape.type.value as string);
type Result = {
  status: "pass" | "fail" | "unknown" | "cancelled" | "unavailable" | "invalid";
  passed?: number;
  groupPassed?: number;
  total?: number;
  trials?: { index: number; status: ReturnType<typeof interpret>; reason?: string }[];
};
export type Verification = {
  id: string;
  cycle: number;
  role: "candidate" | "original";
  agent_id: string;
  agent_version: string;
  link_id: string;
  dataset_id: string;
  case_id: string;
  k: number;
  mode: "demo" | "live";
  rubric_id: string | null;
  report_id: string | null;
  job_id: string;
  state: JobState;
  result: Result | null;
  attempts: number;
  info: JobInfo;
  created_at: string;
};
type Row = Verification & { case_digest: string; issue_id: string };
const query = `SELECT v.*,j.state,j.info,l.dataset_id,l.case_id,l.case_digest
 FROM ek_issue_verifications v JOIN ek_jobs j ON j.space=v.space AND j.id=v.job_id
 JOIN ek_issue_cases l ON l.space=v.space AND l.id=v.link_id AND l.issue_id=v.issue_id`;
export async function verifications(p: Project, id: string | null) {
  const issueId = z.uuid().parse(id);
  return (
    await storage().db.query<Row>(
      query + " WHERE v.space=$1 AND v.issue_id=$2 ORDER BY v.seq DESC",
      [p.id, issueId],
    )
  ).rows.map(({ case_digest, issue_id, ...v }) => v);
}
async function evaluate(space: string, x: Row, db?: PoolClient): Promise<Result> {
  if (x.state === "cancelled") return { status: "cancelled" };
  const invalid: Result = { status: "invalid" };
  const [v] = x.info.versions;
  if (
    !x.report_id ||
    !!x.info.desktop ||
    x.state !== "completed" ||
    x.info.versions.length !== 1 ||
    v.reportId !== x.report_id ||
    v.done !== x.info.each ||
    x.mode !== x.info.mode
  )
    return invalid;
  const run = (await readRun(space, x.report_id, false, db)) as Run;
  const c = run.dataset.cases.find((c) => c.id === x.case_id);
  if (
    !c ||
    run.trajectorySignature !== trajectorySignature(run.dataset) ||
    digest(caseKey(c)) !== x.case_digest ||
    run.batch ||
    !!run.workbuddy ||
    run.source?.protocol === "workbuddy" ||
    run.retry ||
    run.mode !== x.mode ||
    run.id !== x.report_id ||
    run.agent.id !== x.agent_id ||
    run.agent.version !== x.agent_version ||
    v.name !== run.agent.name ||
    v.version !== run.agent.version ||
    run.trials.length !== x.info.each
  )
    return invalid;
  const errors = evidenceErrors(
    { ...template(), k: x.k, datasetId: x.dataset_id, rubricId: x.rubric_id ?? undefined },
    run,
  );
  if (errors.some((e) => e !== "NO_JUDGE_SCORE")) return invalid;
  const trials: NonNullable<Result["trials"]> = run.trials.flatMap((t, index) =>
    t.caseId === c.id ? [{ index, status: interpret(t), reason: t.reason }] : [],
  );
  if (trials.length !== x.k) return invalid;
  const passed = trials.filter((t) => t.status === "pass").length;
  return {
    status: passed === x.k ? "pass" : trials.some((t) => t.status === "fail") ? "fail" : "unknown",
    passed,
    groupPassed: run.stats.passed,
    total: run.stats.total,
    trials,
  };
}
export async function verificationCommand(p: Project, body: unknown): Promise<Refs> {
  const a = parseAction(schema, body);
  if ("note" in a) assertClean(a.note);
  return writeIssue(p, a, async (db, issue) => {
    if (!issue) throw Error("找不到问题");
    if (await pending(db, p.id, a.id)) throw new IssueConflict("请先等待当前验证结束");
    if ((issue.state === "open") === (a.type === "reopenIssue"))
      throw new IssueConflict("问题状态已更新，请重新查看");
    const args = [p.id, a.id],
      refs: Refs = { id: a.id, revision: issue.revision + 1 };
    let state = "open",
      cycle = issue.cycle;
    if (a.type === "runIssueVerification") {
      if (a.linkId !== issue.current_link_id) throw new IssueConflict("关联已变化，请重新确认");
      const {
        rows: [link],
      } = await db.query("SELECT * FROM ek_issue_cases WHERE space=$1 AND issue_id=$2 AND id=$3", [
        ...args,
        a.linkId,
      ]);
      if (!link) throw Error("找不到关联用例");
      const mode = p.space === "local" ? "live" : "demo";
      const data = evaluationSchema.parse({
        type: "run",
        data: {
          mode,
          name: (a.role === "original" ? "旧版复现" : "修复验证") + " · " + a.id.slice(0, 8),
          agentId: a.agentId,
          datasetId: link.dataset_id,
          k: a.k,
          rubricId: a.rubricId,
        },
      });
      const plan = await prepare(p, data, db);
      const agent = plan.agents[0],
        item = plan.dataset.cases.find((c) => c.id === link.case_id);
      if (
        !item ||
        digest(caseKey(item)) !== link.case_digest ||
        agent.version !== a.expectedVersion
      )
        throw new IssueConflict("用例或候选版本不符，请重新确认");
      const job = await enqueueJob(db, p.id, data, jobTemplate(plan, 1));
      refs.verificationId = randomUUID();
      refs.jobId = job.id;
      refs.linkId = a.linkId;
      await db.query(
        `INSERT INTO ek_issue_verifications(space,issue_id,id,cycle,link_id,role,job_id,agent_id,agent_version,mode,rubric_id,k,created_at)
 VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)`,
        [
          ...args,
          refs.verificationId,
          cycle,
          a.linkId,
          a.role,
          job.id,
          a.agentId,
          agent.version,
          mode,
          a.rubricId,
          a.k,
          Date.now(),
        ],
      );
    } else if (a.type === "resolveIssue") {
      const {
        rows: [latest],
      } = await db.query<Row>(
        query +
          ` WHERE v.space=$1 AND v.issue_id=$2 AND v.cycle=$3 AND v.link_id=$4 AND v.role='candidate' ORDER BY v.seq DESC LIMIT 1 FOR SHARE OF j,v`,
        [...args, cycle, issue.current_link_id],
      );
      if (
        !latest ||
        latest.mode !== "live" ||
        latest.id !== a.verificationId ||
        latest.result?.status !== "pass"
      )
        throw new IssueConflict("仅最新有效的修复版验证通过后可确认解决");
      const verified = await evaluate(p.id, latest, db);
      if (stable(verified) !== stable(latest.result))
        throw new IssueConflict("验证证据已变化，无法确认");
      if (verified.groupPassed !== verified.total && !a.acceptOtherFailures)
        throw Error("请确认仅解决此问题，整组仍有其他失败");
      refs.verificationId = latest.id;
      state = "resolved";
    } else if (a.type === "reopenIssue") cycle++;
    else if (a.type === "ignoreIssue") state = "ignored";
    else {
      const changed = await db.query(
        `UPDATE ek_issue_verifications SET result=NULL,due=0,attempts=0,decided_at=NULL
 WHERE space=$1 AND issue_id=$2 AND id=$3 AND cycle=$4 AND result->>'status'='unavailable'`,
        [...args, a.verificationId, cycle],
      );
      if (!changed.rowCount) throw new IssueConflict("仅证据暂不可读的验证可补判");
      refs.verificationId = a.verificationId;
    }
    await db.query(
      "UPDATE ek_issues SET state=$3,cycle=$4,revision=revision+1,updated_at=$5 WHERE space=$1 AND id=$2",
      [...args, state, cycle, Date.now()],
    );
    return { refs, note: "note" in a ? a.note : undefined };
  });
}
// Claim after the queue has finished. Lease expiry permits re-reading evidence, never re-running a job.
export async function settleIssue(p: Project, now = Date.now()) {
  const owner = randomUUID();
  const row = await transaction(async (db) => {
    const {
      rows: [row],
    } = await db.query<Row>(
      query +
        ` WHERE v.space=$1 AND v.result IS NULL AND v.due<=$2 AND j.state IN ('completed','cancelled') ORDER BY v.seq LIMIT 1 FOR UPDATE OF v SKIP LOCKED`,
      [p.id, now],
    );
    if (row)
      await db.query("UPDATE ek_issue_verifications SET owner=$3,due=$4 WHERE space=$1 AND id=$2", [
        p.id,
        row.id,
        owner,
        now + 60000,
      ]);
    return row;
  });
  if (!row) return false;
  let result: Result;
  try {
    result = await evaluate(p.id, row);
  } catch {
    if (row.attempts < 3) {
      await storage().db.query(
        "UPDATE ek_issue_verifications SET owner=NULL,attempts=attempts+1,due=$4 WHERE space=$1 AND id=$2 AND owner=$3",
        [p.id, row.id, owner, now + [5000, 30000, 120000][row.attempts]],
      );
      return true;
    }
    result = { status: "unavailable" };
  }
  await transaction(async (db) => {
    const written = await db.query(
      "UPDATE ek_issue_verifications SET owner=NULL,result=$4,decided_at=$5 WHERE space=$1 AND id=$2 AND owner=$3 AND result IS NULL",
      [p.id, row.id, owner, result, Date.now()],
    );
    if (written.rowCount)
      await db.query("UPDATE ek_issues SET updated_at=$3 WHERE space=$1 AND id=$2", [
        p.id,
        row.issue_id,
        Date.now(),
      ]);
  });
  return true;
}
const runtime = globalThis as typeof globalThis & { issueWorker?: boolean };
export function startIssueWorker() {
  if (runtime.issueWorker) return;
  runtime.issueWorker = true;
  const projects = [project("local"), project("demo")];
  async function tick() {
    let delay = 1000;
    try {
      for (const p of projects) if (await settleIssue(p)) delay = 20;
    } catch {
      delay = 10000;
      console.error("问题验证暂不可用，请检查本地存储。");
    }
    setTimeout(tick, delay).unref();
  }
  void tick();
}
