import { storage, transaction, type Project } from "./storage";
import { hour } from "./quality";
import { reviewCurrent } from "./quality-review-eligibility";
// Do not remove primary traces, audit counts, idempotency keys, or evidence referenced
// by a pending review, issue, alert or request. Only source copies in this feature expire.
const eligible = ` FROM ek_quality_samples s WHERE s.space=$1 AND s.at<$2 AND NOT s.cleaned
 AND NOT EXISTS(SELECT 1 FROM ek_quality_alerts a WHERE a.space=s.space AND a.version_id=s.version_id AND (a.trace_id=s.trace_id OR a.trace_id IS NULL) AND a.closed IS NULL)
 AND NOT EXISTS(SELECT 1 FROM ek_quality_jobs j WHERE j.space=s.space AND j.trace_id=s.trace_id AND j.state<>'done')
 AND NOT EXISTS(SELECT 1 FROM ek_quality_reviews r JOIN ek_traces t ON t.space=r.space
 WHERE r.space=s.space AND r.result_id=s.result_id AND t.id=s.trace_id
 AND r.decision IS NULL AND ${reviewCurrent})
 AND NOT EXISTS(SELECT 1 FROM ek_quality_results r JOIN ek_quality_issues x ON x.space=r.space AND x.result_id=r.id
 WHERE r.space=s.space AND r.trace_id=s.trace_id)`;
const cutoff = (now: number) => now - 90 * 24 * hour;
export async function previewCleanup(space: string, now = Date.now()) {
  const {
    rows: [r],
  } = await storage().db.query("SELECT count(*)::int eligible" + eligible, [space, cutoff(now)]);
  return { days: 90, eligible: r.eligible };
}
export async function cleanQuality(p: Project, now = Date.now()) {
  return transaction(async (db) => {
    const { rows } = await db.query(
      "SELECT trace_id" + eligible + " ORDER BY at LIMIT 250 FOR UPDATE OF s SKIP LOCKED",
      [p.id, cutoff(now)],
    );
    const args = [p.id, rows.map((x) => x.trace_id)];
    if (rows.length) {
      await db.query(
        "DELETE FROM ek_quality_results WHERE space=$1 AND trace_id=ANY($2::text[])",
        args,
      );
      await db.query(
        "UPDATE ek_quality_jobs SET answer=NULL WHERE space=$1 AND trace_id=ANY($2::text[])",
        args,
      );
      await db.query(
        `UPDATE ek_quality_samples SET cleaned=true,result_id=NULL,decision=jsonb_set(decision-'judge'-'trajectory','{checks}','[]') WHERE space=$1 AND trace_id=ANY($2::text[])`,
        args,
      );
    }
    await db.query(
      "DELETE FROM ek_feedback_events WHERE space=$1 AND received<$2 AND status<>'waiting' AND NOT EXISTS(SELECT 1 FROM ek_quality_samples s WHERE s.space=$1 AND s.trace_id=ek_feedback_events.trace_id AND NOT s.cleaned)",
      [p.id, cutoff(now)],
    );
    return rows.length === 250;
  });
}
