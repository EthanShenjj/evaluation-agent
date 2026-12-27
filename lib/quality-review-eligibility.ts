// These predicates use s (sample), t (trace) and r (fixed review member).
// Split sessions before drawing either cohort, independently of the draw order.
const held = "left(s.group_id,1) IN ('0','1','2')";
export const reviewReady = `s.valid AND NOT s.cleaned AND s.result_id IS NOT NULL
 AND s.source_rev=t.q_rev AND s.decision->>'state'<>'pending'
 AND coalesce(s.decision->'judge'->>'state','')<>'pending'`;

export const inCohort = (cohort: "$3" | "r.cohort") => `CASE WHEN ${cohort}='random'
 THEN s.decision->>'random'='true'
 ELSE NOT (${held}) AND (s.decision->>'risk'='true' OR s.decision->>'feedback'='true') END`;

// The version row is locked during each draw. Earlier versions allowed the same
// trace in both lists, or a held session in risk. Preserve these records for audit
// but never serve or score a compromised validation task.
const otherReview = `SELECT 1 FROM ek_quality_reviews x
 JOIN ek_quality_results y ON y.space=x.space AND y.id=x.result_id
 JOIN ek_quality_samples z ON z.space=y.space AND z.trace_id=y.trace_id
 WHERE x.space=s.space AND x.version_id=s.version_id
 AND (y.trace_id=s.trace_id OR ((${held}) AND z.group_id=s.group_id AND x.cohort='risk'))`;

export const drawEligible = `${reviewReady} AND ${inCohort("$3")} AND NOT EXISTS(${otherReview})`;
export const reviewConflict = `((r.cohort='risk' AND (${held}))
 OR EXISTS(${otherReview} AND x.id<>r.id))`;
export const reviewCurrent = `(${reviewReady} AND s.result_id=r.result_id AND NOT ${reviewConflict})`;
export const canRenew = `(r.decision IS NULL AND r.result_id<>s.result_id AND ${reviewReady}
 AND ${inCohort("r.cohort")} AND NOT ${reviewConflict})`;
export const reviewHeld = held;
