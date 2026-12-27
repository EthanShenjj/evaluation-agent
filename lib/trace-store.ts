import { randomBytes } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { digest, project, storage, transaction } from "./storage";
import { secretField } from "./issue-redaction";
import {
  spanLabels,
  spanTree,
  statusLabels,
  summarizeTrace,
  type TraceSpan,
  type TracePage,
} from "./traces";

export class TraceInputError extends Error {}
const label = z.string().trim().min(1).max(512);
const id = (length: number) =>
  z
    .string()
    .regex(new RegExp("^(?!0+$)[a-fA-F0-9]{" + length + "}$"))
    .toLowerCase();
const traceId = id(32),
  spanId = id(16);
const time = z.number().min(0).max(8640000000000000);
const count = z.int().nonnegative();
const context = z.object({
  agent: label.optional(),
  version: label.optional(),
  platform: label.optional(),
  sessionId: label.optional(),
  sourceRunId: label.optional(),
  partial: z.boolean().optional(),
});
const attrs = z.record(z.string().max(1024), z.unknown());
const step = context
  .extend({
    spanId,
    parentSpanId: spanId.optional(),
    name: label,
    type: z.enum(Object.keys(spanLabels) as (keyof typeof spanLabels)[]),
    status: z.enum(["running", "paused", "success", "error", "cancelled", "unset"]),
    revision: count.optional(),
    startMs: time,
    endMs: time.optional(),
    input: z.unknown().optional(),
    output: z.unknown().optional(),
    model: label.optional(),
    error: z.string().max(32000).optional(),
    inputTokens: count.optional(),
    outputTokens: count.optional(),
    totalTokens: count.optional(),
    costUsd: z.number().nonnegative().max(1e12).optional(),
    attributes: attrs.optional(),
    events: z
      .array(z.object({ name: label, timeMs: time, attributes: attrs.optional() }).strict())
      .max(1024)
      .optional(),
  })
  .strict()
  .refine(
    (s) =>
      s.spanId !== s.parentSpanId &&
      (s.status === "running" || s.status === "paused"
        ? s.endMs == null
        : s.endMs != null && s.endMs >= s.startMs),
  );
export const traceBatch = context
  .extend({ traceId, spans: z.array(step).min(1).max(1024) })
  .strict();
export const MAX_BYTES = 4 * 1024 * 1024;

export async function traceKey(space: string, command: unknown) {
  const { action, suffix } = z
    .object({
      action: z.enum(["create", "replace", "revoke"]),
      suffix: z.string().length(8).optional(),
    })
    .parse(command);
  const token = "ek_" + randomBytes(32).toString("hex");
  const db = storage().db;
  const result =
    action === "create"
      ? await db.query(
          "INSERT INTO ek_trace_keys(space,fingerprint,suffix) VALUES($1,$2,$3) ON CONFLICT DO NOTHING",
          [space, digest(token), token.slice(-8)],
        )
      : action === "replace"
        ? await db.query(
            "UPDATE ek_trace_keys SET fingerprint=$3,suffix=$4 WHERE space=$1 AND suffix=$2",
            [space, suffix, digest(token), token.slice(-8)],
          )
        : await db.query("DELETE FROM ek_trace_keys WHERE space=$1 AND suffix=$2", [space, suffix]);
  if (!result.rowCount) throw Error("采集密钥已变化，请重新打开接入面板");
  return action === "revoke" ? {} : { token };
}

export async function authenticatedSpace(token: string) {
  if (!/^ek_[a-f0-9]{64}$/.test(token)) return;
  const { rows } = await storage().db.query(
    "SELECT space FROM ek_trace_keys WHERE fingerprint=$1 AND space IN ($2,$3)",
    [digest(token), project("local").id, project("demo").id],
  );
  return rows[0]?.space as string | undefined;
}

