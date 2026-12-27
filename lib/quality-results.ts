import { critical } from "./quality-alerts";
import { randomUUID } from "node:crypto";
import type { PoolClient } from "pg";
import { hour, type QualityResult } from "./quality";
export type Sample = {
  space: string;
  trace_id: string;
  version_id: string;
  version: string;
  at: string;
  source_rev: number;
  snapshot: number;
  result_id: string | null;
  decision: QualityResult;
  signals: Record<string, unknown>;
  valid: boolean;
  cleaned: boolean;
  group_id: string;
};
export async function dirty(db: PoolClient, s: Sample) {
  await db.query(
    `INSERT INTO ek_quality_windows(space,version_id,version,at) VALUES($1,$2,$3,$4)
 ON CONFLICT(space,version_id,version,at) DO UPDATE SET dirty=true`,
    [s.space, s.version_id, s.version, Math.floor(+s.at / hour) * hour],
  );
}
// Keep aggregate scans independent of large JSONB evidence. Existing v1.2
// decisions need no backfill and use the previous SQL expressions.
export function qualityFacts(d: QualityResult) {
  const t = d.trajectory;
  if (!t) return null;
  const critical = d.checks.filter((c) => c.critical);
  return {
    random: d.random,
    risk: d.risk,
    selected: d.selected,
    state: d.state,
    unsafe: critical.some((c) => c.state === "fail"),
    scanned: critical.length > 0 && critical.every((c) => c.state !== "unknown"),
    unknown: d.checks.some((c) => c.state === "unknown"),
    path: t.state,
    gaps: t.gaps > 0,
    objective: !!d.originalPass,
    rules: Object.fromEntries(t.checks.map((c) => [c.ruleId, c.state])),
  };
}
// One pointer per trace. Replacements and window invalidation commit atomically.
export async function publish(db: PoolClient, s: Sample, d: QualityResult, now: number) {
  const id = d.selected ? randomUUID() : null;
  if (id)
    await db.query(
      "INSERT INTO ek_quality_results(space,id,trace_id,revision,created,decision,source_rev) VALUES($1,$2,$3,$4,$5,$6,$7)",
      [s.space, id, s.trace_id, s.snapshot + 1, now, d, s.source_rev],
    );
  await db.query(
    `UPDATE ek_quality_samples SET decision=$3,q_facts=$7,result_id=$4,snapshot=snapshot+1,updated=$5,
 first_result=COALESCE(first_result,CASE WHEN $6 THEN $5::bigint END) WHERE space=$1 AND trace_id=$2`,
    [s.space, s.trace_id, d, id, now, d.selected && d.state !== "pending", qualityFacts(d)],
  );
  await critical(db, s, d, now);
  await dirty(db, s);
  return id;
}
export async function lockSample(db: PoolClient, space: string, trace: string) {
  return (
    await db.query<Sample>(
      "SELECT * FROM ek_quality_samples WHERE space=$1 AND trace_id=$2 FOR UPDATE",
      [space, trace],
    )
  ).rows[0];
}
