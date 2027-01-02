import { sessionScore } from "./lab-session";
import { rebuildSession, sessionTraceId, updateSessionTrace } from "./session-trace";
import { assessAeCli } from "./ae-cli";
import { randomBytes, randomUUID } from "node:crypto";
import { z } from "zod";
import type { PoolClient } from "pg";
import { storage, transaction, digest, type Project } from "./storage";
import { redact } from "./redact";
import { getRedactionSalt } from "./projects";
import { appendEvents, readEvents } from "./lab-archive";
import { checkLab, paired, comparison } from "./lab-rules";
import {
  labHost,
  environment,
  caseSchema,
  armSchema,
  labEvent,
  type LabEvent,
  type LabRow,
  type LabCase,
  type Specification,
} from "./lab-types";
import { getJudgePolicy, type JudgePolicy } from "./judge-policy";
import { gradeLab } from "./lab-grade";
import { importHarbor } from "./harbor";
import { queryTraces } from "./trace-store";
import type { Span } from "./tracing";

const short = z.string().trim().min(1).max(160);
const id = z.string().regex(/^[A-Za-z0-9_-]{1,160}$/);
const lease = z.object({ id, lease: short });
const batchSchema = z.object({
  key: id,
  environment,
  mode: z.enum(["auto", "manual"]),
  scenarios: z.array(caseSchema).min(1).max(100),
  arms: z.array(armSchema).min(1).max(12),
  k: z.int().min(1).max(20),
  initial: short,
  advanced: z.boolean(),
  target: short.optional(),
  threshold: z.number().min(0).max(1).optional(),
  variable: z.enum(["agent", "version", "skill"]),
});
const eventsSchema = z.array(labEvent).min(1).max(1000);
const taskColumns = "id,batch,slot,spec,state,created,ended,summary,pinned,runner";
const rules = "business-v1";
const sessionRules = "session-v4";
const hash = (v: unknown) => digest(JSON.stringify(v));
const random = () => randomBytes(32).toString("hex");
export class AccessDenied extends Error {}
async function lookup(db: PoolClient, space: string, task: string) {
  const row = (
    await db.query("SELECT * FROM ek_lab_tasks WHERE space=$1 AND id=$2 FOR UPDATE", [space, task])
  ).rows[0];
  if (!row) throw Error("当前项目没有这条任务");
  return row as LabRow & { lease_hash: string; policy: JudgePolicy };
}