export function sanitize(value: unknown, depth = 0): unknown {
  if (depth > 32) throw new TraceInputError("字段嵌套超过 32 层");
  if (typeof value === "string") {
    return value
      .replaceAll("\0", "�")
      .replace(/ekf?_[a-f0-9]{64}|Bearer\s+[\w.+\/=~-]+/gi, "[REDACTED]");
  }
  if (Array.isArray(value)) return value.map((v) => sanitize(v, depth + 1));
  if (value && typeof value === "object")
    return Object.fromEntries(
      Object.entries(value)
        .filter(([, v]) => v !== undefined)
        .map(([k, v]) => [
          k.replaceAll("\0", "�"),
          secretField(k) ? "[REDACTED]" : sanitize(v, depth + 1),
        ]),
    );
  return value;
}

export const STALE_MS = 45000;
const beat = z.object({ traceId, heartbeat: z.literal(true) }).strict();
export async function saveTraces(space: string, batches: unknown[]) {
  if (batches.length === 1 && (batches[0] as { heartbeat?: boolean })?.heartbeat) {
    const { traceId: id } = beat.parse(batches[0]);
    await storage().db.query(
      `UPDATE ek_traces SET summary=jsonb_set(summary,'{lastSeen}',to_jsonb($3::bigint))
      WHERE space=$1 AND id=$2 AND summary->>'status'='running'`,
      [space, id, Date.now()],
    );
    return { traces: 1, spans: 0 };
  }
  const groups = new Map<string, TraceSpan[]>();
  let count = 0;
  for (const batch of batches) {
    const { traceId, spans, ...defaults } = traceBatch.parse(sanitize(batch));
    if (!groups.has(traceId)) groups.set(traceId, []);
    const group = groups.get(traceId)!;
    for (const span of spans) group.push({ ...defaults, ...span });
    count += spans.length;
    if (count > 1024 || groups.size > 256)
      throw new TraceInputError("单次上报最多 256 条链路、1024 个步骤");
  }
  await transaction(async (db) => {
    // Same trace can arrive in different batches and in any order. Lock new IDs too.
    for (const traceId of [...groups.keys()].sort()) {
      await db.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))", [space + traceId]);
      const { rows } = await db.query<{ spans: TraceSpan[] }>(
        "SELECT spans FROM ek_traces WHERE space=$1 AND id=$2",
        [space, traceId],
      );
      // Legacy rows may predate the current redaction rules.
      const old = sanitize(rows[0]?.spans ?? []) as TraceSpan[];
      const byId = new Map(old.map((s) => [s.spanId, s]));
      let changed = false;
      for (const span of groups.get(traceId)!) {
        const prior = byId.get(span.spanId);
        if (prior) {
          if (isDeepStrictEqual(prior, span)) continue;
          if (
            prior.startMs !== span.startMs ||
            prior.parentSpanId !== span.parentSpanId ||
            prior.type !== span.type ||
            prior.name !== span.name
          )
            throw new TraceInputError("步骤身份冲突");
          // Retries can cross a finish notification. A finished span is immutable.
          if (prior.endMs != null) {
            if (span.endMs == null) continue;
            throw new TraceInputError("已结束的步骤不可覆盖");
          }
          if (span.endMs == null && (span.revision ?? 0) <= (prior.revision ?? 0)) continue;
        }
        changed = true;
        byId.set(span.spanId, span);
      }
      if (!changed) continue;
      const spans = [...byId.values()].sort(
        (a, b) => a.startMs - b.startMs || a.spanId.localeCompare(b.spanId),
      );
      const encoded = JSON.stringify(spans);
      if (spans.length > 1024 || Buffer.byteLength(encoded) > MAX_BYTES)
        throw new TraceInputError("单条链路超过 1024 个步骤或 4 MiB");
      if (spanTree(spans).length !== spans.length)
        throw new TraceInputError("链路包含循环父子关系");
      const summary = summarizeTrace(traceId, spans);
      const now = (summary.lastSeen = Date.now());
      const terminal =
        summary.status !== "partial" && summary.status !== "running" && summary.status !== "paused";
      await db.query(
        `INSERT INTO ek_traces(space,id,started,summary,spans,q_first,q_changed,q_terminal,q_rev,q_due)
        VALUES($1,$2,$3,$4,$5,$6,$6,$7,1,$8)
        ON CONFLICT(space,id) DO UPDATE SET started=excluded.started,summary=excluded.summary,spans=excluded.spans,
        q_changed=$6,q_terminal=COALESCE(ek_traces.q_terminal,$7),q_rev=ek_traces.q_rev+1,q_owner=NULL,
        q_due=CASE WHEN ek_traces.q_first IS NOT NULL THEN LEAST($8,ek_traces.q_terminal+300000) END,
        q_reason=NULL`,
        [
          space,
          traceId,
          summary.startMs,
          summary,
          encoded,
          now,
          terminal ? now : null,
          now + 30000,
        ],
      );
    }
  });
  return { traces: groups.size, spans: count };
}

