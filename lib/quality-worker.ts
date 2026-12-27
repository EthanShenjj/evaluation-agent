import { cleanQuality } from "./quality-retention";
import { deliverQuality, processWindows, serviceAlerts } from "./quality-alerts";
import { processFeedback } from "./feedback";
import { queueJudge, runJudge } from "./quality-judge";
import { randomUUID } from "node:crypto";
import { dirty, lockSample, publish } from "./quality-results";
export type { Sample } from "./quality-results";
import type { Sample } from "./quality-results";
import { project, storage, transaction, type Project } from "./storage";
import { decide, hash, scopeReason } from "./quality-evidence";
import { hour, type QualityPolicyVersion, type QualityResult } from "./quality";
import type { TraceDetail } from "./traces";

type Input = {
  id: string;
  q_rev: number;
  q_first: string;
  q_terminal: string | null;
  summary: Omit<TraceDetail, "spans">;
  spans: TraceDetail["spans"];
};
export async function processQuality(p: Project, now = Date.now()) {
  const space = p.id,
    owner = randomUUID();
  // Fast path for projects without an applicable policy. Don't deserialize payloads.
  const skipped = await storage().db.query(
    `WITH disabled AS (
 SELECT t.space,t.id FROM ek_traces t WHERE t.space=$1 AND t.q_due<=$2 AND NOT EXISTS
 (SELECT 1 FROM ek_quality_versions v WHERE v.space=t.space AND v.starts<=t.q_first AND (v.ends IS NULL OR t.q_first<v.ends))
 ORDER BY t.q_due LIMIT 128 FOR UPDATE OF t SKIP LOCKED)
 UPDATE ek_traces t SET q_due=NULL,q_owner=NULL,q_reason='非生效时段' FROM disabled d
 WHERE d.space=t.space AND d.id=t.id`,
    [space, now],
  );
  if (skipped.rowCount === 128) return true;
  const { rows } = await storage().db.query<Input>(
    `WITH picked AS (
 SELECT space,id FROM ek_traces WHERE space=$1 AND q_due<=$2 ORDER BY q_due,id LIMIT 16 FOR UPDATE SKIP LOCKED)
 UPDATE ek_traces t SET q_due=$2::bigint+60000,q_owner=$3 FROM picked
 WHERE t.space=picked.space AND t.id=picked.id
 RETURNING t.id,q_rev,q_first,q_terminal,summary,spans`,
    [space, now, owner],
  );
  if (!rows.length) return false;
  const versions = (
    await storage().db.query<QualityPolicyVersion>(
      "SELECT * FROM ek_quality_versions WHERE space=$1 AND starts<=$2 AND (ends IS NULL OR ends>$3) ORDER BY starts DESC",
      [space, now, Math.min(...rows.map((r) => +r.q_first))],
    )
  ).rows;
  for (const r of rows) {
    const trace = { ...r.summary, spans: r.spans };
    const applicable = versions.filter(
      (v) => +v.starts <= +r.q_first && (v.ends == null || +v.ends > +r.q_first),
    );
    const v = applicable.find((v) => !scopeReason(trace, v.config));
    const d = v && r.q_terminal ? decide(trace, v.config, space, v.seed) : undefined;
    let reason = applicable.length
      ? scopeReason(
          trace,
          (
            applicable.find(
              (v) => v.config.agent === trace.agent && v.config.platform === trace.platform,
            ) ?? applicable[0]
          ).config,
        )
      : "非生效时段";
    await transaction(async (db) => {
      const lock = await db.query(
        "SELECT 1 FROM ek_traces WHERE space=$1 AND id=$2 AND q_rev=$3 AND q_owner=$4 FOR UPDATE",
        [space, r.id, r.q_rev, owner],
      );
      if (!lock.rowCount) return;
      const old = await lockSample(db, space, r.id);
      if (r.q_terminal && now - Number(r.q_terminal) > 720 * hour) reason = "修订期已过";
      else if (!v || !d || (old && old.version_id !== v.id)) {
        if (old) {
          await db.query(
            "UPDATE ek_quality_samples SET valid=false WHERE space=$1 AND trace_id=$2",
            [space, r.id],
          );
          await dirty(db, old);
          reason = "来源归属已变化";
        }
      } else {
        const {
          rows: [s],
        } = await db.query<Sample>(
          `INSERT INTO ek_quality_samples(space,trace_id,version_id,version,at,source_rev,decision,technical,updated,group_id)
 VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
 ON CONFLICT(space,trace_id) DO UPDATE SET source_rev=excluded.source_rev,valid=true,technical=excluded.technical RETURNING *`,
          [
            space,
            r.id,
            v.id,
            trace.version || "",
            r.q_terminal,
            r.q_rev,
            old?.decision ?? d,
            trace.status,
            now,
            hash([space, trace.sessionId || trace.traceId]),
          ],
        );
        if (old?.decision.feedback) {
          d.feedback = true;
          d.selected = true;
          if (d.state === "skipped") Object.assign(d, decide(trace, v.config, space, v.seed, true));
        }
        await publish(db, s, await queueJudge(db, s, trace, v, d, now), now);
        reason = undefined;
      }
      await db.query(
        "UPDATE ek_traces SET q_due=NULL,q_owner=NULL,q_reason=$3 WHERE space=$1 AND id=$2",
        [space, r.id, reason ?? null],
      );
    });
  }
  return true;
}
const runtime = globalThis as typeof globalThis & { qualityWorker?: boolean };
export function startQualityWorker() {
  if (runtime.qualityWorker) return;
  runtime.qualityWorker = true;
  const projects = [project("local"), project("demo")];
  // Back off when both project queues are empty. Resume draining immediately
  // after a successful claim; preserve the slower maintenance schedules.
  let idle = 1300;
  async function tick() {
    let delay = idle;
    try {
      for (const p of projects) if (await processQuality(p)) delay = 25;
      idle = delay === 25 ? 1300 : Math.min(5000, idle * 2);
    } catch {
      delay = 10000;
      console.error("在线质量处理暂停，请检查本地存储并确认升级。");
    }
    setTimeout(tick, delay).unref();
  }
  void tick();
  for (const task of [
    processFeedback,
    runJudge,
    deliverQuality,
    processWindows,
    serviceAlerts,
    cleanQuality,
  ]) {
    for (const p of projects) {
      let poll = 1800;
      async function run() {
        let delay =
          task === cleanQuality
            ? 24 * hour
            : task === processWindows || task === serviceAlerts
              ? 30000
              : poll;
        try {
          if (await task(p)) {
            delay = 80;
            poll = 1800;
          } else poll = Math.min(5000, poll * 2);
        } catch {
          delay = 10000;
          console.error("在线质量后台任务暂不可用");
        }
        setTimeout(run, delay).unref();
      }
      void run();
    }
  }
}
