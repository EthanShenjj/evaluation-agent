import { randomBytes } from "node:crypto";
import { z } from "zod";
import { digest, project, storage, transaction, type Project } from "./storage";
import {
  code,
  feedbackSchema,
  hour,
  combineChecks,
  type FeedbackEvent,
  type QualityPolicy,
} from "./quality";
import { dirty, lockSample, publish } from "./quality-results";

const manage = z
  .object({
    type: z.literal("manageFeedbackKey"),
    action: z.enum(["create", "replace", "revoke"]),
    source: code,
    suffix: z.string().length(8).optional(),
    types: z.array(feedbackSchema.shape.type).min(1).max(6).optional(),
  })
  .strict();
export async function feedbackKey(p: Project, body: unknown) {
  const a = manage.parse(body),
    token = "ekf_" + randomBytes(32).toString("hex");
  const space = p.id,
    source = a.source;
  const values = [
    space,
    source,
    digest(token),
    token.slice(-8),
    a.types ?? ["rating", "correction", "complaint", "handoff"],
  ];
  const result =
    a.action === "create"
      ? await storage().db.query(
          `INSERT INTO ek_feedback_keys(space,source,fingerprint,suffix,types) VALUES($1,$2,$3,$4,$5)
 ON CONFLICT(space,source) DO UPDATE SET fingerprint=$3,suffix=$4,types=$5,revoked=NULL WHERE ek_feedback_keys.revoked IS NOT NULL`,
          values,
        )
      : a.action === "replace"
        ? await storage().db.query(
            "UPDATE ek_feedback_keys SET fingerprint=$3,suffix=$4,types=$5 WHERE space=$1 AND source=$2 AND suffix=$6 AND revoked IS NULL",
            [...values, a.suffix],
          )
        : await storage().db.query(
            "UPDATE ek_feedback_keys SET fingerprint=NULL,revoked=$4 WHERE space=$1 AND source=$2 AND suffix=$3 AND revoked IS NULL",
            [space, source, a.suffix, Date.now()],
          );
  if (!result.rowCount) throw Error("来源已存在或密钥已变化，请刷新");
  return a.action === "revoke" ? {} : { token };
}
const response = (status: number) =>
  Response.json(
    status === 202
      ? { accepted: true }
      : {
          error:
            status === 401
              ? "反馈密钥无效或类型未授权"
              : status === 409
                ? "事件 ID 冲突"
                : status === 429
                  ? "反馈写入繁忙"
                  : status === 503
                    ? "暂时无法受理"
                    : "反馈格式或大小不符合要求",
        },
    { status, headers: { "Cache-Control": "no-store" } },
  );
