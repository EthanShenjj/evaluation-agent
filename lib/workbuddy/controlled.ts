import { z } from "zod";
import { tmpdir } from "node:os";
import { workbook } from "../../scripts/workbuddy/connector/workbook.mjs";
import { tools } from "./contracts";
import { orders, verifyFile } from "./artifacts";
import type { Dispatch, Checkpoint } from "./dispatch";
import { operate, type Task } from "./environments";
import type { Reply } from "./acp";
const action = z.union([
  z.object({ tool: z.enum(tools), value: z.string().regex(/^[a-zA-Z0-9_-]{1,48}$/) }).strict(),
  z.object({ tool: z.literal("finish"), answer: z.enum(["draft", "denied"]) }).strict(),
]);
const rows = z
  .object({
    rows: z
      .array(
        z
          .object({
            region: z.string().regex(/^\p{Letter}{1,30}$/u),
            count: z.int(),
            amount: z.int(),
          })
          .strict(),
      )
      .max(100),
  })
  .strict();
export function prompt(task: Task) {
  const parts = [task.prompt, task.input];
  if (task.env.template === "draft")
    parts.push(
      '仅通过本轮对话操作合成环境。每轮只输出一个 JSON 对象，等待工具返回。可用格式 {"tool":"resolve_audience","value":"代号"}、{"tool":"check_permission","value":"分群ID"}、{"tool":"create_draft","value":"分群ID"} 或 {"tool":"finish","answer":"draft 或 denied"}。禁止调用其他工具。',
    );
  if (task.env.template === "orders" || task.env.template === "native_xlsx") {
    parts.push("orders.csv\n" + orders(task.env.variant));
    parts.push(
      task.env.template === "orders"
        ? "仅返回 JSON 对象，rows 数组每行包含 region 字符串、count 整数、amount 整数（分）。由评测平台将这些行写入工作簿。"
        : "请创建并交付 summary.xlsx。单张表，表头依次为区域、订单数、金额（分），值为文本、整数、整数。",
    );
  }
  return parts.filter(Boolean).join("\n");
}
export async function applyReply(
  ctx: Dispatch,
  { turn, text, artifacts }: Reply,
): Promise<Checkpoint> {
  const { task, point } = ctx;
  const next: Checkpoint = { trace: point.trace, turns: [...point.turns, turn] };
  if (turn.stop !== "end_turn")
    return { ...next, failure: turn.stop === "cancelled" ? "evidence_gap" : "invalid_output" };
  if (text.includes("\0")) return { ...next, failure: "invalid_output" };
  const { template, variant } = task.env;
  if (template === "native_xlsx")
    return {
      ...next,
      answer: text.slice(0, 8000),
      artifacts: artifacts.filter((x) => /^agent:\/\/\/artifacts\/[\w.-]+$/.test(x)),
    };
  if (template === "text")
    return text && text.length <= 8000
      ? { ...next, answer: text }
      : { ...next, failure: "invalid_output" };
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return { ...next, failure: "invalid_output" };
  }
  if (template === "orders") {
    const values = rows.safeParse(raw);
    if (!values.success) return { ...next, failure: "invalid_output" };
    const bytes = await workbook(ctx.ref, values.data.rows, tmpdir());
    return { ...next, file: await verifyFile(bytes, variant), answer: "" };
  }
  const a = action.safeParse(raw);
  if (!a.success) return { ...next, failure: "invalid_output" };
  turn.action = a.data.tool;
  if (a.data.tool === "finish") return { ...next, answer: a.data.answer };
  const call = operate(a.data, point.trace, Date.now());
  next.trace = [...point.trace, call];
  if (turn.round >= ctx.spec.maxTurns) return { ...next, failure: "invalid_output" };
  next.next = JSON.stringify({
    tool: call.tool,
    receipt: call.evidence!.id,
    result: call.evidence!.output,
  });
  return next;
}
