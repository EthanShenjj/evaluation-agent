import { project, storage } from "./storage";
import { archive } from "./archive";

const runtime = globalThis as typeof globalThis & { evalkitTimer?: NodeJS.Timeout };
export function startScheduler() {
  if (runtime.evalkitTimer) return;
  async function tick() {
    for (const name of ["demo", "local"] as const) {
      try {
        const space = project(name).id;
        if ((await storage().db.query("SELECT 1 FROM ek_spaces WHERE space=$1", [space])).rowCount)
          await archive(space);
      } catch (e) {
        console.error("自动归档失败", name, (e as Error).message);
      }
    }
  }
  void tick();
  runtime.evalkitTimer = setInterval(tick, 3600000);
  runtime.evalkitTimer.unref();
}
