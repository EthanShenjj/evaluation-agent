import { checkSpec } from "./workbuddy/access";
import { busyTarget } from "./workbuddy/attempts";
import { AutoError } from "./workbuddy/official";
import { randomUUID } from "node:crypto";
import type { PoolClient } from "pg";
import { z } from "zod";
import { baselineSchema } from "./regression";
import { validateBaseline } from "./plan-history";
import { maxConcurrency } from "./experiments";
import { evaluationSchema, prepare } from "./evaluation";
import { jobTemplate } from "./jobs";
import { protectHook, deliver } from "./notifications";
import {
  timingSchema,
  notificationSchema,
  nextTime,
  type Plan,
  type ScheduleFeed,
} from "./planning";
import { project, storage, transaction, type Project } from "./storage";

const command = z.discriminatedUnion("type", [
  z
    .object({
      type: z.literal("schedule"),
      id: z.uuid().optional(),
      revision: z.int().positive().optional(),
      data: evaluationSchema,
      concurrency: z.int().min(1).max(maxConcurrency).default(3),
      timing: timingSchema,
      baseline: baselineSchema.optional(),
      policy: notificationSchema,
      webhook: z.string().trim().max(2048).optional(),
    })
    .strict(),
  z
    .object({
      type: z.literal("scheduleAction"),
      id: z.uuid(),
      revision: z.int().positive(),
      action: z.enum(["enable", "disable", "delete", "run"]),
    })
    .strict(),
  z.object({ type: z.literal("readNotice"), id: z.uuid().optional() }).strict(),
]);
type Config = Pick<
  Plan,
  "timing" | "policy" | "request" | "template" | "hookHost" | "baseline" | "reason"
>;
type Stored = {
  id: string;
  revision: number;
  enabled: boolean;
  config: Config;
  next_at: string | null;
  hook: Buffer | null;
};

export async function scheduleFeed(p: Project): Promise<ScheduleFeed> {
  const { db } = storage();
  const { rows: plans } = await db.query(
    `SELECT s.id,s.revision,s.enabled,s.next_at,s.last_at,s.skipped,s.config,
    (SELECT json_build_object('state',j.state,'info',j.info) FROM ek_jobs j WHERE j.space=s.space
      AND j.info->>'planId'=s.id ORDER BY j.seq DESC LIMIT 1) AS last_job
    FROM ek_schedules s WHERE s.space=$1 ORDER BY s.enabled DESC,s.next_at,s.seq DESC`,
    [p.id],
  );
  const { rows: events } = await db.query(
    `SELECT payload,seen,delivery,count(*) FILTER(WHERE NOT seen) OVER() AS unread
    FROM ek_notices WHERE space=$1 ORDER BY seq DESC LIMIT 100`,
    [p.id],
  );
  return {
    plans: plans.map((r) => ({
      ...r.config,
      id: r.id,
      enabled: r.enabled,
      revision: r.revision,
      nextAt: r.next_at === null ? null : Number(r.next_at),
      lastAt: r.last_at === null ? null : Number(r.last_at),
      skipped: r.skipped,
      lastJob: r.last_job ?? undefined,
    })),
    unread: Number(events[0]?.unread ?? 0),
    notices: events.map((r) => ({ ...r.payload, delivery: r.delivery, read: r.seen })),
  };
}

async function lock(db: PoolClient, p: Project, id: string, revision?: number) {
  const {
    rows: [row],
  } = await db.query<Stored>("SELECT * FROM ek_schedules WHERE space=$1 AND id=$2 FOR UPDATE", [
    p.id,
    id,
  ]);
  if (!row || row.revision !== revision) throw Error("计划已更新或不存在，请刷新后重试");
  return row;
}

