import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type { Workspace, Run } from "../lib/engine";
import { getSecret } from "../lib/vault";
import { listProjects } from "../lib/projects";
import { queryTraces } from "../lib/trace-store";
import { graphError, summarizeTrace } from "../lib/tracing";
import { readEvents } from "../lib/lab-archive";
import {
  initialize,
  datasetById,
  install,
  project,
  readRun,
  readTrial,
  storage,
  transaction,
  workspace,
  type Project,
} from "../lib/storage";

async function verifySchema() {
  const required: Record<string, string[]> = {
    ek_spaces: ["policy", "redaction_salt"],
    ek_projects: ["namespace", "name", "seq"],
    ek_traces: ["updated", "spans", "archive_key", "archive_bytes", "session_key"],
    ek_lab_settings: ["observe", "hosts", "tools", "sessions", "session_epoch"],
    ek_lab_runners: ["token_hash", "capabilities"],
    ek_lab_tasks: ["spec", "policy", "ended", "summary", "pinned"],
    ek_lab_events: ["object_key", "bytes", "raw_bytes", "sha", "event_hashes", "archived"],
    ek_lab_cases: ["scenario"],
    ek_lab_scores: ["result", "revision", "scenario", "through"],
    ek_lab_baselines: ["snapshot"],
    ek_judge_policies: ["revision", "config"],
    ek_judge_audit: ["detail"],
  };
  const { rows } = await storage().db.query(
    `SELECT table_name,column_name FROM information_schema.columns
     WHERE table_schema=current_schema() AND table_name=ANY($1::text[])`,
    [Object.keys(required)],
  );
  const known = new Set(rows.map((r) => r.table_name + "." + r.column_name));
  for (const [table, columns] of Object.entries(required)) {
    for (const field of ["space", ...columns])
      if (!known.has(table + "." + field))
        throw Error("存储结构缺少 " + table + "." + field + "，请先运行 npm run storage:up");
  }
}

// Read-only validation. Keep each object read under the same shared lock as
// normal detail requests. Only identifiers are paged into memory up front.
async function verifyEvidence(space: string) {
  const { db } = storage();
  let inbox = 0, lab = 0;
  for (const source of ["inbox", "lab"] as const) {
    let after = "";
    for (;;) {
      const { rows } = await db.query<{ id: string }>(
        source === "inbox"
          ? "SELECT id FROM ek_traces WHERE space=$1 AND id>$2 ORDER BY id LIMIT 200"
          : "SELECT DISTINCT task AS id FROM ek_lab_events WHERE space=$1 AND task>$2 ORDER BY task LIMIT 200",
        [space, after],
      );
      if (!rows.length) break;
      for (const { id } of rows) {
        after = id;
        if (source === "inbox") {
          const record = await queryTraces(space, new URLSearchParams({ id }));
          if (!record || !("spans" in record) || !record.spans.length ||
              record.spans.some((s) => s.traceId !== id) || graphError(record.spans) ||
              !isDeepStrictEqual(JSON.parse(JSON.stringify(summarizeTrace(record.spans))), record.summary))
            throw Error("采集轨迹不完整 " + id);
          inbox++;
        } else {
          await transaction(async (client) => {
            const { rows: chunks } = await client.query<{ object_key: string; archived: boolean }>(
              "SELECT object_key,archived FROM ek_lab_events WHERE space=$1 AND task=$2 ORDER BY seq FOR SHARE",
              [space, id],
            );
            if (chunks.some((c) =>
              !c.object_key.startsWith(space + "/lab/" + (c.archived ? "archive/" : "hot/") + id + "/"),
            ))
              throw Error("实验室证据路径错误 " + id);
            const record = await readEvents(client, space, id);
            if (!record.events.length) throw Error("实验室证据不完整 " + id);
            lab += chunks.length;
          });
        }
      }
    }
  }
  return { inbox, lab };
}

