import { statfs } from "node:fs/promises";
import { buffer } from "node:stream/consumers";
import { promisify } from "node:util";
import { gzip } from "node:zlib";
import type { PoolClient } from "pg";
import { archiveLab, countDueLab } from "./lab-archive";
import { bucket, storage, digest, decode, readArchive, transaction, type Part } from "./storage";
import {
  defaults,
  dayMs,
  policySchema,
  TRACE,
  SCORE,
  MEDIA,
  LOG,
  type Policy,
  type Counts,
  type History,
  type Usage,
} from "./retention";

const zip = promisify(gzip);
const empty = (): Counts => ({ traces: 0, scores: 0, media: 0, logs: 0 });
async function getPolicy(space: string) {
  const {
    rows: [row],
  } = await storage().db.query("SELECT policy FROM ek_spaces WHERE space=$1", [space]);
  if (!row) throw Error("项目尚未初始化");
  return policySchema.parse(row.policy ?? defaults);
}
// The preview and the job share exactly the same eligibility calculation.
function candidates(space: string, p: Policy, now: number) {
  const cutoff = (days: number) => now - days * dayMs;
  return {
    sql: `SELECT t.run_id,t.idx,
   (CASE WHEN (r.summary->>'time')::bigint <= CASE WHEN (t.result->>'passed')::boolean THEN $2::bigint ELSE $3::bigint END THEN ${TRACE} ELSE 0 END
   |CASE WHEN (r.summary->>'time')::bigint <= $4 THEN ${SCORE} ELSE 0 END
   |CASE WHEN (r.summary->>'time')::bigint <= $5 THEN (t.extras & ${MEDIA}) ELSE 0 END
   |CASE WHEN (r.summary->>'time')::bigint <= $6 THEN (t.extras & ${LOG}) ELSE 0 END) & ~t.cold AS mask
   FROM ek_trials t JOIN ek_runs r ON t.space=r.space AND t.run_id=r.id
   WHERE t.space=$1 AND NOT t.pinned AND t.review IS NULL`,
    args: [
      space,
      cutoff(p.success),
      cutoff(p.failure),
      cutoff(p.scores),
      cutoff(p.media),
      cutoff(p.logs),
    ],
  };
}

// The receiving clock is authoritative here. Importing a historical trace
// must not move it to cold storage before all of its spans have arrived.
function inboxCandidates(space: string, p: Policy, now: number) {
  return {
    filter: `archive_key IS NULL AND $2::boolean AND updated <=
      CASE WHEN (summary->>'failed')::boolean THEN $3::timestamptz ELSE $4::timestamptz END`,
    params: [space, p.inbox, new Date(now - p.failure * dayMs), new Date(now - p.success * dayMs)],
  };
}

async function sourceUsage(space: string, policy: Policy, now: number) {
  const { db } = storage();
  const { filter, params } = inboxCandidates(space, policy, now);
  const { rows: [inbox] } = await db.query<Usage["inbox"]>(
    `SELECT count(*)::int AS total, count(archive_key)::int AS archived,
      count(*) FILTER (WHERE ${filter})::int AS due,
      coalesce(sum(pg_column_size(t)),0)::float8 AS database,
      coalesce(sum(archive_bytes),0)::float8 AS cold FROM ek_traces t WHERE space=$1`,
    params,
  );
  const { rows: [lab] } = await db.query<Usage["lab"]>(
    `SELECT count(*)::int AS total, count(*) FILTER (WHERE archived)::int AS archived,
      coalesce(sum(bytes) FILTER (WHERE NOT archived),0)::float8 AS hot,
      coalesce(sum(bytes) FILTER (WHERE archived),0)::float8 AS cold,
      (coalesce(sum(pg_column_size(e)),0)
        + (SELECT coalesce(sum(pg_column_size(x)),0) FROM ek_lab_tasks x WHERE space=$1)
        + (SELECT coalesce(sum(pg_column_size(x)),0) FROM ek_lab_scores x WHERE space=$1)
        + (SELECT coalesce(sum(pg_column_size(x)),0) FROM ek_lab_settings x WHERE space=$1)
        + (SELECT coalesce(sum(pg_column_size(x)),0) FROM ek_lab_runners x WHERE space=$1)
        + (SELECT coalesce(sum(pg_column_size(x)),0) FROM ek_lab_baselines x WHERE space=$1)
        + (SELECT coalesce(sum(pg_column_size(x)),0) FROM ek_lab_cases x WHERE space=$1)
      )::float8 AS database
    FROM ek_lab_events e WHERE space=$1`,
    [space],
  );
  lab.due = await countDueLab(space, policy.success, policy.failure, now);
  return { inbox, lab };
}

