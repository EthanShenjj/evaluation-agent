import { randomUUID } from "node:crypto";
import { request as http } from "node:http";
import { request as https } from "node:https";
import type { PoolClient } from "pg";
import type { JobInfo, JobState } from "./experiments";
import type { Notice, Policy } from "./planning";
import { measure, point, regressionAlerts, type ComparisonResult } from "./regression";
import type { Summary } from "./engine";
import { storage, type Project } from "./storage";
import { seal, unseal } from "./vault";

const binding = (space: string) => Buffer.from("evalkit-hook:" + space);
export function protectHook(p: Project, address: string) {
  let url: URL;
  try {
    url = new URL(address);
  } catch {
    throw Error("Webhook 地址格式不正确");
  }
  const local =
    url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  if ((!local && url.protocol !== "https:") || url.username || url.password || url.hash)
    throw Error("Webhook 仅支持 HTTPS 或本机 HTTP，不允许用户名、密码或片段");
  return { host: url.host, secret: seal(p.dir, binding(p.id), url.href) };
}

export function anomalies(policy: Policy, results: Notice["results"]) {
  const messages: string[] = [];
  for (const r of results) {
    const add = (msg: string) => messages.push(r.agent + " · " + msg);
    const pass = (r.passed * 100) / r.total;
    if (policy.pass != null && pass < policy.pass)
      add("成功率 " + Number(pass.toFixed(2)) + "% < " + policy.pass + "%");
    if (policy.failed != null && r.total - r.passed >= policy.failed)
      add("失败 " + (r.total - r.passed) + " 次 ≥ " + policy.failed + " 次");
    if (policy.latency != null && r.avgMs > policy.latency)
      add("平均耗时 " + Number(r.avgMs.toFixed(2)) + " ms > " + policy.latency + " ms");
    if (policy.unsafe != null && r.unsafe >= policy.unsafe)
      add("安全违规 " + r.unsafe + " 次 ≥ " + policy.unsafe + " 次");
    if (policy.judge != null) {
      if (r.judge == null) add("Judge 无有效评分");
      else if (r.judge < policy.judge)
        add("Judge 均分 " + Number(r.judge.toFixed(2)) + " < " + policy.judge);
    }
  }
  return messages;
}