export async function traceQuery(space: string, p: URLSearchParams) {
  const { db } = storage();
  if (p.get("view") === "traceKey") {
    const { rows } = await db.query("SELECT suffix FROM ek_trace_keys WHERE space=$1", [space]);
    return rows[0] ?? {};
  }
  if (p.has("id")) {
    const { rows } = await db.query(
      "SELECT summary,spans FROM ek_traces WHERE space=$1 AND id=$2",
      [space, traceId.parse(p.get("id"))],
    );
    if (!rows.length) throw Error("在当前项目中找不到这条链路");
    const summary = rows[0].summary;
    if (summary.status === "running" && summary.lastSeen < Date.now() - STALE_MS)
      summary.status = "stale";
    return { ...summary, spans: sanitize(rows[0].spans) as TraceSpan[] };
  }
  const q = z
    .string()
    .trim()
    .max(512)
    .parse(p.get("q") ?? "");
  const state = z.enum(["", ...Object.keys(statusLabels)]).parse(p.get("status") ?? "");
  const platform = z
    .string()
    .max(512)
    .parse(p.get("platform") ?? "");
  const offset = z.coerce
    .number()
    .int()
    .min(0)
    .max(100000000)
    .parse(p.get("offset") ?? 0);
  const size = 25;
  const {
    rows: [page],
  } = await db.query<TracePage>(
    `
    WITH observed AS (
      SELECT id,started,CASE WHEN summary->>'status'='running' AND (summary->>'lastSeen')::bigint<$6
        THEN summary || '{"status":"stale"}'::jsonb ELSE summary END AS summary
        FROM ek_traces WHERE space=$1 AND ($7='' OR summary->>'platform'=$7) AND
        ($2='' OR strpos(lower(concat_ws(' ',id,summary->>'agent',summary->>'name',summary->>'version',
          summary->>'sessionId',summary->>'platform',summary->>'sourceRunId')),lower($2))>0)
    ), filtered AS (SELECT * FROM observed WHERE
        ($3='' OR CASE WHEN $3='partial' THEN (summary->>'partial')::boolean ELSE summary->>'status'=$3 END)
    )
    SELECT count(*)::int AS total, count(*) FILTER (WHERE summary->>'status'='error')::int AS failed,
      count(*) FILTER (WHERE summary->>'status'='running')::int AS running,
      percentile_cont(0.95) WITHIN GROUP (ORDER BY (summary->>'duration')::float8)
        FILTER (WHERE summary->>'status' IN ('success','error','cancelled','unset')) AS p95,
      sum((summary->>'tokens')::float8) AS tokens, count(*) > ($4::int+$5::int) AS more,
      coalesce((SELECT json_agg(summary) FROM (SELECT summary FROM filtered ORDER BY started DESC,id DESC LIMIT $5 OFFSET $4) r),'[]') AS rows
      FROM filtered`,
    [space, q, state, offset, size, Date.now() - STALE_MS, platform],
  );
  return page;
}
