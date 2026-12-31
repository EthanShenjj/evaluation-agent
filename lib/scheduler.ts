import { pollProjects } from "./projects";
import { archive } from "./archive";

const runtime = globalThis as typeof globalThis & { evalkitTimer?: boolean };
export function startScheduler() {
  if (runtime.evalkitTimer) return;
  runtime.evalkitTimer = true;
  pollProjects((p) => archive(p.id), 3600000, "自动归档");
}
