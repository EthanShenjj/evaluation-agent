import {
  desktopStep,
  ensureIdle,
  stopDesktop,
  expireAttempts,
  cleanAttempts,
} from "./workbuddy/attempts";
import { checkSpec } from "./workbuddy/access";
import { assignment } from "./expert";
import { createTask, validateAssignment } from "./expert-tasks";
import { ensureDevice } from "./workbuddy/devices";
import { setTimeout as wait } from "node:timers/promises";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import type { PoolClient } from "pg";
import { recordNotice, protectHook } from "./notifications";
import { notificationSchema } from "./planning";
import { minimizeRecord } from "./trajectory-evidence";
import { evaluationSchema, prepare, type Evaluation } from "./evaluation";
import {
  maxConcurrency,
  type Job,
  type JobInfo,
  type JobState,
  type JobVersion,
} from "./experiments";
import { project, storage, transaction, writeRun, type Project } from "./storage";

const command = z.discriminatedUnion("type", [
  z
    .object({
      type: z.literal("enqueue"),
      data: evaluationSchema,
      expert: assignment.optional(),
      policy: notificationSchema.optional(),
      webhook: z.string().trim().max(2048).optional(),
      concurrency: z.int().min(1).max(maxConcurrency).default(3),
    })
    .strict(),
  z
    .object({ type: z.literal("job"), id: z.uuid(), action: z.enum(["pause", "resume", "cancel"]) })
    .strict(),
]);
type Row = { id: string; state: JobState; info: JobInfo; message?: string };
const publicJob = ({ id, state, info, message }: Row): Job => ({
  id,
  state,
  ...info,
  ...(message ? { message } : {}),
});

export async function jobs(p: Project, id?: string | null) {
  const { rows } = await storage().db.query<Row>(
    `SELECT id,state,info,message FROM ek_jobs WHERE space=$1
     AND (state NOT IN ('completed','cancelled') OR info->'desktop'->>'state'='uncertain' OR id=$2 OR seq IN
        (SELECT seq FROM ek_jobs WHERE space=$1 AND state IN ('completed','cancelled') ORDER BY seq DESC LIMIT 10))
     ORDER BY seq DESC`,
    [p.id, id ?? null],
  );
  return rows.map(publicJob);
}

async function discard(db: PoolClient, space: string, id: string) {
  await db.query("DELETE FROM ek_job_steps WHERE space=$1 AND job_id=$2", [space, id]);
  await db.query("UPDATE ek_jobs SET request=NULL,hook=NULL WHERE space=$1 AND id=$2", [space, id]);
}