export async function usage(space: string, now = Date.now()): Promise<Usage> {
  const { db } = storage();
  const policy = await getPolicy(space);
  const { sql, args } = candidates(space, policy, now);
  const {
    rows: [due],
  } = await db.query(
    `SELECT
 count(*) FILTER (WHERE mask & ${TRACE} <> 0)::int AS traces,
 count(*) FILTER (WHERE mask & ${SCORE} <> 0)::int AS scores,
 count(*) FILTER (WHERE mask & ${MEDIA} <> 0)::int AS media,
 count(*) FILTER (WHERE mask & ${LOG} <> 0)::int AS logs FROM (${sql}) x`,
    args,
  );
  const {
    rows: [sizes],
  } = await db.query(
    `SELECT
 count(*)::int AS total, count(*) FILTER (WHERE cold & ${TRACE} <> 0)::int AS archived,
 count(*) FILTER (WHERE pinned OR review IS NOT NULL)::int AS protected,
 coalesce(sum(bytes),0)::float8 AS hot,
 (SELECT coalesce(sum(archive_bytes),0)::float8 FROM ek_runs WHERE space=$1) AS cold,
 (coalesce(sum(pg_column_size(t)),0)
 + (SELECT coalesce(sum(pg_column_size(r)),0) FROM ek_runs r WHERE space=$1)
 + (SELECT coalesce(sum(pg_column_size(x)),0) FROM ek_spaces x WHERE space=$1)
 + (SELECT coalesce(sum(pg_column_size(x)),0) FROM ek_projects x WHERE space=$1)
 + (SELECT coalesce(sum(pg_column_size(x)),0) FROM ek_archive_jobs x WHERE space=$1)
 + (SELECT coalesce(sum(pg_column_size(x)),0) FROM ek_retired x WHERE space=$1)
 + (SELECT coalesce(sum(pg_column_size(x)),0) FROM ek_judge_policies x WHERE space=$1)
 + (SELECT coalesce(sum(pg_column_size(x)),0) FROM ek_judge_audit x WHERE space=$1)
 + (SELECT coalesce(sum(pg_column_size(j)),0) FROM ek_jobs j WHERE space=$1)
 + (SELECT coalesce(sum(pg_column_size(p)),0) FROM ek_schedules p WHERE space=$1)
 + (SELECT coalesce(sum(pg_column_size(n)),0) FROM ek_notices n WHERE space=$1)
 + (SELECT coalesce(sum(pg_column_size(s)),0) FROM ek_job_steps s WHERE space=$1)
 + (SELECT coalesce(sum(pg_column_size(a)),0) FROM ek_assets a WHERE space=$1))::float8 AS database,
 (SELECT count(*)::int FROM ek_retired WHERE space=$1) AS pending
 FROM ek_trials t WHERE space=$1`,
    [space],
  );
  const { rows: top } = await db.query(
    `SELECT r.id,r.summary->>'name' AS name,(r.summary->>'time')::float8 AS time,
 r.archive_bytes::float8 AS cold,sum(t.bytes)::float8 AS hot FROM ek_runs r JOIN ek_trials t
 ON r.id=t.run_id AND r.space=t.space WHERE r.space=$1 GROUP BY r.space,r.id
 ORDER BY sum(t.bytes)+r.archive_bytes DESC,r.seq DESC LIMIT 5`,
    [space],
  );
  const { rows } = await db.query(
    "SELECT info FROM ek_archive_jobs WHERE space=$1 ORDER BY seq DESC LIMIT 5",
    [space],
  );
  const disk = await statfs(process.cwd());
  const { inbox, lab } = await sourceUsage(space, policy, now);
  return {
    ...sizes,
    database: sizes.database + inbox.database + lab.database,
    hot: sizes.hot + lab.hot,
    cold: sizes.cold + inbox.cold + lab.cold,
    inbox,
    lab,
    policy,
    due,
    top,
    history: rows.map((r) => r.info),
    diskFree: disk.bavail * disk.bsize,
    diskTotal: disk.blocks * disk.bsize,
  };
}

