import { randomBytes, randomUUID } from "node:crypto";
import type { PoolClient } from "pg";
import type { Case, Execution } from "../engine";
import type { DesktopProgress } from "../experiments";
import { storage, digest, transaction, type Project } from "../storage";
import { authenticate, enabled, ToolError } from "./devices";
import { deliver, environmentFor, operate, observed, type Task, type Call } from "./environments";
import { orders } from "./artifacts";
import { requestSchema, type DesktopProof, type FileProof } from "./contracts";

import { checkSpec, reserve } from "./access";
import type { AutoProof, AutoSpec } from "./official";
export type Frozen = { execution: Execution; proof: DesktopProof | AutoProof };
type Attempt = {
  ref: string;
  job_id: string;
  state: string;
  task: Task;
  generation: number;
  connection_id: string;
  lease: string | null;
  created: string;
  claimed: string | null;
  deadline: string;
  frozen: Frozen | null;
};
type DB = PoolClient;
const open = "('awaiting_claim','executing','needs_input','uncertain','cloud','held')";
export async function status(
  db: DB,
  p: Project,
  job: string,
  state: string,
  detail: DesktopProgress,
) {
  await db.query(
    "UPDATE ek_jobs SET state=$3,owner=NULL,info=jsonb_set(info,'{desktop}',$4::jsonb) WHERE space=$1 AND id=$2",
    [p.id, job, state, detail],
  );
}
export async function busyTarget(db: DB, p: Project) {
  await db.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))", ["wb:" + p.id]);
  const r = await db.query(
    `SELECT 1 FROM ek_jobs WHERE space=$1 AND info ? 'desktop' AND state NOT IN ('completed','cancelled')
 UNION ALL SELECT 1 FROM ek_wb_probes WHERE space=$1 AND phase IN ('started','created','sent','uncertain')
 UNION ALL SELECT 1 FROM ek_workbuddy_attempts WHERE space=$1 AND state IN ${open} LIMIT 1`,
    [p.id],
  );
  return !!r.rowCount;
}
export async function ensureIdle(db: DB, p: Project) {
  if (await busyTarget(db, p)) throw Error("本机已有 WorkBuddy 作业，请先完成、停止或核对在途任务");
}
export async function desktopStep(
  p: Project,
  job: string,
  owner: string,
  position: number,
  id: string,
  c: Case,
  attempt: number,
  prompt: string,
  spec?: AutoSpec,
) {
  return transaction(async (db) => {
    const cloud = spec?.dispatch === "cloud_acp";
    const device = cloud
      ? { generation: spec.generation, token_hash: true }
      : (
          await db.query(
            "SELECT generation,token_hash FROM ek_workbuddy_devices WHERE space=$1 AND connection_id=$2 FOR UPDATE",
            [p.id, id],
          )
        ).rows[0];
    const key = [p.id, job];
    const j = (
      await db.query("SELECT state FROM ek_jobs WHERE space=$1 AND id=$2 AND owner=$3 FOR UPDATE", [
        ...key,
        owner,
      ])
    ).rows[0];
    if (j?.state !== "running") return;
    const a: Attempt | undefined = (
      await db.query(
        "SELECT * FROM ek_workbuddy_attempts WHERE space=$1 AND job_id=$2 AND position=$3 FOR UPDATE",
        [...key, position],
      )
    ).rows[0];
    if (a?.frozen) return a.frozen;
    if (!device?.token_hash || !enabled()) throw Error("设备已离线或被撤销");
    const ref = a?.ref ?? "WB-" + randomBytes(8).toString("hex").toUpperCase();
    const now = Date.now(),
      deadline = a ? Number(a.deadline) : now + (cloud ? 900000 : 600000);
    if (!a) {
      const task: Task = { caseId: c.id, attempt, prompt, input: c.input, env: environmentFor(c) };
      await db.query(
        `INSERT INTO ek_workbuddy_attempts(space,job_id,position,ref,connection_id,generation,state,created,deadline,task)
    VALUES ($1,$2,$3,$4,$5,$6,$10,$7,$8,$9)`,
        [
          ...key,
          position,
          ref,
          id,
          device.generation,
          now,
          deadline,
          task,
          cloud ? "cloud" : "awaiting_claim",
        ],
      );
      if (spec) await reserve(db, p, spec, ref);
    }
    await status(db, p, job, "waiting_external", {
      phase: spec ? "待下发" : undefined,
      state: (cloud ? "executing" : (a?.state ?? "awaiting_claim")) as DesktopProgress["state"],
      ref,
      deadline,
    });
  });
}
async function events(db: DB, ref: string): Promise<Call[]> {
  return (
    await db.query(
      "SELECT event FROM ek_workbuddy_events WHERE ref=$1 AND event IS NOT NULL ORDER BY seq",
      [ref],
    )
  ).rows.map((r) => r.event);
}
async function freeze(
  db: DB,
  p: Project,
  a: Attempt,
  jobState: string,
  answer: string,
  problem?: DesktopProof["problem"],
) {
  const now = Date.now(),
    trace = await events(db, a.ref),
    task = a.task;
  const file: FileProof | undefined = (
    await db.query("SELECT proof FROM ek_workbuddy_artifacts WHERE ref=$1", [a.ref])
  ).rows[0]?.proof;
  const start = Number(a.claimed) || now;
  const proof: DesktopProof = {
    ref: a.ref,
    version: 1,
    dispatch: "claim",
    coverage: problem
      ? "incomplete"
      : task.env.template === "draft"
        ? "sandbox"
        : task.env.template === "orders"
          ? "artifact"
          : "answer",
    session: "unknown",
    nativeTrace: false,
    observedModel: "unknown",
    assisted: true,
    usage: "unknown",
    waitMs: Math.max(0, start - Number(a.created)),
    ...(problem ? { problem } : { submittedAt: now }),
    ...(file ? { artifact: file } : {}),
  };
  const error =
    problem === "uncertain"
      ? "已发生的操作无法确认"
      : problem === "missing_evidence"
        ? "工具证据超过上限"
        : problem
          ? "设备不可用或未能在期限内提交"
          : task.env.template === "orders" && !file?.valid
            ? file?.reason || "未交付工作簿"
            : undefined;
  const execution: Execution = {
    caseId: task.caseId,
    attempt: task.attempt,
    ms: Math.max(0, now - start),
    tokens: 0,
    cost: 0,
    trace,
    traceMeta: { version: 1, completeTools: proof.coverage === "sandbox", order: "serial" },
    outcome: observed(task.env, trace, answer, file),
    ...(error ? { error } : {}),
  };
  const auto = (
    await db.query(
      "SELECT t.*,j.info->'automation' AS spec FROM ek_wb_auto_attempts t JOIN ek_jobs j ON j.space=$2 AND j.id=$3 WHERE t.ref=$1 FOR UPDATE OF t",
      [a.ref, p.id, a.job_id],
    )
  ).rows[0];
  const frozen: Frozen = { execution, proof };
  if (auto) {
    const s: AutoSpec = auto.spec;
    if (s.dispatch === "cloud_acp" && problem && auto.checkpoint.trace) {
      execution.trace = auto.checkpoint.trace;
      execution.outcome = observed(task.env, execution.trace, "");
    }

    frozen.proof = {
      ...proof,
      version: 2,
      dispatch: s.dispatch,
      trigger: s.trigger,
      account: s.account,
      simulated: s.simulated,
      elapsed: now - Number(a.created),
      evidence:
        s.dispatch === "desktop_openapi"
          ? "desktop_mcp"
          : task.env.template === "orders"
            ? "controlled_rows"
            : task.env.template === "draft"
              ? "controlled_action"
              : task.env.template === "native_xlsx"
                ? "native_file"
                : "answer",
      turns: auto.checkpoint.turns ?? [],
      costKnown: false,
      remote: auto.remote ? digest(auto.remote).slice(0, 10) : undefined,
      assisted: !!problem || a.state === "needs_input",
      problem: problem
        ? (auto.problem ?? (problem === "uncertain" ? "dispatch_uncertain" : "evidence_gap"))
        : undefined,
    };
    if (!problem && !auto.remote) {
      await db.query(
        "UPDATE ek_workbuddy_attempts SET state='held',lease=NULL,frozen=$2 WHERE ref=$1",
        [a.ref, frozen],
      );
      return;
    }
    await db.query(
      "UPDATE ek_wb_auto_attempts SET phase='done',owner=NULL,received=$2 WHERE ref=$1",
      [a.ref, now],
    );
  }
  await db.query(
    "UPDATE ek_workbuddy_attempts SET state='submitted',lease=NULL,frozen=$2,finished=$3 WHERE ref=$1",
    [a.ref, frozen, now],
  );
  await status(db, p, a.job_id, jobState === "paused" ? "paused" : "queued", {
    ref: a.ref,
    state: "submitted",
    note: error,
  });
}
export async function locked(db: DB, p: Project, ref: string) {
  const r = (
    await db.query(
      "SELECT j.state,j.id FROM ek_jobs j JOIN ek_workbuddy_attempts a ON j.space=a.space AND j.id=a.job_id WHERE j.space=$1 AND a.ref=$2 FOR UPDATE OF j",
      [p.id, ref],
    )
  ).rows[0];
  if (!r) throw new ToolError(410);
  const a: Attempt = (
    await db.query("SELECT * FROM ek_workbuddy_attempts WHERE space=$1 AND ref=$2 FOR UPDATE", [
      p.id,
      ref,
    ])
  ).rows[0];
  return { a, state: r.state as string };
}
export async function toolCall(
  p: Project,
  raw: unknown,
  token: string,
  port: number,
  file?: FileProof,
) {
  const q = requestSchema.parse(raw);
  return transaction(async (db) => {
    const generation = await authenticate(db, p, q.connectionId, token, port, q.type === "pair");
    if (q.type === "pair" || q.type === "ping") return { connected: true, version: 1 };
    const { a, state } = await locked(db, p, q.ref);
    if (a.state === "cloud" || a.connection_id !== q.connectionId || a.generation !== generation)
      throw new ToolError(403);
    const hash = digest(JSON.stringify([q, file?.sha256]));
    const last = (
      await db.query(
        "SELECT fingerprint,receipt FROM ek_workbuddy_events WHERE ref=$1 AND request_id=$2",
        [q.ref, q.requestId],
      )
    ).rows[0];
    if (last && last.fingerprint !== hash) throw new ToolError();
    // Only a committed final acknowledgement remains replayable after the lease closes.
    if (last && q.type === "finish" && a.frozen) return last.receipt;
    const now = Date.now();
    if (
      !["waiting_external", "paused"].includes(state) ||
      Number(a.deadline) <= now ||
      a.frozen ||
      a.state === "uncertain"
    )
      throw new ToolError(410);
    if (last) return last.receipt;
    const spec: AutoSpec | undefined = (
      await db.query("SELECT info->'automation' AS spec FROM ek_jobs WHERE space=$1 AND id=$2", [
        p.id,
        a.job_id,
      ])
    ).rows[0]?.spec;
    if (spec) await checkSpec(db, p, spec);
    let receipt: unknown,
      event: Call | null = null;
    if (q.type === "claim") {
      if (state !== "waiting_external" || a.state !== "awaiting_claim") throw new ToolError();
      if (
        (
          await db.query(
            "SELECT 1 FROM ek_wb_auto_attempts WHERE ref=$1 AND phase NOT IN ('active','sent')",
            [a.ref],
          )
        ).rowCount
      )
        throw new ToolError();
      const lease = randomUUID(),
        deadline = now + 300000;
      await db.query(
        "UPDATE ek_workbuddy_attempts SET state='executing',claimed=$2,lease=$3,deadline=$4 WHERE ref=$1",
        [q.ref, now, lease, deadline],
      );
      await status(db, p, a.job_id, state, { state: "executing", ref: q.ref, deadline });
      receipt = { lease, ...deliver(a.task) };
    } else {
      if (q.lease !== a.lease || !["executing", "needs_input"].includes(a.state))
        throw new ToolError(410);
      if (q.type === "status") return { state: a.state, deadline: Number(a.deadline) };
      if (q.type === "action") {
        if (a.task.env.template !== "draft") throw new ToolError(403);
        const prior = await events(db, q.ref);
        if (prior.length >= 60) {
          await freeze(db, p, a, state, "", "missing_evidence");
          return { error: "达到工具记录上限，已停止接收" };
        }
        event = operate(q, prior, now);
        receipt = { ...event.evidence?.output, receipt: event.evidence!.id };
      } else if (q.type === "read_input" && a.task.env.template === "orders") {
        // Inputs are deterministic. Never persist a second copy of the material per read.
        return { filename: "orders.csv", csv: orders(a.task.env.variant) };
      } else if (q.type === "artifact" && a.task.env.template === "orders" && file) {
        const saved = await db.query(
          "INSERT INTO ek_workbuddy_artifacts(ref,proof) VALUES($1,$2) ON CONFLICT DO NOTHING",
          [a.ref, file],
        );
        if (!saved.rowCount) throw new ToolError();
        receipt = {
          received: true,
          filename: "summary.xlsx",
          size: file.size,
          sha256: file.sha256,
        };
      } else if (q.type === "finish") {
        await freeze(db, p, a, state, q.answer);
        await db.query("UPDATE ek_workbuddy_devices SET last_receipt=$2 WHERE space=$1", [
          p.id,
          now,
        ]);
        receipt = { received: true, ref: a.ref };
      } else throw new ToolError(403);
    }
    await db.query(
      "INSERT INTO ek_workbuddy_events(ref,request_id,fingerprint,event,receipt) VALUES($1,$2,$3,$4,$5)",
      [q.ref, q.requestId, hash, event, receipt],
    );
    return receipt;
  });
}
export async function stopDesktop(db: DB, p: Project, job: string) {
  const r = await db.query(
    `UPDATE ek_workbuddy_attempts SET frozen=CASE WHEN state='held' THEN NULL ELSE frozen END,state=CASE WHEN claimed IS NULL THEN 'cancelled' ELSE 'uncertain' END,lease=NULL,finished=CASE WHEN claimed IS NULL THEN $3::bigint ELSE NULL END WHERE space=$1 AND job_id=$2 AND state IN ${open} RETURNING ref,state`,
    [p.id, job, Date.now()],
  );
  const a = r.rows[0];
  if (a)
    await db.query("UPDATE ek_wb_auto_attempts SET phase=$2,owner=NULL WHERE ref=$1", [
      a.ref,
      a.state === "uncertain" ? "uncertain" : "stopped",
    ]);
  const detail: DesktopProgress =
    a?.state === "uncertain"
      ? { ref: a.ref, state: "uncertain", note: "已停止接收，需核对 WorkBuddy 是否停止" }
      : { state: "stopped" };
  await status(db, p, job, "cancelled", detail);
  return detail;
}
export async function reconcile(p: Project, ref: string, action: "ack" | "extend") {
  return transaction(async (db) => {
    const { a, state } = await locked(db, p, ref);
    if (action === "extend") {
      if (
        a.state !== "executing" ||
        Number(a.deadline) <= Date.now() ||
        (await db.query("SELECT 1 FROM ek_wb_auto_attempts WHERE ref=$1", [ref])).rowCount
      )
        throw new ToolError();
      const deadline = Math.min(Number(a.deadline) + 300000, Number(a.created) + 1200000);
      await db.query(
        "UPDATE ek_workbuddy_attempts SET state='needs_input',deadline=$2 WHERE ref=$1",
        [ref, deadline],
      );
      await status(db, p, a.job_id, state, {
        state: "needs_input",
        ref,
        deadline,
        note: "请在客户端完成确认，本次已延长等待",
      });
    } else {
      if (a.state !== "uncertain") throw new ToolError();
      await db.query("UPDATE ek_wb_auto_attempts SET phase='stopped',owner=NULL WHERE ref=$1", [
        ref,
      ]);
      if (state === "cancelled") {
        await db.query(
          "UPDATE ek_workbuddy_attempts SET state='cancelled',finished=$2 WHERE ref=$1",
          [ref, Date.now()],
        );
        await status(db, p, a.job_id, state, { state: "stopped", note: "人工核对后结束" });
      } else await freeze(db, p, a, state, "", "uncertain");
    }
    return { ok: true };
  });
}
export async function expireAttempts(p: Project) {
  const due = await storage().db.query(
    `SELECT a.ref FROM ek_workbuddy_attempts a LEFT JOIN ek_workbuddy_devices d ON d.space=a.space
 WHERE a.space=$1 AND a.state IN ('awaiting_claim','executing','needs_input') AND (a.deadline<=$2 OR d.generation IS DISTINCT FROM a.generation OR $3)`,
    [p.id, Date.now(), !enabled()],
  );
  for (const r of due.rows)
    await transaction(async (db) => {
      const { a, state } = await locked(db, p, r.ref);
      if (!["awaiting_claim", "executing", "needs_input"].includes(a.state)) return;
      if (
        enabled() &&
        Number(a.deadline) > Date.now() &&
        (
          await db.query("SELECT 1 FROM ek_workbuddy_devices WHERE space=$1 AND generation=$2", [
            p.id,
            a.generation,
          ])
        ).rowCount
      )
        return;
      if (!a.claimed) return freeze(db, p, a, state, "", "infrastructure");
      await db.query("UPDATE ek_workbuddy_attempts SET state='uncertain',lease=NULL WHERE ref=$1", [
        a.ref,
      ]);
      await db.query(
        "UPDATE ek_wb_auto_attempts SET phase='uncertain',owner=NULL,problem='timeout' WHERE ref=$1",
        [a.ref],
      );
      await status(db, p, a.job_id, "paused", {
        state: "uncertain",
        ref: a.ref,
        note: "已超时或撤销，外部状态未知，请先核对",
      });
    });
}

// Keep a bounded retry window. Reports already own an independent copy of the graded evidence.
// A paused or unresolved job must never lose its frozen checkpoint or in-flight state.
export async function cleanAttempts(p: Project, now = Date.now()) {
  return storage().db.query(
    `DELETE FROM ek_workbuddy_attempts WHERE ref IN (
       SELECT a.ref FROM ek_workbuddy_attempts a
       JOIN ek_jobs j ON j.space=a.space AND j.id=a.job_id
       WHERE a.space=$1 AND a.finished < $2 AND a.state IN ('submitted','cancelled')
         AND j.state IN ('completed','cancelled')
       ORDER BY a.finished LIMIT 200
     )`,
    [p.id, now - 86400000],
  );
}
