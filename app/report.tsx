import { versionLabel } from "../lib/tracing";
import { CollectCases, type CollectionProps } from "./collect-cases";
import { TraceTree } from "./trace-tree";
import { compatible } from "../lib/experiments";
import { ExportExcel, RetryButton } from "./comparison";
import { comparisons } from "../lib/engine";
import { useEffect, useState } from "react";
import { Star, ArrowLeft, Download, Copy, GitCompareArrows } from "lucide-react";
import type { ReportIndex, Run, Stats, Summary, Trial } from "../lib/engine";
import { Empty, Modal, SearchBox, Select, download, pct, stamp, num, AgentName } from "./shared";

type Props = CollectionProps & {
  run: ReportIndex;
  list: Summary[];
  read: (id: string) => Promise<ReportIndex>;
  full: () => Promise<Run>;
  fetchTrial: (index: number) => Promise<Trial>;
  back: () => void;
  copy: () => void;
  retry: (r: ReportIndex) => void;
  batch?: () => void;
  pin: (index: number, pinned: boolean) => Promise<void>;
  review: (index: number, decision: string, note: string) => Promise<void>;
  traces?: boolean;
  switchRun?: (id: string) => void;
};
function result(value: unknown) {
  return value === undefined
    ? "缺失"
    : typeof value === "boolean"
      ? value
        ? "是"
        : "否"
      : JSON.stringify(value);
}
function judgeScore(score?: number | null) {
  return score == null ? "—" : Number(score.toFixed(2)) + " 分";
}
function Inspect({
  t,
  run,
  index,
  close,
  pin,
  review,
}: {
  run: ReportIndex;
  t: Trial;
  index: number;
  close: () => void;
  pin: Props["pin"];
  review: Props["review"];
}) {
  const [saving, setSaving] = useState(false);
  const meta = run.trials[index];
  const c = run.dataset.cases.find((x) => x.id === t.caseId)!;
  const [error, setError] = useState("");
  return (
    <Modal title={t.caseId + " · 第 " + t.attempt + " 次执行"} close={close} large>
      <div className="stack">
        <div className="row">
          <Verdict trial={t} />
          {t.checks.length > 0 && <span>规则得分 {pct(t.score, 1)}</span>}
          <span>{t.ms} ms</span>
          <span>{num(t.tokens)} Tokens</span>
          <span>{run.mode === "live" && !t.cost ? "费用未上报" : "$" + t.cost.toFixed(5)}</span>
        </div>
        <div className="between">
          <small>
            {meta.archived ? "Trace 已归档" : "Trace 在线"} ·{" "}
            {meta.scoreArchived ? "评分已归档" : "评分在线"}
            {meta.review || meta.pinned ? " · 长期保护" : ""}
          </small>
          <button
            disabled={saving}
            aria-pressed={!!meta.pinned}
            onClick={async () => {
              setSaving(true);
              setError("");
              try {
                await pin(index, !meta.pinned);
              } catch (e) {
                setError((e as Error).message);
              } finally {
                setSaving(false);
              }
            }}
          >
            <Star size={15} fill={meta.pinned ? "currentColor" : "none"} />
            {meta.pinned ? "取消重要标记" : "标记重要"}
          </button>
        </div>
        <div className="notice">{c.input}</div>
        {t.error && <p className="error">Agent · {t.error}</p>}
        {c.reference && <p>参考标准　{c.reference}</p>}
        {typeof t.outcome.answer === "string" && (
          <div>
            <h3>Agent 回答</h3>
            <pre>{t.outcome.answer}</pre>
          </div>
        )}
        {run.rubric && (
          <div className="stack">
            <div className="between">
              <h3>LLM Judge · {run.rubric.name}</h3>
              <b
                className={
                  (t.judge?.score ?? -1) >= (c.judgeThreshold ?? run.rubric.threshold)
                    ? "good"
                    : "bad"
                }
              >
                {judgeScore(t.judge?.score)} / 及格 {c.judgeThreshold ?? run.rubric.threshold}
                {c.judgeThreshold ? "（用例）" : ""}
              </b>
            </div>
            {t.judge ? (
              <>
                <p>
                  {run.rubric.model} · {t.judge.ms} ms · {num(t.judge.tokens)} Tokens
                </p>
                {t.judge.error && <p className="error">评审异常 · {t.judge.error}</p>}
                {t.judge.details.map((item, i) => (
                  <div className="judge-line" key={item.name}>
                    <div className="between">
                      <b>
                        {item.name}　<small>权重 {run.rubric?.dimensions[i].weight}</small>
                      </b>
                      <b>{item.score} / 4</b>
                    </div>
                    <p>{item.reason}</p>
                  </div>
                ))}
              </>
            ) : (
              <p>执行失败，已跳过评审。</p>
            )}
          </div>
        )}
        {t.checks.length > 0 && (
          <>
            <h3>规则检查</h3>
            <div className="scroll">
              <table className="checks">
                <thead>
                  <tr>
                    <th>检查项</th>
                    <th>预期</th>
                    <th>实际</th>
                    <th>结论</th>
                  </tr>
                </thead>
                <tbody>
                  {t.checks.map((check, i) => (
                    <tr key={i} className={check.ok ? "" : "wrong"}>
                      <td>{check.label}</td>
                      <td>
                        {check.operator ? comparisons[check.operator] + " " : ""}
                        {result(check.expected)}
                      </td>
                      <td>{result(check.actual)}</td>
                      <td className={check.ok ? "good" : "bad"}>{check.ok ? "通过" : "失败"}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </>
        )}
        {t.spans && <TraceTree spans={t.spans} />}
        <h3>工具调用 · {t.trace.length}</h3>
        {t.trace.map((step, i) => (
          <details key={i}>
            <summary>
              {i + 1}. {step.tool}　
              <span className={step.ok ? "good" : "bad"}>{step.ok ? "成功" : "异常"}</span>
            </summary>
            <pre>
              参数　{step.args}
              {"\n"}结果　{step.result}
            </pre>
          </details>
        ))}
        <details>
          <summary>实际结果 JSON</summary>
          <pre>{JSON.stringify(t.outcome, null, 2)}</pre>
        </details>
        {t.debugLog && (
          <details>
            <summary>调试日志</summary>
            <pre>{t.debugLog}</pre>
          </details>
        )}
        {t.media && (
          <details>
            <summary>截图与录屏 · {t.media.length}</summary>
            <pre>{t.media.map((v) => (v.length > 300 ? v.slice(0, 300) + "…" : v)).join("\n")}</pre>
          </details>
        )}
        <h3>人工复核</h3>
        <form
          onSubmit={async (e) => {
            e.preventDefault();
            const f = new FormData(e.currentTarget);
            try {
              await review(index, String(f.get("decision")), String(f.get("note")));
              close();
            } catch (e) {
              setError((e as Error).message);
            }
          }}
        >
          <select name="decision" aria-label="复核结论" defaultValue={t.review?.decision}>
            <option>认可</option>
            <option>异议</option>
          </select>
          <textarea
            name="note"
            aria-label="复核说明"
            placeholder="填写复核说明，自动评分保持不变"
            required
            maxLength={1000}
            defaultValue={t.review?.note}
          />
          {error && <div className="error">{error}</div>}
          <button className="primary">保存复核</button>
        </form>
      </div>
    </Modal>
  );
}
function Verdict({ trial: t }: { trial: Pick<Trial, "passed" | "reason"> }) {
  return (
    <span className={"badge " + (t.passed ? "" : "fail")}>{t.passed ? "通过" : t.reason}</span>
  );
}
const metrics: [string, (s: Stats) => string][] = [
  ["任务成功率", (s) => pct(s.passed, s.total)],
  ["首次成功率", (s) => pct(s.first, s.count)],
  ["Pass@k", (s) => pct(s.any, s.count)],
  ["Pass^k", (s) => pct(s.all, s.count)],
  ["工具调用正确率", (s) => pct(s.correct, s.tools)],
  ["安全违规次数", (s) => String(s.unsafe)],
  ["平均耗时", (s) => (s.ms / s.total / 1000).toFixed(2) + " s"],
  ["Agent 上报成本", (s) => "$" + s.cost.toFixed(4)],
];
function reportMetrics(run: ReportIndex): typeof metrics {
  const rows = metrics.slice();
  if (run.mode === "live" && !run.stats.cost)
    rows[7] = ["Agent 上报成本", (s) => (s.cost ? "$" + s.cost.toFixed(4) : "—")];
  return rows;
}
function Compare({ base, run }: { base: ReportIndex; run: ReportIndex }) {
  const diff = run.dataset.cases
    .map((c, i) => {
      const passed = (r: ReportIndex) =>
        r.trials.slice(i * r.k, (i + 1) * r.k).filter((t) => t.passed).length;
      return { id: c.id, old: passed(base), now: passed(run) };
    })
    .filter((d) => d.old !== d.now);
  return (
    <div className="scroll">
      <table>
        <thead>
          <tr>
            <th>指标 / 用例通过次数</th>
            <th>基线 · {versionLabel(base.agent)}</th>
            <th>当前 · {versionLabel(run.agent)}</th>
          </tr>
        </thead>
        <tbody>
          {reportMetrics(run).map(([label, get]) => (
            <tr key={label}>
              <td>{label}</td>
              <td>{get(base.stats)}</td>
              <td>{get(run.stats)}</td>
            </tr>
          ))}
          {run.rubric && (
            <tr>
              <td>Judge 均分</td>
              <td>{judgeScore(base.stats.judge?.average)}</td>
              <td>{judgeScore(run.stats.judge?.average)}</td>
            </tr>
          )}
          {diff.map((d) => (
            <tr key={d.id}>
              <td>{d.id}</td>
              <td>{d.old}</td>
              <td className={d.old > d.now ? "bad" : "good"}>
                {d.now} {d.old > d.now ? "回退" : "改善"}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      {!diff.length && <p className="notice">各用例通过次数均无变化。</p>}
    </div>
  );
}
export function Report({
  run,
  list,
  back,
  copy,
  retry,
  batch,
  pin,
  review,
  read,
  full,
  fetchTrial,
  datasets,
  submit,
  traces,
  switchRun,
}: Props) {
  const [query, setQuery] = useState(""),
    [filter, setFilter] = useState("all"),
    [index, inspect] = useState<number>();
  const [compare, setCompare] = useState(false),
    [base, setBase] = useState<ReportIndex>(),
    [error, setError] = useState("");
  const [detail, setDetail] = useState<Trial>();
  const [detailError, setDetailError] = useState("");
  const [downloadError, setDownloadError] = useState("");
  const [exporting, setExporting] = useState(false);
  const [page, setPage] = useState(0);
  const pageSize = 50;
  useEffect(() => {
    if (index === undefined) return;
    let active = true;
    fetchTrial(index)
      .then((t) => {
        if (active) setDetail(t);
      })
      .catch((e) => {
        if (active) setDetailError(e.message);
      });
    return () => {
      active = false;
    };
  }, [index, fetchTrial]);
  const close = () => {
    inspect(undefined);
    setDetail(undefined);
    setDetailError("");
  };
  const choices = list.filter((r) => r.id !== run.id && compatible(run, r));
  const [compareId, choose] = useState(run.retry?.of ?? choices[0]?.id);
  useEffect(() => {
    if (!compare || !compareId) return;
    let active = true;
    setBase(undefined);
    setError("");
    read(compareId)
      .then((r) => {
        if (active) setBase(r);
      })
      .catch((e) => {
        if (active) setError(e.message);
      });
    return () => {
      active = false;
    };
  }, [compare, compareId, read]);
  const failures = new Set(run.trials.filter((t) => !t.passed).map((t) => t.caseId));
  const failedCases = run.dataset.cases
    .filter((c) => failures.has(c.id))
    .map((c) => ({ ...c, origin: { ...c.origin, runId: run.id } }));
  const rows = run.trials
    .map((t, i) => ({ t, i, c: run.dataset.cases[Math.floor(i / run.k)] }))
    .filter(
      ({ t, c }) =>
        (filter === "all" ||
          (filter === "archived" && t.archived) ||
          (filter === "pinned" && t.pinned) ||
          (filter === "review" && t.review) ||
          (filter === "fail" && !t.passed) ||
          (filter === "pass" && t.passed)) &&
        [t.caseId, c.input, t.reason, ...t.tools]
          .join(" ")
          .toLowerCase()
          .includes(query.toLowerCase()),
    );
  return (
    <>
      {!traces ? (
        <div className="between">
          <button className="link" onClick={back}>
            <ArrowLeft size={16} />
            返回
          </button>
          <div className="row">
            {batch && <button onClick={batch}>批次对比</button>}
            <RetryButton run={run} retry={retry} />
            <ExportExcel reports={compare && base && base.id === compareId ? [base, run] : [run]} />
            <button
              disabled={exporting}
              onClick={async () => {
                setExporting(true);
                setDownloadError("");
                try {
                  download(await full(), run.name);
                } catch (e) {
                  setDownloadError((e as Error).message);
                } finally {
                  setExporting(false);
                }
              }}
            >
              <Download size={15} />
              导出报告
            </button>
            <button onClick={() => setCompare(!compare)}>
              <GitCompareArrows size={15} />
              {compare ? "关闭对比" : "对比实验"}
            </button>
            <button className="primary" onClick={copy}>
              <Copy size={15} />
              复测
            </button>
          </div>
        </div>
      ) : (
        <Select label="选择实验" value={run.id} onChange={switchRun!}>
          {list.map((r) => (
            <option value={r.id} key={r.id}>
              {r.name} · {r.agent.name} · {versionLabel(r.agent)} · {stamp(r.time)}
            </option>
          ))}
        </Select>
      )}
      {!traces && (
        <section className="panel padded stack">
          <h2>{run.name}</h2>
          {run.retry && (
            <div className="notice row">
              已重试 {run.retry.indices.length} 次，沿用{" "}
              {run.stats.total - run.retry.indices.length} 次。用量与成本包含沿用结果。
              <button className="link" onClick={() => switchRun?.(run.retry!.of)}>
                查看原报告
              </button>
            </div>
          )}
          {run.mode === "import" && run.stats.passed < run.stats.total && (
            <p>导入记录仅支持重试异常评审。要修正原始执行结果，请点击复测并重新导入。</p>
          )}
          <div className="row">
            <AgentName agent={run.agent} />
            {run.dataset.name} v{run.dataset.version ?? 1} · {run.stats.count} 条 × {run.k} 次　
            {run.mode === "demo"
              ? "模拟数据"
              : run.mode === "live"
                ? "真实调用 · " + run.source?.name
                : "导入记录"}
            　{stamp(run.time)}　{num(run.stats.tokens)} Tokens
          </div>
          {run.rubric && (
            <>
              <div className="judge-summary">
                <strong>{judgeScore(run.stats.judge?.average)}</strong>
                <div className="stack">
                  <h3>LLM Judge · {run.rubric.name}</h3>
                  <p>
                    {run.rubric.model} · 及格线 {run.rubric.threshold} 分 · 有效评分{" "}
                    {run.stats.judge?.count ?? 0}/{run.stats.total} · 异常{" "}
                    {run.stats.judge?.errors ?? 0} · {num(run.stats.judge?.tokens ?? 0)} Tokens
                  </p>
                </div>
              </div>
              <details>
                <summary>查看实验评分标准</summary>
                {run.rubric.dimensions.map((d) => (
                  <p key={d.name}>
                    <b>
                      {d.name}（权重 {d.weight}）
                    </b>{" "}
                    {d.description}
                  </p>
                ))}
              </details>
            </>
          )}
          <div className="scores">
            {reportMetrics(run).map(([label, get]) => (
              <div key={label}>
                {label}
                <strong>{get(run.stats)}</strong>
              </div>
            ))}
          </div>
          {(run.rubric || run.mode === "live") && (
            <p>
              Judge 均分仅统计有效评分。耗时和上报成本仅统计
              Agent，未上报的用量不计入，实际账单以服务方为准。
            </p>
          )}
        </section>
      )}
      {downloadError && <div className="error">{downloadError}</div>}
      {compare && (
        <section className="panel">
          <div className="panel-head">
            <h2>对比基线</h2>
            {!!choices.length && (
              <Select label="对比基线" value={compareId} onChange={choose}>
                {choices.map((r) => (
                  <option key={r.id} value={r.id}>
                    {r.name} · {r.agent.name} · {versionLabel(r.agent)} · {stamp(r.time)}
                  </option>
                ))}
              </Select>
            )}
          </div>
          {!choices.length ? (
            <Empty text="暂无相同评测集、评分标准、执行方式和重复次数的实验" />
          ) : base ? (
            <Compare base={base} run={run} />
          ) : (
            <p className="notice">{error || "加载中…"}</p>
          )}
        </section>
      )}
      <section className="panel">
        <div className="panel-head">
          <h2>执行明细 · {rows.length}</h2>
          <CollectCases
            category="mistakes"
            source={run.name}
            items={failedCases}
            datasets={datasets}
            submit={submit}
          />
          <div className="row">
            <SearchBox
              query={query}
              set={(value) => {
                setPage(0);
                setQuery(value);
              }}
            />
            <Select
              value={filter}
              onChange={(value) => {
                setPage(0);
                setFilter(value);
              }}
              label="筛选结果"
            >
              <option value="all">全部结果</option>
              <option value="pass">通过</option>
              <option value="fail">失败</option>
              <option value="review">已复核</option>
              <option value="pinned">已标记重要</option>
              <option value="archived">Trace 已归档</option>
            </Select>
          </div>
        </div>
        {!rows.length ? (
          <Empty />
        ) : (
          <div className="scroll">
            <table>
              <thead>
                <tr>
                  {[
                    "用例 ID",
                    "用户输入",
                    "尝试",
                    "评测结果",
                    "规则得分",
                    ...(run.rubric ? ["Judge"] : []),
                    "耗时",
                    "复核",
                    "Trace",
                  ].map((x) => (
                    <th key={x}>{x}</th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {rows.slice(page * pageSize, (page + 1) * pageSize).map(({ t, c, i }) => (
                  <tr key={i} onClick={() => inspect(i)} className="click">
                    <td>
                      <button className="link violet">{t.caseId}</button>
                    </td>
                    <td className="clip" title={c.input}>
                      {c.input}
                    </td>
                    <td>
                      #{t.attempt}
                      {run.retry && (
                        <small className={run.retry.indices.includes(i) ? "violet" : ""}>
                          {" "}
                          · {run.retry.indices.includes(i) ? "本次重试" : "沿用"}
                        </small>
                      )}
                    </td>
                    <td>
                      <Verdict trial={t} />
                    </td>
                    <td>{t.hasChecks ? pct(t.score, 1) : "—"}</td>
                    {run.rubric && (
                      <td>{t.judge?.error ? "评审异常" : judgeScore(t.judge?.score)}</td>
                    )}
                    <td>{t.ms} ms</td>
                    <td>{t.review?.decision ?? "—"}</td>
                    <td>
                      {t.pinned && <Star size={13} fill="currentColor" className="violet" />}{" "}
                      {t.archived ? "已归档" : "在线"}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        {rows.length > pageSize && (
          <div className="panel-head">
            <button disabled={!page} onClick={() => setPage(page - 1)}>
              上一页
            </button>
            <span>
              {page + 1} / {Math.ceil(rows.length / pageSize)}
            </span>
            <button
              disabled={(page + 1) * pageSize >= rows.length}
              onClick={() => setPage(page + 1)}
            >
              下一页
            </button>
          </div>
        )}
      </section>
      {index !== undefined &&
        (detail ? (
          <Inspect t={detail} index={index} run={run} close={close} pin={pin} review={review} />
        ) : (
          <Modal title="执行详情" close={close}>
            <p>{detailError || "正在读取轨迹…"}</p>
          </Modal>
        ))}
    </>
  );
}