async function upload(prefix: string, data: Buffer) {
  if (!data.length) return "";
  const key = prefix + "/" + digest(data) + ".gz";
  const { s3 } = storage();
  await s3.putObject(bucket, key, data, data.length, { "Content-Type": "application/gzip" });
  if (digest(await buffer(await s3.getObject(bucket, key))) !== digest(data))
    throw Error("对象回读失败");
  return key;
}

async function archiveInbox(space: string, policy: Policy, now: number, history: History) {
  if (!policy.inbox) return;
  const { filter, params } = inboxCandidates(space, policy, now);
  let cursor = "";
  for (;;) {
    const { rows } = await storage().db.query<{ id: string }>(
      `SELECT id FROM ek_traces WHERE space=$1 AND ${filter} AND id>$5 ORDER BY id LIMIT 200`,
      [...params, cursor],
    );
    if (!rows.length) return;
    for (const { id } of rows) {
      cursor = id;
      try {
        const moved = await transaction(async (db) => {
          // Recheck under lock: ingestion may have appended a late span since preview.
          const { rows: [row] } = await db.query(
            `SELECT spans FROM ek_traces WHERE space=$1 AND ${filter} AND id=$5 FOR UPDATE`,
            [...params, id],
          );
          if (!row) return false;
          const payload = await zip(JSON.stringify(row.spans), { level: 9 });
          const key = await upload(space + "/inbox/" + id, payload);
          await db.query(
            "UPDATE ek_traces SET spans='[]',archive_key=$3,archive_bytes=$4 WHERE space=$1 AND id=$2",
            [space, id, key, payload.length],
          );
          return true;
        });
        if (moved) history.inbox = (history.inbox ?? 0) + 1;
      } catch {
        history.failed++;
        console.error("独立 Trace 归档失败", id);
      }
    }
  }
}

async function compactRun(db: PoolClient, space: string, id: string, p: Policy, now: number) {
  const {
    rows: [run],
  } = await db.query("SELECT * FROM ek_runs WHERE space=$1 AND id=$2 FOR UPDATE", [space, id]);
  const { rows } = await db.query<Part>(
    "SELECT * FROM ek_trials WHERE space=$1 AND run_id=$2 ORDER BY idx FOR UPDATE",
    [space, id],
  );
  const { sql, args } = candidates(space, p, now);
  const due = await db.query(`SELECT idx,mask FROM (${sql} AND t.run_id=$7) x WHERE mask<>0`, [
    ...args,
    id,
  ]);
  if (!due.rowCount) return;
  const plan = new Map<number, number>(due.rows.map((r) => [r.idx, r.mask]));
  const archived = await readArchive(run.archive_key);
  const original = run.object_key
    ? await buffer(await storage().s3.getObject(bucket, run.object_key))
    : Buffer.alloc(0);
  const hot: Buffer[] = [];
  const updates = [];
  const counts = empty();
  let pos = 0;
  for (const row of rows) {
    const mask = plan.get(row.idx) ?? 0;
    let piece = original.subarray(row.pos, row.pos + row.bytes);
    const payload = await decode(row, piece);
    if (mask) {
      const dest = (archived[row.idx] ??= {});
      if (mask & TRACE) {
        for (const key of ["trace", "spans", "outcome", "checks", "details"] as const) {
          if (key in payload) Object.assign(dest, { [key]: payload[key] });
          delete payload[key];
        }
        counts.traces++;
      }
      if (mask & SCORE) {
        dest.result = row.result;
        counts.scores++;
      }
      if (mask & MEDIA) {
        dest.media = payload.media;
        delete payload.media;
        counts.media++;
      }
      if (mask & LOG) {
        dest.debugLog = payload.debugLog;
        delete payload.debugLog;
        counts.logs++;
      }
      if (mask & ~SCORE)
        piece = Object.keys(payload).length
          ? await zip(JSON.stringify(payload) + "\n")
          : Buffer.alloc(0);
    }
    updates.push({
      idx: row.idx,
      cold: row.cold | mask,
      pos,
      bytes: piece.length,
      sha: digest(piece),
    });
    hot.push(piece);
    pos += piece.length;
  }
  const prefix = space + "/" + id;
  const archive = await zip(JSON.stringify(archived), { level: 9 });
  const archiveKey = await upload(prefix + "/archive", archive);
  const active = Buffer.concat(hot);
  const hotKey = active.equals(original)
    ? run.object_key
    : await upload(prefix + "/active", active);
  await db.query(
    `UPDATE ek_trials t SET cold=x.cold,pos=x.pos,bytes=x.bytes,sha=x.sha,
 result=CASE WHEN x.cold & ${SCORE} <> 0 THEN json_build_object('passed',t.result->'passed') ELSE t.result END
 FROM json_to_recordset($3::json) AS x(idx int,cold int,pos int,bytes int,sha text)
 WHERE t.space=$1 AND t.run_id=$2 AND t.idx=x.idx`,
    [space, id, JSON.stringify(updates)],
  );
  await db.query(
    "UPDATE ek_runs SET object_key=$3,archive_key=$4,archive_bytes=$5 WHERE space=$1 AND id=$2",
    [space, id, hotKey, archiveKey, archive.length],
  );
  for (const key of [run.object_key, run.archive_key])
    if (key && key !== hotKey && key !== archiveKey)
      await db.query("INSERT INTO ek_retired(space,key) VALUES($1,$2) ON CONFLICT DO NOTHING", [
        space,
        key,
      ]);
  return counts;
}