// The caller holds the schedule row lock. Advancing the clock and enqueuing
// are one transaction even when multiple Next.js instances share the project.
async function dispatch(db: PoolClient, p: Project, row: Stored, now: number, manual = false) {
  const key = [p.id, row.id];
  const { timing, request, template, policy } = row.config;
  if (template.desktop && !template.automation) throw new AutoError("unsupported");
  if (template.automation) {
    await checkSpec(db, p, template.automation, true);
    if (
      template.automation.capabilities.includes("timed_pilot") &&
      (manual || timing.frequency !== "once")
    )
      throw new AutoError("unsupported");
    if (template.automation.trigger !== "schedule" || row.config.baseline)
      throw new AutoError("inactive");
  }
  const busy =
    (template.automation && (await busyTarget(db, p))) ||
    (
      await db.query(
        `SELECT 1 FROM ek_jobs WHERE space=$1 AND info->>'planId'=$2
    AND state NOT IN ('completed','cancelled') LIMIT 1`,
        key,
      )
    ).rowCount;
  if (busy && manual) throw Error("本计划已有未结束任务，请先完成或停止该任务");
  if (busy && !template.automation && timing.frequency === "once") return;
  if (!busy) {
    const binding = template.automation;
    if (binding?.capabilities.includes("timed_pilot")) {
      const r = await db.query(
        "INSERT INTO ek_wb_timed_pilots(space,id,generation,scheduled) VALUES($1,$2,$3,$4) ON CONFLICT DO NOTHING",
        [p.id, binding.id, binding.generation, now],
      );
      if (!r.rowCount) throw new AutoError("quota_exhausted");
    }
    const info = {
      ...template,
      created: now,
      planId: row.id,
      planRevision: row.revision,
      baseline: row.config.baseline,
      scheduledAt: manual ? undefined : Number(row.next_at),
      policy,
    };
    await db.query(
      `INSERT INTO ek_jobs(space,id,state,request,info,hook) VALUES($1,$2,'queued',$3,$4,$5)`,
      [p.id, randomUUID(), request, info, row.hook],
    );
  }
  const next = manual ? row.next_at : nextTime(timing, now);
  await db.query(
    `UPDATE ek_schedules SET next_at=$3, enabled=$4, skipped=skipped+$5,
    last_at=coalesce($6,last_at) WHERE space=$1 AND id=$2`,
    [...key, next, manual ? row.enabled : next !== null, busy ? 1 : 0, busy ? null : now],
  );
}
export async function fireDue(p: Project, now = Date.now()) {
  return transaction(async (db) => {
    const { rows } = await db.query<Stored>(
      `SELECT * FROM ek_schedules WHERE space=$1 AND enabled AND next_at<=$2
      ORDER BY next_at,seq LIMIT 50 FOR UPDATE SKIP LOCKED`,
      [p.id, now],
    );
    for (const row of rows) {
      try {
        await dispatch(db, p, row, now);
      } catch (e) {
        if (!(e instanceof AutoError) || !row.config.template.desktop) throw e;
        const { template } = row.config,
          reason = e.message + "，请重新核验并编辑计划";
        await db.query(
          "UPDATE ek_schedules SET enabled=false,revision=revision+1,config=$3 WHERE space=$1 AND id=$2",
          [p.id, row.id, { ...row.config, reason }],
        );
        const id = randomUUID();
        const payload = {
          id,
          time: now,
          jobId: id,
          planId: row.id,
          name: template.name,
          dataset: template.dataset,
          state: "paused",
          alerts: [reason],
          results: [],
        };
        await db.query(
          "INSERT INTO ek_notices(space,id,job_id,event,payload,delivery) VALUES($1,$2,$2,'blocked',$3,'local')",
          [p.id, id, payload],
        );
      }
    }
  });
}

