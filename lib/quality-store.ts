import { feedbackKey } from "./feedback";
import { cancelVersion, resolveModel, judgeUsage, queueJudge, projection } from "./quality-judge";
import { publish, lockSample } from "./quality-results";
import { previewCleanup } from "./quality-retention";
import { reviewCommand, reviewQuery } from "./quality-review";
import { acknowledge } from "./quality-alerts";
import { protectHook } from "./notifications";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { storage, transaction, type Project } from "./storage";
import {
  policySchema,
  rollup,
  hour,
  type QualityPolicyVersion,
  type QualityPolicy,
} from "./quality";
import { decide, fingerprint, hash, scopeReason, uniqueRoot } from "./quality-evidence";
import { requiredPaths } from "./trajectory";
import { onlineEvidence } from "./trajectory-evidence";
import type { TraceDetail } from "./traces";
import { counts, statsBase } from "./quality-stats";
export class QualityConflict extends Error {}
const id = z.string().uuid(),
  revision = z.int().positive();
const save = z
  .object({
    type: z.literal("saveQualityPolicy"),
    id: id.optional(),
    revision: revision.optional(),
    config: policySchema,
  })
  .strict();
const preview = z
  .object({
    type: z.literal("previewQualityPolicy"),
    id: id.optional(),
    config: policySchema,
    limit: z.int().min(1).max(500).default(100),
    since: z.int().nonnegative().default(0),
  })
  .strict();
const activate = z
  .object({
    type: z.literal("activateQualityPolicy"),
    id,
    revision,
    consent: z.string().length(64).optional(),
    webhook: z
      .object({ address: z.string().max(2048), confirmed: z.literal(true) })
      .strict()
      .optional(),
  })
  .strict();