async function collect(space: string) {
  const { db, s3 } = storage();
  const { rows } = await db.query("SELECT key FROM ek_retired WHERE space=$1", [space]);
  for (const { key } of rows) {
    if (!key.startsWith(space + "/")) throw Error("对象路径不匹配");
    await s3.removeObject(bucket, key);
    await db.query("DELETE FROM ek_retired WHERE space=$1 AND key=$2", [space, key]);
  }
}

export async function archive(space: string, manual = false, now = Date.now()) {
  const lock = await storage().db.connect();
  let locked = false;
  try {
    const {
      rows: [row],
    } = await lock.query("SELECT pg_try_advisory_lock(hashtext($1)) AS ok", ["archive:" + space]);
    locked = row.ok;
    if (!locked) {
      if (manual) throw Error("归档任务正在执行");
      return;
    }
    const policy = await getPolicy(space);
    if (!manual && !policy.enabled) return;
    const history: History = { time: now, manual, runs: 0, failed: 0, inbox: 0, lab: 0, ...empty() };
    const { sql, args } = candidates(space, policy, now);
    const { rows } = await lock.query(`SELECT DISTINCT run_id FROM (${sql}) x WHERE mask<>0`, args);
    for (const { run_id } of rows) {
      try {
        const moved = await transaction((db) => compactRun(db, space, run_id, policy, now));
        if (moved) {
          history.runs++;
          for (const k of Object.keys(moved) as (keyof Counts)[]) history[k] += moved[k];
        }
      } catch (e) {
        history.failed++;
        console.error("实验归档失败", run_id, (e as Error).message);
      }
    }
    await archiveInbox(space, policy, now, history);
    try {
      history.lab = await archiveLab(space, policy.success, policy.failure, now);
    } catch {
      history.failed++;
      console.error("实验室证据归档失败", space);
    }
    try {
      await collect(space);
    } catch {
      history.failed++;
    }
    await lock.query("INSERT INTO ek_archive_jobs(space,info) VALUES($1,$2)", [space, history]);
    await lock.query(
      "DELETE FROM ek_archive_jobs WHERE space=$1 AND seq NOT IN (SELECT seq FROM ek_archive_jobs WHERE space=$1 ORDER BY seq DESC LIMIT 100)",
      [space],
    );
    return history;
  } finally {
    if (locked)
      await lock
        .query("SELECT pg_advisory_unlock(hashtext($1))", ["archive:" + space])
        .catch(() => {});
    lock.release();
  }
}
