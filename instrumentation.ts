export async function register() {
  if (process.env.NEXT_RUNTIME !== "nodejs" || process.env.NEXT_PHASE === "phase-production-build")
    return;
  const { startScheduler } = await import("./lib/scheduler");
  const { startDify } = await import("./lib/dify");
  startDify();
  const { startWorker } = await import("./lib/jobs");
  const { startPlans } = await import("./lib/schedules");
  startPlans();
  startScheduler();
  startWorker();
  const { startAuto } = await import("./lib/workbuddy/worker");
  startAuto();
  const { startGateWorker } = await import("./lib/gate-worker");
  startGateWorker();
  const { startIssueWorker } = await import("./lib/issue-verifications");
  startIssueWorker();
  const { startQualityWorker } = await import("./lib/quality-worker");
  startQualityWorker();
}
