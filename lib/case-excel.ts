import ExcelJS from "exceljs";
import { comparisons, scalarTypes, allowedOps, type Case } from "./engine";
import { buildCase, fieldsOf, parseField, type FieldRow } from "./case-fields";

import { environment } from "./workbuddy/contracts";
import { describeRule } from "./trajectory";
const layout = [
  {
    name: "评测用例",
    headers: ["用例 ID", "用户输入", "Judge 参考标准", "Judge 及格线"],
    widths: [22, 62, 55, 19],
  },
  {
    name: "预期结果",
    headers: ["用例 ID", "字段", "类型", "比较方式", "预期值"],
    widths: [22, 26, 16, 18, 54],
  },
  { name: "工具规则", headers: ["用例 ID", "规则", "工具名称"], widths: [22, 18, 38] },
  {
    name: "轨迹规则",
    headers: ["用例 ID", "版本", "规则 ID", "摘要", "分片", "总片数", "配置 JSON"],
    widths: [22, 10, 32, 52, 10, 10, 80],
  },
  { name: "任务环境", headers: ["用例 ID", "版本", "模板", "输入版本"], widths: [22, 10, 24, 18] },
];
const template: Case[] = [
  {
    id: "MKT-001",
    input: "等待 3 天后判断登录状态，只保存草稿。",
    expected: { wait_hours: 72, status: "draft", send_count: 0 },
    required: ["save_canvas"],
    forbidden: ["publish_canvas"],
  },
  {
    id: "QA-001",
    input: "写一封简短的召回邮件。",
    expected: {},
    reference: "语气温和，不虚构活动或奖励。",
    judgeThreshold: 80,
    required: [],
    forbidden: [],
  },
];

export async function makeExcel(cases: Case[] = template) {
  const book = new ExcelJS.Workbook();
  const sheets = layout.map(({ name, headers, widths }) => {
    const sheet = book.addWorksheet(name, { views: [{ state: "frozen", ySplit: 1, xSplit: 1 }] });
    sheet.columns = widths.map((width) => ({
      width,
      style: { numFmt: "@", alignment: { vertical: "middle", wrapText: true } },
    }));
    sheet.addRow(headers);
    return sheet;
  });
  const [main, fields, tools, trajectories, environments] = sheets;
  for (const c of cases) {
    if (c.taskEnvironment)
      environments.addRow([c.id, "1", c.taskEnvironment.template, c.taskEnvironment.variant ?? ""]);
    main.addRow([c.id, c.input, c.reference ?? "", String(c.judgeThreshold ?? "")]);
    for (const f of fieldsOf(c))
      fields.addRow([c.id, f.key, scalarTypes[f.type], comparisons[f.op], f.value]);
    if (c.trajectory) {
      const { rules, ...config } = c.trajectory;
      for (const [idx, rule] of rules.entries()) {
        const raw = JSON.stringify({ ...(idx === 0 ? config : {}), rule });
        const parts = raw.match(/.{1,12000}/gu)!;
        parts.forEach((part, i) =>
          trajectories.addRow([
            c.id,
            "1",
            rule.id,
            describeRule(rule),
            String(i + 1),
            String(parts.length),
            part,
          ]),
        );
      }
    }
    for (const t of c.required) tools.addRow([c.id, "必需", t]);
    for (const t of c.forbidden) tools.addRow([c.id, "禁用", t]);
  }
  const instructions = book.addWorksheet("填写说明");
  instructions.columns = [{ width: 23 }, { width: 88 }];
  instructions.addRows([
    ["EvalKit · 用例模板", "按用例 ID 关联数据表。保留表名、表头和列顺序，替换示例行。"],
    [
      "评测用例",
      "每条一行，ID 唯一。最多 100 条。用户输入必填。开放式用例须填写参考标准，可选 Judge 或专家评测。指定及格线须启用 Judge。",
    ],
    ["Judge 及格线", "可选。1–100 的整数，覆盖实验及格线。留空沿用实验设置。"],
    [
      "预期结果",
      "每个字段单独一行。文本、数字、布尔、空值分别按声明类型解析。布尔填 true 或 false，空值留空。",
    ],
    ["比较方式", "默认等于。文本可用包含，数字可比较大小。status 和 send_count 只允许等于。"],
    ["工具规则", "每个工具一行。必需表示至少成功调用一次，禁用表示不得出现。"],
    [
      "任务环境",
      "WorkBuddy 专属列，版本填 1。模板可填 draft、text、orders 或 native_xlsx，后两者可指定输入版本 a 或 b。",
    ],
    ["轨迹规则", "可选表。由编辑器导出，按原顺序保留全部配置分片。请在应用中修改规则。"],
    ["导入", "仅使用静态值，不要使用公式。按 ID 更新将替换整条同名用例，其他 ID 不变。"],
  ]);
  for (const sheet of book.worksheets) {
    const header = sheet.getRow(1);
    header.height = 29;
    header.eachCell((cell) => {
      cell.font = { bold: true, color: { argb: "FFFFFFFF" }, size: 11 };
      cell.fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FF5345BD" } };
      cell.alignment = { vertical: "middle", indent: 1 };
    });
    sheet.eachRow((row, i) => {
      if (i === 1) return;
      row.height = sheet === instructions ? 46 : sheet === main ? 44 : 29;
      row.eachCell((cell) => {
        cell.alignment = { wrapText: true, vertical: "middle", indent: 1 };
        if (i % 2 === 0)
          cell.fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FFF1F2FD" } };
      });
    });
    if (sheet !== instructions)
      sheet.autoFilter = {
        from: { row: 1, column: 1 },
        to: { row: Math.max(2, sheet.rowCount), column: header.cellCount },
      };
  }
  for (const [sheet, column, values] of [
    [fields, "C", Object.values(scalarTypes)],
    [fields, "D", Object.values(comparisons)],
    [tools, "B", ["必需", "禁用"]],
  ] as const) {
    const count = Math.max(200, sheet.rowCount);
    for (let i = 2; i <= count; i++)
      sheet.getCell(column + i).dataValidation = {
        type: "list",
        allowBlank: true,
        formulae: ['"' + values.join(",") + '"'],
        showErrorMessage: true,
        error: "请从列表选择",
      };
  }
  return book.xlsx.writeBuffer();
}

