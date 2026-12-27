import { z } from "zod";
import { offlineTrajectory } from "./trajectory";
import { recordSchema } from "./engine";
import { readTrial } from "./storage";
import { offlineEvidence } from "./trajectory-evidence";
import { matchTrajectory } from "./trajectory-match";

const body = z.union([
  z
    .object({
      type: z.literal("previewTrajectory"),
      trajectory: offlineTrajectory,
      record: recordSchema,
    })
    .strict(),
  z
    .object({
      type: z.literal("previewTrajectory"),
      trajectory: offlineTrajectory,
      runId: z.string().regex(/^[\w-]+$/),
      index: z.int().min(0).max(499),
    })
    .strict(),
]);
export async function previewTrajectory(space: string, raw: unknown) {
  const a = body.parse(raw);
  const record = "record" in a ? a.record : await readTrial(space, a.runId, a.index);
  const evidence = offlineEvidence(record, a.trajectory);
  return {
    result: matchTrajectory(a.trajectory, evidence),
    calls: evidence.calls.map((c) => ({
      id: c.id,
      tool: c.tool,
      status: c.status,
      start: c.start,
      end: c.end,
      types: Object.fromEntries(
        Object.entries(c.fields).map(([k, v]) => [k, "value" in v ? typeof v.value : v.missing]),
      ),
    })),
  };
}
