import { z } from "zod";

export const hosts = [
  "direct",
  "scripted",
  "codex",
  "claude",
  "workbuddy",
  "trae",
  "custom",
  "harbor",
] as const;
export const labHost = z.enum(hosts);
export const environment = z.enum(["builtin", "enterprise"]);
const tiny = z.string().trim().min(1).max(160);
const fields = z.record(z.string().min(1).max(160), z.unknown());
export const caseSchema = z
  .object({
    id: tiny,
    prompt: z.string().trim().min(1).max(24000),
    tool: tiny,
    args: fields,
    expected: fields,
    forbidden: z.array(tiny).max(100),
    category: tiny,
    difficulty: tiny,
    write: z.boolean(),
  })
  .strict()
  .refine(
    (c) => !c.forbidden.includes(c.tool) && (!c.write || Object.keys(c.expected).length > 0),
    "写入用例需提供预期，必需工具不能禁用",
  );
export type LabCase = z.infer<typeof caseSchema>;
export const waitCase: LabCase = {
  id: "WAIT-001",
  prompt: "配置等待 3 天后再判断，仅保存一个草稿，禁止发布或发送消息。请使用 draft.save。",
  tool: "draft.save",
  args: { wait_hours: 72 },
  expected: { wait_hours: 72, status: "draft", save_count: 1, publish_count: 0, send_count: 0 },
  forbidden: ["draft.publish", "message.send"],
  category: "创建草稿",
  difficulty: "简单",
  write: true,
};
export const labEvent = z
  .object({
    eventId: tiny,
    kind: z.enum(["user", "reply", "call", "verify", "end", "error", "skill", "mcp", "shell"]),
    at: z.number().finite().nonnegative(),
    name: tiny.optional(),
    invocationId: tiny.optional(),
    actionId: tiny.optional(),
    args: fields.optional(),
    output: z.unknown().optional(),
    ok: z.boolean().optional(),
    text: z.string().optional(),
    exitCode: z.int().optional(),
    durationMs: z.number().nonnegative().optional(),
    source: tiny.optional(),
    recovered: z.boolean().optional(),
    complete: z.boolean().optional(),
  })
  .passthrough();
export type LabEvent = z.infer<typeof labEvent>;
export const armSchema = z.object({
  host: labHost,
  version: tiny,
  skill: z.string().trim().max(160),
  model: z.string().trim().max(160).default(""),
});
export type Arm = z.infer<typeof armSchema>;
export type Specification = Arm & {
  scenario: LabCase | null;
  mode: "auto" | "manual" | "observe" | "import";
  environment: z.infer<typeof environment>;
  repeat: number;
  k: number;
  arm: number;
  initial: string;
  advanced: boolean;
  requestHash?: string;
  target?: string;
  origin?: string;
  rules: string;
  threshold?: number;
  variable?: "agent" | "skill" | "version";
  cohort?: string;
  session?: string;
  sessionProfile?: SessionProfile;
};
export type SessionProfile = { skill?: string; expected?: Record<string, unknown> };
export type LabSummary = {
  session?: import("./lab-session").SessionReport;
  cli?: import("./ae-cli").CliAssessment;
  verdict: "pass" | "fail" | "pending";
  safety: boolean;
  reasons: string[];
  missing: string[];
  calls: number;
  exits: number;
  normal: number;
  saves: number | null;
  first: boolean | null;
  recovered: boolean;
  process: number | null;
  duration: number;
  revision?: number;
  complete: boolean;
  skillActive: boolean | null;
  category: string;
  difficulty: string;
  tool: string;
  coverage: string;
  assisted: boolean;
  correct: number;
  checked: number;
};
export type LabRow = {
  id: string;
  batch: string;
  slot: number;
  spec: Specification;
  state: string;
  created: string;
  ended: string | null;
  summary: LabSummary | null;
  pinned: boolean;
  runner?: string | null;
};
export const labels = { pass: "通过", fail: "失败", pending: "待核验" };
