import { recordNotice } from "../notifications";
import { randomUUID } from "node:crypto";
import type { PoolClient } from "pg";
import { storage, transaction, digest, type Project } from "../storage";
import { type Frozen, locked, status } from "./attempts";
import { checkSpec } from "./access";
import { observed, type Call, type Task } from "./environments";
import {
  type AutoSpec,
  type AutoProof,
  type Turn,
  type Problem,
  problems,
  AutoError,
} from "./official";
import type { FileProof } from "./contracts";

export type Checkpoint = {
  failure?: Problem;
  turns: Turn[];
  trace: Call[];
  answer?: string;
  next?: string;
  file?: FileProof;
  artifacts?: string[];
};
type Action = "create" | "message" | "prompt";
const mask = (id?: string) => (id ? digest(id).slice(0, 10) : undefined);
const leaseMs = 30000;
const pending = async (db: PoolClient, ref: string) =>
  (
    await db.query("SELECT action,round FROM ek_wb_dispatches WHERE ref=$1 AND confirmed IS NULL", [
      ref,
    ])
  ).rows[0];

export class Dispatch {
  readonly abort = new AbortController();
  readonly signal: AbortSignal;
  constructor(
    readonly p: Project,
    readonly spec: AutoSpec,
    readonly ref: string,
    readonly owner: string,
    readonly task: Task,
    readonly deadline: number,
    readonly created: number,
    public point: Checkpoint,
    public remote?: string,
  ) {
    this.signal = AbortSignal.any([
      this.abort.signal,
      AbortSignal.timeout(Math.max(1, deadline - Date.now())),
    ]);
  }
  private async lock(db: PoolClient) {
    const job = await locked(db, this.p, this.ref);
    const row = (
      await db.query(
        "SELECT * FROM ek_wb_auto_attempts WHERE ref=$1 AND owner=$2 AND until_ms>$3 FOR UPDATE",
        [this.ref, this.owner, Date.now()],
      )
    ).rows[0];
    if (!row || !["waiting_external", "paused"].includes(job.state))
      throw new AutoError("interrupted");
    return { ...job, row };
  }
  async guard() {
    await transaction(async (db) => {
      const { state } = await this.lock(db);
      if (await pending(db, this.ref)) throw new AutoError("dispatch_uncertain");
      if (this.signal.aborted || Date.now() >= this.deadline) throw new AutoError("timeout");
      if (state === "paused") throw new AutoError("interrupted");
      await checkSpec(db, this.p, this.spec);
    });
  }
  async renew() {
    const db = storage().db;
    const r = await db.query(
      `UPDATE ek_wb_auto_attempts SET until_ms=$3 WHERE ref=$1 AND owner=$2 AND until_ms>$4 RETURNING ref`,
      [this.ref, this.owner, Date.now() + leaseMs, Date.now()],
    );
    if (!r.rowCount) throw new AutoError("interrupted");
    await checkSpec(db, this.p, this.spec);
  }
  async intent(action: Action, round: number, body: unknown) {
    await transaction(async (db) => {
      const { state, a } = await this.lock(db);
      if (state === "paused") throw new AutoError("interrupted");
      if (this.signal.aborted || Date.now() >= this.deadline) throw new AutoError("timeout");
      await checkSpec(db, this.p, this.spec);
      if (round > this.spec.maxTurns) throw new AutoError("quota_exhausted");
      if (await pending(db, this.ref)) throw new AutoError("dispatch_uncertain");
      const added = await db.query(
        "INSERT INTO ek_wb_dispatches(ref,action,round,fingerprint,created) VALUES($1,$2,$3,$4,$5) ON CONFLICT DO NOTHING",
        [this.ref, action, round, digest(JSON.stringify(body)), Date.now()],
      );
      if (!added.rowCount) throw new AutoError("dispatch_uncertain");
      await db.query(
        "UPDATE ek_wb_auto_attempts SET phase='active',started=coalesce(started,$2),round=$3 WHERE ref=$1",
        [this.ref, Date.now(), round],
      );
      await db.query("UPDATE ek_workbuddy_attempts SET claimed=coalesce(claimed,$2) WHERE ref=$1", [
        this.ref,
        Date.now(),
      ]);
      await status(db, this.p, a.job_id, state, {
        state: action === "message" ? "awaiting_claim" : "executing",
        ref: this.ref,
        deadline: this.deadline,
        phase:
          action === "prompt"
            ? "等待回合结束"
            : action === "create"
              ? "创建独立任务"
              : "发送桌面引用",
        round,
        remote: mask(this.remote),
      });
    });
  }
  async confirm(action: Action, round: number, remote: string, point = this.point) {
    if (!remote || remote.length > 256 || remote.includes("\0"))
      throw new AutoError("evidence_gap");
    await transaction(async (db) => {
      const { state, a } = await this.lock(db);
      const r = await db.query(
        "UPDATE ek_wb_dispatches SET confirmed=$4 WHERE ref=$1 AND action=$2 AND round=$3 AND confirmed IS NULL",
        [this.ref, action, round, Date.now()],
      );
      if (!r.rowCount) throw new AutoError("interrupted");
      const desktop = action === "message";
      const phase = desktop ? (a.frozen ? "done" : "sent") : "active";
      await db.query(
        `UPDATE ek_wb_auto_attempts SET phase=$2,remote=$3,received=$4,checkpoint=$5,due=$6 WHERE ref=$1`,
        [this.ref, phase, remote, Date.now(), point, Date.now() + 15000],
      );
      if (action === "prompt")
        await db.query("INSERT INTO ek_wb_auto_events(ref,round,event) VALUES($1,$2,$3)", [
          this.ref,
          round,
          point.turns.at(-1),
        ]);
      if (desktop && a.frozen) {
        a.frozen.proof = { ...a.frozen.proof, remote: mask(remote) } as AutoProof;
        await db.query(
          "UPDATE ek_workbuddy_attempts SET state='submitted',frozen=$2,finished=$3 WHERE ref=$1",
          [this.ref, a.frozen, Date.now()],
        );
        await status(db, this.p, a.job_id, state === "paused" ? state : "queued", {
          state: "submitted",
          ref: this.ref,
          remote: mask(remote),
        });
      } else if (!desktop || a.state === "awaiting_claim") {
        await status(db, this.p, a.job_id, state, {
          state: desktop ? "awaiting_claim" : "executing",
          ref: this.ref,
          deadline: this.deadline,
          phase: desktop
            ? "已送达，等待本机领取"
            : action === "create"
              ? "等待云端就绪"
              : point.answer != null
                ? "验收结果"
                : "已接收回合",
          round,
          remote: mask(remote),
        });
      }
    });
    this.remote = remote;
    this.point = point;
  }
  async finish(problem?: Problem) {
    await transaction(async (db) => {
      const { state, a, row } = await this.lock(db);
      const unknown = await pending(db, this.ref);
      if (problem === "interrupted" && state === "paused" && !unknown) return;
      const blocked =
        unknown ||
        problem === "dispatch_uncertain" ||
        problem === "needs_input" ||
        (problem && row.remote && this.spec.dispatch === "desktop_openapi");
      if (blocked) {
        const reason = (
          problem === "needs_input" ? "needs_input" : unknown ? "dispatch_uncertain" : problem
        )!;
        await db.query(
          "UPDATE ek_workbuddy_attempts SET state='uncertain',lease=NULL,frozen=NULL WHERE ref=$1",
          [this.ref],
        );
        await db.query(
          "UPDATE ek_wb_auto_attempts SET phase='uncertain',problem=$2,owner=NULL WHERE ref=$1",
          [this.ref, reason],
        );
        await status(db, this.p, a.job_id, "paused", {
          state: "uncertain",
          note: problems[reason] + "，请先确认远端已停止",
          ref: this.ref,
          round: row.round,
          remote: mask(row.remote),
        });
        const info = (
          await db.query("SELECT info FROM ek_jobs WHERE space=$1 AND id=$2", [this.p.id, a.job_id])
        ).rows[0].info;
        await recordNotice(db, this.p.id, a.job_id, "paused", info);
        return;
      }

      const now = Date.now(),
        { trace, turns, answer, file } = this.point;
      const env = this.task.env,
        usage = turns.filter((t) => t.tokens != null).length;
      const proof: AutoProof = {
        ref: this.ref,
        version: 2,
        dispatch: this.spec.dispatch,
        account: this.spec.account,
        simulated: this.spec.simulated,
        trigger: this.spec.trigger,
        assisted: false,
        remote: mask(row.remote),
        turns,
        problem,
        session: row.remote && this.spec.dispatch === "cloud_acp" ? "task" : "unknown",
        nativeTrace: false,
        observedModel: "unknown",
        elapsed: now - this.created,
        waitMs: (Number(row.started) || now) - this.created,
        submittedAt: problem ? undefined : now,
        artifact: file,
        usage: !usage ? "unknown" : usage === turns.length ? "reported" : "partial",
        costKnown: false,
        evidence:
          this.spec.dispatch === "desktop_openapi"
            ? "desktop_mcp"
            : env.template === "draft"
              ? "controlled_action"
              : env.template === "orders"
                ? "controlled_rows"
                : env.template === "native_xlsx"
                  ? "native_file"
                  : "answer",
        coverage: problem
          ? "incomplete"
          : env.template === "draft"
            ? "sandbox"
            : file
              ? "artifact"
              : "answer",
      };
      const frozen: Frozen = {
        proof,
        execution: {
          caseId: this.task.caseId,
          attempt: this.task.attempt,
          ms: now - (Number(row.started) || this.created),
          tokens: turns.reduce((sum, t) => sum + (t.tokens ?? 0), 0),
          cost: 0,
          trace,
          traceMeta: {
            version: 1,
            completeTools: !problem && env.template === "draft",
            order: "serial",
          },
          outcome: observed(env, trace, answer ?? "", file),
          error: problem ? problems[problem] : file && !file.valid ? file.reason : undefined,
        },
      };
      await db.query(
        "UPDATE ek_workbuddy_attempts SET state='submitted',lease=NULL,frozen=$2,finished=$3 WHERE ref=$1",
        [this.ref, frozen, now],
      );
      await db.query(
        "UPDATE ek_wb_auto_attempts SET phase='done',problem=$2,owner=NULL,checkpoint='{}' WHERE ref=$1",
        [this.ref, problem ?? null],
      );
      if (!problem || ["timeout", "provider_failed", "auth_required"].includes(problem))
        await db.query(
          "UPDATE ek_wb_grants SET failures=CASE WHEN $4 THEN failures+1 ELSE 0 END WHERE space=$1 AND id=$2 AND generation=$3",
          [this.p.id, this.spec.id, this.spec.generation, !!problem],
        );
      await status(db, this.p, a.job_id, state === "paused" ? state : "queued", {
        state: "submitted",
        note: problem ? problems[problem] : undefined,
        ref: this.ref,
        remote: proof.remote,
        round: turns.length,
      });
    });
  }
}

