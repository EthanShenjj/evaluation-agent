import { archive, usage } from "./archive";
import { policySchema } from "./retention";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { agentSchema, connectionSchema, rubricSchema, datasetSchema } from "./engine";
import type { Progress } from "./experiments";
import { evaluationSchema, prepare } from "./evaluation";

import { getSecret, setSecret } from "./vault";
import { probe, type Client } from "./providers";
import {
  addAsset,
  reviseDataset,
  initialize,
  project,
  readRun,
  readTrial,
  storage,
  transaction,
  workspace,
  writeRun,
} from "./storage";
const apiKey = z
  .string()
  .trim()
  .max(4096)
  .regex(/^[!-~]*$/, "Key 只能包含可打印的 ASCII 字符");
const spaceSchema = z.enum(["demo", "local"]);
const key = z.string().regex(/^[\w-]+$/);

// Normal and calibration-derived standards share the same asset checks.
export async function addRubric(
  db: Parameters<typeof addAsset>[0],
  space: string,
  id: string,
  input: unknown,
) {
  const data = rubricSchema.parse(input);
  const connection = await db.query(
    "SELECT 1 FROM ek_assets WHERE space=$1 AND kind='connections' AND id=$2 AND value->>'protocol'='chat'",
    [space, data.connectionId],
  );
  if (!connection.rowCount) throw Error("Judge 必须使用对话模型连接");
  try {
    await addAsset(db, space, "rubrics", { ...data, id });
  } catch (error) {
    if ((error as { code?: string }).code === "23505") throw Error("请为评分标准使用新名称");
    throw error;
  }
}
const action = z.discriminatedUnion("type", [
  z.object({ type: z.literal("policy"), data: policySchema }),
  z.object({ type: z.literal("archive") }).strict(),
  z.object({ type: z.literal("pin"), id: key, index: z.int().nonnegative(), pinned: z.boolean() }),
  z.object({ type: z.literal("reviseDataset"), id: key, data: datasetSchema }),
  z.object({ type: z.literal("dataset"), data: datasetSchema }),
  z.object({ type: z.literal("connection"), data: connectionSchema, apiKey: apiKey.default("") }),
  z.object({ type: z.literal("credential"), id: key, apiKey }),
  z.object({ type: z.literal("probe"), id: key }),
  z.object({ type: z.literal("rubric"), data: rubricSchema }),
  z.object({ type: z.literal("agent"), data: agentSchema }),
  ...evaluationSchema.options,
  z.object({
    type: z.literal("review"),
    id: key,
    index: z.int().nonnegative(),
    decision: z.enum(["认可", "异议"]),
    note: z.string().trim().min(1).max(1000),
  }),
]);
export async function openProject(space: unknown) {
  const p = project(spaceSchema.parse(space));
  const { rowCount } = await storage().db.query("SELECT 1 FROM ek_spaces WHERE space=$1", [p.id]);
  if (!rowCount) await initialize(p);
  return p;
}
export async function load(
  space: unknown,
  id?: string | null,
  view?: string | null,
  index?: string | null,
) {
  const p = await openProject(space);
  if (view === "storage") return usage(p.id);
  if (!id) return workspace(p.id);
  if (index != null)
    return readTrial(
      p.id,
      key.parse(id),
      Number(
        z
          .string()
          .regex(/^\d{1,6}$/)
          .parse(index),
      ),
    );
  return readRun(p.id, key.parse(id), view === "index");
}
export async function mutate(
  space: unknown,
  body: unknown,
  signal = new AbortController().signal,
  progress?: (done: number, total: number, event: Progress) => void,
) {
  const a = action.parse(body);
  const p = await openProject(space);
  const { dir, id: projectId } = p;
  const id = randomUUID();
  if (a.type === "policy") {
    await storage().db.query("UPDATE ek_spaces SET policy=$2 WHERE space=$1", [projectId, a.data]);
    return { usage: await usage(projectId) };
  }
  if (a.type === "archive") {
    const job = await archive(projectId, true);
    return { usage: await usage(projectId), job };
  }
  if (a.type === "pin") {
    const result = await storage().db.query(
      "UPDATE ek_trials SET pinned=$4 WHERE space=$1 AND run_id=$2 AND idx=$3",
      [projectId, a.id, a.index, a.pinned],
    );
    if (!result.rowCount) throw Error("执行记录不存在");
    return { pinned: a.pinned };
  }
  if (a.type === "review") {
    const review = { decision: a.decision, note: a.note };
    const result = await storage().db.query(
      "UPDATE ek_trials SET review=$4 WHERE space=$1 AND run_id=$2 AND idx=$3",
      [projectId, a.id, a.index, review],
    );
    if (!result.rowCount) throw Error("执行记录不存在");
    return { review };
  }
  // Preserve the synchronous & NDJSON API for older integrations.
  if (a.type === "run" || a.type === "retry" || a.type === "batch") {
    const plan = await prepare(p, a);
    const { indices, agents, dataset, k } = plan;
    const total = indices.length * agents.length;
    const ids: string[] = [];
    for (let version = 0; version < agents.length; version++) {
      signal.throwIfAborted();
      const lane = plan.versionPlan(version, Date.now());
      let completed = 0,
        failed = 0;
      function emit(i: number, stage: Progress["stage"]) {
        const done = version * indices.length + completed;
        progress?.(done, total, {
          done,
          total,
          version,
          completed,
          failed,
          stage,
          caseId: dataset.cases[Math.floor(i / k)].id,
          attempt: (i % k) + 1,
        });
      }
      for (const i of indices) {
        signal.throwIfAborted();
        emit(i, "执行");
        const trial = await lane.attempt(i, signal, async () => emit(i, "评审"));
        if (!trial.passed) failed++;
        completed++;
      }
      const last = indices[indices.length - 1];
      emit(last, "保存");
      signal.throwIfAborted();
      const run = lane.report(agents.length === 1 ? id : randomUUID(), id);
      await transaction(async (db) => {
        await writeRun(db, projectId, run, plan.state);
        signal.throwIfAborted();
      });
      ids.push(run.id);
      emit(last, "已保存");
    }
    return { state: await workspace(projectId), id: ids[0], ids };
  }
  const state = await workspace(projectId);
  function connection(id?: string) {
    const c = state.connections.find((c) => c.id === id);
    if (!c) throw Error("请先配置模型连接，并为 Agent 绑定连接");
    return c;
  }
  function client(id?: string): Client {
    const config = connection(id);
    return { config, key: getSecret(dir, config) };
  }
  if (a.type === "probe") {
    await probe(client(a.id), signal);
    return { ok: true };
  }
  if (a.type === "connection") {
    if (a.data.protocol === "workbuddy" && (a.apiKey || p.space !== "local"))
      throw Error("WorkBuddy 仅支持本地项目，请使用专属授权或配对");
    if (state.connections.some((c) => c.name === a.data.name)) throw Error("连接名称已存在");
    const entry = { ...a.data, id, hasKey: !!a.apiKey };
    await transaction(async (db) => {
      await addAsset(db, projectId, "connections", entry);
      setSecret(dir, entry, a.apiKey);
    });
  } else if (a.type === "credential") {
    const entry = connection(a.id);
    if (entry.protocol === "workbuddy") throw Error("请使用 WorkBuddy 授权或配对");
    entry.hasKey = !!a.apiKey;
    await transaction(async (db) => {
      await db.query(
        "UPDATE ek_assets SET value=$3 WHERE space=$1 AND kind='connections' AND id=$2",
        [projectId, entry.id, entry],
      );
      setSecret(dir, entry, a.apiKey);
    });
    return { state: await workspace(projectId), id: entry.id };
  } else if (a.type === "rubric") {
    await addRubric(storage().db, projectId, id, a.data);
  } else if (a.type === "agent") {
    if (state.agents.some((x) => x.name === a.data.name && x.version === a.data.version))
      throw Error("该 Agent 版本已存在");
    if (a.data.connectionId) a.data.model = connection(a.data.connectionId).model;
    await addAsset(storage().db, projectId, "agents", { id, ...a.data });
  } else if (a.type === "reviseDataset") {
    await reviseDataset(projectId, a.id, id, a.data);
  } else if (a.type === "dataset") {
    if (state.datasets.some((x) => x.name === a.data.name)) throw Error("请为评测集使用新名称");
    await reviseDataset(projectId, null, id, a.data);
  } else {
  }
  return { state: await workspace(projectId), id };
}
