import { randomUUID } from "node:crypto";
import { z } from "zod";
import { project, storage, digest, type Project } from "./storage";
import { seal, unseal } from "./vault";
import { saveTraces } from "./trace-store";
import type { TraceSpan } from "./traces";

const base = z
  .string()
  .trim()
  .max(1024)
  .url()
  .refine((value) => {
    const u = new URL(value);
    return (
      !u.search &&
      !u.hash &&
      !u.username &&
      !u.password &&
      (u.protocol === "https:" ||
        (u.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(u.hostname)))
    );
  }, "使用 HTTPS 或本机 HTTP 地址，不含查询参数和凭据")
  .transform((v) => v.replace(/\/+$/, ""));
const connection = z.object({
  name: z.string().trim().min(1).max(128),
  url: base,
  apiKey: z
    .string()
    .trim()
    .regex(/^[!-~]{1,4096}$/),
  capture: z.boolean().default(false),
});
type Config = z.infer<typeof connection> & { id: string; space: string };
type Row = Omit<Config, "apiKey"> & { secret: Buffer };
const binding = (c: Row | Config) => Buffer.from(JSON.stringify(["dify", c.space, c.id, c.url]));
const identifier = z.string().regex(/^[a-zA-Z0-9_-]{1,160}$/);
const runSchema = z.object({
  id: identifier,
  status: z.string(),
  created_at: z.number().nonnegative(),
  elapsed_time: z.number().nonnegative().nullish(),
  finished_at: z.number().nullish(),
  total_tokens: z.number().int().nonnegative().nullish(),
  total_steps: z.number().int().nullish(),
  version: z.string().nullish(),
  error: z.string().nullish(),
});
const logs = z.object({
  data: z
    .array(
      z.object({
        workflow_run: runSchema.nullish(),
        created_by_end_user: z.object({ session_id: z.string().nullish() }).nullish(),
      }),
    )
    .max(100),
});
type Run = z.infer<typeof runSchema>;
type Subscription = { connection: string; controller: AbortController };
const runtime = globalThis as typeof globalThis & {
  evalkitDify?: NodeJS.Timeout;
  evalkitStreams?: Map<string, Subscription>;
};
const live = (runtime.evalkitStreams ??= new Map<string, Subscription>());
const auth = (c: Config) => ({ Authorization: "Bearer " + c.apiKey });
const traceId = (c: Config, id: string) => digest(c.id + "/" + id).slice(0, 32);
const rootId = (id: string) => digest("root/" + id).slice(0, 16);
function status(s: string): TraceSpan["status"] {
  switch (s) {
    case "running":
    case "pending":
      return "running";
    case "paused":
      return "paused";
    case "succeeded":
    case "success":
      return "success";
    case "failed":
    case "error":
    case "exception":
    case "partial-succeeded":
      return "error";
    case "stopped":
    case "cancelled":
      return "cancelled";
    default:
      return "unset";
  }
}

async function recent(c: Config) {
  try {
    const res = await fetch(c.url + "/workflows/logs?page=1&limit=50", {
      headers: auth(c),
      signal: AbortSignal.timeout(6500),
      redirect: "error",
      cache: "no-store",
    });
    if (!res.ok) throw Error();
    return logs.parse(await res.json()).data;
  } catch {
    throw Error("无法读取 Dify Workflow 日志，请检查服务地址、应用密钥及接口权限");
  }
}