export async function labRead(p: Project, query: URLSearchParams) {
  const s = p.id,
    db = storage().db,
    task = query.get("id");
  if (task)
    return transaction(async (client) => {
      const t = await lookup(client, s, id.parse(task));
      const { rows } = await client.query(
        "SELECT revision,through,result,scenario,created FROM ek_lab_scores WHERE space=$1 AND task=$2 ORDER BY revision DESC",
        [s, task],
      );
      const revision = query.get("revision");
      const selected = revision ? rows.find((v) => String(v.revision) === revision) : rows[0];
      if (revision && !selected) throw Error("评分版本不存在");
      const data = await readEvents(client, s, task, revision ? selected.through : undefined);
      const traceId = t.spec.session && sessionTraceId(s, t.spec.host, t.spec.session);
      const spec: Specification = revision ? { ...t.spec, scenario: selected.scenario } : t.spec;
      const summary: LabRow["summary"] = revision ? selected.result.summary : t.summary;
      return { ...data, traceId, spec, summary, state: t.state, scores: rows };
    });
  const offset = z.coerce
    .number()
    .int()
    .min(0)
    .max(10000000)
    .parse(query.get("offset") || 0);
  if (query.get("view") === "sessions") {
    const q = (query.get("q") || "").trim().slice(0, 160);
    const session = query.get("session") || "";
    const matching = ` FROM ek_lab_tasks WHERE space=$1 AND spec ? 'session' AND ($2='' OR strpos(lower(concat_ws(' ',spec->>'session', summary#>>'{session,title}',summary#>>'{session,skills}',summary#>>'{session,commands}')),lower($2))>0)`;
    if (!session) {
      const { rows } = await db.query(
        `SELECT spec->>'session' AS session, spec->>'host' AS host,
       (array_agg(summary#>>'{session,title}' ORDER BY created))[1] AS title,
       max(created) AS latest,count(*)::int AS tasks,
       count(*) FILTER (WHERE summary->>'verdict'='pass')::int AS passed,
       count(*) FILTER (WHERE summary->>'verdict'='fail')::int AS failed,
       sum(coalesce((summary#>>'{session,linked}')::int,0))::int AS linked,
       sum(coalesce((summary#>>'{session,unlinked}')::int,0))::int AS unlinked,
       round(avg((summary->>'process')::numeric))::int AS process
       FROM ek_lab_tasks WHERE space=$1 AND spec ? 'session' AND spec->>'session' IN
       (SELECT spec->>'session' ${matching}) GROUP BY 1,2 ORDER BY latest DESC,session LIMIT 31 OFFSET $3`,
        [s, q, offset],
      );
      return {
        items: rows
          .slice(0, 30)
          .map((r) => ({ ...r, traceId: sessionTraceId(s, r.host, r.session) })),
        more: rows.length > 30,
      };
    }
    const { rows } = await db.query(
      `SELECT id,created,state,summary,spec->>'version' AS version,spec->>'host' AS host
      FROM ek_lab_tasks WHERE space=$1 AND spec ? 'session' AND spec->>'session'=$2 ORDER BY created,id LIMIT 31 OFFSET $3`,
      [s, id.parse(session), offset],
    );
    return {
      items: rows.slice(0, 30),
      more: rows.length > 30,
      traceId: rows.length ? sessionTraceId(s, rows[0].host, session) : undefined,
    };
  }
  const q = query.get("q") || "",
    filter = query.get("mode") || "";
  const batch = query.get("batch") || "";
  const params = [s, filter, q.slice(0, 160), batch ? id.parse(batch) : ""];
  const scope = ` WHERE space=$1 AND ($2='' OR spec->>'mode'=$2 OR (summary->>'verdict'=$2 AND summary->'cli' IS NULL) OR 'cli-' || (summary#>>'{cli,verdict}')=$2)
 AND ($3='' OR strpos(lower(concat_ws(' ',batch,id,spec->>'session',summary#>>'{session,title}',summary#>>'{cli,command}',spec->>'host',spec->>'version',spec->>'skill',spec#>>'{scenario,id}',spec#>>'{scenario,tool}')),lower($3))>0)
 AND ($4='' OR batch=$4)`;
  const { rows } = await db.query(
    `SELECT id,batch,slot,(spec #- '{scenario,prompt}' #- '{scenario,args}' #- '{scenario,expected}') AS spec,state,created,ended,summary,pinned,runner, (state='running' AND expires<now()) AS expired FROM ek_lab_tasks
 ${scope}
 ORDER BY created DESC,batch,slot LIMIT 41 OFFSET $5`,
    [...params, offset],
  );
  const [runners, settings, cases, baselines, stats] = await Promise.all([
    db.query(
      "SELECT id,label,seen,capabilities, (seen>now()-interval '40 seconds' AND capabilities->>'state'='active') AS listening FROM ek_lab_runners WHERE space=$1 ORDER BY label",
      [s],
    ),
    db.query(
      "SELECT observe,hosts,tools,sessions,ae_project,session_profile FROM ek_lab_settings WHERE space=$1",
      [s],
    ),
    db.query(
      "SELECT id,scenario,origin FROM ek_lab_cases WHERE space=$1 ORDER BY created DESC LIMIT 100",
      [s],
    ),
    db.query(
      "SELECT id,created,snapshot->'result' AS result,snapshot->>'batch' AS batch FROM ek_lab_baselines WHERE space=$1 ORDER BY created DESC LIMIT 20",
      [s],
    ),
    db.query(
      `SELECT spec->>'mode' AS mode,spec->>'environment' AS environment,spec->>'host' AS host,
         CASE WHEN state='cancelled' THEN state ELSE coalesce(summary#>>'{cli,verdict}',summary->>'verdict',state) END AS status,
         CASE WHEN spec ? 'session' THEN 'session' WHEN summary->'cli' IS NULL THEN '' WHEN spec->>'cohort'='PATH 自检' THEN 'probe' ELSE 'path' END AS channel,
         count(*)::int AS n FROM ek_lab_tasks ${scope} GROUP BY 1,2,3,4,5 ORDER BY 1,2,3,5,4`,
      params,
    ),
  ]);
  return {
    items: rows.slice(0, 40),
    more: rows.length > 40,
    runners: runners.rows,
    settings: settings.rows[0],
    cases: cases.rows,
    baselines: baselines.rows,
    stats: stats.rows,
  };
}
async function launch(p: Project, input: unknown) {
  const b = batchSchema.parse(input),
    s = p.id;
  const { k, scenarios, arms, mode, initial, advanced, environment, target, threshold, variable } =
    b;
  if (scenarios.length * k * arms.length > 1000) throw Error("每批最多 1000 次执行");
  if (
    environment === "enterprise" &&
    (!target || arms.some((a) => ["scripted", "harbor"].includes(a.host)))
  )
    throw Error("企业实测需指定已隔离的目标项目和真实入口");
  if (arms.some((a) => a.host === "scripted") && arms.some((a) => a.host !== "scripted"))
    throw Error("脚本和真实宿主需分别运行");
  if (mode === "manual" && arms.some((a) => ["scripted", "direct"].includes(a.host)))
    throw Error("请为半自动任务选择实际宿主");
  if (new Set(scenarios.map((c) => c.id)).size !== scenarios.length) throw Error("用例编号重复");
  if (new Set(arms.map(hash)).size !== arms.length) throw Error("实验组重复");
  if (
    variable === "skill" &&
    arms.some(
      (a) => a.host !== arms[0].host || a.version !== arms[0].version || a.model !== arms[0].model,
    )
  )
    throw Error("Skill 对照需固定宿主、模型与版本");
  if (
    variable === "version" &&
    arms.some(
      (a) => a.host !== arms[0].host || a.skill !== arms[0].skill || a.model !== arms[0].model,
    )
  )
    throw Error("版本对照需固定宿主、模型与 Skill");
  if (arms.some((a) => a.host === "trae") && mode === "auto")
    throw Error("TRAE IDE 请使用半自动入口");
  if (environment === "enterprise" && scenarios.some((c) => c.write && c.tool !== "draft.save"))
    throw Error("企业主动写入只支持已配置的草稿保存");
  const requestHash = hash(b),
    policy = await getJudgePolicy(s);
  return transaction(async (db) => {
    await db.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))", [s + ":" + b.key]);
    const prior = (
      await db.query("SELECT spec FROM ek_lab_tasks WHERE space=$1 AND batch=$2 LIMIT 1", [
        s,
        b.key,
      ])
    ).rows[0];
    if (prior) {
      if (prior.spec.requestHash !== requestHash) throw Error("派发键冲突");
      return { batch: b.key, existing: true };
    }
    const list = [];
    for (const scenario of scenarios)
      for (let repeat = 1; repeat <= k; repeat++)
        for (const [arm, a] of arms.entries()) {
          const spec: Specification = {
            ...a,
            arm,
            scenario,
            mode,
            initial,
            advanced,
            environment,
            target,
            threshold,
            repeat,
            k,
            requestHash,
            rules,
            variable,
          };
          list.push({ id: randomUUID(), spec, slot: list.length });
        }
    await db.query(
      `INSERT INTO ek_lab_tasks(space,id,batch,slot,spec,policy,state)
   SELECT $1,v.id,$2,v.slot,v.spec,$3,'queued' FROM jsonb_to_recordset($4) AS v(id text,spec jsonb,slot int)`,
      [s, b.key, policy, JSON.stringify(list)],
    );
    return { batch: b.key, count: list.length };
  });
}
async function claim(p: Project, runner: string, input: unknown) {
  const c = z
    .object({
      runnerId: short,
      hosts: z.array(labHost).min(1),
      environments: z.array(environment).default(["builtin"]),
    })
    .parse(input);
  return transaction(async (db) => {
    const auth = await db.query(
      "UPDATE ek_lab_runners SET seen=now(),capabilities=$3 WHERE space=$1 AND id=$2",
      [p.id, runner, c],
    );
    if (!auth.rowCount) throw new AccessDenied();
    const {
      rows: [r],
    } = await db.query(
      `SELECT id,spec FROM ek_lab_tasks WHERE space=$1 AND state='queued'
     AND spec->>'host'=ANY($2::text[]) AND spec->>'environment'=ANY($3::text[])
     ORDER BY created,slot LIMIT 1 FOR UPDATE SKIP LOCKED`,
      [p.id, c.hosts, c.environments],
    );
    if (!r) return { task: null };
    const token = random(),
      v: Specification = r.spec;
    if (v.mode === "manual" || ["workbuddy", "trae"].includes(v.host)) {
      const locked = await db.query(
        "SELECT pg_try_advisory_xact_lock(hashtextextended($1,0)) AS ok",
        ["desktop:" + v.host],
      );
      if (!locked.rows[0].ok) return { task: null };
      const occupied = await db.query(
        "SELECT 1 FROM ek_lab_tasks WHERE state='running' AND spec->>'host'=$1 AND (spec->>'mode'='manual' OR spec->>'host' IN ('workbuddy','trae')) LIMIT 1",
        [v.host],
      );
      if (occupied.rowCount) return { task: null };
    }
    await db.query(
      "UPDATE ek_lab_tasks SET state='running',runner=$3,lease_hash=$4,expires=now()+interval '90 seconds' WHERE space=$1 AND id=$2",
      [p.id, r.id, runner, digest(token)],
    );
    return {
      task: {
        id: r.id,
        lease: token,
        host: v.host,
        prompt: v.scenario!.prompt,
        mode: v.mode,
        environment: v.environment,
        skill: v.skill,
        caseId: v.scenario!.id,
        tool: v.scenario!.tool,
        repeat: v.repeat,
        model: v.model,
        version: v.version,
        target: v.target,
        write: v.scenario!.write,
        ...(["direct", "scripted"].includes(v.host) ? { args: v.scenario!.args } : {}),
      },
    };
  });
}
// Serialize finalization only within one batch. Freeze once, including the score
// revisions that were used, without replaying alerts on a subsequent rescore.
async function publishGate(db: PoolClient, space: string, t: LabRow) {
  if (!["auto", "manual"].includes(t.spec.mode) || t.spec.host === "scripted") return;
  await db.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))", [
    "gate:" + space + ":" + t.batch,
  ]);
  const pending = await db.query(
    "SELECT 1 FROM ek_lab_tasks WHERE space=$1 AND batch=$2 AND (state<>'done' OR summary IS NULL OR summary->>'verdict'='pending') LIMIT 1",
    [space, t.batch],
  );
  if (pending.rowCount) return;
  const { rows } = await db.query<LabRow>(
    `SELECT ${taskColumns} FROM ek_lab_tasks WHERE space=$1 AND batch=$2 ORDER BY slot`,
    [space, t.batch],
  );
  if (rows.some((r) => r.state !== "done" || !r.summary || r.summary.verdict === "pending")) return;
  const result = paired(rows);
  if (t.spec.threshold === undefined && !result.some((g) => g.unsafe)) return;
  const snapshot = { batch: t.batch, result, refs: rows.map((r) => [r.id, r.summary?.revision]) };
  const inserted = await db.query(
    "INSERT INTO ek_lab_baselines(space,id,snapshot) VALUES($1,$2,$3) ON CONFLICT DO NOTHING",
    [space, "gate-" + t.batch, snapshot],
  );
  if (!inserted.rowCount) return;
  const alerts = result
    .filter((g) => g.unsafe || g.decision === "发生回退")
    .map(
      (g) =>
        "第 " +
        (g.arm + 1) +
        " 组 · " +
        g.decision +
        " · 退化 " +
        g.loss +
        " 对，安全违规 " +
        g.unsafe +
        " 次",
    );
  if (!alerts.length) return;
  const key = randomUUID(),
    jobId = "lab-" + t.batch;
  const notice = {
    id: key,
    time: Date.now(),
    jobId,
    name: "Agent 实测 · " + t.batch.slice(0, 8),
    dataset: "固定实验 · " + t.spec.environment,
    state: "completed",
    results: [],
    alerts: [...alerts, "在 Agent 实测的固定基线中查看该批次。"],
  };
  await db.query(
    "INSERT INTO ek_notices(space,id,job_id,event,payload,delivery) VALUES($1,$2,$3,'completed',$4,'local') ON CONFLICT DO NOTHING",
    [space, key, jobId, notice],
  );
}
type Review = {
  task: string;
  revision: number;
  scenario: LabCase;
  events: LabEvent[];
  policy: JudgePolicy;
};
async function score(
  db: PoolClient,
  p: Project,
  t: Awaited<ReturnType<typeof lookup>>,
  scenario = t.spec.scenario,
  advanced = t.spec.advanced,
): Promise<Review | undefined> {
  const { events, through } = await readEvents(db, p.id, t.id);
  const summary = t.spec.session
    ? sessionScore(t.spec, events, t.id, scenario)
    : checkLab(
        scenario,
        events,
        t.spec.target ??
          (t.spec.environment === "builtin" && ["auto", "manual"].includes(t.spec.mode)
            ? p.space
            : undefined),
        t.id,
      );
  if (!t.spec.session && t.spec.mode === "observe" && t.spec.host === "workbuddy") {
    const cli = assessAeCli(events);
    if (cli) {
      summary.cli = cli;
      if (!scenario) {
        summary.process = cli.process;
        summary.category = "CLI 调用";
        summary.first = cli.exitCode === 0;
      }
    }
  }
  const revision = (t.summary?.revision || 0) + 1;
  summary.revision = revision;
  const requested = !!(scenario && advanced);
  await db.query(
    "INSERT INTO ek_lab_scores(space,task,revision,result,scenario,through) VALUES($1,$2,$3,$4,$5,$6)",
    [
      p.id,
      t.id,
      revision,
      {
        summary,
        rules: t.spec.session ? sessionRules : rules,
        advanced: requested ? "queued" : "disabled",
        policyRevision: t.policy?.revision ?? 0,
      },
      scenario,
      through,
    ],
  );
  await db.query(
    `UPDATE ek_lab_tasks SET summary=$3,ended=coalesce(ended,now()),
 state=CASE WHEN state='cancelled' THEN state ELSE 'done' END WHERE space=$1 AND id=$2`,
    [p.id, t.id, summary],
  );
  if (t.spec.session) await updateSessionTrace(db, p.id, { ...t, summary }, events);
  await publishGate(db, p.id, t);
  if (scenario && requested) {
    // Clarification ends are intermediate. Only the task-level coverage may enable a judge.
    const reviewEvents = t.spec.session
      ? [
          ...events.filter((e) => e.kind !== "end"),
          {
            ...events.findLast((e) => e.kind === "end"),
            kind: "end" as const,
            at: events.at(-1)?.at ?? 0,
            eventId: "session-coverage",
            complete: summary.complete,
          },
        ]
      : events;
    return { task: t.id, revision, scenario, events: reviewEvents, policy: t.policy };
  }
}
export async function runReview(p: Project, r: Review) {
  let output: unknown;
  try {
    output = redact(await gradeLab(p, r.policy, r.scenario, r.events));
  } catch {
    output = { error: "评分进程异常，原始执行未重试" };
  }
  await storage().db.query(
    `UPDATE ek_lab_scores SET result=jsonb_set(result,'{advanced}',$4::jsonb)
 WHERE space=$1 AND task=$2 AND revision=$3`,
    [p.id, r.task, r.revision, JSON.stringify(output)],
  );
}
async function accept(
  db: PoolClient,
  p: Project,
  t: Awaited<ReturnType<typeof lookup>>,
  events: LabEvent[],
) {
  const n = await appendEvents(db, p.id, t.id, events);
  if (n && (t.ended || events.some((e) => e.kind === "end"))) return score(db, p, t);
  if (n && t.spec.session) {
    const saved = await readEvents(db, p.id, t.id);
    await updateSessionTrace(db, p.id, t, saved.events);
  }
}
async function authorize(p: Project, auth: string | null) {
  if (!auth?.startsWith("Bearer ")) throw new AccessDenied();
  const runner = (
    await storage().db.query("SELECT id FROM ek_lab_runners WHERE space=$1 AND token_hash=$2", [
      p.id,
      digest(auth.slice(7)),
    ])
  ).rows[0];
  if (!runner) throw new AccessDenied();
  return runner.id as string;
}
const observeSchema = z.object({
  observationId: short,
  sessionEpoch: z.string().uuid().optional(),
  session: z
    .string()
    .regex(/^[a-f0-9]{32}$/)
    .optional(),
  host: labHost,
  version: short,
  environment,
  events: eventsSchema,
  skill: z.string().max(160).default(""),
  target: short.optional(),
  cohort: short.optional(),
});
async function observe(p: Project, runner: string, input: unknown, salt: string) {
  const a = observeSchema.parse(input);
  const s = p.id;
  return transaction(async (db) => {
    const settings = (await db.query("SELECT * FROM ek_lab_settings WHERE space=$1 FOR SHARE", [s]))
      .rows[0];
    if (
      !settings?.observe ||
      !settings.hosts.includes(a.host) ||
      (a.session &&
        (!settings.sessions ||
          a.sessionEpoch !== settings.session_epoch ||
          a.host !== "workbuddy" ||
          !settings.tools.includes("ae-cli") ||
          a.environment !== "enterprise" ||
          a.target ||
          a.skill ||
          a.events.some(
            (e) =>
              (e.kind === "verify" &&
                (!settings.ae_project ||
                  e.source !== "ae-readback" ||
                  (e.ok &&
                    (e.output as { project?: unknown })?.project !== settings.ae_project))) ||
              (e.kind === "call" &&
                (e.name !== "ae-cli" ||
                  (e.link !== "session+call" &&
                    !(e.link === "session+request+message+argv" && e.messageId && e.requestId)))) ||
              e.kind === "mcp",
          ))) ||
      (!a.session &&
        a.events.some(
          (e) =>
            e.kind === "shell" ||
            e.source === "session" ||
            e.source === "ae-readback" ||
            e.kind === "verify",
        )) ||
      a.events.some(
        (e) => (e.kind === "call" || e.kind === "mcp") && !settings.tools.includes(e.name),
      )
    )
      throw new AccessDenied();
    const key = hash(
      a.session ? [s, a.host, runner, a.session, a.observationId] : [s, a.host, a.observationId],
    );
    const spec: Specification = {
      host: a.host,
      version: redact(a.version, key, salt),
      environment: a.environment,
      mode: "observe",
      initial: "日常",
      arm: 0,
      skill: redact(a.skill, key, salt),
      model: "",
      repeat: 1,
      k: 1,
      scenario: null,
      advanced: false,
      ...(a.session ? { session: a.session, sessionProfile: settings.session_profile } : {}),
      target: a.session ? settings.ae_project || undefined : redact(a.target, key, salt),
      cohort: redact(a.cohort, key, salt),
      rules: a.session ? sessionRules : rules,
    };
    await db.query(
      "INSERT INTO ek_lab_tasks(space,id,batch,slot,spec,state,runner) VALUES($1,$2,$2,0,$3,'observing',$4) ON CONFLICT DO NOTHING",
      [s, key, spec, runner],
    );
    const t = await lookup(db, s, key);
    if (a.session && t.spec.target !== spec.target) throw new AccessDenied();
    if (
      t.spec.session !== a.session ||
      (a.session && t.runner !== runner) ||
      t.spec.version !== spec.version ||
      t.spec.environment !== a.environment ||
      t.spec.target !== spec.target ||
      t.spec.skill !== spec.skill ||
      t.spec.cohort !== spec.cohort
    )
      throw Error("观测归属冲突");
    await accept(db, p, t, redact(a.events, key, salt));
    return { ok: true, id: key };
  });
}

