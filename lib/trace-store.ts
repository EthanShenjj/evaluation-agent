import { isDeepStrictEqual } from "node:util";
import { readCompressed, storage, transaction } from "./storage";
import { redact } from "./redact";
import { getRedactionSalt } from "./projects";
import { graphError, summarizeTrace, type Span, type TraceSummary } from "./tracing";

export class TraceError extends Error {}

export type StoredTrace = { spans: Span[]; archive_key: string | null; summary: TraceSummary; session_key?: string | null };
export async function readSpans(space: string, id: string, row: StoredTrace) {
  if (!row.archive_key) return row.spans;
  if (!row.archive_key.startsWith(space + "/inbox/" + id + "/")) throw Error("归档路径无效");
  const spans = await readCompressed<Span[]>(row.archive_key);
  if (!Array.isArray(spans) || spans.length !== row.summary.count || spans.some((s) => s.traceId !== id))
    throw Error("归档轨迹不完整");
  return spans;
}
function sanitized(s: Span, space: string, salt: string): Span {
  // Correlation ids must survive text redaction (including all-numeric span IDs).
  const { traceId, spanId, parentSpanId, ...content } = s;
  return { ...redact(content, space, salt), traceId, spanId, ...(parentSpanId ? { parentSpanId } : {}) };
}

// Lock in trace ID order so concurrent exporters cannot overwrite sibling spans.
export async function ingest(space: string, batch: Span[]) {
  const salt = await getRedactionSalt(space);
  const groups = new Map<string, Span[]>();
  for (const s of batch) {
    const group = groups.get(s.traceId) ?? [];
    group.push(sanitized(s, space, salt));
    groups.set(s.traceId, group);
  }
  return transaction(async (db) => {
    let accepted = 0;
    for (const id of [...groups.keys()].sort()) {
      await db.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))", [space + ":" + id]);
      const { rows: [row] } = await db.query<StoredTrace>(
        "SELECT spans,summary,archive_key,session_key FROM ek_traces WHERE space=$1 AND id=$2 FOR UPDATE",
        [space, id],
      );
      if (row?.session_key) throw new TraceError("会话轨迹由评测事件维护，不能追加外部节点");
      const prior = row ? await readSpans(space, id, row) : [];
      const nodes = new Map(prior.map((s) => [s.spanId, sanitized(s, space, salt)]));
      for (const s of groups.get(id)!) {
        const old = nodes.get(s.spanId);
        if (old && !isDeepStrictEqual(old, s)) throw new TraceError("相同 Span ID 已有不同内容");
        nodes.set(s.spanId, s);
      }
      if (nodes.size === prior.length) continue;
      if (nodes.size > 2000) throw new TraceError("单个 Trace 最多 2000 个节点");
      const spans = [...nodes.values()].sort(
        (a, b) => a.startTime - b.startTime || a.spanId.localeCompare(b.spanId),
      );
      const error = graphError(spans);
      if (error) throw new TraceError(error);
      const json = JSON.stringify(spans);
      if (Buffer.byteLength(json) > 8 * 1024 * 1024) throw new TraceError("单个 Trace 超过 8 MiB");
      await db.query(
        `INSERT INTO ek_traces(space,id,summary,spans) VALUES($1,$2,$3,$4)
        ON CONFLICT(space,id) DO UPDATE SET summary=excluded.summary,spans=excluded.spans,
        updated=now(),archive_key=NULL,archive_bytes=0`,
        [space, id, summarizeTrace(spans), json],
      );
      if (row?.archive_key)
        await db.query("INSERT INTO ek_retired(space,key) VALUES($1,$2) ON CONFLICT DO NOTHING", [
          space, row.archive_key,
        ]);
      accepted += nodes.size - prior.length;
    }
    return { accepted, duplicates: batch.length - accepted, traceIds: [...groups.keys()] };
  });
}

export async function queryTraces(space: string, params: URLSearchParams) {
  const { db } = storage();
  const id = params.get("id")?.toLowerCase();
  if (id) {
    return transaction(async (client) => {
      const { rows: [row] } = await client.query<StoredTrace>(
        "SELECT summary,spans,archive_key,session_key FROM ek_traces WHERE space=$1 AND id=$2 FOR SHARE",
        [space, id],
      );
      if (!row) return;
      return { summary: row.summary, spans: await readSpans(space, id, row), session: row.session_key ?? undefined };
    });
  }
  const offset = Number(params.get("offset") ?? 0);
  if (!Number.isSafeInteger(offset) || offset < 0) throw new TraceError("分页位置无效");
  const { rows } = await db.query<{ summary: TraceSummary }>(
    `SELECT summary FROM ek_traces
    WHERE space=$1 AND ($2='' OR summary->>'environment'=$2)
    AND ($3='' OR strpos(lower(concat_ws(' ',id,summary->>'name',summary->>'agent',summary->>'version')),lower($3))>0)
    AND ($4='' OR summary->>'failed'=$4)
    AND ($6='' OR summary->>'agent'=$6)
    AND ($7='' OR summary->>'version'=$7)
    ORDER BY updated DESC,id DESC LIMIT 31 OFFSET $5`,
    [
      space,
      params.get("environment") || "",
      params.get("q")?.trim() || "",
      params.get("failed") || "",
      offset,
      params.get("agent") || "",
      params.get("version") || "",
    ],
  );
  return { items: rows.slice(0, 30).map((r) => r.summary), more: rows.length > 30 };
}
