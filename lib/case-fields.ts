import { allowedOps, caseSchema, valueType, type Case, type Operator, type ValueType } from "./engine";

export type FieldRow = { key: string; type: ValueType; op: Operator; value: string };
export function fieldsOf(c: Case): FieldRow[] {
  return Object.entries(c.expected).map(([key, v]) => ({
    key,
    type: valueType(v),
    op: c.operators && Object.hasOwn(c.operators, key) ? c.operators[key] : "eq",
    value: v === null ? "" : String(v),
  }));
}
export function parseField(f: FieldRow) {
  const s = f.value.trim();
  if (!allowedOps(f.key, f.type).includes(f.op)) throw Error("比较方式与字段或类型不匹配");
  if (f.type === "null") {
    if (s && s !== "null") throw Error("空值请留空或填写 null");
    return null;
  }
  if (f.type === "boolean") {
    if (!/^(true|false)$/i.test(s)) throw Error("布尔值必须为 true 或 false");
    return s.toLowerCase() === "true";
  }
  if (f.type === "number") {
    if (!/^[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/i.test(s) || !Number.isFinite(Number(s)))
      throw Error("请填写有效数字");
    return Number(s);
  }
  if (f.op === "contains" && !f.value) throw Error("包含的文本不能为空");
  return f.value;
}
export function buildCase(data: Omit<Case, "expected" | "operators">, rows: FieldRow[]): Case {
  const expected: Case["expected"] = Object.create(null),
    operators: NonNullable<Case["operators"]> = Object.create(null);
  for (const row of rows) {
    const key = row.key.trim();
    if (!key || key === "__proto__") throw Error("请填写有效字段名");
    if (Object.hasOwn(expected, key)) throw Error("预期字段重复 · " + key);
    try {
      expected[key] = parseField(row);
    } catch (e) {
      throw Error(key + " · " + (e as Error).message);
    }
    if (row.op !== "eq") operators[key] = row.op;
  }
  const result = caseSchema.safeParse({
    ...data,
    expected,
    ...(Object.keys(operators).length ? { operators } : {}),
  });
  if (!result.success) {
    const issue = result.error.issues[0];
    if (issue.path[0] === "id") throw Error("用例 ID 仅允许 1–100 位字母、数字、连字符和下划线");
    if (issue.path[0] === "input") throw Error("请填写用户输入，最多 4000 个字符");
    if (issue.path[0] === "judgeThreshold") throw Error("Judge 及格线必须是 1–100 的整数");
    throw Error(issue.message);
  }
  return result.data;
}
export function mergeCases(existing: Case[], incoming: Case[], update: boolean) {
  const byId = new Map(existing.map((c) => [c.id, c]));
  for (const item of incoming) {
    if (!update && byId.has(item.id))
      throw Error("已存在用例 " + item.id + "，请修改 ID 或选择按 ID 更新");
    byId.set(item.id, item);
  }
  if (byId.size > 100) throw Error("合并后超过每组 100 条的上限");
  return [...byId.values()];
}
