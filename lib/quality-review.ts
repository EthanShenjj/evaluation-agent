import { onlineEvidence } from "./trajectory-evidence";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { storage, transaction, type Project } from "./storage";
import { sanitizeText, assertClean } from "./issue-redaction";
import { projection } from "./quality-judge";
import type { QualityPolicy, QualityResult } from "./quality";
import { uniqueRoot } from "./quality-evidence";
import {
  canRenew, drawEligible, reviewConflict, reviewCurrent, reviewHeld,
} from "./quality-review-eligibility";

const members = `FROM ek_quality_reviews r
 JOIN ek_quality_results h ON h.space=r.space AND h.id=r.result_id
 JOIN ek_quality_samples s ON s.space=h.space AND s.trace_id=h.trace_id
 JOIN ek_traces t ON t.space=s.space AND t.id=s.trace_id`;

const create = z
  .object({
    type: z.literal("startQualityReview"),
    id: z.string().uuid(),
    cohort: z.enum(["random", "risk"]),
    limit: z.int().min(1).max(100).default(30),
  })
  .strict();
const label = z
  .object({
    type: z.literal("reviewQualityResult"),
    id: z.string().uuid(),
    resultId: z.string().uuid(),
    decision: z.enum(["pass", "fail", "unknown"]),
    reason: z.string().trim().min(1).max(500),
  })
  .strict();
