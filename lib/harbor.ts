import { createHash } from "node:crypto";
import { z } from "zod";
import { labEvent, type LabEvent } from "./lab-types";
import { redact } from "./redact";

const key = z.string().trim().min(1).max(160);
const record = z.record(z.string(), z.unknown());
const metrics = z.record(key, z.number().finite()).refine((x) => Object.keys(x).length > 0);
const upload = z
  .object({
    jobId: key,
    trialId: key,
    trajectory: z.union([z.string().max(4 * 1024 * 1024), record, z.array(record).max(5000)]),
    reward: z.union([z.number().finite(), metrics]).optional(),
    rewardTxt: z.string().max(128).optional(),
    rewardJson: z.string().max(32000).optional(),
  })
  .strict();
type Entry = z.infer<typeof record>;
const stepSchema = z.object({
  step_id: z.int().positive(),
  source: key,
  timestamp: z.string().optional(),
  start_time: z.string().optional(),
  message: z.unknown().optional(),
  content: z.unknown().optional(),
  actions: z.array(record).optional(),
  tool_calls: z.array(record).optional(),
  observation: z.object({ results: z.array(record) }).optional(),
});
function parseRecord(x: string) {
  try {
    return JSON.parse(x);
  } catch {
    throw Error("无法读取 Harbor JSON，请检查文件内容");
  }
}
function readFrames(value: unknown) {
  if (typeof value !== "string") return value;
  const raw = value.trim();
  try {
    return JSON.parse(raw);
  } catch {
    return raw
      .split(/\r?\n/)
      .filter((s) => s.trim())
      .map(parseRecord);
  }
}
function readable(value: unknown) {
  if (typeof value === "string") return value;
  if (!Array.isArray(value)) return "";
  return value
    .filter((x) => x?.type === "text" && typeof x.text === "string")
    .map((x) => x.text)
    .join("\n");
}
function parseSteps(raw: unknown) {
  if (!Array.isArray(raw)) {
    const v1 = z
      .object({
        schema_version: z.string().regex(/^ATIF-v1\./),
        steps: z.array(stepSchema).min(1).max(5000),
      })
      .parse(raw);
    return { steps: v1.steps, finalized: true };
  }
  const frames = z
    .array(
      z.object({
        type: key,
        trajectory_id: key.optional(),
        step: stepSchema.optional(),
        trajectory: record.optional(),
        meta: record.optional(),
      }),
    )
    .min(1)
    .max(5000)
    .parse(raw);
  const meta = frames.find((f) => f.type === "meta")?.meta;
  if (
    meta &&
    (!String(meta.schema_version).startsWith("ATIF-v2.") || meta.document_type !== "trajectories")
  )
    throw Error("请选择已合并的 ATIF v2 JSONL 轨迹，不能导入事件流");
  const ids = new Set(
    frames.filter((f) => f.type === "step").map((f) => key.parse(f.trajectory_id)),
  );
  const roots = frames.filter(
    (f) => f.type === "trajectory" && !f.trajectory?.parent_trajectory_id,
  );
  if (roots.length > 1 || (ids.size > 1 && !roots.length)) throw Error("请一次导入一条主轨迹");
  const main = roots[0];
  const steps = frames
    .filter((f) => f.type === "step" && (!main || f.trajectory_id === main.trajectory_id))
    .map((f) => stepSchema.parse(f.step));
  if (!steps.length) throw Error("ATIF 文件没有可读步骤");
  const finalized =
    main?.trajectory?.status === "completed" &&
    (!main.trajectory.step_count || main.trajectory.step_count === steps.length) &&
    ids.size === 1;
  return { steps, finalized };
}

function extractCall(call: Entry, observations: Entry[], step: number) {
  const name = key.parse(call.function_name ?? call.name);
  const actionId = key.parse(call.tool_call_id ?? call.action_id);
  const matches = observations.filter((r) => r.source_call_id === actionId).map((r) => r.content);
  const output = call.output ?? (matches.length > 1 ? matches : matches[0]);
  const parsed = z
    .object({ shell_command: z.object({ exit_code: z.int().optional() }).optional() })
    .safeParse(call.canonical);
  const exitCode = parsed.success ? parsed.data.shell_command?.exit_code : undefined;
  const ok =
    typeof call.is_error === "boolean"
      ? !call.is_error
      : exitCode === undefined
        ? undefined
        : exitCode === 0;
  return {
    name,
    actionId,
    invocationId: createHash("sha256")
      .update(JSON.stringify([step, actionId]))
      .digest("hex"),
    args: call.arguments === undefined ? undefined : record.parse(call.arguments),
    output,
    exitCode,
    ok,
  };
}

// Import only a consolidated trajectory. Never execute a verifier or follow external blob paths.
export function importHarbor(input: unknown, salt?: string): { id: string; events: LabEvent[] } {
  const data = upload.parse(input);
  const id =
    "harbor-" +
    createHash("sha256")
      .update(JSON.stringify([data.jobId, data.trialId]))
      .digest("hex");
  const { steps, finalized } = parseSteps(readFrames(data.trajectory));
  let reward = data.reward;
  if (data.rewardJson !== undefined) reward = metrics.parse(parseRecord(data.rewardJson));
  else if (data.rewardTxt !== undefined)
    reward = z.number().finite().parse(parseRecord(data.rewardTxt.trim()));
  const events: LabEvent[] = [];
  let at = 0,
    complete = finalized;
  function emit(fields: Partial<LabEvent>) {
    if (events.length >= 5000) throw Error("单次导入超过 5000 条事件");
    events.push(
      labEvent.parse({ ...fields, at, source: "harbor", eventId: id + "-" + events.length }),
    );
  }
  for (const [i, step] of steps.entries()) {
    if (step.step_id !== i + 1) throw Error("ATIF 步骤缺失或重复");
    const time = Date.parse(step.timestamp ?? step.start_time ?? "");
    // Zero indicates unavailable wall-clock timing. Do not infer latency from step counts.
    if (Number.isFinite(time)) at = time;
    const text = readable(step.message ?? step.content);
    if (text && step.source === "user") emit({ kind: "user", text });
    const actions = step.actions ?? step.tool_calls ?? [];
    const actionIds = new Set<string>();
    for (const action of actions) {
      const call = extractCall(action, step.observation?.results ?? [], step.step_id);
      if (actionIds.has(call.actionId)) throw Error("同一步中出现重复调用标识");
      actionIds.add(call.actionId);
      if (call.output === undefined) complete = false;
      emit({ kind: "call", ...call });
    }
    if (step.source === "agent" && text && !actions.length) emit({ kind: "reply", text });
  }
  if (reward !== undefined)
    emit({ kind: "verify", name: "Harbor verifier", output: { harborReward: reward } });
  emit({ kind: "end", complete, ...(!complete && { text: "轨迹终态或工具回执不完整" }) });
  return { id, events: redact(events, id, salt) };
}
