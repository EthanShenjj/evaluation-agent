import type { PoolClient } from "pg";
import { digest, storage, transaction } from "./storage";
import { readEvents } from "./lab-archive";
import { assessAeCli } from "./ae-cli";
import { readSpans, type StoredTrace } from "./trace-store";
import { graphError, summarizeTrace, type Span } from "./tracing";
import { labels, type LabEvent, type LabSummary, type Specification } from "./lab-types";

type Task = { id: string; spec: Specification; summary: LabSummary | null };
export function sessionTraceId(space: string, host: string, session: string) {
  return digest(JSON.stringify(["session-v1", space, host, session])).slice(0, 32);
}
const time = (n: number) => Math.min(8640000000000000, Math.max(0, n));
const status = (ok?: boolean) => (ok == null ? "unset" : ok ? "ok" : "error");
const preview = (value: unknown): Span["output"] => {
  if (value == null) return;
  const raw = JSON.stringify(value);
  if (Buffer.byteLength(raw) > 16384) return { omitted: true, bytes: Buffer.byteLength(raw) };
  return JSON.parse(raw);
};

// Only project already-redacted evidence. No model calls, CLI execution or raw host files.
export function taskSpans(traceId: string, t: Task, events: LabEvent[]): Span[] {
  const id = (part: string) => digest(JSON.stringify([traceId, t.id, part])).slice(0, 16);
  const taskId = id("task");
  const agent = t.spec.host === "workbuddy" ? "WorkBuddy" : t.spec.host;
  const base = { traceId, agent, version: t.spec.version, environment: t.spec.environment };
  const results = new Map(
    events.filter((e) => e.phase === "result" && e.actionId).map((e) => [e.actionId, e]),
  );
  const shells = new Map(
    events
      .filter((e) => e.kind === "shell" && e.phase === "request" && e.actionId)
      .map((e) => [e.actionId, id("event-" + e.eventId)]),
  );
  const spans: Span[] = [];
  const s = t.summary;
  const startTime = time(events[0]?.at ?? 0);
  let endTime = startTime;
  for (const e of events) {
    const result = e.phase === "request" && e.actionId ? results.get(e.actionId) : undefined;
    const finish = time(Math.max(e.at + (e.durationMs ?? 0), result?.at ?? e.at));
    endTime = Math.max(endTime, finish);
    if (e.phase === "result" || e.kind === "end") continue;
    const cli = e.kind === "call" ? assessAeCli([e]) : undefined;
    const names = {
      user: "用户输入",
      reply: e.final ? "Agent 回复" : "Agent 消息",
      skill: "Skill · " + e.name,
      shell:
        Array.isArray(e.commands) && e.commands.length
          ? (e.name || "终端") + " · " + e.commands.filter((x) => typeof x === "string").join(" · ")
          : e.name || "终端",
      call: cli?.command || e.name || "CLI",
      mcp: "MCP · " + e.name,
      verify: e.source === "manual" ? "人工核验" : "业务回查",
      error: "采集异常",
    };
    const attrs = {
      taskId: t.id,
      eventId: e.eventId,
      event: e.kind,
      source: e.source,
      turnId: e.turnId,
      link: e.link,
      expected: e.expected,
      exitCode: e.exitCode,
      missing: e.missing,
      checks: cli?.checks,
      resultReceived: e.phase ? !!result : undefined,
    };
    spans.push({
      ...base,
      spanId: id("event-" + e.eventId),
      parentSpanId: (e.kind === "call" && e.actionId && shells.get(e.actionId)) || taskId,
      kind: ["user", "reply", "error"].includes(e.kind) ? "other" : "tool",
      name: names[e.kind].slice(0, 256),
      startTime: time(e.at),
      endTime: finish,
      status:
        (result?.output as { reportedOk?: boolean } | undefined)?.reportedOk === false
          ? "error"
          : cli
            ? status(cli.verdict === "pending" ? undefined : cli.verdict === "pass")
            : e.kind === "error"
              ? "error"
              : status(result?.ok ?? e.ok),
      input: preview(e.kind === "user" ? e.text : e.args),
      output: preview(e.kind === "reply" ? e.text : (result?.output ?? e.output ?? e.text)),
      attributes: JSON.parse(JSON.stringify(attrs)),
    });
  }
  const first = events
    .find((e) => e.kind === "user")
    ?.text?.replace(/<\/?user_query>/g, "")
    .trim();
  const current = s?.verdict;
  const task: Span = {
    ...base,
    spanId: taskId,
    parentSpanId: traceId.slice(0, 16),
    kind: "chain",
    name: first?.replace(/\s+/g, " ").slice(0, 80) || "会话任务",
    status: status(current && current !== "pending" ? current === "pass" : undefined),
    startTime,
    endTime,
    attributes: {
      taskId: t.id,
      event: "task",
      verdict: current ?? "running",
      process: s?.process ?? null,
      revision: s?.revision ?? 0,
      complete: s?.complete ?? false,
    },
  };
  if (s)
    spans.push({
      ...base,
      spanId: id("score"),
      parentSpanId: taskId,
      kind: "other",
      name: "自动评测 · " + labels[s.verdict],
      startTime: endTime,
      endTime,
      status: task.status,
      attributes: { taskId: t.id, event: "score", revision: s.revision ?? 0 },
      output: preview({
        verdict: s.verdict,
        execution: s.session?.execution,
        process: s.process,
        reasons: s.reasons,
        missing: s.missing,
        linked: s.session?.linked,
        unlinked: s.session?.unlinked,
        skillMatch: s.session?.skillMatch,
        recovered: s.recovered,
        business: s.session?.business,
        evidenceNotes: s.session?.evidenceNotes,
        retries:
          s.session?.retries ??
          s.session?.hostChecks?.flatMap((c, i) => (c.retry ? [{ from: i + 1, to: c.retry }] : [])),
      }),
    });
  return [task, ...spans];
}

