import { randomUUID } from "node:crypto";
import type { PoolClient } from "pg";
import { z } from "zod";
import { storage, transaction, type Project } from "./storage";
import { hour, type QualityPolicy, type QualityWindow, type QualityResult } from "./quality";
import { hash } from "./quality-evidence";
import { counts, statsBase } from "./quality-stats";
import { sendProtectedNotice } from "./notifications";
import type { Sample } from "./quality-results";

export type Outcome = "bad" | "good" | "insufficient";
export function assess(w: QualityWindow, c: QualityPolicy, base?: QualityWindow) {
  const a = c.alerts,
    n = w.pass + w.fail;
  const grade = (ready: boolean, bad: boolean): Outcome =>
    !ready ? "insufficient" : bad ? "bad" : "good";
  const enough = (m: QualityWindow) =>
    m.random > 0 &&
    m.pass + m.fail >= a.min &&
    100 * (m.pass + m.fail) >= m.random * a.coverage &&
    !m.pending;
  return {
    coverage: grade(w.random >= a.min, n * 100 < w.random * a.coverage),
    rate: grade(enough(w), 100 * w.pass < n * a.pass),
    drift: grade(
      !!base && enough(w) && enough(base),
      !!base &&
        100 * (base.pass * n - w.pass * (base.pass + base.fail)) >=
          a.drop * n * (base.pass + base.fail),
    ),
    negative: grade(
      a.negative != null &&
        w.ratings >= a.min &&
        w.mature === w.total &&
        w.ratings * 100 >= a.responseCoverage * w.total,
      w.down * 100 > (a.negative ?? 100) * w.ratings,
    ),
    business: grade(
      a.business != null &&
        w.outcomes >= a.min &&
        w.mature === w.total &&
        w.outcomes * 100 >= a.responseCoverage * w.total,
      (w.outcomes - w.achieved) * 100 > (a.business ?? 100) * w.outcomes,
    ),
  };
}
type Info = {
  space: string;
  versionId: string;
  version: string;
  kind: string;
  trace?: string;
  data: Record<string, unknown>;
};
async function transition(db: PoolClient, a: Info, bad: boolean, now: number) {
  const ident = hash([a.versionId, a.version, a.kind, a.trace]);
  const {
    rows: [last],
  } = await db.query(
    "SELECT * FROM ek_quality_alerts WHERE space=$1 AND identity=$2 ORDER BY opened DESC LIMIT 1 FOR UPDATE",
    [a.space, ident],
  );
  if (!bad && (!last || last.closed)) return;
  if (bad && last && !last.closed) {
    if (hash(last.current_data) !== hash(a.data))
      await db.query(
        "UPDATE ek_quality_alerts SET current_data=$3,updated=$4,revision=revision+1 WHERE space=$1 AND id=$2",
        [a.space, last.id, a.data, now],
      );
    return;
  }
  const id = bad ? randomUUID() : last.id;
  if (bad)
    await db.query(
      `INSERT INTO ek_quality_alerts(space,id,version_id,version,kind,identity,trace_id,opened,updated,first_seen,current_data) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$8,$9,$9)`,
      [a.space, id, a.versionId, a.version, a.kind, ident, a.trace ?? null, now, a.data],
    );
  else
    await db.query(
      "UPDATE ek_quality_alerts SET current_data=$3,closed=$4,updated=$4,revision=revision+1 WHERE space=$1 AND id=$2",
      [a.space, id, a.data, now],
    );
  if (bad && last && (a.trace || now - last.opened < hour)) return;
  const eventId = randomUUID();
  const event = {
    eventId,
    alertId: id,
    versionId: a.versionId,
    kind: a.kind,
    state: bad ? "open" : "recovered",
    at: now,
    ...a.data,
  };
  await db.query(
    `INSERT INTO ek_quality_deliveries(space,id,alert_id,due,status,event)
 SELECT space,$3,$4,$5,CASE WHEN hook IS NOT NULL AND ends IS NULL THEN 'pending' ELSE 'local' END,$6 FROM ek_quality_versions WHERE space=$1 AND id=$2`,
    [a.space, a.versionId, eventId, id, now, event],
  );
}
export async function critical(db: PoolClient, s: Sample, d: QualityResult, now: number) {
  const hits = d.checks.filter((c) => c.critical && c.state === "fail").length;
  if (!hits && !s.decision.checks.some((c) => c.critical && c.state === "fail")) return;
  await transition(
    db,
    {
      space: s.space,
      versionId: s.version_id,
      version: s.version,
      trace: s.trace_id,
      kind: "critical",
      data: { hits, at: Number(s.at) },
    },
    !!hits,
    now,
  );
}
async function windowCounts(
  db: PoolClient,
  space: string,
  id: string,
  version: string,
  at: number,
  matureAt: number,
): Promise<QualityWindow> {
  const {
    rows: [w],
  } = await db.query(`SELECT ${counts} FROM (${statsBase} AND version=$6) w`, [
    space,
    id,
    at,
    at + hour,
    matureAt,
    version,
  ]);
  return w;
}
export async function processWindows(p: Project, now = Date.now()) {
  const space = p.id,
    closed = Math.floor((now - 300000) / hour) * hour - hour;
  const due = await storage().db.query(
    `SELECT w.at,w.version,w.version_id FROM ek_quality_windows w JOIN ek_quality_versions v ON v.space=w.space AND v.id=w.version_id
 WHERE w.space=$1 AND w.at<=$2 AND (w.dirty OR (w.at+3600000+(v.config->>'feedbackHours')::bigint*3600000 BETWEEN w.updated+1 AND $3))
 ORDER BY w.at DESC LIMIT 40`,
    [space, closed, now],
  );
  for (const row of due.rows)
    await transaction(async (db) => {
      const {
        rows: [w],
      } = await db.query(
        `SELECT w.*,v.config,v.ends FROM ek_quality_windows w JOIN ek_quality_versions v ON (v.space,v.id)=(w.space,w.version_id)
 WHERE w.space=$1 AND w.version_id=$2 AND w.version=$3 AND w.at=$4 FOR UPDATE OF w SKIP LOCKED`,
        [space, row.version_id, row.version, row.at],
      );
      if (!w) return;
      const c: QualityPolicy = w.config,
        at = Number(w.at);
      const result = await windowCounts(
        db,
        space,
        w.version_id,
        w.version,
        at,
        now - c.feedbackHours * hour,
      );
      await db.query(
        "UPDATE ek_quality_windows SET counts=$5,updated=$6,dirty=false,revision=revision+1 WHERE space=$1 AND version_id=$2 AND version=$3 AND at=$4",
        [space, w.version_id, w.version, at, result, now],
      );
    });
  // Evaluate the newest consecutive pair only. A restart must not replay old notifications.
  const { rows } = await storage().db.query(
    `SELECT DISTINCT w.version_id,w.version,v.config FROM ek_quality_windows w JOIN ek_quality_versions v ON v.space=w.space AND v.id=w.version_id
 WHERE w.space=$1 AND v.ends IS NULL AND (w.at=$2 OR w.at=$2-(v.config->>'feedbackHours')::bigint*3600000)`,
    [space, closed],
  );
  for (const { version_id: id, version, config: c } of rows)
    await transaction(async (db) => {
      const acquired = await db.query(
        "SELECT pg_try_advisory_xact_lock(hashtextextended($1,0)) acquired",
        [JSON.stringify([space, id, version])],
      );
      if (!acquired.rows[0].acquired) return;
      const delayed = await db.query(
        "SELECT 1 FROM ek_traces WHERE space=$1 AND q_due IS NOT NULL AND q_terminal IS NOT NULL AND q_terminal<$2 AND q_due<=$3 LIMIT 1",
        [space, closed + hour, now],
      );
      if (delayed.rowCount) return;
      for (const mature of [false, true]) {
        if (mature && c.alerts.negative == null && c.alerts.business == null) continue;
        const at = mature ? closed - c.feedbackHours * hour : closed;
        const { rows: pair } = await db.query(
          `SELECT counts,at FROM ek_quality_windows WHERE space=$1 AND version_id=$2 AND version=$3 AND at IN ($4,$5) AND NOT dirty AND counts IS NOT NULL ORDER BY at`,
          [space, id, version, at - hour, at],
        );
        if (!pair.length || Number(pair.at(-1).at) !== at) continue;
        const checks = [];
        for (const x of pair) {
          const base =
            c.alerts.baseline && version && c.alerts.baseline !== version
              ? await windowCounts(
                  db,
                  space,
                  id,
                  c.alerts.baseline,
                  +x.at,
                  now - c.feedbackHours * hour,
                )
              : undefined;
          checks.push({ status: assess(x.counts, c, base), base });
        }
        const current = checks.at(-1)!;
        for (const k of (mature
          ? ["negative", "business"]
          : ["coverage", "rate", "drift"]) as (keyof ReturnType<typeof assess>)[]) {
          const value = current.status[k];
          if (
            value === "insufficient" ||
            ((k !== "coverage" || value === "good") &&
              (checks.length !== 2 || checks[0].status[k] !== value))
          )
            continue;
          await transition(
            db,
            {
              space,
              versionId: id,
              version,
              kind: k,
              data: {
                start: at,
                end: at + hour,
                counts: pair.at(-1).counts,
                baseline: current.base,
              },
            },
            value === "bad",
            now,
          );
        }
      }
    });
  return due.rows.length === 40;
}
export async function serviceAlerts(p: Project, now = Date.now()) {
  const space = p.id;
  const rows = await storage().db.query(
    "SELECT id FROM ek_quality_versions WHERE space=$1 AND ends IS NULL",
    [space],
  );
  for (const { id } of rows.rows)
    await transaction(async (db) => {
      await db.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))", ["q-health" + id]);
      const {
        rows: [s],
      } = await db.query(
        `SELECT
 (SELECT count(*)::int FROM ek_quality_jobs WHERE space=$1 AND version_id=$2 AND state='queued' AND created<$3) backlog,
 (SELECT count(*)::int FROM ek_quality_jobs WHERE space=$1 AND version_id=$2 AND answer->>'reason'='评审预算已耗尽' AND created>=$4) exhausted,
 (SELECT count(*)::int FROM (SELECT status FROM ek_quality_usage WHERE space=$1 AND version_id=$2 AND started>=$4 ORDER BY started DESC LIMIT 3) u WHERE status IN ('unknown','error')) errors`,
        [space, id, now - 300000, Math.floor(now / (24 * hour)) * 24 * hour],
      );
      await transition(
        db,
        { space, versionId: id, version: "", kind: "service", data: s },
        !!s.backlog || !!s.exhausted || s.errors >= 3,
        now,
      );
    });
}
export async function deliverQuality(p: Project, now = Date.now()) {
  const {
    rows: [r],
  } = await storage().db.query(
    `UPDATE ek_quality_deliveries d SET due=$2::bigint+30000,attempts=d.attempts+1 FROM
 (SELECT x.id,v.hook,v.ends FROM ek_quality_deliveries x JOIN ek_quality_alerts a ON a.space=x.space AND a.id=x.alert_id
 JOIN ek_quality_versions v ON v.space=a.space AND v.id=a.version_id
 WHERE x.space=$1 AND x.due<=$2 AND x.status='pending' ORDER BY x.due LIMIT 1 FOR UPDATE OF x SKIP LOCKED) j
 WHERE d.space=$1 AND d.id=j.id RETURNING d.*,j.hook,j.ends`,
    [p.id, now],
  );
  if (!r) return false;
  let ok = false;
  const cancelled = r.ends != null || !r.hook || now - r.event.at > hour;
  if (!cancelled && r.attempts <= 3)
    try {
      ok = await sendProtectedNotice(p, r.hook, r.id, r.event);
    } catch {
      /* No remote body or destination in logs. */
    }
  const status = cancelled ? "cancelled" : ok ? "sent" : r.attempts >= 3 ? "failed" : "pending";
  await storage().db.query(
    "UPDATE ek_quality_deliveries SET status=$3,due=$4 WHERE space=$1 AND id=$2 AND attempts=$5",
    [p.id, r.id, status, now + 30000, r.attempts],
  );
  return true;
}
export async function acknowledge(space: string, body: unknown) {
  const a = z
    .object({ type: z.literal("ackQualityAlert"), id: z.string().uuid(), revision: z.int() })
    .strict()
    .parse(body);
  const r = await storage().db.query(
    "UPDATE ek_quality_alerts SET ack=coalesce(ack,$3) WHERE space=$1 AND id=$2 AND revision=$4",
    [space, a.id, Date.now(), a.revision],
  );
  if (!r.rowCount) throw Error("告警已更新，请刷新");
  return { id: a.id };
}