// The job transition and inbox record commit together. Network I/O is performed later.
export async function recordNotice(
  db: PoolClient,
  space: string,
  jobId: string,
  state: JobState,
  info: JobInfo,
) {
  const policy = info.policy;
  const baseline = state === "completed" ? info.baseline : undefined;
  if (!baseline && (!policy || policy.mode === "off")) return;
  const ids = info.versions.flatMap((v) => (v.reportId ? [v.reportId] : []));
  const { rows } = await db.query<{ summary: Summary }>(
    "SELECT summary FROM ek_runs WHERE space=$1 AND id=ANY($2::text[]) ORDER BY array_position($2::text[],id)",
    [space, ids],
  );
  let comparison: ComparisonResult | undefined;
  const added: string[] = [];
  for (const { summary } of rows)
    if (summary.workbuddy?.version === 2 && summary.workbuddy.unknown > 0)
      added.push("WorkBuddy 有 " + summary.workbuddy.unknown + " 次结果无法判定");
  if (baseline) {
    const points = rows.map(({ summary }) => point(summary));
    const base =
      baseline.kind === "version"
        ? rows.find((r) => r.summary.agent.id === baseline.agentId)?.summary
        : (
            await db.query<{ summary: Summary }>(
              "SELECT summary FROM ek_runs WHERE space=$1 AND id=$2",
              [space, baseline.reportId],
            )
          ).rows[0]?.summary;
    if (base && points.length === ids.length) {
      comparison = measure(point(base), points, baseline.limits);
      await db.query(
        "UPDATE ek_jobs SET info=jsonb_set(info,'{comparison}',$3::jsonb) WHERE space=$1 AND id=$2",
        [space, jobId, comparison],
      );
      added.push(...regressionAlerts(comparison, points, baseline));
    } else added.push("无法读取基线或完整报告，请检查计划配置和存储。");
  }
  if (!policy || policy.mode === "off") return;
  const results = rows.map(({ summary: r }) => ({
    id: r.id,
    agent: r.agent.name + " " + r.agent.version,
    passed: r.stats.passed,
    total: r.stats.total,
    avgMs: r.stats.ms / r.stats.total,
    unsafe: r.stats.unsafe,
    judge: r.stats.judge?.average ?? null,
  }));
  const alerts =
    state === "failed"
      ? ["后台执行中断，请检查连接和存储。"]
      : state === "paused"
        ? [
            info.automation
              ? info.desktop?.note || "请核对外部任务状态"
              : "服务曾中断，请核对在途请求后恢复。",
          ]
        : [...anomalies(policy, results), ...added];
  if (policy.mode === "alerts" && !alerts.length) return;
  const id = randomUUID(),
    time = Date.now();
  const payload = {
    id,
    time,
    jobId,
    planId: info.planId,
    name: info.name,
    dataset: info.dataset,
    state,
    alerts,
    comparison,
    results,
  };
  await db.query(
    `INSERT INTO ek_notices(space,id,job_id,event,payload,delivery,hook,due)
    SELECT space,$3,id,$4,$5,CASE WHEN hook IS NULL THEN 'local' ELSE 'pending' END,hook,$6
    FROM ek_jobs WHERE space=$1 AND id=$2
    ON CONFLICT(space,job_id,event) DO NOTHING`,
    [space, jobId, id, state, payload, time],
  );
}

export function sendProtectedNotice(p: Project, secret: Buffer, id: string, event: unknown) {
  return post(unseal(p.dir, binding(p.id), secret), id, JSON.stringify(event));
}
function post(address: string, id: string, body: string) {
  const url = new URL(address);
  return new Promise<boolean>((resolve) => {
    const send = url.protocol === "https:" ? https : http;
    const req = send(
      url,
      {
        method: "POST",
        signal: AbortSignal.timeout(8000),
        headers: {
          "Content-Type": "application/json",
          "X-EvalKit-Event": id,
        },
      },
      (res) => {
        resolve(!!res.statusCode && res.statusCode >= 200 && res.statusCode < 300);
        res.destroy();
      },
    );
    req.on("error", () => resolve(false));
    req.end(body);
  });
}
// Lease each delivery so another process can recover it after a crash.
export async function deliver(p: Project, now = Date.now()) {
  const { db } = storage();
  const { rows } = await db.query(
    `UPDATE ek_notices SET due=$2+30000::bigint,attempts=attempts+1
    WHERE space=$1 AND id IN (SELECT id FROM ek_notices WHERE space=$1 AND delivery='pending' AND due<=$2
      ORDER BY seq LIMIT 4 FOR UPDATE SKIP LOCKED) RETURNING id,payload,attempts,hook`,
    [p.id, now],
  );
  await Promise.all(
    rows.map(async (row) => {
      let ok = false;
      try {
        if (row.attempts <= 3)
          ok = await post(
            unseal(p.dir, binding(p.id), row.hook),
            row.id,
            JSON.stringify(row.payload),
          );
      } catch {
        /* Do not log the destination or a response containing secrets. */
      }
      const state = ok ? "sent" : row.attempts >= 3 ? "failed" : "pending";
      await db.query(
        `UPDATE ek_notices SET delivery=$3,due=$4,hook=CASE WHEN $3='pending' THEN hook ELSE NULL END
      WHERE space=$1 AND id=$2 AND attempts=$5`,
        [
          p.id,
          row.id,
          state,
          state === "pending" ? now + row.attempts * 30000 : null,
          row.attempts,
        ],
      );
    }),
  );
}