function legacy(p: Project) {
  const files = existsSync(p.dir) ? readdirSync(p.dir).filter((f) => f.endsWith(".json")) : [];
  if (!files.length) return;
  const bytes = (name: string) => readFileSync(join(p.dir, name + ".json"));
  const raw = bytes("workspace");
  const state: Workspace = JSON.parse(raw.toString());
  state.connections ??= [];
  state.rubrics ??= [];
  const hash = createHash("sha256").update(raw);
  const read = (id: string): Run => JSON.parse(bytes(id).toString());
  const ids = new Set<string>();
  for (const { id } of state.runs) {
    if (!/^[\w-]+$/.test(id) || ids.has(id) || id === "workspace") throw Error("实验 ID 无效或重复");
    ids.add(id);
    hash.update(bytes(id));
  }
  if (ids.size + 1 !== files.length) throw Error(p.space + " 存在未登记的 JSON 文件，请先核对");
  for (const c of state.connections) {
    if (!/^[\w-]+$/.test(c.id)) throw Error("连接 ID 无效");
  }
  return { state, hash: hash.digest("hex"), read };
}

async function verify(p: Project, original: ReturnType<typeof legacy>) {
  const {
    rows: [marker],
  } = await storage().db.query("SELECT migrated_hash FROM ek_spaces WHERE space=$1", [p.id]);
  if (!marker || (original && marker.migrated_hash !== original.hash))
    throw Error(p.space + " 尚未迁移或源文件已变化");
  const state = await workspace(p.id);
  let count = 0,
    reviews = 0;
  const old = new Map(original?.state.runs.map((r) => [r.id, r]));
  for (const kind of ["agents", "datasets", "rubrics", "connections"] as const) {
    for (const item of original?.state[kind] ?? []) {
      const active =
        kind === "datasets"
          ? await datasetById(p.id, item.id)
          : state[kind].find((a) => a.id === item.id);
      if (
        !active ||
        !isDeepStrictEqual(
          kind === "connections" ? { ...active, hasKey: (item as { hasKey: boolean }).hasKey } : active,
          item,
        )
      )
        throw Error("资产不一致 " + item.id);
    }
  }
  for (const c of state.connections) getSecret(p.dir, c);
  for (const summary of state.runs) {
    const run = (await readRun(p.id, summary.id, false)) as Run;
    const sample = Math.floor(run.trials.length / 2);
    if (!isDeepStrictEqual(await readTrial(p.id, run.id, sample), run.trials[sample]))
      throw Error("分段读取错误 " + run.id);
    count += run.trials.length;
    reviews += run.trials.filter((t) => t.review).length;
    if (original && old.has(run.id)) {
      const before = original.read(run.id);
      // Reviews are the only mutable field after migration. Initial import checks them too.
      for (const [i, t] of before.trials.entries()) {
        if (t.review && !run.trials[i]?.review) throw Error("缺失复核 " + run.id);
        delete t.review;
        delete run.trials[i].review;
      }
      if (!isDeepStrictEqual(before, run) || !isDeepStrictEqual(summary, old.get(run.id)))
        throw Error("与原报告不一致 " + run.id);
      old.delete(run.id);
    }
  }
  if (old.size) throw Error("缺失旧实验");
  const evidence = await verifyEvidence(p.id);
  console.log(p.space, {
    agents: state.agents.length,
    datasets: state.datasets.length,
    runs: state.runs.length,
    trials: count,
    reviews,
    legacy: original?.state.runs.length ?? 0,
    ...evidence,
  });
}
async function main() {
  const op = process.argv[2];
  if (!["start", "verify", "migrate"].includes(op)) throw Error("请选择 start、migrate 或 verify");
  if (op !== "verify") {
    await install();
    const { backfillSessions } = await import("../lib/session-trace");
    const count = await backfillSessions();
    if (count) console.log("已补建会话 Trace", count);
  }
  else await verifySchema();
  const names = op === "verify" ? (await listProjects()).map((p) => p.space) : ["demo", "local"];
  for (const name of names) {
    const p = project(name);
    const initialized = await storage().db.query("SELECT 1 FROM ek_spaces WHERE space=$1", [p.id]);
    if (op === "start" && initialized.rowCount) {
      console.log(name, "已就绪");
      continue;
    }
    const original = name.startsWith("p-") ? undefined : legacy(p);
    if (op !== "verify") {
      if (!initialized.rowCount && original)
        for (const c of original.state.connections) getSecret(p.dir, c);
      console.log(
        p.space,
        (await initialize(p, original)) ? (original ? "已迁移" : "已初始化") : "已存在，保持不变",
      );
    } else await verify(p, original);
  }
}
main()
  .catch((err) => {
    console.error(err.message);
    process.exitCode = 1;
  })
  .finally(() => storage().db.end());
