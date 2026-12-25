export async function register() {
  if (process.env.NEXT_RUNTIME !== "nodejs" || process.env.NEXT_PHASE === "phase-production-build")
    return;
  const { startScheduler } = await import("./lib/scheduler");
  const { startWorker } = await import("./lib/jobs");
  const { startPlans } = await import("./lib/schedules");
  startPlans();
  startScheduler();
  startWorker();
}
