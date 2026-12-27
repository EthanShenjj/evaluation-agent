import { useState } from "react";
import { ArrowLeft, FileSpreadsheet, RotateCcw } from "lucide-react";
import type { ReportIndex } from "../lib/engine";
import { trajectoryChange } from "../lib/trajectory-stats";
import { canRetry, caseResults } from "../lib/experiments";
import { Empty, Select, pct, saveExcel, stamp } from "./shared";

export function ExportExcel({ reports }: { reports: ReportIndex[] }) {
  const [busy, setBusy] = useState(false),
    [error, setError] = useState("");
  return (
    <>
      <button
        disabled={busy}
        onClick={async () => {
          setBusy(true);
          setError("");
          try {
            const { reportExcel } = await import("../lib/report-excel");
            saveExcel(
              reports[0].name.replace(/[\\/:*?"<>|]/g, "_") +
                (reports.length > 1 ? "-版本对比" : "-评测报告"),
              await reportExcel(reports),
            );
          } catch (e) {
            setError((e as Error).message);
          } finally {
            setBusy(false);
          }
        }}
      >
        <FileSpreadsheet size={16} />
        {busy ? "生成中…" : "导出 Excel 报告"}
      </button>
      {error && (
        <span className="error" role="alert">
          {error}
        </span>
      )}
    </>
  );
}
export function RetryButton({ run, retry }: { run: ReportIndex; retry: (r: ReportIndex) => void }) {
  if (!run.trials.some((t) => canRetry(run, t))) return null;
  return (
    <button onClick={() => retry(run)}>
      <RotateCcw size={14} />
      重试失败项
    </button>
  );
}

export function Comparison({
  backLabel,
  reports,
  back,
  open,
  retry,
  baseline,
  previewGate,
}: {
  backLabel?: string;
  previewGate: (candidate: ReportIndex) => void;
  reports: ReportIndex[];
  back: () => void;
  open: (id: string) => void;
  retry: (run: ReportIndex) => void;
  baseline: (id: string) => void;
}) {
  const [filter, setFilter] = useState("all");
  const base = reports[0];
  const rows = caseResults(reports);
  const visible = rows.filter(
    (r) => filter === "all" || (filter === "down" ? r.regressed : r.improved),
  );
  const rate = (r: ReportIndex) => r.stats.passed / r.stats.total;
  const label = (r: ReportIndex) => r.agent.name + " · " + r.agent.version;
  return (
    <>
      <div className="between">
        <button className="link" onClick={back}>
          <ArrowLeft size={16} />
          {backLabel ?? "返回实验列表"}
        </button>
        <div className="row">
          {reports.length === 2 ? (
            <button onClick={() => previewGate(reports[1])}>试算门禁</button>
          ) : (
            <Select
              label="试算门禁"
              value=""
              onChange={(id) => previewGate(reports.find((r) => r.id === id)!)}
            >
              <option value="" disabled>
                试算门禁
              </option>
              {reports.slice(1).map((r) => (
                <option key={r.id} value={r.id}>
                  {label(r)}
                </option>
              ))}
            </Select>
          )}
          <ExportExcel reports={reports} />
        </div>
      </div>
      <section className="panel">
        <div className="panel-head">
          <div>
            <h2>
              {base.dataset.name} v{base.dataset.version ?? 1} · {reports.length} 份报告
            </h2>
            <p>
              {base.stats.count} 条用例 × {base.k} 次 ·{" "}
              {base.mode === "live" ? "真实调用" : base.mode === "demo" ? "模拟执行" : "导入记录"} ·{" "}
              {base.rubric?.name ?? "仅规则检查"}
            </p>
          </div>
          <label className="row baseline">
            对比基线
            <Select label="对比基线" value={base.id} onChange={baseline}>
              {reports.map((r) => (
                <option value={r.id} key={r.id}>
                  {label(r)} · {r.name} · {stamp(r.time)}
                </option>
              ))}
            </Select>
          </label>
        </div>
        <div className="scroll">
          <table className="compare-table">
            <thead>
              <tr>
                {[
                  "Agent 版本 / 实验",
                  "成功率",
                  "较基线",
                  "失败",
                  "Pass@k",
                  "Pass^k",
                  "Judge 均分",
                  "平均耗时",
                  "上报成本",
                  "操作",
                ].map((s) => (
                  <th key={s}>{s}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              {reports.map((r, i) => {
                const s = r.stats,
                  delta = (rate(r) - rate(base)) * 100;
                return (
                  <tr key={r.id}>
                    <td>
                      <button className="link" onClick={() => open(r.id)}>
                        #{i + 1}　{label(r)}
                      </button>
                      <small>
                        {r.name} · {stamp(r.time)}
                      </small>
                    </td>
                    <td>
                      <strong>{pct(s.passed, s.total)}</strong>
                    </td>
                    <td className={delta < 0 ? "bad" : delta > 0 ? "good" : ""}>
                      {i === 0 ? "基线" : (delta > 0 ? "+" : "") + delta.toFixed(1) + " pp"}
                    </td>
                    <td>
                      {s.total - s.passed} / {s.total}
                    </td>
                    <td>{pct(s.any, s.count)}</td>
                    <td>{pct(s.all, s.count)}</td>
                    <td>{s.judge?.average?.toFixed(2) ?? "—"}</td>
                    <td>{(s.ms / s.total / 1000).toFixed(2)} s</td>
                    <td>{r.mode === "live" && !s.cost ? "—" : "$" + s.cost.toFixed(4)}</td>
                    <td>
                      <RetryButton run={r} retry={retry} />
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
        <p className="compare-note">
          点击版本查看报告。成功率变化以百分点（pp）表示，耗时与成本仅统计
          Agent。重试报告包含沿用的结果。
        </p>
      </section>
      <section className="panel">
        <div className="panel-head">
          <h2>用例通过次数</h2>
          <Select label="用例变化" value={filter} onChange={setFilter}>
            <option value="all">全部用例 · {rows.length}</option>
            <option value="down">存在回退 · {rows.filter((r) => r.regressed).length}</option>
            <option value="up">存在改善 · {rows.filter((r) => r.improved).length}</option>
          </Select>
        </div>
        {!visible.length ? (
          <Empty text="没有符合条件的用例" />
        ) : (
          <div className="scroll">
            <table className="case-matrix">
              <thead>
                <tr>
                  <th>用例 ID</th>
                  {reports.map((r, i) => (
                    <th key={r.id}>
                      #{i + 1}　{label(r)}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {visible.map(({ c, counts }) => (
                  <tr key={c.id}>
                    <td>
                      <strong>{c.id}</strong>
                      <small className="matrix-input" title={c.input}>
                        {c.input}
                      </small>
                    </td>
                    {counts.map((n, i) => (
                      <td key={reports[i].id}>
                        <span className="attempts" aria-hidden>
                          {reports[i].trials
                            .filter((t) => t.caseId === c.id)
                            .map((t) => (
                              <i key={t.attempt} className={t.passed ? "hit" : ""} />
                            ))}
                        </span>
                        {c.trajectory &&
                          i > 0 &&
                          reports[i].trials
                            .filter((t) => t.caseId === c.id)
                            .map((t) => {
                              const delta = trajectoryChange(
                                base.trials.find(
                                  (b) => b.caseId === c.id && b.attempt === t.attempt,
                                )?.trajectory,
                                t.trajectory,
                              );
                              return delta ? (
                                <small className="tr-row" key={t.attempt}>
                                  第 {t.attempt} 次 · {delta}
                                </small>
                              ) : null;
                            })}
                        {n} / {base.k}　
                        {n !== counts[0] && (
                          <b className={n > counts[0] ? "good" : "bad"}>
                            {n > counts[0] ? "改善 +" : "回退 "}
                            {n - counts[0]}
                          </b>
                        )}
                      </td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        <p className="compare-note">
          色块按执行顺序排列，绿色为通过，红色为失败。改善与回退按相对基线的通过次数计算。
        </p>
      </section>
    </>
  );
}
