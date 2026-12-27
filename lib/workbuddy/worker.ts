import { project, type Project } from "../storage";
import { executeDue } from "./dispatch";
import { options } from "./config";
import { cloud } from "./cloud";
import { desktop } from "./desktop";

export function runAuto(p: Project) {
  return executeDue(p, async (ctx) => {
    if (ctx.spec.dispatch === "cloud_acp") return cloud(ctx);
    return desktop(ctx);
  });
}
const runtime = globalThis as typeof globalThis & { evalkitWbWorker?: boolean };
export function startAuto() {
  if (runtime.evalkitWbWorker) return;
  runtime.evalkitWbWorker = true;
  async function tick() {
    let delay = 2000;
    try {
      if (await runAuto(project("local"))) delay = 600;
      else if (!options().oauth) delay = 15000;
    } catch {
      delay = 15000;
      console.error("WorkBuddy 自动调度不可用，请检查本机存储");
    }
    setTimeout(tick, delay).unref();
  }
  void tick();
}