export function jobTemplate(
  plan: Awaited<ReturnType<typeof prepare>>,
  concurrency: number,
): JobInfo {
  return {
    name: plan.name,
    ...(plan.automation ? { automation: plan.automation } : {}),
    ...(plan.desktop ? { desktop: { state: "queued" as const } } : {}),
    created: Date.now(),
    dataset: plan.dataset.name + " v" + (plan.dataset.version ?? 1),
    mode: plan.mode,
    concurrency: Math.min(concurrency, plan.agents.length),
    each: plan.indices.length,
    versions: plan.agents.map(({ name, version }) => ({
      name,
      version,
      done: 0,
      failed: 0,
      stage: "等待",
    })),
  };
}
export async function enqueueJob(
  db: PoolClient | ReturnType<typeof storage>["db"],
  space: string,
  data: Evaluation,
  info: JobInfo,
  hook: Buffer | null = null,
) {
  const id = randomUUID();
  await db.query(
    "INSERT INTO ek_jobs(space,id,state,request,info,hook) VALUES($1,$2,'queued',$3,$4,$5)",
    [space, id, data, info, hook],
  );
  return publicJob({ id, state: "queued", info });
}
export async function jobCommand(p: Project, body: unknown) {
  const a = command.parse(body);
  if (a.type === "enqueue") {
    if (
      a.expert &&
      (a.data.type === "retry" || (a.expert.mode === "expert" && a.data.data.rubricId))
    )
      throw Error("专家模式不能绑定 Judge 或失败重试");
    const plan = await prepare(
      p,
      a.data,
      undefined,
      "manual",
      undefined,
      a.expert?.mode === "expert",
    );
    if (a.expert) await validateAssignment(p.id, a.expert, plan.dataset.cases.length * plan.k);
    if (a.data.type === "run" && a.data.data.records) {
      const cases = new Map(plan.dataset.cases.map((c) => [c.id, c.trajectory]));
      if (a.data.data.mode === "import")
        a.data.data.records = a.data.data.records.map((r) =>
          minimizeRecord(r, cases.get(r.caseId)),
        );
      else delete a.data.data.records;
    }
    const info: JobInfo = { ...jobTemplate(plan, a.concurrency), policy: a.policy };
    if (a.expert) info.expert = a.expert;
    if (a.policy?.judge != null && !plan.rubric) throw Error("请先选择 LLM Judge 评分标准");
    const hook =
      a.webhook && a.policy && a.policy.mode !== "off" ? protectHook(p, a.webhook).secret : null;
    if (plan.desktop) {
      if (plan.desktop.dispatch !== "cloud_acp") await ensureDevice(p, plan.desktop.id);
      return transaction(async (db) => {
        await ensureIdle(db, p);
        if (plan.automation) await checkSpec(db, p, plan.automation, true);
        return { job: await enqueueJob(db, p.id, a.data, info, hook) };
      });
    }
    return { job: await enqueueJob(storage().db, p.id, a.data, info, hook) };
  }
  return transaction(async (db) => {
    const {
      rows: [row],
    } = await db.query<Row>(
      "SELECT id,state,info FROM ek_jobs WHERE space=$1 AND id=$2 FOR UPDATE",
      [p.id, a.id],
    );
    if (!row) throw Error("任务不存在");
    const current = row.state;
    let next: JobState;
    if (a.action === "resume" && row.info.desktop?.state === "uncertain")
      throw Error("请先核对 WorkBuddy 执行状态");
    if (a.action === "pause" && current === "waiting_external") next = "paused";
    else if (a.action === "pause" && (current === "running" || current === "queued"))
      next = current === "queued" ? "paused" : "pausing";
    else if (a.action === "resume" && (current === "paused" || current === "failed"))
      // An existing lease remains valid. Do not open a gap in which a late finish is refused.
      next =
        current === "paused" &&
        row.info.desktop &&
        ["awaiting_claim", "executing", "needs_input"].includes(row.info.desktop.state)
          ? "waiting_external"
          : "queued";
    else if (
      a.action === "cancel" &&
      ["waiting_external", "running", "pausing", "queued", "paused", "failed"].includes(current)
    )
      next = current === "running" || current === "pausing" ? "cancelling" : "cancelled";
    else throw Error("任务状态已变化，请刷新进度");
    await db.query("UPDATE ek_jobs SET state=$3,message=NULL WHERE space=$1 AND id=$2", [
      p.id,
      a.id,
      next,
    ]);
    if (next === "cancelled") {
      if (row.info.desktop) row.info.desktop = await stopDesktop(db, p, row.id);
      await recordNotice(db, p.id, a.id, next, row.info);
      await discard(db, p.id, a.id);
    }
    return { job: publicJob({ ...row, state: next }) };
  });
}

// Only the worker holding the project lock can claim jobs. A new owner never
// silently repeats a remote call left in flight by a previous process.
async function claim(p: Project, owner: string) {
  return transaction(async (db) => {
    const stale = await db.query<Row>(
      "SELECT id,state,info FROM ek_jobs WHERE space=$1 AND state IN ('running','pausing','cancelling') FOR UPDATE",
      [p.id],
    );
    for (const row of stale.rows) {
      const saved = row.info.versions.every((v) => v.reportId);
      const state = saved ? "completed" : row.state === "cancelling" ? "cancelled" : "paused";
      if (row.info.desktop && state === "cancelled")
        row.info.desktop = await stopDesktop(db, p, row.id);
      if (row.info.desktop && state === "completed") {
        row.info.desktop = { state: "done" };
        await db.query(
          "UPDATE ek_jobs SET info=jsonb_set(info,'{desktop}',$3::jsonb) WHERE space=$1 AND id=$2",
          [p.id, row.id, row.info.desktop],
        );
      }
      await recordNotice(db, p.id, row.id, state, row.info);
      if (state !== "paused") await discard(db, p.id, row.id);
      await db.query("UPDATE ek_jobs SET state=$3,owner=NULL,message=$4 WHERE space=$1 AND id=$2", [
        p.id,
        row.id,
        state,
        state === "paused"
          ? "服务曾中断，未保存的在途请求可能已执行。请核对外部状态后恢复。"
          : null,
      ]);
    }
    const { rows } = await db.query<Row & { request: Evaluation }>(
      `
      UPDATE ek_jobs SET state='running',owner=$2
      WHERE space=$1 AND id=(SELECT id FROM ek_jobs WHERE space=$1 AND state='queued'
        ORDER BY seq LIMIT 1 FOR UPDATE SKIP LOCKED) RETURNING id,info,request`,
      [p.id, owner],
    );
    return rows[0];
  });
}

