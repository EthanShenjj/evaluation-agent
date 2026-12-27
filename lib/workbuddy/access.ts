import { z } from "zod";
import type { PoolClient } from "pg";
import { digest, storage, type Project } from "../storage";
import {
  AutoError,
  scopes,
  type AutoSpec,
  type Capability,
  type Health,
  type Official,
  type Consent,
} from "./official";
import { options, active } from "./config";
import { connection, appKey, profileKey } from "./oauth";
type DB = Pick<PoolClient, "query">;
const day = () => new Date().toISOString().slice(0, 10);
export async function health(p: Project, c: Official, db: DB = storage().db): Promise<Health> {
  if (p.space !== "local") throw new AutoError("disabled");
  const cfg = options(),
    required = scopes[c.dispatch];
  const row = (
    await db.query(
      `SELECT g.generation,g.scopes,g.account,g.expires,g.secret IS NOT NULL AS live,g.failures,
 EXISTS(SELECT 1 FROM ek_wb_timed_pilots tp WHERE tp.space=g.space AND tp.id=g.id AND tp.generation=g.generation) AS pilot_used,
 k.capabilities,k.verified,k.evidence,u.tasks,d.seen,d.token_hash IS NOT NULL AS paired,d.generation AS device_generation
 FROM ek_wb_grants g LEFT JOIN ek_wb_capabilities k ON k.space=g.space AND k.id=g.id AND k.generation=g.generation AND k.profile=$4
 LEFT JOIN ek_wb_usage u ON u.space=g.space AND u.account=g.account AND u.day=$5
 LEFT JOIN ek_workbuddy_devices d ON d.space=g.space AND d.connection_id=g.id
 WHERE g.space=$1 AND g.id=$2 AND g.config=$3`,
      [p.id, c.id, appKey(), profileKey(), day()],
    )
  ).rows[0];
  const authorized = !!row?.live && required.every((s) => row.scopes.includes(s)),
    cloud = c.dispatch === "cloud_acp";
  const paired = !!row?.paired && Number(row.seen) >= Date.now() - 300000;
  const caps: Capability[] = !authorized ? [] : (row.capabilities ?? []);
  const enabled = cfg.oauth && (cloud ? cfg.cloud : cfg.desktop);
  const reason =
    cfg.reason ||
    (!enabled
      ? "官方授权或目标开关关闭"
      : !authorized
        ? "请先完成官方授权"
        : row.failures >= 3
          ? "连续三次服务异常，需重新核验"
          : !cloud && !paired
            ? "请确认设备配对，最近 5 分钟须有握手"
            : !caps.length
              ? "尚未核验能力，请先运行自检"
              : undefined);
  return {
    pilotUsed: row?.pilot_used,
    paired,
    configured: !cfg.reason,
    enabled,
    required,
    authorized,
    reason,
    redirect: cfg.valid ? new URL(cfg.redirect).origin : undefined,
    granted: required.filter((s) => row?.scopes.includes(s)),
    expires: Number(row?.expires) || undefined,
    remaining: Math.max(0, cfg.daily - (row?.tasks || 0)),
    daily: cfg.daily,
    canSchedule:
      !reason &&
      (caps.includes("schedule") || (caps.includes("timed_pilot") && !row.pilot_used)) &&
      cfg.schedule,
    lastVerified: Number(row?.verified) || undefined,
    binding: !authorized
      ? undefined
      : {
          id: c.id,
          dispatch: c.dispatch,
          account: row.account.slice(0, 16),
          generation: row.generation,
          simulated: cfg.simulated,
          capabilities: caps,
          fingerprint: digest(
            [profileKey(), row.evidence, row.verified, cloud ? "" : row.device_generation].join(
              "|",
            ),
          ),
        },
  };
}
export async function checkSpec(db: DB, p: Project, s: AutoSpec, initial = false) {
  active(s.dispatch);
  const asset = (
    await db.query("SELECT value FROM ek_assets WHERE space=$1 AND kind='connections' AND id=$2", [
      p.id,
      s.id,
    ])
  ).rows[0]?.value;
  if (asset?.protocol !== "workbuddy" || asset.dispatch !== s.dispatch || asset.version !== 2)
    throw new AutoError("inactive");
  const h = await health(p, asset, db),
    b = h.binding;
  if (!b) throw new AutoError("auth_required");
  if (
    b.generation !== s.generation ||
    b.account !== s.account ||
    b.fingerprint !== s.fingerprint ||
    s.simulated !== b.simulated
  )
    throw new AutoError("inactive");
  if (h.reason)
    throw new AutoError(s.dispatch === "desktop_openapi" ? "route_unknown" : "inactive");
  if (initial && (h.remaining ?? 0) < s.tasks) throw new AutoError("quota_exhausted");
  const needs: Capability[] =
    s.dispatch === "desktop_openapi"
      ? ["device"]
      : s.templates.map((x) =>
          x === "text" ? "text" : x === "native_xlsx" ? "native" : "controlled",
        );
  if (s.tasks > 1) needs.push("batch");
  if (s.trigger === "schedule") {
    const limited = b.capabilities.includes("timed_pilot");
    if (limited && (s.tasks > 4 || (initial && h.pilotUsed)))
      throw new AutoError("quota_exhausted");
    if (!active().schedule || (!limited && !h.canSchedule)) throw new AutoError("disabled");
  }
  if (needs.some((c) => !b.capabilities.includes(c))) throw new AutoError("unsupported");
}
export async function prepareAuto(
  p: Project,
  c: Official,
  consent: Consent | undefined,
  tasks: number,
  templates: string[],
  trigger: AutoSpec["trigger"],
  snapshot: string,
) {
  if (!consent || consent.dispatch !== c.dispatch || consent.maxTasks !== tasks)
    throw Error("请确认执行目标、数据外发范围和尝试次数");
  const h = await health(p, c);
  if (h.reason || !h.binding) throw Error(h.reason || "请先授权");
  const s: AutoSpec = {
    ...h.binding,
    tasks,
    templates: [...new Set(templates)],
    trigger,
    maxTurns: consent.maxTurns,
    snapshot,
  };
  await checkSpec(storage().db, p, s, true);
  return s;
}
// Operator-only attestation. No browser action can enable a target or declare evidence.
const review = z
  .object({
    account: z.string().length(16),
    generation: z.int().positive(),
    capabilities: z
      .array(z.enum(["text", "controlled", "native", "batch", "device", "schedule", "timed_pilot"]))
      .nonempty(),
    evidence: z.record(z.string().regex(/^(P[1-6]|pilot)$/), z.string().trim().min(3).max(200)),
  })
  .strict();
