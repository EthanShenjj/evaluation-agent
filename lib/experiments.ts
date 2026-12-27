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
    (a.id === b.id || (!a.workbuddy && !b.workbuddy)) &&
    a.dataset.id === b.dataset.id &&
    a.trajectorySignature === b.trajectorySignature &&
    a.stats.trajectory?.algorithm === b.stats.trajectory?.algorithm &&
    a.k === b.k &&
    a.mode === b.mode &&
    a.rubric?.id === b.rubric?.id
  );
}

export function canRetry(run: Summary, t: Pick<TrialRow, "passed" | "error" | "judge">) {
  if (t.passed || (run.expert?.mode === "expert" && run.stats.failures["需专家判定"])) return false;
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
  | "waiting_external"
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
export type DesktopProgress = {
  state:
    | "queued"
    | "awaiting_claim"
    | "executing"
    | "needs_input"
    | "uncertain"
    | "submitted"
    | "stopped"
    | "done";
  ref?: string;
  deadline?: number;
  phase?: string;
  round?: number;
  remote?: string;
  note?: string;
};
export type JobInfo = {
  expert?: import("./expert").Assignment;
  automation?: import("./workbuddy/official").AutoSpec;
  planRevision?: number;
  desktop?: DesktopProgress;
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
export function needsAttention(job: Job) {
  return !finished(job) || job.desktop?.state === "uncertain";
}
export function finished(job: Pick<Job, "state">) {
  return job.state === "completed" || job.state === "cancelled";
}
