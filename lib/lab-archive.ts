import { promisify } from "node:util";
import { gzip, gunzip } from "node:zlib";
import { randomUUID } from "node:crypto";
import { buffer } from "node:stream/consumers";
import type { PoolClient } from "pg";
import { bucket, digest, storage, transaction } from "./storage";
import type { LabEvent } from "./lab-types";
const zip = promisify(gzip),
  unzip = promisify(gunzip);
type Chunk = { object_key: string; sha: string; raw_bytes: number; seq: string; archived: boolean };
async function load(row: Chunk) {
  if (row.raw_bytes <= 0 || row.raw_bytes > 32 * 1024 * 1024) throw Error("证据体积无效");
  const body = await buffer(await storage().s3.getObject(bucket, row.object_key));
  if (digest(body) !== row.sha) throw Error("证据校验失败");
  const plain = await unzip(body, { maxOutputLength: row.raw_bytes });
  if (plain.length !== row.raw_bytes) throw Error("证据不完整");
  return plain;
}
async function save(space: string, task: string, raw: Buffer, cold: boolean) {
  const key = space + "/lab/" + (cold ? "archive/" : "hot/") + task + "/" + randomUUID() + ".gz";
  const data = await zip(raw, { level: cold ? 9 : 3 });
  const { s3 } = storage();
  await s3.putObject(bucket, key, data);
  const sha = digest(data);
  if (digest(await buffer(await s3.getObject(bucket, key))) !== sha)
    throw Error("对象写后校验失败");
  return { key, bytes: data.length, sha };
}
// JSON object property order may change when a receipt is reserialized by a client.
function eventDigest(event: LabEvent) {
  return digest(
    JSON.stringify(event, (_, item) =>
      item && typeof item === "object" && !Array.isArray(item)
        ? Object.fromEntries(
            Object.keys(item)
              .sort()
              .map((key) => [key, item[key]]),
          )
        : item,
    ),
  );
}
export async function appendEvents(db: PoolClient, space: string, id: string, events: LabEvent[]) {
  const { rows } = await db.query(
    "SELECT event_hashes,raw_bytes FROM ek_lab_events WHERE space=$1 AND task=$2",
    [space, id],
  );
  const seen = new Map<string, string>(
    rows.flatMap((r) => Object.entries(r.event_hashes) as [string, string][]),
  );
  const additions: LabEvent[] = [];
  const hashes: Record<string, string> = Object.create(null);
  for (const e of events) {
    const hash = eventDigest(e);
    const prior = seen.get(e.eventId);
    if (prior && prior !== hash) throw Error("重复事件的内容不同");
    if (!prior) {
      seen.set(e.eventId, hash);
      hashes[e.eventId] = hash;
      additions.push(e);
    }
  }
  if (!additions.length) return 0;
  const raw = Buffer.from(JSON.stringify(additions));
  if (rows.reduce((n, r) => n + r.raw_bytes, raw.length) > 32 * 1024 * 1024 || seen.size > 50000)
    throw Error("任务证据超过 32 MiB 或 5 万条，请分段采集");
  const obj = await save(space, id, raw, false);
  await db.query(
    "INSERT INTO ek_lab_events(space,task,object_key,bytes,raw_bytes,sha,event_hashes) VALUES($1,$2,$3,$4,$5,$6,$7)",
    [space, id, obj.key, obj.bytes, raw.length, obj.sha, hashes],
  );
  return additions.length;
}
export async function readEvents(db: PoolClient, space: string, id: string, through?: string) {
  const { rows } = await db.query<Chunk>(
    "SELECT * FROM ek_lab_events WHERE space=$1 AND task=$2 AND ($3::bigint IS NULL OR seq<=$3) ORDER BY seq FOR SHARE",
    [space, id, through],
  );
  const events: LabEvent[] = [];
  for (const row of rows) {
    if (
      !row.object_key.startsWith(space + "/lab/" + (row.archived ? "archive/" : "hot/") + id + "/")
    )
      throw Error("证据归属无效");
    events.push(...JSON.parse((await load(row)).toString()));
  }
  events.sort((a, b) => a.at - b.at);
  return { events, through: rows.at(-1)?.seq ?? "0", archived: rows.some((r) => r.archived) };
}
function due(space: string, pass: number, fail: number, now: number) {
  return {
    sql: ` FROM ek_lab_events e JOIN ek_lab_tasks t ON t.space=e.space AND t.id=e.task
 WHERE e.space=$1 AND NOT e.archived AND NOT t.pinned AND t.ended IS NOT NULL
 AND t.ended <= CASE WHEN t.summary->>'verdict'='pass' OR (t.spec->>'mode'='observe' AND t.spec->'scenario'='null' AND t.summary->>'safety'='false' AND coalesce(t.summary#>>'{cli,verdict}',t.summary->>'verdict')<>'fail') THEN $2::timestamptz ELSE $3::timestamptz END`,
    args: [space, new Date(now - pass * 86400000), new Date(now - fail * 86400000)],
  };
}
export async function countDueLab(space: string, pass: number, fail: number, now = Date.now()) {
  const { sql, args } = due(space, pass, fail, now);
  return (await storage().db.query("SELECT count(*)::int AS n" + sql, args)).rows[0].n as number;
}
export async function archiveLab(space: string, pass: number, fail: number, now = Date.now()) {
  const { sql, args } = due(space, pass, fail, now);
  let n = 0;
  while (true) {
    const moved = await transaction(async (db) => {
      const { rows } = await db.query(
        "SELECT e.*" + sql + " ORDER BY e.seq LIMIT 20 FOR UPDATE OF t,e SKIP LOCKED",
        args,
      );
      for (const row of rows) {
        const obj = await save(space, row.task, await load(row), true);
        await db.query(
          "UPDATE ek_lab_events SET object_key=$1,sha=$2,bytes=$3,archived=true WHERE seq=$4 AND space=$5",
          [obj.key, obj.sha, obj.bytes, row.seq, space],
        );
        await db.query("INSERT INTO ek_retired(space,key) VALUES($1,$2) ON CONFLICT DO NOTHING", [
          space,
          row.object_key,
        ]);
      }
      return rows.length;
    });
    n += moved;
    if (moved < 20) return n;
  }
}
