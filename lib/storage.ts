import { compactTrajectory } from "./trajectory-stats";
import { qualitySQL } from "./quality-schema";
import { issueSQL } from "./issue-schema";
import { caseKey } from "./issue";
import { gateSQL } from "./gate-schema";
import { queueSQL } from "./queue-schema";
import { calibrationSQL } from "./calibration-schema";
import { expertSQL } from "./expert-schema";
import { TRACE, SCORE, MEDIA, LOG } from "./retention";
import { createHash } from "node:crypto";
import { readFileSync, existsSync, mkdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { buffer } from "node:stream/consumers";
import { gzip, gunzip } from "node:zlib";
import { promisify, isDeepStrictEqual } from "node:util";
import { Pool, type PoolClient } from "pg";
import { Client } from "minio";
import {
  compact,
  type Workspace,
  type Dataset,
  type Run,
  type Trial,
  type ReportIndex,
  type TrialRow,
} from "./engine";
import { agents, datasets, sampleRuns } from "./examples";

const compress = promisify(gzip),
  expand = promisify(gunzip);
export const digest = (data: Buffer | string) => createHash("sha256").update(data).digest("hex");
export const bucket = "evalkit-traces";
const host = "127.0.0.1";
function connect() {
  const file = join(/* turbopackIgnore: true */ process.cwd(), ".evalkit", "config.json");
  if (!existsSync(file)) throw Error("请先运行 npm run storage:up 启动本地存储");
  const c = JSON.parse(readFileSync(file, "utf8"));
  const db = new Pool({
    host,
    port: c.pgPort,
    user: "evalkit",
    password: c.password,
    database: "postgres",
    max: 8,
    connectionTimeoutMillis: 5000,
    allowExitOnIdle: true,
  });
  db.on("error", () => console.error("EvalKit PostgreSQL 连接断开"));
  const s3 = new Client({
    endPoint: host,
    port: c.s3Port,
    useSSL: false,
    region: "us-east-1",
    accessKey: c.accessKey,
    secretKey: c.secretKey,
  });
  return { db, s3 };
}
let clients: ReturnType<typeof connect> | undefined;
export function storage() {
  return (clients ??= connect());
}
export function project(space: "local" | "demo") {
  const root = resolve(/* turbopackIgnore: true */ process.env.EVAL_DATA_DIR || ".data");
  const id = root === resolve(".data") ? space : digest(root) + "-" + space;
  return { id, dir: join(root, space), space };
}
export type Project = ReturnType<typeof project>;
export async function transaction<T>(fn: (db: PoolClient) => Promise<T>) {
  const client = await storage().db.connect();
  try {
    await client.query("BEGIN");
    const result = await fn(client);
    await client.query("COMMIT");
    return result;
  } catch (e) {
    await client.query("ROLLBACK").catch(() => {});
    throw e;
  } finally {
    client.release();
  }
}

export async function install() {
  const { s3 } = storage();
  if (!(await s3.bucketExists(bucket))) await s3.makeBucket(bucket, "us-east-1");
  // Trace ingestion reads the child first and checks the project FK on insert.
  // Take that lock first too. Never hold the parent while waiting for a writer
  // to upgrade its read lock. Retry only this side-effect-free DDL transaction.
  for (let attempt = 0; ; attempt++) {
    try {
      await transaction(async (db) => {
        await db.query("SELECT pg_advisory_xact_lock(hashtext('evalkit:install'))");
        await db.query("SET LOCAL lock_timeout='150ms'");
        if ((await db.query("SELECT to_regclass('ek_traces') AS existing")).rows[0].existing)
          await db.query("LOCK TABLE ek_traces IN ACCESS EXCLUSIVE MODE");
        await db.query(`
    CREATE TABLE IF NOT EXISTS ek_spaces (
      space text PRIMARY KEY, migrated_hash text, initialized_at timestamptz DEFAULT now()
    );
    CREATE TABLE IF NOT EXISTS ek_assets (
      space text REFERENCES ek_spaces, kind text NOT NULL, id text NOT NULL,
      seq bigserial, value json NOT NULL, PRIMARY KEY(space,kind,id)
    );
    CREATE UNIQUE INDEX IF NOT EXISTS ek_asset_names ON ek_assets
      (space,kind,(value->>'name'),(coalesce(value->>'version','')));
    CREATE TABLE IF NOT EXISTS ek_runs (
      space text REFERENCES ek_spaces, id text NOT NULL, seq bigserial,
      summary json NOT NULL, object_key text NOT NULL, PRIMARY KEY(space,id)
    );
    CREATE INDEX IF NOT EXISTS ek_run_order ON ek_runs(space,seq DESC);
    CREATE TABLE IF NOT EXISTS ek_trials (
      space text, run_id text, idx int, result json NOT NULL, review json,
      pos int NOT NULL, bytes int NOT NULL, sha text NOT NULL,
      PRIMARY KEY(space,run_id,idx), FOREIGN KEY(space,run_id) REFERENCES ek_runs
    );
    ALTER TABLE ek_spaces ADD COLUMN IF NOT EXISTS policy json;
    ALTER TABLE ek_runs ADD COLUMN IF NOT EXISTS archive_key text,
      ADD COLUMN IF NOT EXISTS archive_bytes bigint NOT NULL DEFAULT 0;
    ALTER TABLE ek_trials ADD COLUMN IF NOT EXISTS pinned boolean NOT NULL DEFAULT false,
      ADD COLUMN IF NOT EXISTS cold int NOT NULL DEFAULT 0,
      ADD COLUMN IF NOT EXISTS extras int NOT NULL DEFAULT 0;
    CREATE TABLE IF NOT EXISTS ek_archive_jobs (
      space text REFERENCES ek_spaces ON DELETE CASCADE, seq bigserial PRIMARY KEY, info json NOT NULL
    );
    CREATE TABLE IF NOT EXISTS ek_retired (
      space text REFERENCES ek_spaces ON DELETE CASCADE, key text NOT NULL, PRIMARY KEY(space,key)
    );
    CREATE INDEX IF NOT EXISTS ek_trial_case ON ek_trials(space,(result->>'caseId'));
    CREATE TABLE IF NOT EXISTS ek_trace_keys (
      space text PRIMARY KEY REFERENCES ek_spaces ON DELETE CASCADE,
      fingerprint text NOT NULL UNIQUE, suffix text NOT NULL
    );
    CREATE TABLE IF NOT EXISTS ek_traces (
      space text REFERENCES ek_spaces ON DELETE CASCADE, id text, started double precision NOT NULL,
      summary jsonb NOT NULL, spans jsonb NOT NULL, PRIMARY KEY(space,id)
    );
    CREATE INDEX IF NOT EXISTS ek_trace_time ON ek_traces(space,started DESC,id DESC);
    CREATE TABLE IF NOT EXISTS ek_dify (
      space text REFERENCES ek_spaces ON DELETE CASCADE, id text, name text NOT NULL, url text NOT NULL,
      secret bytea NOT NULL, capture boolean NOT NULL, checked bigint, problem text,
      PRIMARY KEY(space,id), UNIQUE(space,name)
    );
    ${queueSQL}
    ${calibrationSQL}
    ${expertSQL}
    ${gateSQL}
    ${issueSQL}
    ${qualitySQL}
     `);
      });
      return;
    } catch (e) {
      if (attempt >= 12 || !["55P03", "40P01"].includes((e as { code?: string }).code ?? ""))
        throw e;
      await new Promise((resolve) => setTimeout(resolve, 40 + Math.random() * 80));
    }
  }
}
type DB = Pool | PoolClient;
export const kinds = ["agents", "datasets", "connections", "rubrics"] as const;
type Kind = (typeof kinds)[number];
export async function addAsset(db: DB, space: string, kind: Kind, asset: Workspace[Kind][number]) {
  await db.query("INSERT INTO ek_assets(space,kind,id,value) VALUES($1,$2,$3,$4)", [
    space,
    kind,
    asset.id,
    asset,
  ]);
}
export async function datasetById(
  space: string,
  id: string,
  db: DB = storage().db,
): Promise<Dataset | undefined> {
  const { rows } = await db.query(
    "SELECT value FROM ek_assets WHERE space=$1 AND kind='datasets' AND id=$2",
    [space, id],
  );
  return rows[0]?.value;
}
// Keep prior rows addressable by reports; only the head revision is editable.
export async function latestDataset(db: DB, space: string, name: string) {
  const { rows } = await db.query(
    "SELECT value FROM ek_assets WHERE space=$1 AND kind='datasets' AND value->>'name'=$2 ORDER BY seq DESC LIMIT 1",
    [space, name],
  );
  return rows[0]?.value as Dataset | undefined;
}
export async function writeDataset(
  db: PoolClient,
  space: string,
  baseId: string | null,
  id: string,
  data: Pick<Dataset, "name" | "cases">,
) {
  await db.query("SELECT pg_advisory_xact_lock(hashtext($1))", [space]);
  const base = await latestDataset(db, space, data.name);
  if (baseId ? base?.id !== baseId : !!base)
    throw Error(baseId ? "评测集已更新，请刷新页面后重新编辑" : "请为评测集使用新名称");
  const next: Dataset = base ? { ...data, id, version: (base.version ?? 1) + 1 } : { ...data, id };
  await addAsset(db, space, "datasets", next);
  if (base) {
    // Only an unbroken series of unchanged cases carries provenance forward.
    const old = new Map(base.cases.map((c) => [c.id, caseKey(c)]));
    const same = data.cases.filter((c) => old.get(c.id) === caseKey(c)).map((c) => c.id);
    if (same.length)
      await db.query(
        `INSERT INTO ek_issue_cases
    (space,id,issue_id,dataset_id,case_id,case_digest,origin_link_id,parent_link_id,kind,created_at)
    SELECT space,gen_random_uuid()::text,issue_id,$3,case_id,case_digest,origin_link_id,id,'inherit',$5
    FROM ek_issue_cases WHERE space=$1 AND dataset_id=$2 AND case_id=ANY($4::text[])`,
        [space, baseId, id, same, Date.now()],
      );
  }
  return next;
}
export async function reviseDataset(
  space: string,
  baseId: string | null,
  id: string,
  data: Pick<Dataset, "name" | "cases">,
) {
  return transaction((db) => writeDataset(db, space, baseId, id, data));
}
export async function workspace(space: string, db: DB = storage().db) {
  const state: Workspace = { agents: [], datasets: [], connections: [], rubrics: [], runs: [] };
  const { rows } = await db.query(
    `SELECT kind,value FROM (
      SELECT kind,value,seq,row_number() OVER (
        PARTITION BY kind,CASE WHEN kind='datasets' THEN value->>'name' ELSE id END ORDER BY seq DESC
      ) AS position FROM ek_assets WHERE space=$1
    ) AS assets WHERE position=1 ORDER BY seq DESC`,
    [space],
  );
  for (const row of rows) state[row.kind as Kind].push(row.value);
  state.runs = (
    await db.query("SELECT summary FROM ek_runs WHERE space=$1 ORDER BY seq DESC", [space])
  ).rows.map((r) => r.summary);
  return state;
}

// Each gzip member is independently readable by S3 byte range. One PUT per experiment.
async function pack(t: Trial) {
  const {
    trace,
    outcome,
    checks,
    judge,
    review,
    media,
    debugLog,
    trajectory,
    traceMeta,
    ...metrics
  } = t;
  const { details, ...score } = judge ?? {};
  const result: TrialRow = {
    ...metrics,
    ...(trajectory ? { trajectory: compactTrajectory(trajectory) } : {}),
    tools: trace.map((x) => x.tool),
    hasChecks: checks.length > 0,
    judge: judge ? (score as Omit<NonNullable<Trial["judge"]>, "details">) : undefined,
  };
  const data = await compress(
    JSON.stringify({ trace, outcome, checks, details, media, debugLog, trajectory, traceMeta }) +
      "\n",
  );
  return { data, result, review, extras: (media ? MEDIA : 0) | (debugLog ? LOG : 0) };
}
export async function writeRun(db: DB, space: string, run: Run, state: Workspace) {
  const agent = state.agents.find((a) => a.id === run.agent.id);
  const dataset = state.datasets.find((d) => d.id === run.dataset.id);
  if (
    !agent ||
    !dataset ||
    !isDeepStrictEqual(agent, run.agent) ||
    !isDeepStrictEqual(dataset, run.dataset)
  )
    throw Error("实验快照与资产版本不匹配 " + run.id);
  if (!run.trials.length || run.trials.length !== run.stats.total)
    throw Error("实验记录数量错误 " + run.id);
  const parts = await Promise.all(run.trials.map(pack));
  const body = Buffer.concat(parts.map((p) => p.data));
  const key = space + "/" + run.id + "/" + digest(body) + ".jsonl.gz";
  await storage().s3.putObject(bucket, key, body, body.length, {
    "Content-Type": "application/gzip",
  });
  await db.query("INSERT INTO ek_runs(space,id,summary,object_key) VALUES($1,$2,$3,$4)", [
    space,
    run.id,
    compact(run),
    key,
  ]);
  let pos = 0;
  const rows = parts.map(({ data, result, review, extras }, idx) => {
    const row = { idx, result, review, extras, pos, bytes: data.length, sha: digest(data) };
    pos += data.length;
    return row;
  });
  await db.query(
    `INSERT INTO ek_trials(space,run_id,idx,result,review,pos,bytes,sha,extras)
    SELECT $1,$2,idx,result,review,pos,bytes,sha,extras FROM json_to_recordset($3::json)
    AS x(idx int,result json,review json,pos int,bytes int,sha text,extras int)`,
    [space, run.id, JSON.stringify(rows)],
  );
}
export type Part = {
  idx: number;
  pinned: boolean;
  cold: number;
  extras: number;
  result: TrialRow;
  review: Trial["review"] | null;
  pos: number;
  bytes: number;
  sha: string;
};
export type Payload = Partial<
  Pick<Trial, "trace" | "outcome" | "checks" | "media" | "debugLog" | "trajectory" | "traceMeta">
> & {
  details?: NonNullable<Trial["judge"]>["details"];
  result?: TrialRow;
};
export type Archive = Record<number, Payload>;
export async function readArchive(key: string | null): Promise<Archive> {
  if (!key) return {};
  const data = await buffer(await storage().s3.getObject(bucket, key));
  if (!key.endsWith("/" + digest(data) + ".gz")) throw Error("归档完整性校验失败");
  return JSON.parse((await expand(data)).toString());
}
export async function decode(row: Part, data: Buffer): Promise<Payload> {
  if (data.length !== row.bytes || digest(data) !== row.sha) throw Error("轨迹内容校验失败");
  return data.length ? JSON.parse((await expand(data)).toString()) : {};
}
function materialize(row: Part, hot: Payload, cold: Archive): Trial {
  const { result, details, ...payload } = { ...hot, ...cold[row.idx] };
  const { tools, hasChecks, judge, trajectory: summary, ...metrics } = result ?? row.result;
  if (
    (summary && !payload.trajectory) ||
    !payload.trace ||
    !payload.checks ||
    !payload.outcome ||
    (row.cold & SCORE && !result)
  )
    throw Error("归档内容缺失");
  return {
    ...metrics,
    ...payload,
    ...(judge ? { judge: { ...judge, details } } : {}),
    ...(row.review ? { review: row.review } : {}),
  } as Trial;
}

// A shared lock keeps an old object alive until its last reader has finished.
export async function readTrial(
  space: string,
  id: string,
  index: number,
  db?: PoolClient,
): Promise<Trial> {
  if (!db) return transaction((client) => readTrial(space, id, index, client));
  const {
    rows: [run],
  } = await db.query(
    "SELECT object_key,archive_key FROM ek_runs WHERE space=$1 AND id=$2 FOR SHARE",
    [space, id],
  );
  if (!run) throw Error("执行记录不存在");
  const {
    rows: [row],
  } = await db.query("SELECT * FROM ek_trials WHERE space=$1 AND run_id=$2 AND idx=$3", [
    space,
    id,
    index,
  ]);
  if (!row) throw Error("执行记录不存在");
  const data = row.bytes
    ? await buffer(await storage().s3.getPartialObject(bucket, run.object_key, row.pos, row.bytes))
    : Buffer.alloc(0);
  return materialize(
    row,
    await decode(row, data),
    row.cold ? await readArchive(run.archive_key) : {},
  );
}
export async function readRun(
  space: string,
  id: string,
  summaryOnly: boolean,
  db?: PoolClient,
): Promise<Run | ReportIndex> {
  if (!db) return transaction((client) => readRun(space, id, summaryOnly, client));
  const {
    rows: [r],
  } = await db.query(
    `SELECT r.*,a.value AS agent,d.value AS dataset FROM ek_runs r
    JOIN ek_assets a ON a.space=r.space AND a.kind='agents' AND a.id=r.summary->'agent'->>'id'
    JOIN ek_assets d ON d.space=r.space AND d.kind='datasets' AND d.id=r.summary->'dataset'->>'id'
    WHERE r.space=$1 AND r.id=$2 FOR SHARE OF r`,
    [space, id],
  );
  if (!r) throw Error("实验不存在");
  const head = { ...r.summary, agent: r.agent, dataset: r.dataset };
  const { rows } = await db.query<Part>(
    "SELECT * FROM ek_trials WHERE space=$1 AND run_id=$2 ORDER BY idx",
    [space, id],
  );
  if (rows.length !== head.stats.total || rows.some((row, i) => row.idx !== i))
    throw Error("实验明细不完整");
  const cold =
    !summaryOnly || rows.some((t) => t.cold & SCORE) ? await readArchive(r.archive_key) : {};
  if (summaryOnly)
    return {
      ...head,
      trials: rows.map((row) => ({
        ...(cold[row.idx]?.result ?? row.result),
        ...(row.review ? { review: row.review } : {}),
        pinned: row.pinned,
        archived: !!(row.cold & TRACE),
        scoreArchived: !!(row.cold & SCORE),
      })),
    };
  const data = r.object_key
    ? await buffer(await storage().s3.getObject(bucket, r.object_key))
    : Buffer.alloc(0);
  const trials = await Promise.all(
    rows.map(async (row) =>
      materialize(row, await decode(row, data.subarray(row.pos, row.pos + row.bytes)), cold),
    ),
  );
  return { ...head, trials };
}

export async function initialize(
  p: Project,
  original?: { state: Workspace; read: (id: string) => Run; hash: string },
) {
  mkdirSync(p.dir, { recursive: true, mode: 0o700 });
  return transaction(async (db) => {
    await db.query("SELECT pg_advisory_xact_lock(hashtext($1))", [p.id]);
    const {
      rows: [existing],
    } = await db.query("SELECT migrated_hash FROM ek_spaces WHERE space=$1", [p.id]);
    if (existing) {
      if (original && existing.migrated_hash !== original.hash)
        throw Error("旧数据已变更或目标项目已有数据，停止迁移 " + p.space);
      return false;
    }
    if (!original && existsSync(join(p.dir, "workspace.json")))
      throw Error("请运行 npm run storage:migrate 迁移已有数据");
    const runs = !original && p.space === "demo" ? sampleRuns(new Date()) : [];
    const state: Workspace = original?.state ?? {
      agents: p.space === "demo" ? agents : [],
      datasets,
      runs: runs.map(compact),
      connections: [],
      rubrics: [],
    };
    await db.query("INSERT INTO ek_spaces(space,migrated_hash) VALUES($1,$2)", [
      p.id,
      original?.hash,
    ]);
    for (const kind of kinds)
      for (const item of [...state[kind]].reverse()) await addAsset(db, p.id, kind, item);
    for (const summary of [...state.runs].reverse()) {
      const run = original ? original.read(summary.id) : runs.find((r) => r.id === summary.id)!;
      await writeRun(db, p.id, run, state);
      if (original && !isDeepStrictEqual(await readRun(p.id, summary.id, false, db), run))
        throw Error("迁移回读不一致 " + summary.id);
    }
    if (original && !isDeepStrictEqual(await workspace(p.id, db), state))
      throw Error("迁移后工作区不一致 " + p.space);
    return true;
  });
}
