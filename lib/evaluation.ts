import type { Frozen } from "./workbuddy/attempts";
import { coverage, assistedReason } from "./workbuddy/contracts";
import { prepareAuto } from "./workbuddy/access";
import { autoSummary, consentSchema, type AutoSpec } from "./workbuddy/official";
import { environmentFor, validateEnvironment } from "./workbuddy/environments";
import type { PoolClient } from "pg";
import { z } from "zod";
import type { Dataset } from "./engine";
import { stable } from "./issue";
import { digest } from "./storage";
import { evaluate, grade, needsJudge, runSchema, summarize, type Run, type Trial } from "./engine";
import { canRetry, versionLimit } from "./experiments";
import { simulate } from "./examples";
import { execute, judge, combine } from "./providers";
import { datasetById, readRun, workspace, type Project } from "./storage";
import { getSecret } from "./vault";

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
  z
    .object({
      type: z.literal("retry"),
      automation: consentSchema.optional(),
      id: runSchema.shape.agentId,
    })
    .strict(),
]);
export type Evaluation = z.infer<typeof evaluationSchema>;

export function trajectorySignature(d: Dataset) {
  const rules = d.cases.flatMap((c) => (c.trajectory ? [[c.id, c.trajectory]] : []));
  return rules.length ? digest(stable({ algorithm: 1, rules })) : undefined;
}
// Resolve immutable assets for both direct requests and persisted jobs. Clients never enter job data.
export async function prepare(
  p: Project,
  a: Evaluation,
  db?: PoolClient,
  entry: "other" | "manual" | "worker" | "schedule" = "other",
  frozenSpec?: AutoSpec,
  expertOnly = false,
) {
  const state = await workspace(p.id, db);
  let previous: Run | undefined;
  let config: z.infer<typeof batchSchema> | z.infer<typeof runSchema>;
  if (a.type === "retry") {
    previous = (await readRun(p.id, a.id, false, db)) as Run;
    config = {
      automation: a.automation,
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
    state.datasets.find((d) => d.id === datasetId) ?? (await datasetById(p.id, datasetId, db));
  if (!selected) throw Error("评测集不存在");
  const dataset = selected;
  if (!dataset.cases.length) throw Error("空评测集不能运行，请先添加用例");
  if (!state.datasets.includes(dataset)) state.datasets.push(dataset);
  if (mode === "demo" && (p.space !== "demo" || rubricId))
    throw Error("模拟执行仅在示例项目中提供，不调用 Judge");
  const rubric = state.rubrics.find((r) => r.id === rubricId);
  if (rubricId && !rubric) throw Error("找不到评分标准");
  if (
    !rubric &&
    dataset.cases.some((c) => needsJudge(c) && (!expertOnly || c.judgeThreshold != null))
  )
    throw Error("开放式用例或指定及格线时必须选择 LLM Judge 评分标准");
  function client(id?: string) {
    const config = state.connections.find((c) => c.id === id);
    if (!config) throw Error("请先配置模型连接，并为 Agent 绑定连接");
    return { config, key: config.protocol === "workbuddy" ? "" : getSecret(p.dir, config) };
  }
  const versions = ("agentIds" in config ? config.agentIds : [config.agentId]).map((agentId) => {
    const agent = state.agents.find((x) => x.id === agentId);
    if (!agent) throw Error("找不到 Agent 版本");
    return { agent, runner: mode === "live" ? client(agent.connectionId) : undefined };
  });
  const wb = versions.find((v) => v.runner?.config.protocol === "workbuddy")?.runner?.config;
  const desktop = wb?.protocol === "workbuddy" ? wb : undefined;
  if ((!desktop || desktop.dispatch === "claim") && (config.automation || frozenSpec))
    throw Error("执行目标不一致");
  if (desktop?.dispatch === "claim" && entry === "schedule") throw Error(assistedReason);
  if (desktop) {
    if (entry === "other") throw Error(assistedReason + "。手动实验请使用后台队列");
    if (versions.length !== 1 || p.space !== "local") throw Error("WorkBuddy 仅支持本地单版本串行");
    if (dataset.cases.length * k > 10) throw Error("WorkBuddy 试点每批最多执行 10 次");
    dataset.cases.forEach(validateEnvironment);
    if (
      desktop.dispatch !== "cloud_acp" &&
      dataset.cases.some((c) => environmentFor(c).template === "native_xlsx")
    )
      throw Error("原生工作簿仅限官方云端任务");
  } else if (mode === "live" && dataset.cases.some((c) => c.taskEnvironment))
    throw Error("请绑定 WorkBuddy 桌面连接运行此任务环境");
  const reviewer = rubric ? client(rubric.connectionId) : undefined;
  const indices = Array.from({ length: dataset.cases.length * k }, (_, i) => i).filter(
    (i) => !previous || canRetry(previous, previous.trials[i]),
  );
  if (!indices.length) throw Error("没有可重试的失败记录");
  let automation: AutoSpec | undefined;
  if (desktop && desktop.dispatch !== "claim") {
    const templates = indices.map((i) => environmentFor(dataset.cases[Math.floor(i / k)]).template);
    const snapshot = digest(
      stable({ agent: versions[0].agent, dataset, desktop, k, rubric: rubric ?? null }),
    );
    automation =
      entry === "worker"
        ? frozenSpec
        : await prepareAuto(
            p,
            desktop,
            config.automation,
            indices.length,
            templates,
            previous ? "retry" : entry === "schedule" ? "schedule" : "experiment",
            snapshot,
          );
    if (
      !automation ||
      automation.snapshot !== snapshot ||
      automation.id !== desktop.id ||
      automation.tasks !== indices.length ||
      automation.dispatch !== desktop.dispatch
    )
      throw Error("授权或评测参数已变化");
    if (
      previous &&
      (previous.workbuddy?.version !== 2 ||
        previous.workbuddy.account !== automation.account ||
        previous.workbuddy.snapshot !== snapshot ||
        previous.workbuddy.simulated !== automation.simulated)
    )
      throw Error("请使用原账号和原执行环境重试");
  }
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
    async function attempt(
      i: number,
      signal: AbortSignal,
      reviewing: () => Promise<void>,
      frozen?: Frozen,
    ) {
      signal.throwIfAborted();
      const c = dataset.cases[Math.floor(i / k)];
      if (desktop) {
        if (!frozen || frozen.execution.caseId !== c.id || frozen.execution.attempt !== (i % k) + 1)
          throw Error("WorkBuddy 尝试不匹配");
        trials[i] = { ...grade(c, frozen.execution), workbuddy: frozen.proof };
      } else if (runner) trials[i] = grade(c, await execute(runner, agent, c, (i % k) + 1, signal));
      else if (generated) trials[i] = grade(c, generated[i]);
      else if (previous) {
        const {
          trajectory: oldTrajectory,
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
      if (expertOnly && needsJudge(c) && !t.reason) {
        // An open answer without a machine judge must not count as an automatic pass.
        trials[i] = { ...t, passed: false, reason: "需专家判定" };
      }
      if (reviewer && rubric && !t.error) {
        await reviewing();
        const verdict =
          !Object.keys(t.outcome).length && !t.trace.length
            ? { details: [], ms: 0, tokens: 0, error: "缺少可评分的结果与轨迹" }
            : await judge(reviewer, rubric, c, t, signal);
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
        ...(dataset.cases.some((c) => c.trajectory)
          ? { trajectorySignature: trajectorySignature(dataset) }
          : {}),
        name,
        k,
        time: Date.now(),
        mode,
        trials,
        stats: summarize(trials),
        ...(desktop
          ? {
              workbuddy:
                desktop.dispatch !== "claim"
                  ? autoSummary(automation!, trials, desktop.desktopVersion)
                  : {
                      version: 1 as const,
                      desktopVersion: desktop.desktopVersion,
                      dispatch: desktop.dispatch,
                      eligible: false as const,
                      ...coverage(trials),
                    },
            }
          : {}),
        batch:
          versions.length > 1 ? { id: batchId, index: version, size: versions.length } : undefined,
        retry: previous ? { of: previous.id, indices } : undefined,
        source: src
          ? { id: src.id, name: src.name, model: src.model, protocol: src.protocol }
          : undefined,
        rubric: rubric && reviewer ? { ...rubric, model: reviewer.config.model } : undefined,
      };
    }
    return { trials, attempt, report };
  }
  return {
    state,
    name,
    k,
    mode,
    dataset,
    indices,
    rubric,
    desktop,
    automation,
    agents: versions.map((v) => v.agent),
    versionPlan,
  };
}
