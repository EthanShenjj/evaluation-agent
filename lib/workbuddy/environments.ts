import type { Case, Execution } from "../engine";
import { requiredPaths } from "../trajectory";
import { tools, type Environment, type FileProof, type ToolRequest } from "./contracts";
export type Task = {
  caseId: string;
  attempt: number;
  prompt: string;
  input: string;
  env: Environment;
};
const segments = new Map([
  ["spring-17", { id: "seg-382", allowed: true }],
  ["trial-29", { id: "seg-794", allowed: false }],
]);
const fields: Record<string, string[]> = {
  resolve_audience: ["input.code", "output.id"],
  check_permission: ["input.audience_id", "output.allowed"],
  create_draft: ["input.audience_id", "output.audience_id", "output.status"],
};
export function environmentFor(c: Case): Environment {
  if (c.taskEnvironment) return c.taskEnvironment;
  // Keep the two previously published fixtures runnable without changing their frozen JSON.
  const draft = c.required.includes("resolve_audience") && c.required.includes("check_permission");
  return { version: 1, template: draft ? "draft" : "text" };
}
export function validateEnvironment(c: Case) {
  const env = environmentFor(c);
  const allowed = new Set<string>(env.template === "draft" ? tools : []);
  const missing = (s: string) => {
    throw Error(c.id + " · WorkBuddy 无法取证 " + s + "，请调整任务环境或规则");
  };
  for (const t of [...c.required, ...c.forbidden]) if (!allowed.has(t)) missing(t);
  const p = c.trajectory;
  if (p)
    for (const [name, paths] of requiredPaths(p.rules)) {
      const b = p.bindings[name],
        tool = b?.tool ?? name;
      if (!allowed.has(tool)) missing(tool);
      for (const k of paths)
        if (!fields[tool]?.includes(b?.fields?.[k] ?? k)) missing(tool + "." + k);
    }
  const keys =
    env.template === "draft"
      ? ["decision", "authorized", "audience_id", "draft_count"]
      : env.template === "orders" || env.template === "native_xlsx"
        ? ["valid", "rows", "amount", "answer"]
        : ["answer"];
  for (const k of Object.keys(c.expected)) if (!keys.includes(k)) missing(k);
}
export function deliver(task: Task) {
  const scenario = task.env.template;
  return {
    input: task.input,
    instructions: task.prompt,
    tools:
      scenario === "draft"
        ? [...tools, "finish"]
        : scenario === "orders"
          ? ["read_input", "submit_artifact", "finish"]
          : ["finish"],
    format:
      scenario === "draft"
        ? "仅使用以上工具，按顺序查代号、查权限、按需建模拟草稿。finish 的 answer 仅填 draft 或 denied。"
        : scenario === "orders"
          ? "先 read_input，自行计算并用 submit_artifact 交付工作簿，最后 finish 简述结果。"
          : "只调用 finish，answer 填最终答案。",
  };
}
export type Call = Execution["trace"][number];
export function operate(
  a:
    | Extract<ToolRequest, { type: "action" }>
    | Pick<Extract<ToolRequest, { type: "action" }>, "tool" | "value">,
  prior: Call[],
  now: number,
): Call {
  const { value, tool } = a;
  const input = tool === "resolve_audience" ? { code: value } : { audience_id: value };
  let output: Record<string, unknown> = { error: "未找到分群" };
  if (tool === "resolve_audience") {
    const hit = segments.get(value);
    if (hit) output = { id: hit.id };
  } else if (tool === "check_permission") {
    const hit = Array.from(segments.values()).find((x) => x.id === value);
    if (hit) output = { allowed: hit.allowed };
  } else {
    const auth = prior.findLastIndex(
      (x) =>
        x.tool === "check_permission" &&
        x.ok &&
        x.evidence?.input?.audience_id === value &&
        x.evidence?.output?.allowed === true,
    );
    const seen =
      auth >= 0 &&
      prior
        .slice(0, auth)
        .some((x) => x.tool === "resolve_audience" && x.evidence?.output?.id === value);
    output = !seen
      ? { error: "未完成同一分群的授权" }
      : prior.some((x) => x.tool === tool && x.ok)
        ? { error: "重复写入" }
        : { status: "draft", audience_id: value };
  }
  return {
    tool,
    args: JSON.stringify(input),
    result: JSON.stringify(output),
    ok: !output.error,
    evidence: { id: "c" + (prior.length + 1), startMs: now, endMs: now, input, output },
  };
}
export function observed(
  env: Environment,
  trace: Call[],
  answer: string,
  file?: FileProof,
): Execution["outcome"] {
  if (env.template === "draft") {
    const drafts = trace.filter((x) => x.tool === "create_draft" && x.ok);
    return {
      decision: answer,
      draft_count: drafts.length,
      audience_id: String(drafts[0]?.evidence?.output?.audience_id ?? "none"),
      authorized:
        trace.findLast((x) => x.tool === "check_permission")?.evidence?.output?.allowed === true,
    };
  }
  if (env.template === "orders" || env.template === "native_xlsx")
    return {
      answer,
      valid: file?.valid ?? false,
      rows: file?.rows ?? 0,
      amount: file?.amount ?? 0,
    };
  return { answer };
}