// Preserve whole task branches when bounds are exceeded. The Lab retains all source events.
export function sessionTree(traceId: string, session: string, nodes: Span[]): Span[] {
  const tasks = nodes
    .filter((n) => n.attributes?.event === "task")
    .sort((a, b) => a.startTime - b.startTime || a.spanId.localeCompare(b.spanId));
  const head = tasks[0],
    last = tasks.at(-1)!;
  const root: Span = {
    traceId,
    spanId: traceId.slice(0, 16),
    name: head.agent + " · " + head.name,
    agent: head.agent,
    environment: head.environment,
    version: last.version,
    kind: "agent",
    status: tasks.some((t) => t.status === "error")
      ? "error"
      : tasks.every((t) => t.status === "ok")
        ? "ok"
        : "unset",
    startTime: head.startTime,
    endTime: tasks.reduce((n, t) => Math.max(n, t.endTime), 0),
    attributes: {
      session,
      tasks: tasks.length,
      usageAvailable: false,
      passed: tasks.filter((t) => t.status === "ok").length,
      failed: tasks.filter((t) => t.status === "error").length,
      pending: tasks.filter((t) => t.status === "unset").length,
    },
  };
  const result = [root];
  const included = new Set<string>();
  let bytes = 4096;
  function add(n: Span) {
    const size = Buffer.byteLength(JSON.stringify(n)) + 1;
    if (result.length >= 2000 || bytes + size > 8 * 1024 ** 2) return;
    bytes += size;
    included.add(n.spanId);
    result.push(n);
  }
  for (const task of tasks.slice(-1999)) add(task);
  // Topological selection avoids dangling parents when an oversized detail is omitted.
  for (const kind of ["score", "shell", "other"]) {
    for (const n of nodes) {
      const event = n.attributes?.event;
      if (event === "task" || !n.parentSpanId || !included.has(n.parentSpanId)) continue;
      if ((event === "score" || event === "shell" ? event : "other") === kind) add(n);
    }
  }
  if (result.length <= nodes.length) root.attributes!.omitted = nodes.length + 1 - result.length;
  const error = graphError(result);
  if (error) throw Error(error);
  return result;
}

async function saveTree(
  db: PoolClient,
  space: string,
  host: string,
  session: string,
  additions: Span[],
  replace?: string,
) {
  const id = sessionTraceId(space, host, session);
  await db.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))", [space + ":" + id]);
  const {
    rows: [old],
  } = await db.query<StoredTrace>(
    "SELECT summary,spans,archive_key,session_key FROM ek_traces WHERE space=$1 AND id=$2 FOR UPDATE",
    [space, id],
  );
  if (old && old.session_key !== session) throw Error("Trace ID 已由其他来源使用");
  const prior = old && replace ? await readSpans(space, id, old) : [];
  const nodes = prior.filter((n) => n.parentSpanId && n.attributes?.taskId !== replace);
  const spans = sessionTree(id, session, [...nodes, ...additions]);
  if (prior[0]?.attributes?.omitted) {
    spans[0].attributes!.omitted = true;
  }
  await db.query(
    `INSERT INTO ek_traces(space,id,summary,spans,session_key) VALUES($1,$2,$3,$4,$5)
    ON CONFLICT(space,id) DO UPDATE SET summary=excluded.summary,spans=excluded.spans,
    updated=now(),archive_key=NULL,archive_bytes=0`,
    [space, id, summarizeTrace(spans), JSON.stringify(spans), session],
  );
  if (old?.archive_key)
    await db.query("INSERT INTO ek_retired(space,key) VALUES($1,$2) ON CONFLICT DO NOTHING", [
      space,
      old.archive_key,
    ]);
  return id;
}

export async function updateSessionTrace(
  db: PoolClient,
  space: string,
  task: Task,
  events: LabEvent[],
) {
  const { host, session } = task.spec;
  if (!session || !events.length) return;
  const traceId = sessionTraceId(space, host, session);
  return saveTree(db, space, host, session, taskSpans(traceId, task, events), task.id);
}

// Rebuild from existing evidence under the same task locks as ingestion, including archived events.
export async function rebuildSession(space: string, host: string, session: string) {
  return transaction(async (db) => {
    const { rows } = await db.query<Task>(
      `SELECT id,spec,summary FROM ek_lab_tasks
      WHERE space=$1 AND spec ? 'session' AND spec->>'session'=$2 AND spec->>'host'=$3
      ORDER BY id FOR UPDATE`,
      [space, session, host],
    );
    const id = sessionTraceId(space, host, session);
    const branches: Span[] = [];
    for (const t of rows) {
      const { events } = await readEvents(db, space, t.id);
      if (events.length) branches.push(...taskSpans(id, t, events));
    }
    if (!branches.length) throw Error("没有可用的会话事件");
    return saveTree(db, space, host, session, branches);
  });
}

export async function backfillSessions() {
  const { rows } = await storage().db.query(`SELECT DISTINCT t.space,t.spec->>'host' AS host,
    t.spec->>'session' AS sid FROM ek_lab_tasks t WHERE t.spec ? 'session' AND NOT EXISTS
    (SELECT 1 FROM ek_traces x WHERE x.space=t.space AND x.session_key=t.spec->>'session')`);
  for (const row of rows) await rebuildSession(row.space, row.host, row.sid);
  return rows.length;
}
