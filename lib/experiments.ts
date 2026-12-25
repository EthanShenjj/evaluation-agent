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

export function compatible(a: Summary, b: Summary) {
  return (
    a.dataset.id === b.dataset.id &&
    a.k === b.k &&
    a.mode === b.mode &&
    a.rubric?.id === b.rubric?.id
  );
}

export function canRetry(run: Summary, t: Pick<TrialRow, "passed" | "error" | "judge">) {
  if (t.passed) return false;
  return run.mode !== "import" || (!!run.rubric && !t.error && !!t.judge?.error);
}

export function caseResults(reports: ReportIndex[]) {
  return reports[0].dataset.cases.map((c, i) => {
    const counts = reports.map(
      (r) => r.trials.slice(i * r.k, (i + 1) * r.k).filter((t) => t.passed).length,
    );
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