async function processJob(
  p: Project,
  row: Row & { request: Evaluation },
  owner: string,
  signal: AbortSignal,
) {
  const key = [p.id, row.id, owner];
  const plan = await prepare(
    p,
    row.request,
    undefined,
    row.info.desktop ? "worker" : "other",
    row.info.automation,
    row.info.expert?.mode === "expert",
  );
  const { info } = row;
  let stop = false,
    cursor = 0;
  async function runVersion(v: number) {
    const lane = plan.versionPlan(v, info.created);
    const version = info.versions[v];
    const { rows } = await storage().db.query(
      "SELECT position,trial FROM ek_job_steps WHERE space=$1 AND job_id=$2 AND version=$3 ORDER BY position",
      [p.id, row.id, v],
    );
    if (rows.length !== version.done || rows.some((step, index) => step.position !== index))
      throw Error("进度校验失败");
    for (const { position, trial } of rows) lane.trials[plan.indices[position]] = trial;
    // Each version updates only its own JSON path. Checkpoints and final
    // report references commit with the matching counters, never before them.
    async function update(
      change: Partial<JobVersion>,
      starting = false,
      db: PoolClient | typeof pool = pool,
    ) {
      signal.throwIfAborted();
      Object.assign(version, change);
      const result = await db.query(
        `UPDATE ek_jobs SET info=jsonb_set(info,ARRAY['versions',$4::text],$5::jsonb)
         WHERE space=$1 AND id=$2 AND owner=$3 AND (NOT $6 OR state='running') RETURNING state`,
        [...key, v, version, starting],
      );
      if (!result.rowCount && !starting) throw Error("任务执行权已变化");
      if (result.rows[0]?.state !== "running") stop = true;
      return !!result.rowCount;
    }
    const pool = storage().db;
    for (let pos = version.done; pos < plan.indices.length; pos++) {
      if (stop) return;
      const i = plan.indices[pos];
      if (
        !(await update(
          {
            stage: "执行",
            caseId: plan.dataset.cases[Math.floor(i / plan.k)].id,
            attempt: (i % plan.k) + 1,
          },
          true,
        ))
      )
        return;
      // Keep simulated progress observable, without delaying real or imported attempts.
      if (plan.mode === "demo") await wait(85, undefined, { signal });
      const frozen = plan.desktop
        ? await desktopStep(
            p,
            row.id,
            owner,
            pos,
            plan.desktop.id,
            plan.dataset.cases[Math.floor(i / plan.k)],
            (i % plan.k) + 1,
            plan.agents[v].prompt,
            plan.automation,
          )
        : undefined;
      if (plan.desktop && !frozen) return;
      const trial = await lane.attempt(
        i,
        signal,
        async () => {
          await update({ stage: "评审" });
        },
        frozen,
      );
      await transaction(async (db) => {
        await update(
          {
            done: pos + 1,
            failed: version.failed + Number(!trial.passed),
            stage: pos + 1 === info.each ? "保存" : "等待",
          },
          false,
          db,
        );
        await db.query(
          "INSERT INTO ek_job_steps(space,job_id,version,position,trial) VALUES($1,$2,$3,$4,$5)",
          [p.id, row.id, v, pos, trial],
        );
      });
    }
    const report = lane.report(randomUUID(), row.id);
    if (info.expert) report.expert = { mode: info.expert.mode, taskId: randomUUID() };
    await transaction(async (db) => {
      await writeRun(db, p.id, report, plan.state);
      if (info.expert && report.expert)
        await createTask(
          db,
          p.id,
          report,
          info.expert,
          "独立评审 · " + report.expert.taskId.slice(0, 8),
          report.expert.taskId,
        );
      // Bind the immutable report to its issue verification at the same commit as queue progress.
      await db.query(
        "UPDATE ek_issue_verifications SET report_id=$3 WHERE space=$1 AND job_id=$2 AND report_id IS NULL",
        [p.id, row.id, report.id],
      );
      await update({ stage: "已保存", reportId: report.id }, false, db);
      await db.query("DELETE FROM ek_job_steps WHERE space=$1 AND job_id=$2 AND version=$3", [
        p.id,
        row.id,
        v,
      ]);
    });
  }
  async function consume() {
    while (!stop && cursor < info.versions.length) {
      const version = cursor++;
      if (info.versions[version].reportId) continue;
      try {
        await runVersion(version);
      } catch (e) {
        stop = true;
        throw e;
      }
    }
  }
  const outcomes = await Promise.allSettled(Array.from({ length: info.concurrency }, consume));
  if (outcomes.some((r) => r.status === "rejected")) throw Error("任务执行中断");
}