export async function certify(p: Project, id: string, body: unknown) {
  const c = await connection(p, id),
    h = await health(p, c),
    r = review.parse(body);
  const b = h.binding;
  if (!b || b.account !== r.account || b.generation !== r.generation)
    throw new AutoError("inactive");
  const cloud = c.dispatch === "cloud_acp",
    caps = r.capabilities;
  if (!cloud && !h.paired) throw new AutoError("route_unknown");
  const required = ["P1", cloud ? "P2" : "P6"];
  if (caps.includes("batch") || caps.includes("schedule")) required.push("P3", "P4");
  if (caps.includes("native") || caps.includes("controlled")) required.push("P5");
  if (caps.includes("schedule")) required.push("pilot");
  if (caps.includes("timed_pilot") && (!caps.includes("batch") || caps.includes("schedule")))
    throw new AutoError("unsupported");
  if (
    !b.simulated &&
    cloud &&
    !(
      await storage().db.query(
        "SELECT 1 FROM ek_wb_probes WHERE space=$1 AND id=$2 AND generation=$3 AND phase='done' AND recovery='matched' LIMIT 1",
        [p.id, id, b.generation],
      )
    ).rowCount
  )
    throw new AutoError("unsupported");
  if (
    required.some((k) => !r.evidence[k]?.trim()) ||
    cloud === caps.includes("device") ||
    (!cloud && caps.some((x) => ["controlled", "native", "text"].includes(x))) ||
    (caps.includes("schedule") && !caps.includes("batch"))
  )
    throw new AutoError("unsupported");
  const db = storage().db;
  if (!b.simulated && caps.includes("schedule")) {
    const pilots = (
      await db.query(
        `SELECT j.info->'automation'->>'trigger' AS source,r.summary->'workbuddy' AS proof
 FROM ek_jobs j JOIN ek_runs r ON r.space=j.space AND r.id=j.info->'versions'->0->>'reportId'
 WHERE j.space=$1 AND j.state='completed' AND j.info->'automation'->>'id'=$2
 AND j.info->'automation'->>'generation'=$3 AND j.info->'automation'->>'fingerprint'=$4`,
        [p.id, id, String(b.generation), b.fingerprint],
      )
    ).rows;
    const passed = (source: string, total: number) =>
      pilots.some(
        (x) =>
          x.source === source &&
          x.proof?.total === total &&
          x.proof.completed === total &&
          x.proof.account === b.account &&
          !x.proof.simulated &&
          x.proof.dispatch === c.dispatch,
      );
    if (!passed("experiment", 6) || !passed("schedule", 4)) throw new AutoError("unsupported");
  }
  await db.query(
    `INSERT INTO ek_wb_capabilities(space,id,generation,verified,capabilities,evidence,profile) VALUES($1,$2,$3,$4,$5,$6,$7)
 ON CONFLICT(space,id) DO UPDATE SET generation=$3,verified=$4,capabilities=$5,evidence=$6,profile=$7`,
    [p.id, id, b.generation, Date.now(), caps, digest(JSON.stringify(r)), profileKey()],
  );
  await db.query("UPDATE ek_wb_grants SET failures=0 WHERE space=$1 AND id=$2 AND generation=$3", [
    p.id,
    id,
    b.generation,
  ]);
}
export async function reserve(db: PoolClient, p: Project, s: AutoSpec, ref: string) {
  await checkSpec(db, p, s);
  const account = await debit(db, p, s, s.maxTurns + 1);
  await db.query("INSERT INTO ek_wb_auto_attempts(ref,account,target,due) VALUES($1,$2,$3,$4)", [
    ref,
    account,
    s.dispatch,
    Date.now(),
  ]);
}
export async function debit(
  db: PoolClient,
  p: Project,
  s: Pick<AutoSpec, "id" | "generation">,
  turns: number,
) {
  const account = (
    await db.query(
      "SELECT account FROM ek_wb_grants WHERE space=$1 AND id=$2 AND generation=$3 AND secret IS NOT NULL FOR UPDATE",
      [p.id, s.id, s.generation],
    )
  ).rows[0]?.account;
  if (!account) throw new AutoError("auth_required");
  const used = await db.query(
    `INSERT INTO ek_wb_usage(space,account,day,tasks,turns) VALUES($1,$2,$3,1,$4)
 ON CONFLICT(space,account,day) DO UPDATE SET tasks=ek_wb_usage.tasks+1,turns=ek_wb_usage.turns+$4 WHERE ek_wb_usage.tasks<$5`,
    [p.id, account, day(), turns, active().daily],
  );
  if (!used.rowCount) throw new AutoError("quota_exhausted");
  return account;
}
