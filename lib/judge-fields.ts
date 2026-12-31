// Shared by the editor, preview and gateway. Keep server-only modules out of this file.
export const fieldLabels = {
  input: "用户需求与修正",
  reply: "实际回复或结果",
  tools: "工具名称与状态",
  args: "工具参数",
  outputs: "工具返回值",
  rubric: "评分标准及权重",
  reference: "参考答案",
  expected: "预期值和比较条件",
};
export const modelMetrics = {
  rubric: "原有实验评分标准",
  argument: "DeepEval 参数语义",
  completion: "DeepEval 任务完成度",
  efficiency: "DeepEval 步骤效率",
};
export type Metric = keyof typeof modelMetrics;
export type Field = keyof typeof fieldLabels;
export const requiredFields: Record<Metric, Field[]> = {
  rubric: ["input", "reply", "rubric"],
  argument: ["input", "tools", "args"],
  completion: ["input", "reply", "tools", "args", "outputs"],
  efficiency: ["input", "reply", "tools", "args", "outputs"],
};
export const targetLabels = {
  rules: "仅本地规则",
  local: "本机模型",
  private: "企业私有模型",
  cloud: "公有云模型",
};
export type PolicyInput = {
  target: keyof typeof targetLabels;
  connectionId: string;
  fields: Field[];
  metrics: Metric[];
};
export const rulesOnly: PolicyInput = {
  target: "rules",
  connectionId: "",
  fields: [],
  metrics: [],
};
export function loopback(url: string) {
  return ["localhost", "127.0.0.1", "[::1]"].includes(new URL(url).hostname);
}
export function fieldsFor(input: PolicyInput, metric: Metric) {
  const missing = requiredFields[metric].filter((key) => !input.fields.includes(key));
  const fields = input.fields.filter((key) => {
    if (metric !== "rubric") return requiredFields[metric].includes(key);
    return (key !== "args" && key !== "outputs") || input.fields.includes("tools");
  });
  return { missing, fields };
}