function root(c: Config, r: Run): TraceSpan {
  const state = status(r.status);
  const startMs = r.created_at * 1000;
  const endMs =
    state === "running" || state === "paused"
      ? undefined
      : Math.max(
          startMs,
          r.elapsed_time != null
            ? startMs + r.elapsed_time * 1000
            : (r.finished_at ?? r.created_at) * 1000,
        );
  return {
    spanId: rootId(r.id),
    agent: c.name,
    name: c.name,
    platform: "Dify",
    type: "agent",
    sourceRunId: r.id,
    startMs,
    endMs,
    status: state,
    revision: Date.now(),
    version: r.version || undefined,
    error: r.error ? (c.capture ? r.error.slice(0, 16000) : "Dify 工作流异常") : undefined,
    totalTokens: endMs != null ? (r.total_tokens ?? undefined) : undefined,
    partial: true,
    attributes: { "dify.status": r.status, "dify.total_steps": r.total_steps ?? null },
  };
}
const mapping: Record<string, TraceSpan["type"]> = {
  llm: "llm",
  tool: "tool",
  agent: "agent",
  "knowledge-retrieval": "retrieval",
  "question-classifier": "llm",
  "parameter-extractor": "llm",
  rerank: "rerank",
};
const eventSchema = z.object({
  event: z.string(),
  workflow_run_id: z.string().optional(),
  data: z
    .object({
      id: z.string().optional(),
      node_id: z.string().optional(),
      title: z.string().optional(),
      node_type: z.string().optional(),
      status: z.string().optional(),
      created_at: z.number().optional(),
      elapsed_time: z.number().nullish(),
      finished_at: z.number().nullish(),
      total_tokens: z.number().nullish(),
      total_steps: z.number().nullish(),
      error: z.string().nullish(),
      inputs: z.unknown().optional(),
      outputs: z.unknown().optional(),
      execution_metadata: z
        .object({
          total_tokens: z.number().nullish(),
          total_price: z.union([z.number(), z.string()]).nullish(),
          currency: z.string().nullish(),
        })
        .nullish(),
    })
    .optional(),
});
async function follow(c: Config, run: Run, user: string, signal: AbortSignal) {
  const params = new URLSearchParams({
    user,
    include_state_snapshot: "true",
    continue_on_pause: "true",
  });
  const res = await fetch(c.url + "/workflow/" + run.id + "/events?" + params, {
    headers: { ...auth(c), Accept: "text/event-stream" },
    signal,
    cache: "no-store",
    redirect: "error",
  });
  if (!res.ok || !res.body || !res.headers.get("content-type")?.includes("text/event-stream"))
    throw Error();
  const id = traceId(c, run.id);
  const { rows } = await storage().db.query<{ spans: TraceSpan[] }>(
    "SELECT spans FROM ek_traces WHERE space=$1 AND id=$2",
    [c.space, id],
  );
  const steps = new Map(rows[0]?.spans.map((s) => [s.spanId, s]));
  const main = root(c, run);
  let buffer = "";
  const decoder = new TextDecoder();
  for await (const bytes of res.body as unknown as AsyncIterable<Uint8Array>) {
    buffer += decoder.decode(bytes, { stream: true });
    if (buffer.length > 4194304) throw Error();
    const blocks = buffer.split(/\r?\n\r?\n/);
    buffer = blocks.pop()!;
    for (const block of blocks) {
      const line = block
        .split(/\r?\n/)
        .filter((v) => v.startsWith("data:"))
        .map((v) => v.slice(5).trimStart())
        .join("\n");
      if (!line || line === "[DONE]") continue;
      const decoded = JSON.parse(line);
      if (
        ![
          "node_started",
          "node_finished",
          "workflow_finished",
          "workflow_paused",
          "workflow_started",
        ].includes(decoded?.event)
      )
        continue;
      const { event, data: d, workflow_run_id } = eventSchema.parse(decoded);
      if (!d || (workflow_run_id && workflow_run_id !== run.id)) continue;
      let step: TraceSpan;
      if (event === "node_started" || event === "node_finished") {
        if (!d.id) continue;
        const sid = digest("node/" + d.id).slice(0, 16);
        const old = steps.get(sid);
        if (old?.endMs != null) continue;
        const startMs = old?.startMs ?? (d.created_at != null ? d.created_at * 1000 : Date.now());
        const end = event === "node_finished";
        const usage = d.execution_metadata;
        const price =
          usage?.currency === "USD" && usage.total_price != null
            ? Number(usage.total_price)
            : undefined;
        step = {
          parentSpanId: main.spanId,
          spanId: sid,
          type:
            old?.type ??
            (d.node_type && Object.hasOwn(mapping, d.node_type) ? mapping[d.node_type] : "custom"),
          name: old?.name ?? (d.title || d.node_id || d.id).slice(0, 512),
          startMs,
          status: end ? status(d.status ?? "unset") : "running",
          revision: Date.now(),
          endMs: end
            ? Math.max(
                startMs,
                d.elapsed_time != null
                  ? startMs + d.elapsed_time * 1000
                  : (d.finished_at ?? Date.now() / 1000) * 1000,
              )
            : undefined,
          input: c.capture ? (d.inputs ?? old?.input) : undefined,
          output: c.capture ? d.outputs : undefined,
          error: d.error ? (c.capture ? d.error.slice(0, 16000) : "Dify 节点异常") : undefined,
          attributes: {
            "dify.node_id": d.node_id,
            "dify.execution_id": d.id,
            "dify.node_type": d.node_type,
          },
          totalTokens: usage?.total_tokens ?? undefined,
          costUsd: price,
          agent: c.name,
          platform: "Dify",
        };
      } else if (
        event === "workflow_finished" ||
        event === "workflow_paused" ||
        event === "workflow_started"
      ) {
        step = root(c, {
          ...run,
          ...d,
          id: run.id,
          created_at: run.created_at,
          status:
            event === "workflow_finished"
              ? (d.status ?? "unset")
              : event === "workflow_paused"
                ? "paused"
                : "running",
        });
        step.input = c.capture ? (d.inputs ?? steps.get(main.spanId)?.input) : undefined;
        step.output = c.capture ? d.outputs : undefined;
        const completed = [...steps.values()].filter(
          (v) => v.parentSpanId === main.spanId && v.endMs != null,
        ).length;
        step.partial =
          event === "workflow_finished" &&
          (completed === 0 || (d.total_steps != null && completed < d.total_steps));
      } else continue;
      if (signal.aborted) return;
      const previous = steps.get(step.spanId);
      if (previous?.revision != null)
        step.revision = Math.max(previous.revision + 1, step.revision ?? 0);
      steps.set(step.spanId, step);
      const updates = [step];
      // Reattached streams may begin at a node snapshot, without workflow_started.
      const current = steps.get(main.spanId);
      if (step.parentSpanId && current?.partial && current.endMs == null) {
        const attached = {
          ...current,
          partial: false,
          revision: Math.max(Date.now(), (current.revision ?? 0) + 1),
        };
        steps.set(main.spanId, attached);
        updates.push(attached);
      }
      await saveTraces(c.space, [{ traceId: id, spans: updates }]);
      if (event === "workflow_finished") return;
    }
  }
}

