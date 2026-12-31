import { z } from "zod";
import { evaluate, grade, needsJudge, runSchema, summarize, type Run, type Trial } from "./engine";
import { canRetry, versionLimit } from "./experiments";
import { simulate } from "./examples";
import { execute, judge, combine } from "./providers";
import { datasetById, readRun, workspace, type Project } from "./storage";
import { getSecret } from "./vault";
import { authorize, getJudgePolicy } from "./judge-policy";

const batchSchema = runSchema
  .omit({ agentId: true, records: true })
  .extend({
    agentIds: z
      .array(runSchema.shape.agentId)
      .min(2)
      .max(versionLimit)
      .refine((ids) => new Set(ids).size === ids.length, "不能重复选择同一版本"),
    mode: z.enum(["demo", "live"]),
  })
  .strict();
export const evaluationSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("run"), data: runSchema.strict() }),
  z.object({ type: z.literal("batch"), data: batchSchema }),
  z.object({ type: z.literal("retry"), id: runSchema.shape.agentId }).strict(),
]);
export type Evaluation = z.infer<typeof evaluationSchema>;

// Resolve immutable assets for both direct requests and persisted jobs. Clients never enter job data.
export async function prepare(p: Project, a: Evaluation, fromQueue = false) {
  const state = await workspace(p.id);
  let previous: Run | undefined;
  let config: z.infer<typeof batchSchema> | z.infer<typeof runSchema>;
  if (a.type === "retry") {
    previous = (await readRun(p.id, a.id, false)) as Run;
    config = {
      name: previous.name.replace(/ · 重试$/, "").slice(0, 95) + " · 重试",
      k: previous.k,
      datasetId: previous.dataset.id,
      mode: previous.mode,
      rubricId: previous.rubric?.id,
      agentId: previous.agent.id,
    };
  } else config = a.data;
  const { name, k, mode, rubricId, datasetId } = config;
  const selected =
    state.datasets.find((d) => d.id === datasetId) ?? (await datasetById(p.id, datasetId));
  if (!selected) throw Error("评测集不存在");
  const dataset = selected;
  if (!dataset.cases.length) throw Error("空评测集不能运行，请先添加用例");
  if (!state.datasets.includes(dataset)) state.datasets.push(dataset);
  if (mode === "demo" && (p.space !== "demo" || rubricId))
    throw Error("模拟执行仅在示例项目中提供，不调用 Judge");
  const rubric = state.rubrics.find((r) => r.id === rubricId);
  if (rubricId && !rubric) throw Error("找不到评分标准");
  if (!rubric && dataset.cases.some(needsJudge))
    throw Error("开放式用例或指定及格线时必须选择 LLM Judge 评分标准");
  function client(id?: string) {
    const config = state.connections.find((c) => c.id === id);
    if (!config) throw Error("请先配置模型连接，并为 Agent 绑定连接");
    return { config, key: getSecret(p.dir, config) };
  }
  const versions = ("agentIds" in config ? config.agentIds : [config.agentId]).map((agentId) => {
    const agent = state.agents.find((x) => x.id === agentId);
    if (!agent) throw Error("找不到 Agent 版本");
    return { agent, runner: mode === "live" ? client(agent.connectionId) : undefined };
  });
  const reviewer = rubric ? client(rubric.connectionId) : undefined;
  // Only read the revision from stored jobs/reports. External schemas never accept it.
  const revision = fromQueue
    ? ((a as Evaluation & { judgeRevision?: number }).judgeRevision ?? 0)
    : previous
      ? (previous.rubric?.judgeRevision ?? 0)
      : undefined;
  const frozen = reviewer ? await getJudgePolicy(p.id, revision) : undefined;
  if (reviewer && frozen) {
    if (!frozen.revision) throw Error("尚无评审授权，请在评分器中授权模型并重新提交实验或计划");
    await authorize(p, frozen, "rubric", reviewer.config);
  }
  const request = frozen ? { ...a, judgeRevision: frozen.revision } : a;
  const indices = Array.from({ length: dataset.cases.length * k }, (_, i) => i).filter(
    (i) => !previous || canRetry(previous, previous.trials[i]),
  );
  if (!indices.length) throw Error("没有可重试的失败记录");
  const imported =
    mode === "import" && !previous && a.type === "run"
      ? evaluate(dataset, k, a.data.records ?? [])
      : undefined;

  function versionPlan(version: number, seed: number) {
    const { agent, runner } = versions[version];
    const trials: Trial[] = previous ? [...previous.trials] : (imported ?? []);
    const generated =
      mode === "demo"
        ? simulate(dataset, k, seed + version, agent.version === "v2.0" ? 0.22 : 0.09, 2600)
        : undefined;
    async function attempt(i: number, signal: AbortSignal, reviewing: () => Promise<void>) {
      signal.throwIfAborted();
      const c = dataset.cases[Math.floor(i / k)];
      if (runner) trials[i] = grade(c, await execute(runner, agent, c, (i % k) + 1, signal));
      else if (generated) trials[i] = grade(c, generated[i]);
      else if (previous) {
        const {
          judge: oldJudge,
          review,
          checks,
          reason,
          passed,
          score,
          ...record
        } = previous.trials[i];
        trials[i] = grade(c, record);
      }
      const t = trials[i];
      if (reviewer && rubric && frozen && !t.error) {
        await reviewing();
        const verdict =
          !Object.keys(t.outcome).length && !t.trace.length
            ? { details: [], ms: 0, tokens: 0, error: "缺少可评分的结果与轨迹" }
            : await judge(reviewer, rubric, c, t, signal, p, frozen);
        trials[i] = combine(t, verdict, c.judgeThreshold ?? rubric.threshold);
      }
      return trials[i];
    }
    function report(id: string, batchId: string): Run {
      const src = runner?.config;
      return {
        id,
        agent,
        dataset,
        name,
        k,
        time: Date.now(),
        mode,
        trials,
        stats: summarize(trials),
        batch:
          versions.length > 1 ? { id: batchId, index: version, size: versions.length } : undefined,
        retry: previous ? { of: previous.id, indices } : undefined,
        source: src
          ? { id: src.id, name: src.name, model: src.model, protocol: src.protocol }
          : undefined,
        rubric:
          rubric && reviewer
            ? { ...rubric, model: reviewer.config.model, judgeRevision: frozen?.revision }
            : undefined,
      };
    }
    return { trials, attempt, report };
  }
  return {
    request,
    state,
    name,
    k,
    mode,
    dataset,
    indices,
    rubric,
    agents: versions.map((v) => v.agent),
    versionPlan,
  };
}