async function settle(p: Project, id: string, owner: string, failed: boolean) {
  await transaction(async (db) => {
    const {
      rows: [row],
    } = await db.query<Row>(
      "SELECT state,info FROM ek_jobs WHERE space=$1 AND id=$2 AND owner=$3 FOR UPDATE",
      [p.id, id, owner],
    );
    if (!row) return;
    const complete = row.info.versions.every((v) => v.reportId);
    const state = complete
      ? "completed"
      : row.state === "cancelling"
        ? "cancelled"
        : failed
          ? "failed"
          : "paused";
    if (row.info.desktop && (complete || state === "cancelled")) {
      row.info.desktop = complete ? { state: "done" } : await stopDesktop(db, p, id);
      await db.query(
        "UPDATE ek_jobs SET info=jsonb_set(info,'{desktop}',$3::jsonb) WHERE space=$1 AND id=$2",
        [p.id, id, row.info.desktop],
      );
    }
    const message =
      failed && state === "failed"
        ? "后台执行中断。请检查连接、凭据与本地存储，核对未保存的请求后恢复。"
        : null;
    await db.query("UPDATE ek_jobs SET state=$3,message=$4,owner=NULL WHERE space=$1 AND id=$2", [
      p.id,
      id,
      state,
      message,
    ]);
    if (state !== "paused") await recordNotice(db, p.id, id, state, row.info);
    if (state === "completed" || state === "cancelled") await discard(db, p.id, id);
  });
}

// A session lock, not a long transaction, spans the external requests.
export async function drain(p: Project) {
  const { db } = storage();
  const pending = await db.query(
    "SELECT 1 FROM ek_jobs WHERE space=$1 AND state IN ('queued','running','pausing','cancelling') LIMIT 1",
    [p.id],
  );
  if (!pending.rowCount) return;
  const lock = await db.connect();
  const controller = new AbortController();
  const lost = () => controller.abort();
  lock.on("error", lost);
  const key = ["evalkit-queue:" + p.id];
  let acquired = false;
  try {
    acquired = (await lock.query("SELECT pg_try_advisory_lock(hashtextextended($1,0)) AS ok", key))
      .rows[0].ok;
    if (!acquired) return;
    while (!controller.signal.aborted) {
      const owner = randomUUID();
      const job = await claim(p, owner);
      if (!job) break;
      let failed = false;
      try {
        await processJob(p, job, owner, controller.signal);
      } catch {
        failed = true;
      }
      if (!controller.signal.aborted) await settle(p, job.id, owner, failed);
    }
  } finally {
    if (acquired && !controller.signal.aborted)
      await lock.query("SELECT pg_advisory_unlock(hashtextextended($1,0))", key).catch(lost);
    lock.off("error", lost);
    lock.release(controller.signal.aborted);
  }
}

const runtime = globalThis as typeof globalThis & { evalkitWorker?: boolean };
export function startWorker() {
  if (runtime.evalkitWorker) return;
  runtime.evalkitWorker = true;
  for (const name of ["demo", "local"] as const) {
    let nextExpiry = 0,
      nextCleanup = 0;
    async function tick() {
      let delay = 500;
      try {
        if (name === "local" && Date.now() >= nextExpiry) {
          nextExpiry = Date.now() + 10000;
          try {
            await expireAttempts(project(name));
            if (Date.now() >= nextCleanup) {
              nextCleanup = Date.now() + 900000;
              await cleanAttempts(project(name));
            }
          } catch {
            console.error("WorkBuddy 队列维护失败，请检查本机存储并运行 npm run storage:up");
          }
        }
        await drain(project(name));
      } catch {
        delay = 10000;
        console.error("评测队列暂不可用，请检查本机存储并运行 npm run storage:up", name);
      }
      setTimeout(tick, delay).unref();
    }
    void tick();
  }
}
