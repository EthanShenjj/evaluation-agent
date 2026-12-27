import type { QualityWindow } from "./quality";
// Shared by dashboard, comparison and the alert worker. Never average percentages.
const conditions: Record<keyof QualityWindow, string> = {
  total: "true",
  random: "rnd",
  risk: "risk",
  selected: "selected",
  pass: "rnd AND verdict='pass'",
  fail: "rnd AND verdict='fail'",
  unknown: "rnd AND verdict='unknown'",
  pending: "rnd AND verdict='pending'",
  extraFail: "NOT rnd AND verdict='fail'",
  extraKnown: "NOT rnd AND verdict IN ('pass','fail')",
  critical: `NOT revising AND COALESCE((q_facts->>'unsafe')::boolean,decision @> '{"checks":[{"critical":true,"state":"fail"}]}'::jsonb)`,
  scanned: `NOT revising AND COALESCE((q_facts->>'scanned')::boolean,NOT EXISTS(SELECT 1 FROM jsonb_array_elements(decision->'checks') j WHERE j->>'state'='unknown' AND j->>'critical'='true') AND decision @> '{"checks":[{"critical":true}]}'::jsonb)`,
  ratings: "signals->>'rating' IN ('up','down')",
  down: "signals->>'rating'='down'",
  complaints: "signals?'complaint'",
  corrections: "signals?'correction'",
  handoffs: "signals?'handoff'",
  mature: "mature",
  achieved: "mature AND signals->>'outcome'='achieved'",
  outcomes: "mature AND signals->>'outcome' IN ('achieved','failed')",
  unknownEvidence: `NOT revising AND COALESCE((q_facts->>'unknown')::boolean,decision @> '{"checks":[{"state":"unknown"}]}'::jsonb)`,
  errors: "technical='error'",
};
export const counts = Object.entries(conditions)
  .map(([k, v]) => `count(*) FILTER(WHERE ${v})::int AS "${k}"`)
  .join(",");
export const statsBase = `SELECT s.*, (COALESCE(q_facts,decision)->>'random')::boolean rnd,(COALESCE(q_facts,decision)->>'risk')::boolean risk,(COALESCE(q_facts,decision)->>'selected')::boolean selected,
 trace_id IN (SELECT id FROM ek_traces WHERE space=$1 AND q_due IS NOT NULL) revising,
 CASE WHEN trace_id IN (SELECT id FROM ek_traces WHERE space=$1 AND q_due IS NOT NULL) THEN 'pending' ELSE COALESCE(q_facts,decision)->>'state' END verdict,
 at<=$5::bigint mature FROM ek_quality_samples s
 WHERE space=$1 AND version_id=$2 AND at>=$3 AND at<$4 AND valid`;
