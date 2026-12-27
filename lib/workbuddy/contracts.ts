import { z } from "zod";

export const environment = z
  .object({
    version: z.literal(1),
    template: z.enum(["draft", "orders", "text", "native_xlsx"]),
    variant: z.enum(["a", "b"]).optional(),
  })
  .strict()
  .refine(
    (x) => !x.variant || x.template === "orders" || x.template === "native_xlsx",
    "仅订单样例可以选择输入版本",
  );
export type Environment = z.infer<typeof environment>;
export const desktopConnection = z
  .object({
    protocol: z.literal("workbuddy"),
    name: z.string().trim().min(1).max(100),
    model: z.string().trim().min(1).max(100),
    desktopVersion: z.string().trim().min(1).max(64),
    dispatch: z.literal("claim").default("claim"),
    url: z.never().optional(),
  })
  .strict();
export type Desktop = z.infer<typeof desktopConnection> & { id: string };
export const tools = ["resolve_audience", "check_permission", "create_draft"] as const;
const id = z.string().regex(/^[a-zA-Z0-9_-]{1,48}$/);
export const refSchema = z.string().regex(/^WB-[A-F0-9]{16}$/);
const base = { version: z.literal(1), requestId: z.uuid(), connectionId: z.uuid() };
const task = { ...base, ref: refSchema };
const active = { ...task, lease: z.uuid() };
export const requestSchema = z.discriminatedUnion("type", [
  z.object({ ...base, type: z.literal("pair") }).strict(),
  z.object({ ...base, type: z.literal("ping") }).strict(),
  z.object({ ...task, type: z.literal("claim") }).strict(),
  z.object({ ...active, type: z.literal("status") }).strict(),
  z.object({ ...active, type: z.literal("action"), tool: z.enum(tools), value: id }).strict(),
  z.object({ ...active, type: z.literal("read_input") }).strict(),
  z.object({ ...active, type: z.literal("artifact") }).strict(),
  z
    .object({ ...active, type: z.literal("finish"), answer: z.string().trim().min(1).max(8000) })
    .strict(),
]);
export type ToolRequest = z.infer<typeof requestSchema>;
export type FileProof = {
  size: number;
  sha256: string;
  valid: boolean;
  reason: string;
  rows: number;
  amount: number;
  verifier: 1;
};
export type DesktopProof = {
  version: 1;
  ref: string;
  dispatch: "claim";
  coverage: "sandbox" | "artifact" | "answer" | "incomplete";
  session: "unknown";
  observedModel: "unknown";
  nativeTrace: false;
  assisted: true;
  usage: "unknown";
  waitMs: number;
  submittedAt?: number;
  artifact?: FileProof;
  problem?: "infrastructure" | "missing_evidence" | "uncertain";
};
export const assistedReason =
  "WorkBuddy 本机领取需要人工发起，无法核实独立会话、原生轨迹和实际模型，不能用于自动回归、正式发布或自动关闭问题";
export function instruction(ref: string) {
  return (
    "这是 EvalKit 合成评测。请直接调用 EvalKit MCP 的 claim 领取 " +
    ref +
    "（每个工具的 ref 都填 " +
    ref +
    "），按工具返回的任务独立完成，只使用本次 EvalKit 工具，不访问其他文件、服务或记忆。最后务必调用 finish 提交答案。不要猜测，不重复写入。"
  );
}
export function coverage(
  t: {
    passed: boolean;
    workbuddy?: DesktopProof | import("./official").AutoProof;
    judge?: { error?: string };
    trajectory?: { gaps: number };
  }[],
) {
  const known = t.filter(
    (x) => x.workbuddy && !x.workbuddy.problem && !x.judge?.error && !x.trajectory?.gaps,
  );
  return { decidable: known.length, passed: known.filter((x) => x.passed).length, total: t.length };
}