export async function reviewCommand(p: Project, body: unknown) {
  const a = z.discriminatedUnion("type", [create, label]).parse(body),
    space = p.id;
  return transaction(async (db) => {
    if (a.type === "startQualityReview") {
      const v = await db.query(
        "SELECT 1 FROM ek_quality_versions WHERE space=$1 AND id=$2 FOR UPDATE",
        [space, a.id],
      );
      if (!v.rowCount) throw Error("找不到策略版本");
      // Refresh only unlabelled members of a fixed list. Never silently substitute
      // a different trace or move an existing human decision to new evidence.
      const refreshed = await db.query(
        `WITH changed AS (
 SELECT r.id,s.result_id ${members}
 WHERE r.space=$1 AND r.version_id=$2 AND r.cohort=$3 AND ${canRenew}
 FOR UPDATE OF r,s)
 UPDATE ek_quality_reviews r SET result_id=c.result_id FROM changed c
 WHERE r.space=$1 AND r.id=c.id`,
        [space, a.id, a.cohort],
      );
      if (refreshed.rowCount) return { count: refreshed.rowCount };
      const sql = `INSERT INTO ek_quality_reviews(space,id,result_id,version_id,cohort,held,selected)
 SELECT s.space,gen_random_uuid()::text,s.result_id,s.version_id,$3,(${reviewHeld}),$4
 FROM ek_quality_samples s JOIN ek_traces t ON t.space=s.space AND t.id=s.trace_id
 WHERE s.space=$1 AND s.version_id=$2 AND ${drawEligible}
 AND NOT EXISTS(SELECT 1 FROM ek_quality_reviews r WHERE r.space=$1 AND r.version_id=$2 AND r.cohort=$3)
 ORDER BY md5(s.trace_id||$2) LIMIT $5 FOR UPDATE OF s ON CONFLICT DO NOTHING`;
      const r = await db.query(sql, [space, a.id, a.cohort, Date.now(), a.limit]);
      if (!r.rowCount) throw Error("暂无可复核样本，或已固定此版本名单");
      return { count: r.rowCount };
    }
    assertClean(a.reason);
    const {
      rows: [row],
    } = await db.query(
      `SELECT r.* ${members} WHERE r.space=$1 AND r.id=$2 AND ${reviewCurrent} FOR UPDATE OF r,s`,
      [space, a.id],
    );
    if (!row || row.result_id !== a.resultId)
      throw Error("证据已变化，无法提交旧标注");
    if (row.decision) {
      if (row.decision === a.decision && row.reason === a.reason) return { id: a.id };
      throw Error("已标注，请刷新");
    }
    await db.query(
      "UPDATE ek_quality_reviews SET decision=$3,reason=$4,reviewed=$5 WHERE space=$1 AND id=$2",
      [space, a.id, a.decision, a.reason, Date.now()],
    );
    return { id: a.id };
  });
}
type Item = {
  id: string;
  result_id: string;
  trace_id: string;
  held: boolean;
  decision: string | null;
  reason: string;
  auto: QualityResult;
  cohort: string;
  stale: boolean;
  conflict: boolean;
  renewable: boolean;
  q_rev: number;
};
export async function reviewQuery(p: Project, versionId: string | null) {
  const db = storage().db,
    space = p.id;
  const { rows } = await db.query<Item>(
    `SELECT r.id,r.result_id,h.trace_id,r.held,r.decision,r.reason,r.cohort,h.decision auto,
 t.q_rev, NOT ${reviewCurrent} stale, ${reviewConflict} conflict, ${canRenew} renewable ${members}
 WHERE r.space=$1 AND r.version_id=$2 ORDER BY r.held,r.selected,r.id`,
    [space, versionId],
  );
  const next = rows.find((x) => !x.decision && !x.stale);
  let task;
  if (next) {
    const {
      rows: [r],
    } = await db.query(
      `SELECT t.summary,t.spans,v.config,v.model->'rubric'->'dimensions' dimensions FROM ek_traces t,ek_quality_versions v
 WHERE t.space=$1 AND v.space=$1 AND t.id=$2 AND v.id=$3 AND t.q_rev=$4`,
      [space, next.trace_id, versionId, next.q_rev],
    );
    if (r) {
      const c: QualityPolicy = r.config,
        t = { ...r.summary, spans: r.spans },
        root = uniqueRoot(t);
      let text: Record<string, string> = {};
      if (c.judge) {
        try {
          text = projection(t, c.judge);
        } catch {
          /* Insufficient evidence remains labelable. */
        }
      } else if (root)
        for (const k of ["input", "output"] as const)
          if (typeof root[k] === "string") text[k] = sanitizeText(root[k]).slice(0, 2000);
      const aliases = new Map<string, number>();
      const observations = c.trajectory
        ? onlineEvidence(t, c.trajectory, c.completeTools)
            .calls.slice(0, 80)
            .map((call) =>
              [
                call.tool,
                call.status,
                c.trajectory?.clock ? call.start + "–" + (call.end ?? "?") : "时间不可比",
                ...Object.entries(call.fields).map(([k, v]) => {
                  if ("missing" in v) return k + " 未采集";
                  const key = JSON.stringify(v.value);
                  if (!aliases.has(key)) aliases.set(key, aliases.size + 1);
                  return (
                    k +
                    " = " +
                    (typeof v.value === "boolean" ? String(v.value) : "值 " + aliases.get(key))
                  );
                }),
              ].join(" · "),
            )
        : undefined;
      task = {
        observations,
        id: next.id,
        resultId: next.result_id,
        held: next.held,
        cohort: next.cohort,
        text,
        dimensions: r.dimensions,
        evidence: next.auto.checks
          .filter((x) => !x.ruleId)
          .map(({ path, observed, title }) => ({
            title,
            path,
            observed: observed?.startsWith("与期望") ? "文本值已隐藏" : observed,
          })),
        tools: t.spans
          .filter((s: { type: string }) => s.type === "tool")
          .slice(0, 80)
          .map((s: { name: string; status: string }) => [sanitizeText(s.name), s.status]),
      };
    }
  }
  return {
    task,
    rows: rows.map((x) => ({
      id: x.id,
      cohort: x.cohort,
      held: x.held,
      stale: x.stale,
      conflict: x.conflict,
      renewable: x.renewable,
      ...(x.decision
        ? {
            decision: x.decision,
            reason: x.reason,
            auto: x.auto.judge?.state ?? x.auto.state,
            judge: !!x.auto.judge,
            trace: x.trace_id,
          }
        : {}),
    })),
  };
}