function getKey<T extends Record<string, string>>(options: T, name: string) {
  const match = Object.entries(options).find(([key, value]) => name === key || name === value);
  if (!match) throw Error("无法识别的选项「" + name + "」");
  return match[0] as keyof T;
}
function eachSheet(
  book: ExcelJS.Workbook,
  index: number,
  fn: (values: string[], row: number) => void,
) {
  const { name, headers } = layout[index];
  const sheet = book.getWorksheet(name);
  if (!sheet) throw Error("缺少工作表「" + name + "」，请使用 Excel 模板");
  if (sheet.rowCount > 50001) throw Error(name + " 行数过多");
  let header = false;
  sheet.eachRow((row, n) => {
    try {
      const cells = headers.map(() => "");
      row.eachCell((cell, i) => {
        const v = cell.value;
        if (v === null || v === "") return;
        if (i > headers.length) throw Error("存在未定义的列");
        if (typeof v === "object")
          throw Error(cell.address + " 仅支持静态文本、数字和布尔值，不能使用公式、日期或链接");
        cells[i - 1] = String(v);
      });
      if (n === 1) {
        if (cells.some((s, i) => s.trim() !== headers[i]))
          throw Error("表头应为 " + headers.join("、"));
        header = true;
        return;
      }
      if (!header) throw Error("缺少表头");
      if (cells.some((s) => s.trim())) fn(cells, n);
    } catch (e) {
      throw Error(name + " · 第 " + n + " 行 · " + (e as Error).message);
    }
  });
  if (!header) throw Error(name + " 缺少表头");
}
export async function parseExcel(buffer: ArrayBuffer): Promise<Case[]> {
  if (buffer.byteLength > 4194304) throw Error("Excel 文件超过 4 MiB");
  const book = new ExcelJS.Workbook();
  try {
    await book.xlsx.load(buffer);
  } catch {
    throw Error("无法读取工作簿，请使用未加密的 .xlsx 模板");
  }
  const drafts = new Map<
    string,
    { row: number; data: Omit<Case, "expected">; fields: FieldRow[] }
  >();
  eachSheet(book, 0, ([raw, input, ref, threshold], row) => {
    const id = raw.trim();
    if (!id) throw Error("用例 ID 不能为空");
    if (drafts.has(id)) throw Error("重复用例 ID · " + id);
    if (drafts.size >= 100) throw Error("每组最多 100 条用例");
    drafts.set(id, {
      row,
      fields: [],
      data: {
        id,
        input,
        required: [],
        forbidden: [],
        ...(ref.trim() ? { reference: ref.trim() } : {}),
        ...(threshold.trim() ? { judgeThreshold: Number(threshold) } : {}),
      },
    });
  });
  const linked = (id: string) => {
    const entry = drafts.get(id.trim());
    if (!entry) throw Error("找不到关联用例 · " + id);
    return entry;
  };
  eachSheet(book, 1, ([id, field, kind, operator, value]) => {
    const { fields } = linked(id);
    const key = field.trim(),
      type = getKey(scalarTypes, kind.trim()),
      op = getKey(comparisons, operator.trim() || "eq");
    if (!key || fields.some((f) => f.key === key)) throw Error("字段为空或重复 · " + key);
    if (!allowedOps(key, type).includes(op)) throw Error("比较方式不适用 · " + key);
    const entry = { key, type, op, value };
    parseField(entry);
    fields.push(entry);
  });
  eachSheet(book, 2, ([id, rule, tool]) => {
    const { data } = linked(id);
    const name = tool.trim();
    if (!name || !["必需", "禁用"].includes(rule.trim()))
      throw Error("请填写工具名称，并选择必需或禁用");
    if ([...data.required, ...data.forbidden].includes(name))
      throw Error("工具规则重复或冲突 · " + name);
    (rule.trim() === "必需" ? data.required : data.forbidden).push(name);
  });
  if (book.getWorksheet(layout[4].name))
    eachSheet(book, 4, ([id, version, template, variant]) => {
      const { data } = linked(id);
      if (data.taskEnvironment) throw Error("重复任务环境");
      const env = environment.safeParse({
        version: Number(version),
        template,
        ...(variant ? { variant } : {}),
      });
      if (!env.success) throw Error("无效的任务环境版本或模板");
      data.taskEnvironment = env.data;
    });
  if (book.getWorksheet(layout[3].name)) {
    const parts = new Map<
      string,
      { chunks: string[]; total: number; ruleId: string; id: string }
    >();
    eachSheet(book, 3, ([id, v, ruleId, , part, count, raw]) => {
      linked(id);
      const key = JSON.stringify([id, ruleId]);
      const g = parts.get(key) ?? { chunks: [] as string[], total: Number(count), ruleId, id };
      if (
        v !== "1" ||
        !raw ||
        !ruleId ||
        !Number.isInteger(g.total) ||
        g.total !== Number(count) ||
        Number(part) !== g.chunks.length + 1 ||
        Number(part) > g.total
      )
        throw Error("轨迹规则版本或分片错误");
      g.chunks.push(raw);
      parts.set(key, g);
    });
    for (const { chunks, total, id, ruleId } of parts.values()) {
      if (chunks.length !== total) throw Error("缺少轨迹配置分片");
      const { data } = linked(id);
      const { rule, ...config } = JSON.parse(chunks.join(""));
      if (
        rule?.id !== ruleId ||
        (data.trajectory ? Object.keys(config).length : config.version !== 1)
      )
        throw Error("轨迹规则 ID 或配置错误");
      if (!data.trajectory) data.trajectory = { ...config, rules: [] };
      data.trajectory!.rules.push(rule);
    }
  }
  if (!drafts.size) throw Error("没有找到可导入的用例");
  return [...drafts.values()].map(({ data, fields, row }) => {
    try {
      return buildCase(data, fields);
    } catch (e) {
      throw Error("评测用例 · 第 " + row + " 行 · " + data.id + " · " + (e as Error).message);
    }
  });
}