export async function executeDue(p: Project, processor: (ctx: Dispatch) => Promise<void>) {
  const db = storage().db,
    owner = randomUUID(),
    now = Date.now();
  const r = (
    await db.query(
      `WITH candidate AS (
 SELECT t.ref FROM ek_wb_auto_attempts t JOIN ek_workbuddy_attempts a USING(ref) JOIN ek_jobs j ON j.space=a.space AND j.id=a.job_id
 WHERE a.space=$1 AND t.phase IN ('ready','active','sent') AND j.state='waiting_external' AND t.due<=$2 AND (t.owner IS NULL OR t.until_ms<=$2)
 ORDER BY t.due LIMIT 1 FOR UPDATE OF t SKIP LOCKED)
 UPDATE ek_wb_auto_attempts t SET owner=$3,until_ms=$4 FROM candidate c,ek_workbuddy_attempts a,ek_jobs j
 WHERE t.ref=c.ref AND a.ref=t.ref AND j.space=a.space AND j.id=a.job_id
 RETURNING t.*,a.task,a.created,a.deadline,j.info->'automation' AS spec`,
      [p.id, now, owner, now + leaseMs],
    )
  ).rows[0];
  if (!r) return false;
  const ctx = new Dispatch(
    p,
    r.spec,
    r.ref,
    owner,
    r.task,
    Number(r.deadline),
    Number(r.created),
    { turns: [], trace: [], ...r.checkpoint },
    r.remote ?? undefined,
  );
  let busy = false;
  const beat = setInterval(async () => {
    if (busy) return;
    busy = true;
    try {
      await ctx.renew();
    } catch {
      ctx.abort.abort();
    } finally {
      busy = false;
    }
  }, 3000);
  try {
    await ctx.guard();
    await processor(ctx);
  } catch (e) {
    try {
      await ctx.finish(
        e instanceof AutoError ? e.code : ctx.signal.aborted ? "timeout" : "provider_failed",
      );
    } catch (err) {
      if (!(err instanceof AutoError && err.code === "interrupted")) throw err;
    }
  } finally {
    clearInterval(beat);
    ctx.abort.abort();
    await db.query(
      "UPDATE ek_wb_auto_attempts SET owner=NULL,until_ms=NULL,due=$3 WHERE ref=$1 AND owner=$2",
      [r.ref, owner, Date.now() + (r.target === "desktop_openapi" ? 15000 : 0)],
    );
  }
  return true;
}