async function sync(c: Config, data: Awaited<ReturnType<typeof recent>>) {
  const runs = data.flatMap((entry) =>
    entry.workflow_run
      ? [{ run: entry.workflow_run, user: entry.created_by_end_user?.session_id }]
      : [],
  );
  const ids = runs.map((x) => traceId(c, x.run.id));
  const { rows } = await storage().db.query(
    "SELECT id,summary FROM ek_traces WHERE space=$1 AND id=ANY($2::text[])",
    [c.space, ids],
  );
  const known = new Map(rows.map((r) => [r.id, r.summary]));
  for (const { run, user } of runs) {
    const id = traceId(c, run.id);
    const prior = known.get(id);
    if (prior && !["running", "paused"].includes(prior.status)) continue;
    const step = root(c, run);
    if (prior && prior.status === step.status) {
      if (prior.status === "running") await saveTraces(c.space, [{ traceId: id, heartbeat: true }]);
    } else {
      // A dropped final event must not leave the UI running after the log has closed.
      if (step.endMs != null) live.get(id)?.controller.abort();
      await saveTraces(c.space, [{ traceId: id, spans: [step] }]);
    }
    if (step.endMs != null || !user || live.has(id) || live.size >= 12) continue;
    const abort = new AbortController();
    live.set(id, { connection: c.id, controller: abort });
    const signal = AbortSignal.any([abort.signal, AbortSignal.timeout(90000)]);
    void follow(c, run, user, signal)
      .catch(() => {
        // Logs remain authoritative. Reconnect using the state snapshot on the next poll.
      })
      .finally(() => {
        abort.abort();
        live.delete(id);
      });
  }
}

export async function difyConnections(p: Project) {
  const { rows } = await storage().db.query(
    "SELECT id,name,url,capture,checked::float8,problem FROM ek_dify WHERE space=$1 ORDER BY name",
    [p.id],
  );
  return rows;
}
export async function difyCommand(p: Project, body: unknown) {
  const action = z
    .object({ action: z.enum(["connect", "disconnect"]), id: z.uuid().optional() })
    .parse(body);
  if (action.action === "disconnect") {
    const deleted = await storage().db.query("DELETE FROM ek_dify WHERE space=$1 AND id=$2", [
      p.id,
      z.uuid().parse(action.id),
    ]);
    if (deleted.rowCount)
      for (const stream of live.values())
        if (stream.connection === action.id) stream.controller.abort();
  } else {
    const c = { ...connection.parse(body), space: p.id, id: randomUUID() };
    const rows = await recent(c);
    const secret = seal(p.dir, binding(c), c.apiKey);
    const added = await storage().db.query(
      "INSERT INTO ek_dify(space,id,name,url,secret,capture,checked) VALUES($1,$2,$3,$4,$5,$6,$7) ON CONFLICT DO NOTHING",
      [p.id, c.id, c.name, c.url, secret, c.capture, Date.now()],
    );
    if (!added.rowCount) throw Error("该连接名称已存在");
    try {
      await sync(c, rows);
    } catch {
      await storage().db.query("UPDATE ek_dify SET problem=$3 WHERE space=$1 AND id=$2", [
        c.space,
        c.id,
        "部分运行未同步，将自动重试",
      ]);
    }
  }
  return difyConnections(p);
}

export function startDify() {
  if (runtime.evalkitDify) return;
  let busy = false;
  async function tick() {
    if (busy) return;
    busy = true;
    try {
      const db = storage().db;
      const spaces = [project("demo"), project("local")];
      const { rows } = await db.query<Row>("SELECT * FROM ek_dify WHERE space=ANY($1::text[])", [
        spaces.map((p) => p.id),
      ]);
      for (const stream of live.values())
        if (!rows.some((row) => row.id === stream.connection)) stream.controller.abort();
      await Promise.all(
        rows.map(async (row) => {
          const p = spaces.find((s) => s.id === row.space)!;
          let problem = null;
          try {
            const c = { ...row, apiKey: unseal(p.dir, binding(row), row.secret) };
            const entries = await recent(c);
            if (
              (await db.query("SELECT 1 FROM ek_dify WHERE id=$1 AND space=$2", [row.id, p.id]))
                .rowCount
            )
              await sync(c, entries);
          } catch {
            problem = "同步失败，请检查 Dify 服务、应用权限和密钥";
          }
          await db.query("UPDATE ek_dify SET checked=$3,problem=$4 WHERE space=$1 AND id=$2", [
            p.id,
            row.id,
            Date.now(),
            problem,
          ]);
        }),
      );
    } catch {
      /* storage:up may still be installing the schema */
    } finally {
      busy = false;
    }
  }
  runtime.evalkitDify = setInterval(tick, 5000);
  runtime.evalkitDify.unref();
}