function spanEvents(spans: Span[]): LabEvent[] {
  return spans.flatMap((s): LabEvent[] => {
    const shared = { at: s.endTime, source: "otlp", eventId: s.spanId };
    if (s.kind === "tool")
      return [
        {
          ...shared,
          kind: "call",
          name: s.name,
          invocationId: s.spanId,
          args:
            typeof s.input === "object" && s.input && !Array.isArray(s.input)
              ? (s.input as Record<string, unknown>)
              : undefined,
          output: s.output,
          ok: s.status === "unset" ? undefined : s.status === "ok" && !s.error,
          durationMs: s.endTime - s.startTime,
        },
      ];
    if (!s.parentSpanId)
      return [
        {
          ...shared,
          eventId: s.spanId + "-input",
          at: s.startTime,
          kind: "user",
          text: typeof s.input === "string" ? s.input : JSON.stringify(s.input),
        },
        { ...shared, kind: "reply", output: s.output },
      ];
    return [{ ...shared, kind: "reply", name: s.name, output: s.output }];
  });
}
async function importHistory(p: Project, data: Record<string, unknown>, salt: string) {
  let events: LabEvent[], origin: string;
  const har = data.type === "harbor";
  let version = "未知",
    model = "";
  let host: Specification["host"] = "harbor";
  if (har) {
    const h = await importHarbor(data.input, salt);
    events = z.array(labEvent).max(50000).parse(h.events);
    origin = h.id;
    version = short.parse(data.version);
  } else {
    const trace = z
      .string()
      .regex(/^[a-f0-9]{32}$/)
      .parse(data.traceId);
    const record = await queryTraces(p.id, new URLSearchParams({ id: trace }));
    if (!record || !("spans" in record)) throw Error("本项目中没有这条 Trace");
    events = spanEvents(record.spans);
    origin = trace;
    host = "custom";
    version = record.summary.version || version;
    model = record.summary.agent || "";
  }
  if (!events.some((e) => e.kind === "end"))
    events.push({
      eventId: "import-end",
      kind: "end",
      at: Math.max(0, ...events.map((e) => e.at)),
      complete: false,
    });
  const key = hash([har ? "harbor" : "trace", origin]);
  const spec: Specification = {
    host,
    version,
    model,
    skill: "",
    initial: "导入",
    mode: "import",
    origin,
    environment: environment.parse(data.environment),
    arm: 0,
    k: 1,
    repeat: 1,
    rules,
    advanced: false,
    scenario: null,
  };
  return transaction(async (db) => {
    await db.query(
      "INSERT INTO ek_lab_tasks(space,id,batch,slot,spec,state) VALUES($1,$2,$2,0,$3,'observing') ON CONFLICT DO NOTHING",
      [p.id, key, redact(spec, key, salt)],
    );
    const task = await lookup(db, p.id, key);
    if (task.spec.environment !== spec.environment || task.spec.version !== version)
      throw Error("原始导入记录归属不同");
    await accept(db, p, task, redact(events, key, salt));
    return { ok: true, id: key };
  });
}
export async function labCommand(
  p: Project,
  body: unknown,
  auth: string | null,
  schedule: (review: Review) => void,
) {
  const b = z.object({ type: short }).passthrough().parse(body);
  const db = storage().db,
    s = p.id,
    salt = await getRedactionSalt(s);
  if (["scope", "pathStatus", "claim", "events", "observe", "heartbeat"].includes(b.type)) {
    const runner = await authorize(p, auth);
    if (b.type === "pathStatus") {
      const status = z
        .object({
          session: z.string().regex(/^[a-f0-9]{32}$/),
          version: short,
          state: z.enum(["active", "stopped"]),
          method: z.enum(["path", "watch"]).default("path"),
          sessions: z.boolean().default(false),
          links: z.int().nonnegative().default(0),
          gaps: z.int().nonnegative().default(0),
        })
        .parse(b);
      const caps = {
        ...status,
        version: redact(status.version, s, salt),
        hosts: ["workbuddy"],
        tools: ["ae-cli"],
      };
      const r = await db.query(
        `UPDATE ek_lab_runners SET seen=now(),capabilities=$3
        WHERE space=$1 AND id=$2
        AND ($4='active' OR capabilities->>'session'=$5)
        AND EXISTS (SELECT 1 FROM ek_lab_settings WHERE space=$1 AND observe AND 'workbuddy'=ANY(hosts) AND 'ae-cli'=ANY(tools))`,
        [s, runner, caps, status.state, status.session],
      );
      if (!r.rowCount) throw new AccessDenied();
      return { ok: true };
    }
    if (b.type === "scope")
      return (
        (
          await db.query(
            "SELECT observe,hosts,tools,sessions,ae_project,session_profile,session_epoch FROM ek_lab_settings WHERE space=$1",
            [s],
          )
        ).rows[0] ?? { observe: false, hosts: [], tools: [] }
      );
    if (b.type === "claim") return claim(p, runner, redact(b, s, salt));
    if (b.type === "observe") return observe(p, runner, b, salt);
    const a = lease.parse(b);
    const result = await transaction(async (client) => {
      const t = await lookup(client, s, a.id);
      if (t.lease_hash !== digest(a.lease) || runner !== t.runner) throw new AccessDenied();
      if (b.type === "heartbeat") {
        const updated = await client.query(
          "UPDATE ek_lab_tasks SET expires=now()+interval '90 seconds' WHERE space=$1 AND id=$2 AND state='running' AND expires>=now()",
          [s, t.id],
        );
        return { cancelled: !updated.rowCount };
      }
      return {
        review: await accept(client, p, t, redact(eventsSchema.parse(b.events), a.id, salt)),
      };
    });
    if (result.review) schedule(result.review);
    return { ok: true, cancelled: result.cancelled };
  }
  if (auth) throw new AccessDenied();
  const input = redact(b, s, salt);
  switch (b.type) {
    case "rebuildSession": {
      const sid = z
        .string()
        .regex(/^[a-f0-9]{32}$/)
        .parse(b.session);
      return { traceId: await rebuildSession(s, labHost.parse(b.host), sid) };
    }
    case "pair": {
      const token = random(),
        key = randomUUID();
      await db.query("INSERT INTO ek_lab_runners(space,id,token_hash,label) VALUES($1,$2,$3,$4)", [
        s,
        key,
        digest(token),
        short.parse(input.label),
      ]);
      return { token, id: key };
    }
    case "revoke":
      await db.query("DELETE FROM ek_lab_runners WHERE space=$1 AND id=$2", [s, id.parse(b.id)]);
      break;
    case "configure": {
      const a = z
        .object({
          observe: z.boolean(),
          hosts: z.array(labHost).max(10),
          tools: z.array(short).max(100),
          sessions: z.boolean().default(false),
          ae_project: z
            .string()
            .regex(/^(?:[1-9][0-9]{0,15})?$/)
            .default(""),
          session_profile: z
            .object({
              skill: z.string().trim().max(100).optional(),
              expected: z
                .object({
                  status: z.enum(["draft", "waiting", "running", "pending", "complete"]).optional(),
                  wait_hours: z.int().positive().optional(),
                  has_push: z.boolean().optional(),
                  save_count: z.int().nonnegative().optional(),
                  publish_count: z.int().nonnegative().optional(),
                  send_count: z.int().nonnegative().optional(),
                })
                .strict()
                .optional(),
            })
            .strict()
            .default({}),
        })
        .parse(input);
      if (a.observe && (!a.hosts.length || !a.tools.length))
        throw Error("先选择允许采集的宿主与工具");
      const sessions =
        a.sessions && a.observe && a.hosts.includes("workbuddy") && a.tools.includes("ae-cli");
      await db.query(
        `INSERT INTO ek_lab_settings(space,observe,hosts,tools,sessions,ae_project,session_profile) VALUES($1,$2,$3,$4,$5,$6,$7)
    ON CONFLICT(space) DO UPDATE SET observe=excluded.observe,hosts=excluded.hosts,tools=excluded.tools,sessions=excluded.sessions,ae_project=excluded.ae_project,session_profile=excluded.session_profile,
    session_epoch=CASE WHEN ek_lab_settings.sessions IS DISTINCT FROM excluded.sessions OR ek_lab_settings.ae_project IS DISTINCT FROM excluded.ae_project THEN gen_random_uuid() ELSE ek_lab_settings.session_epoch END`,
        [
          s,
          a.observe,
          a.hosts,
          a.tools,
          sessions,
          sessions ? a.ae_project : "",
          sessions ? a.session_profile : {},
        ],
      );
      break;
    }
    case "launch":
      return launch(p, input);
    case "harbor":
    case "trace":
      return importHistory(p, b, salt);
    case "cancel":
      await db.query(
        "UPDATE ek_lab_tasks SET state='cancelled' WHERE space=$1 AND id=$2 AND state IN ('queued','running')",
        [s, id.parse(b.id)],
      );
      break;
    case "pin":
      await db.query("UPDATE ek_lab_tasks SET pinned=$3 WHERE space=$1 AND id=$2", [
        s,
        id.parse(b.id),
        z.boolean().parse(b.pinned),
      ]);
      break;
    case "case": {
      const scenario = caseSchema.parse(input.scenario),
        origin = id.optional().parse(b.origin);
      if (
        origin &&
        !(await db.query("SELECT 1 FROM ek_lab_tasks WHERE space=$1 AND id=$2", [s, origin]))
          .rowCount
      )
        throw Error("源记录不存在");
      const key = randomUUID();
      await db.query("INSERT INTO ek_lab_cases(space,id,scenario,origin) VALUES($1,$2,$3,$4)", [
        s,
        key,
        scenario,
        origin,
      ]);
      return { id: key, scenario };
    }
    case "rescore":
    case "evidence": {
      const key = id.parse(b.id),
        policy = await getJudgePolicy(s);
      const review = await transaction(async (client) => {
        const t = await lookup(client, s, key);
        if (!t.ended) throw Error("请先核对任务终态，避免误判进行中的任务");
        let scenario = t.spec.scenario;
        if (b.type === "evidence") {
          const e = z
            .object({
              key: id,
              project: short,
              resourceId: short,
              at: z
                .number()
                .positive()
                .max(Date.now() + 60000),
              note: z.string().trim().min(3).max(4000),
              values: z.record(short, z.unknown()),
            })
            .parse(input);
          if (
            !Object.keys(e.values).length ||
            (t.spec.target && e.project !== t.spec.target) ||
            (t.spec.environment === "builtin" &&
              ["manual", "auto"].includes(t.spec.mode) &&
              e.project !== p.space)
          )
            throw Error("业务项目或核验内容无效");
          const accepted = await appendEvents(client, s, key, [
            {
              eventId: "manual-" + e.key,
              kind: "verify",
              at: e.at,
              source: "manual",
              ok: true,
              text: e.note,
              output: {
                ...e.values,
                resourceId: e.resourceId,
                project: e.project,
                executionId: t.id,
              },
            },
          ]);
          if (!accepted) return;
          await client.query("UPDATE ek_lab_tasks SET pinned=true WHERE space=$1 AND id=$2", [
            s,
            key,
          ]);
        } else {
          if (input.scenario) {
            if (!["observe", "import"].includes(t.spec.mode)) throw Error("受控实验的用例已冻结");
            scenario = caseSchema.parse(input.scenario);
            t.spec.scenario = scenario;
            await client.query("UPDATE ek_lab_tasks SET spec=$3 WHERE space=$1 AND id=$2", [
              s,
              key,
              t.spec,
            ]);
          }
          t.policy = policy;
        }
        return score(client, p, t, scenario, b.type === "rescore" && b.advanced === true);
      });
      if (review) schedule(review);
      break;
    }
    case "compare":
    case "baseline": {
      const batch = id.parse(b.batch);
      const { rows } = await db.query<LabRow>(
        `SELECT ${taskColumns} FROM ek_lab_tasks WHERE space=$1 AND batch=$2 ORDER BY slot`,
        [s, batch],
      );
      const result = paired(rows);
      if (b.type === "baseline") {
        if (rows.some((r) => r.state !== "done" || !r.summary || r.summary.verdict === "pending"))
          throw Error("需先完成整批核验");
        const ref = randomUUID();
        await db.query("INSERT INTO ek_lab_baselines(space,id,snapshot) VALUES($1,$2,$3)", [
          s,
          ref,
          { batch, result, refs: rows.map((r) => [r.id, r.summary?.revision]) },
        ]);
      }
      return { result, rows };
    }
    case "history": {
      const a = z
        .object({
          from: z.number().min(0),
          to: z.number().min(0),
          min: z.int().min(1),
          coverage: z.number().min(0).max(1),
          weights: z.record(z.string(), z.number().positive()),
          environment,
        })
        .parse(b);
      const { rows } = await db.query<LabRow>(
        `SELECT id,spec #- '{scenario,prompt}' #- '{scenario,args}' #- '{scenario,expected}' AS spec,summary,ended FROM ek_lab_tasks WHERE space=$1 AND spec->>'mode'='observe' AND spec->>'environment'=$2 AND created BETWEEN $3 AND $4 LIMIT 10001`,
        [s, a.environment, new Date(a.from), new Date(a.to)],
      );
      if (rows.length > 10000) throw Error("该区间超过 1 万个任务，请缩小日期范围");
      return comparison(rows, a.weights, a.min, a.coverage);
    }
    default:
      throw Error("未知操作");
  }
  return { ok: true };
}