export async function scheduleCommand(p: Project, body: unknown, now = Date.now()) {
  const a = command.parse(body);
  if (a.type === "readNotice") {
    await storage().db.query(
      "UPDATE ek_notices SET seen=true WHERE space=$1 AND ($2::text IS NULL OR id=$2) AND NOT seen",
      [p.id, a.id ?? null],
    );
  } else if (a.type === "schedule") {
    if (!!a.id !== (a.revision != null)) throw Error("编辑计划需同时提供计划 ID 和修订号");
    const request = a.data;
    if (
      request.type === "retry" ||
      request.data.mode === "import" ||
      ("records" in request.data && request.data.records)
    )
      throw Error("计划仅支持模拟执行和真实调用");
    const plan = await prepare(p, request, undefined, "schedule");
    if (plan.automation?.capabilities.includes("timed_pilot") && a.timing.frequency !== "once")
      throw Error("定时试点限一次性计划，每批最多 4 次");
    if (plan.automation && a.baseline) throw Error("WorkBuddy 自动任务暂不支持固定基线");
    if (a.policy.judge != null && !plan.rubric) throw Error("请先选择 LLM Judge 评分标准");
    const next = nextTime(a.timing, now);
    if (next === null) throw Error("单次计划请选择未来时间");
    const config: Config = {
      timing: a.timing,
      baseline: a.baseline,
      request,
      template: jobTemplate(plan, a.concurrency),
      policy: a.policy,
    };
    await transaction(async (db) => {
      if (plan.automation) await checkSpec(db, p, plan.automation, true);
      const prior = a.id ? await lock(db, p, a.id, a.revision) : undefined;
      if (a.baseline) await validateBaseline(db, p, a.id, request, a.baseline);
      let hook: Buffer | null = null;
      if (a.policy.mode !== "off") {
        if (a.webhook) {
          const target = protectHook(p, a.webhook);
          hook = target.secret;
          config.hookHost = target.host;
        } else if (prior && a.webhook === undefined) {
          hook = prior.hook;
          config.hookHost = prior.config.hookHost;
        }
      }
      if (!prior) {
        await db.query(
          "INSERT INTO ek_schedules(space,id,config,hook,next_at) VALUES($1,$2,$3,$4,$5)",
          [p.id, randomUUID(), config, hook, next],
        );
      } else {
        const enabled = prior.enabled || prior.next_at === null || !!prior.config.reason;
        await db.query(
          "UPDATE ek_schedules SET config=$3,hook=$4,next_at=$5,enabled=$6,revision=revision+1 WHERE space=$1 AND id=$2",
          [p.id, a.id, config, hook, next, enabled],
        );
      }
    });
  } else {
    await transaction(async (db) => {
      const row = await lock(db, p, a.id, a.revision);
      if (a.action === "run") return dispatch(db, p, row, now, true);
      if (a.action === "delete") {
        await db.query("DELETE FROM ek_schedules WHERE space=$1 AND id=$2", [p.id, row.id]);
        return;
      }
      const enabled = a.action === "enable";
      if (enabled && row.config.template.automation) {
        await checkSpec(db, p, row.config.template.automation, true);
        if (row.config.reason) throw Error("请先编辑并确认计划执行范围");
      }
      const next = enabled ? nextTime(row.config.timing, now) : row.next_at;
      if (next === null) throw Error("单次计划已过期，请编辑执行时间");
      await db.query(
        "UPDATE ek_schedules SET enabled=$3,next_at=$4,revision=revision+1 WHERE space=$1 AND id=$2",
        [p.id, row.id, enabled, next],
      );
    });
  }
  return scheduleFeed(p);
}

const runtime = globalThis as typeof globalThis & { evalkitPlans?: boolean };
export function startPlans() {
  if (runtime.evalkitPlans) return;
  runtime.evalkitPlans = true;
  for (const name of ["demo", "local"] as const) {
    const p = project(name);
    for (const handle of [fireDue, deliver]) {
      async function tick() {
        let delay = 2000;
        try {
          await handle(p);
        } catch {
          delay = 15000;
          console.error("计划调度或通知暂不可用，请检查存储并运行 npm run storage:up", name);
        }
        setTimeout(tick, delay).unref();
      }
      void tick();
    }
  }
}
