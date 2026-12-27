import { z } from "zod";

export const dispatchSchema = z.enum(["cloud_acp", "desktop_openapi"]);
export type Dispatch = z.infer<typeof dispatchSchema>;
export const officialConnection = z
  .object({
    protocol: z.literal("workbuddy"),
    version: z.literal(2),
    dispatch: dispatchSchema,
    name: z.string().trim().min(1).max(100),
    model: z.string().trim().min(1).max(100),
    desktopVersion: z.string().trim().min(1).max(64).optional(),
    url: z.never().optional(),
  })
  .strict()
  .refine(
    (c) => (c.dispatch === "cloud_acp" ? !c.desktopVersion : !!c.desktopVersion),
    "请核对执行目标与客户端版本",
  );
export type Official = z.infer<typeof officialConnection> & { id: string };
export const targetNames = {
  cloud_acp: "官方云端任务",
  desktop_openapi: "官方桌面下发",
  claim: "本机领取",
};
export const consentSchema = z
  .object({
    dispatch: dispatchSchema,
    external: z.literal(true),
    maxTasks: z.int().min(1).max(10),
    maxTurns: z.int().min(1).max(8),
  })
  .strict();
export type Consent = z.infer<typeof consentSchema>;
export const scopes = {
  cloud_acp: ["user.task.invokable", "user.task.readable"],
  desktop_openapi: ["user.localassistant.invokable", "user.localassistant.readable"],
};
export type Capability =
  "text" | "controlled" | "native" | "device" | "batch" | "schedule" | "timed_pilot";
export type Binding = {
  id: string;
  dispatch: Dispatch;
  account: string;
  generation: number;
  fingerprint: string;
  capabilities: Capability[];
  simulated: boolean;
};
export type AutoSpec = Binding & {
  maxTurns: number;
  tasks: number;
  templates: string[];
  trigger: "experiment" | "schedule" | "retry";
  snapshot: string;
};
export type Health = {
  pilotUsed?: boolean;
  paired?: boolean;
  configured: boolean;
  reason?: string;
  enabled: boolean;
  redirect?: string;
  authorized: boolean;
  required: string[];
  granted: string[];
  binding?: Binding;
  expires?: number;
  remaining?: number;
  daily: number;
  canSchedule: boolean;
  lastVerified?: number;
  online?: boolean;
};
export const problems = {
  invalid_output: "模型未按指定格式完成任务",
  auth_required: "需要重新授权",
  scope_missing: "授权范围不足",
  route_unknown: "目标设备或地址未核实",
  quota_exhausted: "执行预算不足",
  needs_input: "需要人工确认",
  dispatch_uncertain: "外部执行状态待核对",
  evidence_gap: "证据不足",
  provider_failed: "远端服务失败",
  timeout: "任务超过时限",
  disabled: "自动评测已停用",
  inactive: "授权或执行策略已变化",
  unsupported: "当前模板尚未验证",
  interrupted: "任务已暂停或停止",
};
export type Problem = keyof typeof problems;
export class AutoError extends Error {
  retryAfter?: number;
  constructor(
    public code: Problem,
    public status?: number,
  ) {
    super(problems[code]);
  }
}

export type Turn = {
  round: number;
  ms: number;
  stop: string;
  tokens?: number;
  cost?: number;
  tools: string[];
  action?: string;
};
export type AutoProof = {
  version: 2;
  ref: string;
  dispatch: Dispatch;
  coverage: "sandbox" | "artifact" | "answer" | "incomplete";
  session: "unknown" | "task";
  observedModel: "unknown";
  nativeTrace: false;
  assisted: boolean;
  usage: "unknown" | "partial" | "reported";
  waitMs: number;
  submittedAt?: number;
  artifact?: import("./contracts").FileProof;
  problem?: Problem;
  evidence: "desktop_mcp" | "controlled_action" | "controlled_rows" | "native_file" | "answer";
  remote?: string;
  trigger: AutoSpec["trigger"];
  turns: Turn[];
  simulated: boolean;
  account: string;
  elapsed: number;
  costKnown: boolean;
};
export type AutoSummary = {
  version: 2;
  dispatch: Dispatch;
  eligible: false;
  desktopVersion?: string;
  decidable: number;
  passed: number;
  total: number;
  completed: number;
  automaticPassed: number;
  interventions: number;
  unknown: number;
  tokenCount: number;
  costCount: number;
  trigger: AutoSpec["trigger"];
  simulated: boolean;
  snapshot: string;
  account: string;
  turns: number;
  maxTurns: number;
};
export function autoSummary(
  spec: AutoSpec,
  trials: import("../engine").Trial[],
  desktopVersion?: string,
): AutoSummary {
  const tried = trials.filter((t) => t.workbuddy?.version === 2);
  const valid = tried.filter(
    (t) =>
      (!t.workbuddy?.problem || t.workbuddy.problem === "invalid_output") &&
      !t.judge?.error &&
      !t.trajectory?.gaps,
  );
  const auto = valid.filter((t) => !t.workbuddy?.assisted);
  return {
    version: 2,
    dispatch: spec.dispatch,
    desktopVersion,
    eligible: false,
    total: trials.length,
    decidable: valid.length,
    passed: valid.filter((t) => t.passed).length,
    completed: auto.length,
    automaticPassed: auto.filter((t) => t.passed).length,
    interventions: tried.filter((t) => t.workbuddy?.assisted).length,
    unknown: trials.length - valid.length,
    tokenCount: tried.filter((t) => t.workbuddy?.usage === "reported").length,
    costCount: tried.filter((t) => t.workbuddy?.version === 2 && t.workbuddy.costKnown).length,
    simulated: spec.simulated,
    account: spec.account,
    snapshot: spec.snapshot,
    trigger: spec.trigger,
    turns: tried.reduce(
      (s, t) => s + (t.workbuddy?.version === 2 ? t.workbuddy.turns.length : 0),
      0,
    ),
    maxTurns: spec.maxTurns,
  };
}