const pause = z.object({ type: z.literal("pauseQualityPolicy"), id }).strict();
export const qualityActions = [
  "saveQualityPolicy",
  "previewQualityPolicy",
  "activateQualityPolicy",
  "pauseQualityPolicy",
  "linkQualityIssue",
  "manageFeedbackKey",
  "retryQualityJudge",
  "ackQualityAlert",
  "startQualityReview",
  "reviewQualityResult",
];
async function trial(p: Project, c: QualityPolicy, seed: string, limit: number, since: number) {
  const { rows } = await storage().db.query(
    `SELECT summary,spans FROM ek_traces WHERE space=$1 AND started>=$2 AND summary->>'agent'=$3 AND summary->>'platform'=$4 AND summary->>'status' NOT IN ('running','paused') ORDER BY started DESC,id DESC LIMIT $5`,
    [p.id, since, c.agent, c.platform, limit],
  );
  const excluded: Record<string, number> = {};
  const model = c.judge ? await resolveModel(p.id, c.judge) : undefined;
  let example: Record<string, string> | undefined,
    eligible = 0;
  const fields = new Set<string>(),
    tools = new Set<string>();
  let extraByTrajectory = 0;
  const seenTools = new Set<string>();
  const selected = rows.flatMap(({ summary, spans }) => {
    const t: TraceDetail = { ...summary, spans },
      reason = scopeReason(t, c);
    if (reason) {
      excluded[reason] = (excluded[reason] || 0) + 1;
      return [];
    }
    const root = uniqueRoot(t)!;
    for (const [prefix, obj] of [
      ["attributes", root.attributes],
      ["input", root.input],
      ["output", root.output],
    ] as const)
      if (obj && typeof obj === "object")
        for (const k of Object.keys(obj).slice(0, 50))
          if (/^[a-zA-Z_][\w.-]{0,60}$/.test(k) && !/key|token|secret|cookie|pass/i.test(k))
            fields.add(prefix + "." + k);
    for (const s of spans)
      if (s.type === "tool" && /^[\w.-]{1,80}$/.test(s.name)) tools.add(s.name);
    const d = decide(t, c, p.id, seed);
    if (c.trajectory) {
      for (const span of t.spans) if (span.type === "tool") seenTools.add(span.name);
      const priorRisk =
        t.status === "error" ||
        t.status === "cancelled" ||
        d.checks.some((x) => !x.ruleId && x.mode !== "hint" && x.state === "fail");
      if (!d.random && d.risk && !priorRisk) extraByTrajectory++;
    }
    if (c.judge)
      try {
        const data = projection(t, c.judge);
        example ??= data;
        if (d.state !== "fail" && (d.random || (d.risk && c.judge.risk))) eligible++;
      } catch {
        /* Missing content is counted separately. */
      }
    return [{ ...d, traceId: t.traceId, started: t.startMs }];
  });
  const volume = await storage().db.query(
    "SELECT count(*)::int n FROM ek_traces WHERE space=$1 AND started>=$2 AND summary->>'agent'=$3 AND summary->>'platform'=$4 AND summary->>'status' NOT IN ('running','paused')",
    [p.id, Date.now() - 24 * hour, c.agent, c.platform],
  );
  const estimate = rows.length ? Math.ceil((volume.rows[0].n * eligible) / rows.length) : null;
  const today = selected.filter((x) => x.started >= Date.now() - 24 * hour);
  return {
    authorization: model
      ? {
          consent: hash([c, model]),
          model: model.connection.model,
          host: new URL(model.connection.url).host,
          dimensions: model.rubric.dimensions,
          example,
          eligible,
          estimate,
        }
      : undefined,
    fields: [...fields].slice(0, 100),
    tools: [...tools].slice(0, 100),
    today: today.length,
    limited: rows.length === limit,
    examined: rows.length,
    excluded,
    counts: rollup(selected),
    trajectoryImpact: c.trajectory
      ? {
          extra: extraByTrajectory,
          unseen: [...requiredPaths(c.trajectory.rules).keys()]
            .map((t) => c.trajectory!.bindings[t]?.tool ?? t)
            .filter((t) => !seenTools.has(t)),
        }
      : undefined,
    trajectoryCoverage: c.trajectory?.rules.map((rule, i) => {
      const checks = selected.flatMap((s) => s.trajectory?.checks[i] ?? []);
      const unknown = checks.filter((x) => x.state === "unknown");
      return {
        id: rule.id,
        applicable: checks.filter((x) => x.state !== "na").length,
        unknown: unknown.length,
        fail: checks.filter((x) => x.state === "fail").length,
        reasons: [...new Set(unknown.map((x) => x.code))],
      };
    }),
    coverage: c.rules.map((_, i) => selected.filter((x) => x.checks[i].state !== "unknown").length),
    examples: selected.sort((a, b) => Number(b.risk) - Number(a.risk)).slice(0, 8),
  };
}
export async function qualityCommand(p: Project, body: unknown) {
  const space = p.id;
  const type = (body as { type?: string })?.type;
  if (type === "ackQualityAlert") return acknowledge(space, body);
  if (type === "startQualityReview" || type === "reviewQualityResult")
    return reviewCommand(p, body);
  if (type === "manageFeedbackKey") return feedbackKey(p, body);
  const retry = z
    .object({
      type: z.literal("retryQualityJudge"),
      traceId: z.string().length(32),
      resultId: id,
      requestId: id,
      confirmed: z.literal(true),
    })
    .strict();
  const link = z
    .object({ type: z.literal("linkQualityIssue"), issueId: id, resultId: id })
    .strict();
  const a = z.discriminatedUnion("type", [save, preview, activate, pause, link, retry]).parse(body);
  if (a.type === "retryQualityJudge")
    return transaction(async (db) => {
      const s = await lockSample(db, space, a.traceId);
      const prior = await db.query(
        "SELECT id FROM ek_quality_jobs WHERE space=$1 AND trace_id=$2 AND request_id=$3",
        [space, a.traceId, a.requestId],
      );
      if (prior.rowCount) return { id: a.traceId };
      if (
        !s?.valid ||
        s.cleaned ||
        s.result_id !== a.resultId ||
        s.decision.judge?.state !== "unknown"
      )
        throw new QualityConflict("此结果无法重新评审");
      const {
        rows: [row],
      } = await db.query(
        "SELECT t.spans,t.summary,v.* FROM ek_traces t JOIN ek_quality_versions v ON t.space=v.space AND v.id=$3 WHERE t.space=$1 AND t.id=$2 AND t.q_rev=$4 AND v.ends IS NULL",
        [space, a.traceId, s.version_id, s.source_rev],
      );
      if (!row) throw Error("来源已变化或策略已停用");
      const d = await queueJudge(
        db,
        s,
        { ...row.summary, spans: row.spans },
        row,
        { ...s.decision, judge: undefined },
        Date.now(),
        a.requestId,
      );
      if (d.judge?.state !== "pending") throw Error(d.judge?.reason || "无法重新评审");
      await publish(db, s, d, Date.now());
      return { id: a.traceId };
    });
  if (a.type === "linkQualityIssue") {
    const result = await storage().db.query(
      `INSERT INTO ek_quality_issues(space,result_id,issue_id)
 SELECT s.space,s.result_id,i.id FROM ek_quality_samples s JOIN ek_issues i USING(space,trace_id)
 JOIN ek_traces t ON t.space=s.space AND t.id=s.trace_id
 WHERE s.space=$1 AND i.id=$2 AND s.result_id=$3 AND s.source_rev=t.q_rev AND s.valid AND NOT s.cleaned
 ON CONFLICT(space,result_id,issue_id) DO UPDATE SET issue_id=excluded.issue_id`,
      [space, a.issueId, a.resultId],
    );
    if (!result.rowCount) throw new QualityConflict("问题或评测证据已变化，请重新核对");
    return { id: a.issueId };
  }
  if (a.type === "previewQualityPolicy") {
    return trial(p, a.config, hash([space, a.config.agent, a.config.platform]), a.limit, a.since);
  }
  return transaction(async (db) => {
    await db.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))", ["quality" + space]);
    const now = Date.now();
    if (a.type === "pauseQualityPolicy") {
      const paused = await db.query(
        "UPDATE ek_quality_versions SET ends=$3 WHERE space=$1 AND id=$2 AND ends IS NULL",
        [space, a.id, now],
      );
      if (!paused.rowCount) throw new QualityConflict("生效版本已变化，请刷新");
      cancelVersion(a.id);
      return { id: a.id };
    }
    const key = a.id || randomUUID();
    const {
      rows: [current],
    } = await db.query("SELECT * FROM ek_quality_policies WHERE space=$1 AND id=$2 FOR UPDATE", [
      space,
      key,
    ]);
    if (a.id && (!current || current.revision !== a.revision))
      throw new QualityConflict("草稿已变化，请刷新");
    if (a.type === "saveQualityPolicy") {
      const revision = (current?.revision ?? 0) + 1;
      await db.query(
        `INSERT INTO ek_quality_policies(space,id,seed,revision,config,updated) VALUES($1,$2,$6,$3,$4,$5)
 ON CONFLICT(space,id) DO UPDATE SET revision=$3,config=$4,updated=$5,seed=$6`,
        [space, key, revision, a.config, now, hash([space, a.config.agent, a.config.platform])],
      );
      return { id: key, revision };
    }
    const config = policySchema.parse(current.config);
    const hook = a.webhook ? protectHook(p, a.webhook.address) : undefined;
    const model = config.judge ? await resolveModel(space, config.judge, db) : null;
    if (model && a.consent !== hash([config, model]))
      throw Error("模型或授权范围已变化，请试算并确认外发");
    const busy = await db.query(
      `SELECT 1 FROM ek_quality_versions WHERE space=$1 AND ends IS NULL AND config->>'agent'=$2 AND config->>'platform'=$3 AND policy_id<>$4`,
      [space, config.agent, config.platform, key],
    );
    if (busy.rowCount) throw new QualityConflict("此 Agent 与平台已有生效策略，请先暂停");
    const old = await db.query(
      "UPDATE ek_quality_versions SET ends=$3 WHERE space=$1 AND policy_id=$2 AND ends IS NULL RETURNING id",
      [space, key, now],
    );
    for (const x of old.rows) cancelVersion(x.id);
    const id = randomUUID();
    await db.query(
      `INSERT INTO ek_quality_versions(space,id,policy_id,seed,revision,config,signature,starts,model,hook,hook_host) VALUES($1,$2,$3,$8,$4,$5,$6,$7,$9,$10,$11)`,
      [
        space,
        id,
        key,
        current.revision,
        config,
        fingerprint(config, model ?? undefined),
        now,
        current.seed,
        model,
        hook?.secret ?? null,
        hook?.host ?? null,
      ],
    );
    return { id, starts: now };
  });
}
export async function versionFor(space: string, key: string | null) {
  const {
    rows: [version],
  } = await storage().db.query<QualityPolicyVersion>(
    `SELECT id,policy_id,seed,config,signature,starts::float8,ends::float8,hook_host FROM ek_quality_versions WHERE space=$1 AND id=$2`,
    [space, key],
  );
  if (!version) throw Error("评测版本不可用");
  return version;
}
export async function qualityQuery(p: Project, q: URLSearchParams) {
  const space = p.id,
    db = storage().db,
    view = q.get("view"),
    key = q.get("id");
  if (view === "qualityReviews") return reviewQuery(p, key);
  if (view === "qualityAlerts") {
    const { rows } = await db.query(
      `SELECT a.*,d.status,d.attempts FROM ek_quality_alerts a LEFT JOIN LATERAL
 (SELECT status,attempts FROM ek_quality_deliveries WHERE space=a.space AND alert_id=a.id ORDER BY due DESC LIMIT 1) d ON true
 WHERE a.space=$1 AND a.version_id=$2 ORDER BY (closed IS NULL) DESC,updated DESC LIMIT 100`,
      [space, key],
    );
    return { rows };
  }
  if (view === "qualityUsage") {
    const { rows: keys } = await db.query(
      "SELECT source,suffix,types FROM ek_feedback_keys WHERE space=$1 AND revoked IS NULL",
      [space],
    );
    const { rows: events } = await db.query(
      "SELECT status,count(*)::int n FROM ek_feedback_events WHERE space=$1 GROUP BY status",
      [space],
    );
    const {
      rows: [jobs],
    } = await db.query(
      "SELECT count(*)::int queued,min(created)::float8 oldest FROM ek_quality_jobs WHERE space=$1 AND state<>'done'",
      [space],
    );
    return {
      keys,
      events,
      jobs,
      cleanup: await previewCleanup(space),
      usage: await judgeUsage(space),
    };
  }
  if (view === "qualityPolicies") {
    const drafts = await db.query(
      "SELECT id,revision,config FROM ek_quality_policies WHERE space=$1 ORDER BY updated DESC",
      [space],
    );
    const versions = await db.query(
      "SELECT id,policy_id,config,signature,starts::float8,ends::float8,hook_host FROM ek_quality_versions WHERE space=$1 ORDER BY starts DESC",
      [space],
    );
    const sources = await db.query(
      `SELECT DISTINCT summary->>'agent' agent,summary->>'platform' platform FROM (SELECT summary FROM ek_traces WHERE space=$1 ORDER BY started DESC LIMIT 500) recent`,
      [space],
    );
    return { drafts: drafts.rows, versions: versions.rows, sources: sources.rows };
  }
  if (view === "qualityResult") {
    const trace = q.get("traceId");
    const {
      rows: [s],
    } = await db.query(
      `SELECT s.*,t.q_rev,t.q_due,CASE WHEN t.id IS NULL THEN '原始运行不可用' ELSE t.q_reason END q_reason,t.summary->>'agent' agent FROM (SELECT * FROM ek_traces WHERE space=$1 AND id=$2) t FULL JOIN (SELECT * FROM ek_quality_samples WHERE space=$1 AND trace_id=$2) s ON s.space=t.space AND s.trace_id=t.id`,
      [space, trace],
    );
    if (!s?.version_id) return { reason: s?.q_reason || (s?.q_due ? "等待补报" : "未纳入评测") };
    const version = await versionFor(space, s.version_id);
    const history = await db.query(
      "SELECT id,revision,created,decision,source_rev FROM ek_quality_results WHERE space=$1 AND trace_id=$2 ORDER BY revision DESC LIMIT 50",
      [space, trace],
    );
    const links = await db.query(
      `SELECT id,category,span_id,state,EXISTS(SELECT 1 FROM ek_quality_issues l WHERE l.space=i.space AND l.issue_id=i.id AND l.result_id=$3) linked FROM ek_issues i WHERE space=$1 AND trace_id=$2`,
      [space, trace, s.result_id],
    );
    const events = await db.query(
      "SELECT source,body,status FROM ek_feedback_events WHERE space=$1 AND trace_id=$2 ORDER BY received DESC LIMIT 100",
      [space, trace],
    );
    let calls;
    if (s.valid && !s.cleaned && s.source_rev === s.q_rev && version.config.trajectory) {
      const { rows } = await db.query(
        "SELECT summary,spans FROM ek_traces WHERE space=$1 AND id=$2 AND q_rev=$3",
        [space, trace, s.source_rev],
      );
      if (rows[0])
        calls = onlineEvidence(
          { ...rows[0].summary, spans: rows[0].spans },
          version.config.trajectory,
          version.config.completeTools,
        ).calls.map((c) => ({
          id: c.id,
          tool: c.rawTool,
          status: c.status,
          start: c.start,
          end: c.end,
        }));
    }
    return {
      sample: s,
      version,
      calls,
      history: history.rows,
      issues: links.rows,
      events: events.rows,
    };
  }
  const v = await versionFor(space, key),
    now = Date.now();
  const days = z.coerce
    .number()
    .pipe(z.union([z.literal(1), z.literal(7), z.literal(30)]))
    .parse(q.get("days") || 1);
  const end = z.coerce
    .number()
    .int()
    .positive()
    .parse(q.get("end") || now + 1);
  const start = q.has("start")
    ? z.coerce.number().int().nonnegative().parse(q.get("start"))
    : end - days * 24 * hour;
  if (end <= start || end - start > 720 * hour) throw Error("时间范围无效");
  const args: (string | number)[] = [space, v.id, start, end, now - v.config.feedbackHours * hour];
  let base = statsBase;
  if (q.has("version")) base += " AND version=$" + args.push(q.get("version")!);
  if (view === "qualityTrend") {
    const step = days === 1 ? hour : 24 * hour;
    const { rows } = await db.query(
      `SELECT (at/${step}*${step})::float8 bucket,${counts} FROM (${base}) a GROUP BY 1 ORDER BY 1`,
      args,
    );
    const { rows: reasons } = await db.query(
      `SELECT x->>'reason' reason,count(DISTINCT trace_id)::int n FROM (${base}) a CROSS JOIN LATERAL jsonb_array_elements(decision->'checks') x WHERE NOT revising AND x->>'state'<>'pass' GROUP BY 1 ORDER BY 2 DESC LIMIT 8`,
      args,
    );
    const {
      rows: [lag],
    } = await db.query(
      `SELECT percentile_cont(0.5) WITHIN GROUP(ORDER BY first_result-at) p50,percentile_cont(0.95) WITHIN GROUP(ORDER BY first_result-at) p95 FROM (${base}) a`,
      args,
    );
    return { rows, reasons, lag };
  }
  if (view === "qualityOverview") {
    const { rows: groups } = await db.query(
      `SELECT version,${counts} FROM (${statsBase}) a GROUP BY GROUPING SETS ((version),()) ORDER BY count(*) DESC`,
      args.slice(0, 5),
    );
    const versions = groups.filter((x) => x.version !== null);
    const metrics =
      groups.find((x) => x.version === (q.get("version") ?? null)) ??
      Object.fromEntries(Object.keys(groups[0]).map((k) => [k, 0]));
    const {
      rows: [queue],
    } = await db.query(
      `SELECT count(*)::int waiting,min(q_changed)::float8 oldest FROM ek_traces WHERE space=$1 AND q_due IS NOT NULL`,
      [space],
    );
    const { rows: excluded } = await db.query(
      `SELECT q_reason reason,count(*)::int n FROM ek_traces WHERE space=$1 AND q_first>=$2 AND q_first<$3 AND q_reason IS NOT NULL AND summary->>'agent'=$4 AND summary->>'platform'=$5 GROUP BY q_reason`,
      [
        space,
        Math.max(start, v.starts),
        Math.min(end, v.ends ?? end),
        v.config.agent,
        v.config.platform,
      ],
    );
    const usage = v.config.judge ? await judgeUsage(space) : undefined;
    const trajectory = v.config.trajectory ? await trajectoryMetrics(base, args) : undefined;
    return { metrics, versions, queue, start, end, excluded, usage, trajectory };
  }
  if (view === "qualitySamples") {
    const filters: Record<string, string> = {
      trajectoryFail: "selected AND NOT revising AND q_facts->>'path'='fail'",
      trajectoryUnknown: "selected AND NOT revising AND (q_facts->>'gaps')::boolean",
      ratings: "signals?'rating'",
      business: "signals->>'outcome'='failed'",
      random: "rnd",
      risk: "risk",
      extra: "selected AND NOT rnd",
      feedback: "decision->>'feedback'='true'",
      pass: "rnd AND verdict='pass'",
      fail: "verdict='fail'",
      pending: "verdict='pending'",
      unknown: "verdict='unknown'",
      critical: 'NOT revising AND decision @> \'{"checks":[{"critical":true,"state":"fail"}]}\'',
      negative: "signals->>'rating'='down'",
      selected: "selected",
    };
    let where = Object.hasOwn(filters, q.get("filter") || "") ? filters[q.get("filter")!] : "true";
    if (q.get("rule"))
      where +=
        " AND rnd AND NOT revising AND q_facts->'rules'->>$" +
        args.push(q.get("rule")!) +
        "::text='fail'";
    if (q.get("traceId")) where += " AND trace_id=$" + args.push(q.get("traceId")!);
    if (q.get("before")) {
      const [time, trace] = q.get("before")!.split("/");
      where += ` AND (at,trace_id)<($${args.push(z.coerce.number().int().parse(time))},$${args.push(trace)})`;
    }
    const { rows } = await db.query(
      `SELECT trace_id,at,version,decision || jsonb_build_object('state',verdict) decision,result_id,technical,signals,EXISTS(SELECT 1 FROM ek_issues i WHERE i.space=a.space AND i.trace_id=a.trace_id) linked FROM (${base}) a WHERE ${where} ORDER BY at DESC,trace_id DESC LIMIT 31`,
      args,
    );
    return { rows: rows.slice(0, 30), more: rows.length > 30 };
  }
  throw Error("未知质量视图");
}