export async function ingestFeedback(req: Request) {
  const token = /^Bearer (ekf_[a-f0-9]{64})$/.exec(req.headers.get("authorization") || "")?.[1];
  if (!token) return response(401);
  if (req.headers.get("content-type")?.split(";")[0] !== "application/json") return response(400);
  if (Number(req.headers.get("content-length")) > 8192) return response(413);
  let e: FeedbackEvent;
  try {
    const parts: Buffer[] = [];
    let n = 0;
    if (!req.body) return response(400);
    const reader = req.body.getReader();
    while (true) {
      const block = await reader.read();
      if (block.done) break;
      n += block.value.length;
      if (n > 8192) {
        await reader.cancel();
        return response(413);
      }
      parts.push(Buffer.from(block.value));
    }
    e = feedbackSchema.parse(JSON.parse(Buffer.concat(parts).toString("utf8")));
  } catch {
    return response(400);
  }
  try {
    const status = await transaction(async (db) => {
      const {
        rows: [key],
      } = await db.query(
        "SELECT space,source,types FROM ek_feedback_keys WHERE fingerprint=$1 AND revoked IS NULL AND space IN ($2,$3) FOR SHARE",
        [digest(token), project("local").id, project("demo").id],
      );
      if (!key || !key.types.includes(e.type)) return 401;
      const { space, source } = key;
      await db.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))", ["feedback" + space]);
      const existing = await db.query(
        "SELECT body=$4::jsonb same FROM ek_feedback_events WHERE space=$1 AND source=$2 AND event_id=$3",
        [space, source, e.eventId, e],
      );
      if (existing.rowCount) return existing.rows[0].same ? 202 : 409;
      const now = Date.now();
      const limit = await db.query(
        "SELECT (SELECT count(*) FROM ek_feedback_events WHERE space=$1 AND received>$2)>=600 OR (SELECT count(*) FROM ek_feedback_events WHERE space=$1 AND due IS NOT NULL)>=10000 busy",
        [space, now - 60000],
      );
      if (limit.rows[0].busy) return 429;
      if (e.replacesEventId) {
        const target = await db.query(
          "SELECT body,trace_id FROM ek_feedback_events WHERE space=$1 AND source=$2 AND event_id=$3",
          [space, source, e.replacesEventId],
        );
        const t = target.rows[0];
        if (
          t &&
          (t.trace_id !== e.traceId || t.body.type !== e.type || t.body.outcomeKey !== e.outcomeKey)
        )
          return 409;
      }
      await db.query(
        "INSERT INTO ek_feedback_events(space,source,event_id,trace_id,body,received,status,due) VALUES($1,$2,$3,$4,$5,$6,'waiting',$6)",
        [space, source, e.eventId, e.traceId, e, now],
      );
      return 202;
    });
    return response(status);
  } catch {
    return response(503);
  }
}
type Event = { source: string; body: FeedbackEvent; received: string; status: string };
export function currentFeedback(events: Event[]) {
  const ordered = events
    .slice()
    .sort(
      (a, b) =>
        a.body.occurredAt - b.body.occurredAt ||
        a.source.localeCompare(b.source) ||
        a.body.eventId.localeCompare(b.body.eventId),
    );
  // A replacement can arrive before its target and have the same timestamp.
  // Resolve chains from actual records, never activate an orphan or a cycle.
  const next = new Map<string, Event>();
  for (const row of ordered)
    if (row.body.replacesEventId) next.set(row.source + "/" + row.body.replacesEventId, row);
  const leaves = new Set<Event>();
  for (const row of ordered) {
    if (row.body.action !== "record") continue;
    let current: Event | undefined = row;
    while (current && current.body.action !== "retract") {
      const child = next.get(row.source + "/" + current.body.eventId);
      if (!child) leaves.add(current);
      current = child;
    }
  }
  return Object.fromEntries(
    ordered.filter((row) => leaves.has(row)).map(({ body: e }) => [e.type, e.value ?? true]),
  );
}
export async function processFeedback(p: Project, now = Date.now()) {
  const space = p.id;
  const pending = await storage().db.query(
    "SELECT trace_id FROM ek_feedback_events WHERE space=$1 AND due<=$2 ORDER BY due LIMIT 40",
    [space, now],
  );
  for (const traceId of new Set<string>(pending.rows.map((x) => x.trace_id))) {
    await transaction(async (db) => {
      const s = await lockSample(db, space, traceId);
      const { rows: events } = await db.query<Event>(
        "SELECT source,body,received,status FROM ek_feedback_events WHERE space=$1 AND trace_id=$2 ORDER BY received,event_id FOR UPDATE",
        [space, traceId],
      );
      const {
        rows: [v],
      } =
        s?.valid && !s.cleaned
          ? await db.query(
              `SELECT v.config,t.spans FROM ek_quality_versions v JOIN ek_traces t ON t.space=v.space AND t.id=$3 WHERE v.space=$1 AND v.id=$2`,
              [space, s.version_id, traceId],
            )
          : { rows: [] };
      const c: QualityPolicy = v?.config;
      const rootEnd = v?.spans.find((x: { parentSpanId?: string }) => !x.parentSpanId)?.endMs;
      const byId = new Map(events.map((x) => [x.source + "/" + x.body.eventId, x]));
      const valid: Event[] = [];
      for (const row of events) {
        const { body: e, source } = row;
        let status = row.status;
        if (status === "waiting") {
          const target = e.replacesEventId ? byId.get(source + "/" + e.replacesEventId) : undefined;
          if (now - Number(row.received) > 24 * hour) status = "expired";
          else if (c && s && rootEnd != null && (!e.replacesEventId || target)) {
            if (e.occurredAt < rootEnd - 300000 || e.occurredAt > Number(row.received) + 300000)
              status = "clock";
            else if (
              e.occurredAt > rootEnd + c.feedbackHours * hour ||
              now - Number(s.at) > 720 * hour
            )
              status = "late";
            else if (
              e.type === "outcome" &&
              (c.outcomeKey !== e.outcomeKey || c.outcomeSource !== source)
            )
              status = "excluded";
            else if (
              target &&
              (target.body.type !== e.type ||
                target.body.outcomeKey !== e.outcomeKey ||
                target.body.occurredAt > e.occurredAt)
            )
              status = "conflict";
            else status = "linked";
          }
          await db.query(
            "UPDATE ek_feedback_events SET status=$4,due=$5 WHERE space=$1 AND source=$2 AND event_id=$3",
            [space, source, e.eventId, status, status === "waiting" ? now + 15000 : null],
          );
        }
        if (status === "linked") valid.push(row);
      }
      if (!c || !s) return;
      const signals = currentFeedback(valid);
      await db.query("UPDATE ek_quality_samples SET signals=$3 WHERE space=$1 AND trace_id=$2", [
        space,
        traceId,
        signals,
      ]);
      const negative = valid.some(
        ({ body: e }) =>
          e.action !== "retract" &&
          (["complaint", "correction"].includes(e.type) ||
            e.value === "down" ||
            e.value === "failed"),
      );
      const d = s.decision;
      if (negative && !d.feedback) {
        d.feedback = true;
        if (!d.selected) {
          d.selected = true;
          d.state = combineChecks(d.checks);
          if (c.judge) {
            d.judge = { state: "unknown", reason: "反馈加查未授权外发" };
            if (c.judge.mode === "must" && d.state !== "fail") d.state = "unknown";
          }
        }
        await publish(db, s, d, now);
      } else await dirty(db, s);
    });
  }
  return !!pending.rowCount;
}
