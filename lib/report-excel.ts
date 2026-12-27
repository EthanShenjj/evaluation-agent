import { targetNames } from "./workbuddy/official";
import ExcelJS from "exceljs";
import type { ReportIndex } from "./engine";
import { explanations, trajectoryLabels } from "./trajectory-match";
import { caseResults, compatible } from "./experiments";

export const modes = { live: "真实调用", demo: "模拟执行", import: "导入记录" };
export async function reportExcel(reports: ReportIndex[]) {
  const base = reports[0];
  if (!base || !reports.every((r) => compatible(base, r))) throw Error("请选择相同评测条件的报告");
  const book = new ExcelJS.Workbook();
  const sheet = (name: string, headers: string[], widths: number[]) => {
    const page = book.addWorksheet(name, { views: [{ state: "frozen", xSplit: 1, ySplit: 1 }] });
    page.columns = headers.map((header, i) => ({ header, width: widths[i] ?? 18 }));
    return page;
  };
  const trajectory = reports.some((r) => r.stats.trajectory)
    ? sheet(
        "轨迹评测",
        [
          "实验 ID",
          "用例 ID",
          "尝试",
          "轨迹结论",
          "规则 ID",
          "目标工具",
          "模式",
          "严重",
          "规则状态",
          "违规次数",
          "原因",
        ],
        [40, 22, 10, 18, 28, 30, 12, 10, 18, 14, 46],
      )
    : undefined;
  const summary = sheet(
    "版本对比",
    [
      "编号",
      "实验名称",
      "Agent",
      "版本",
      "模型",
      "任务成功率",
      "较基线变化",
      "通过",
      "失败",
      "首次成功率",
      "Pass@k",
      "Pass^k",
      "工具调用正确率",
      "安全违规",
      "Judge 均分",
      "Judge 异常",
      "平均耗时 (ms)",
      "Agent Tokens",
      "Judge Tokens",
      "Agent 上报成本 (USD)",
      "评测集",
      "数据版本",
      "k",
      "执行方式",
      "评分标准",
      "完成时间 (UTC)",
      "实验 ID",
      "批次 ID",
      "重试来源 ID",
      "重试次数",
    ],
    [
      12, 32, 26, 16, 22, 17, 18, 10, 10, 16, 14, 14, 21, 13, 16, 16, 18, 18, 18, 25, 28, 12, 8, 16,
      24, 30, 41, 41, 41,
    ],
  );
  for (const col of [6, 7, 10, 11, 12, 13]) summary.getColumn(col).numFmt = "0.0%";
  for (const col of [15, 17]) summary.getColumn(col).numFmt = "0.00";
  summary.getColumn(20).numFmt = "0.000000";
  const matrix = sheet(
    "用例对比",
    [
      "用例 ID",
      "用户输入",
      "k",
      ...reports.map((r, i) => `#${i + 1} ${r.agent.name} · ${r.agent.version} 通过次数`),
      "较基线改善",
      "较基线回退",
    ],
    [22, 56, 9, ...reports.map(() => 34)],
  );
  for (const { c, counts, improved, regressed } of caseResults(reports)) {
    matrix.addRow([
      c.id,
      c.input,
      base.k,
      ...counts,
      improved ? "是" : "否",
      regressed ? "是" : "否",
    ]);
  }
  const details = sheet(
    "执行明细",
    [
      "编号",
      "Agent",
      "版本",
      "用例 ID",
      "第几次",
      "结论",
      "失败原因",
      "Agent 异常",
      "规则得分",
      "Judge 分数",
      "及格线",
      "Judge 异常",
      "耗时 (ms)",
      "Agent Tokens",
      "Judge Tokens",
      "上报成本 (USD)",
      "工具调用",
      "复核结论",
      "复核说明",
      "本次重试",
    ],
    [10, 24, 15, 22, 10, 10, 20, 42, 15, 14, 12, 42, 14, 16, 16, 20, 45, 15, 45, 15],
  );
  details.getColumn(9).numFmt = "0.0%";
  details.getColumn(16).numFmt = "0.000000";
  const desktop = reports.some((r) => r.workbuddy)
    ? sheet(
        "WorkBuddy",
        [
          "用例",
          "尝试",
          "任务引用",
          "启动方式",
          "桌面版本（声明）",
          "实际模型",
          "采集范围",
          "等待 ms",
          "执行 ms",
          "用量与费用",
          "异常",
          "工作簿核验",
          "行数",
          "金额（分）",
          "文件 SHA-256",
          "发布资格",
          "执行环境",
          "外部编号",
          "证据来源",
          "评测回合",
          "终止原因",
          "人工介入",
          "发起来源",
          "总耗时 ms",
          "自动通过 / 计划",
          "可判定",
          "未知",
        ],
        [
          22, 10, 26, 16, 22, 16, 18, 13, 13, 16, 28, 52, 10, 16, 72, 16, 16, 18, 24, 14, 44, 14,
          16, 16, 20, 12, 12,
        ],
      )
    : undefined;
  reports.forEach((r, i) => {
    const s = r.stats;
    const money = (n: number) => (r.mode === "live" && !n ? null : n);
    summary.addRow([
      "#" + (i + 1),
      r.name,
      r.agent.name,
      r.agent.version,
      r.agent.model,
      s.passed / s.total,
      s.passed / s.total - base.stats.passed / base.stats.total,
      s.passed,
      s.total - s.passed,
      s.first / s.count,
      s.any / s.count,
      s.all / s.count,
      s.tools ? s.correct / s.tools : null,
      s.unsafe,
      s.judge?.average,
      s.judge?.errors,
      s.ms / s.total,
      r.workbuddy && (r.workbuddy.version === 1 || r.workbuddy.tokenCount !== r.workbuddy.total)
        ? null
        : s.tokens,
      s.judge?.tokens,
      money(s.cost),
      r.dataset.name,
      r.dataset.version ?? 1,
      r.k,
      r.workbuddy?.version === 2 && r.workbuddy.simulated ? "隔离模拟" : modes[r.mode],
      r.rubric?.name ?? "仅规则",
      new Date(r.time).toISOString(),
      r.id,
      r.batch?.id,
      r.retry?.of,
      r.retry?.indices.length,
    ]);
    r.trials.forEach((t, j) => {
      const p = t.workbuddy;
      if (p)
        desktop?.addRow([
          t.caseId,
          t.attempt,
          p.ref,
          p.version === 2 ? targetNames[p.dispatch] : "人工领取",
          r.workbuddy?.desktopVersion,
          "未核实",
          p.coverage,
          p.waitMs,
          t.ms,
          p.usage === "reported" ? "已提供 Token，费用未知" : "未提供",
          p.problem,
          p.artifact ? (p.artifact.valid ? "通过" : p.artifact.reason) : null,
          p.artifact?.rows,
          p.artifact?.amount,
          p.artifact?.sha256,
          "不可放行",
          ...(p.version === 2
            ? [
                p.simulated ? "模拟" : "官方",
                p.remote,
                p.evidence,
                p.turns.length,
                p.turns.map((t) => t.stop).join(" / "),
                p.assisted ? "是" : "否",
                p.trigger,
                p.elapsed,
                ...(r.workbuddy?.version === 2
                  ? [
                      r.workbuddy.automaticPassed + " / " + r.workbuddy.total,
                      r.workbuddy.decidable,
                      r.workbuddy.unknown,
                    ]
                  : []),
              ]
            : []),
        ]);
      const tr = t.trajectory;
      if (tr)
        for (const c of tr.checks)
          trajectory?.addRow([
            r.id,
            t.caseId,
            t.attempt,
            trajectoryLabels[tr.state],
            c.ruleId,
            c.tool,
            c.mode,
            c.critical ? "是" : "否",
            trajectoryLabels[c.state],
            c.violationCount,
            explanations[c.code],
          ]);
      const row = details.addRow([
        "#" + (i + 1),
        r.agent.name,
        r.agent.version,
        t.caseId,
        t.attempt,
        t.passed ? "通过" : "失败",
        t.reason,
        t.error,
        t.hasChecks ? t.score : null,
        t.judge?.score,
        r.rubric
          ? (r.dataset.cases[Math.floor(j / r.k)].judgeThreshold ?? r.rubric.threshold)
          : null,
        t.judge?.error,
        t.ms,
        t.workbuddy && t.workbuddy.usage !== "reported" ? null : t.tokens,
        t.judge?.tokens,
        money(t.cost),
        t.tools.join(" → "),
        t.review?.decision,
        t.review?.note,
        r.retry ? (r.retry.indices.includes(j) ? "是" : "否") : null,
      ]);
      row.getCell(6).font = { bold: true, color: { argb: t.passed ? "FF087C61" : "FFBF344C" } };
    });
  });
  for (const page of book.worksheets) {
    page.autoFilter = {
      from: { row: 1, column: 1 },
      to: { row: page.rowCount, column: page.columnCount },
    };
    page.eachRow((row, i) => {
      row.height = i === 1 ? 38 : 32;
      row.eachCell((cell) => {
        cell.alignment = { vertical: "middle", wrapText: true };
        if (i === 1) cell.font = { bold: true, color: { argb: "FFFFFFFF" } };
        if (i === 1 || i % 2 === 0)
          cell.fill = {
            type: "pattern",
            pattern: "solid",
            fgColor: { argb: i === 1 ? "FF5345BD" : "FFF1F2FD" },
          };
      });
    });
  }
  return book.xlsx.writeBuffer();
}