// Only the random cohort contributes to rule rates. Exclude stale decisions.
async function trajectoryMetrics(base: string, args: (string | number)[]) {
  const { rows } = await storage().db.query(
    `WITH cohort AS MATERIALIZED (
 SELECT CASE WHEN revising THEN 'pending' ELSE q_facts->>'path' END state,
 CASE WHEN NOT revising THEN q_facts->'rules' END checks,
 NOT revising AND (q_facts->>'objective')::boolean objective,
 NOT revising AND (q_facts->>'gaps')::boolean gaps
 FROM (${base}) b WHERE rnd)
 SELECT NULL id,count(*)::int total,count(*) filter(where state='pass')::int pass,
 count(*) filter(where state='fail')::int fail,count(*) filter(where state='na')::int na,
 count(*) filter(where state='unknown')::int unknown,count(*) filter(where state='pending')::int pending,
 count(*) filter(where state='observe')::int observe,count(*) filter(where gaps)::int gaps,
 count(*) filter(where objective and state='fail')::int missed,count(*) filter(where objective AND state<>'observe')::int objective FROM cohort
 UNION ALL
 SELECT c.key,count(*)::int,count(*) filter(where c.value='pass')::int,count(*) filter(where c.value='fail')::int,
 count(*) filter(where c.value='na')::int,count(*) filter(where c.value='unknown')::int,0,0,0,0,0
 FROM cohort CROSS JOIN LATERAL jsonb_each_text(checks) c GROUP BY 1`,
    args,
  );
  const result = rows.find((x) => x.id === null);
  return {
    ...result,
    rules: rows
      .filter((x) => x.id !== null)
      .sort((a, b) => b.fail - a.fail || a.id.localeCompare(b.id)),
  };
}
