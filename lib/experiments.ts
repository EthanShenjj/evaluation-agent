import type { ReportIndex, Summary, TrialRow } from "./engine";

export const versionLimit = 8;
export type Progress = {
  done: number;
  total: number;
  version: number;
  completed: number;
  failed: number;
  caseId: string;
  attempt: number;
  stage: "执行" | "评审" | "保存" | "已保存";
};

import type { Plan } from "./planning";
export function conditionKey(input: Summary | Pick<Plan, "request" | "template">) {
  if ("request" in input) {
    const { datasetId, k, mode, rubricId } = input.request.data;
    const environments = new Set(input.template.versions.map((v) => v.environment ?? "test"));
    if (environments.size !== 1) return undefined;
    const revision = "judgeRevision" in input.request ? input.request.judgeRevision : undefined;
    return JSON.stringify([datasetId, k, mode, rubricId, revision, ...environments]);
  }
  return JSON.stringify([
    input.dataset.id,
    input.k,
    input.mode,
    input.rubric?.id,
    input.rubric?.judgeRevision,
    input.agent.environment ?? "test",
  ]);
}
export function compatible(a: Summary, b: Summary) {
  return conditionKey(a) === conditionKey(b);
}

export function canRetry(run: Summary, t: Pick<TrialRow, "passed" | "error" | "judge">) {
  if (t.passed) return false;
  return run.mode !== "import" || (!!run.rubric && !t.error && !!t.judge?.error);
}

export function caseResults(reports: ReportIndex[]) {
  const tables = reports.map((report) => {
    const seen = new Map<string, Set<number>>();
    const scores = new Map<string, number>();
    for (const row of report.trials) {
      const ordinals = seen.get(row.caseId) ?? new Set<number>();
      if (ordinals.has(row.attempt) || row.attempt < 1 || row.attempt > report.k)
        throw Error("重复或异常的执行序号");
      ordinals.add(row.attempt);
      seen.set(row.caseId, ordinals);
      if (row.passed) scores.set(row.caseId, (scores.get(row.caseId) ?? 0) + 1);
    }
    if (reports[0].dataset.cases.some((c) => seen.get(c.id)?.size !== report.k))
      throw Error("用例或执行记录缺失");
    return scores;
  });
  return reports[0].dataset.cases.map((c) => {
    const counts = tables.map((scores) => scores.get(c.id) ?? 0);
    return {
      c,
      counts,
      improved: counts.some((n) => n > counts[0]),
      regressed: counts.some((n) => n < counts[0]),
    };
  });
}

export const maxConcurrency = 4;
export type JobState =
  | "queued"
  | "running"
  | "pausing"
  | "paused"
  | "cancelling"
  | "cancelled"
  | "completed"
  | "failed";
export type JobAction = "pause" | "resume" | "cancel";
export type JobVersion = {
  environment?: string;
  name: string;
  version: string;
  done: number;
  failed: number;
  stage: "等待" | "执行" | "评审" | "保存" | "已保存";
  caseId?: string;
  attempt?: number;
  reportId?: string;
};
export type JobInfo = {
  planId?: string;
  baseline?: import("./regression").Baseline;
  comparison?: import("./regression").ComparisonResult;
  scheduledAt?: number;
  policy?: import("./planning").Policy;
  name: string;
  created: number;
  dataset: string;
  mode: Summary["mode"];
  concurrency: number;
  each: number;
  versions: JobVersion[];
};
export type Job = JobInfo & { id: string; state: JobState; message?: string };
export function finished(job: Pick<Job, "state">) {
  return job.state === "completed" || job.state === "cancelled";
}
