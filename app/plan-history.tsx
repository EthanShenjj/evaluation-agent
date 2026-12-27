import { useState, useEffect } from "react";
import { ArrowLeft, GitCompareArrows, LineChart as TrendIcon } from "lucide-react";
import {
  ResponsiveContainer,
  LineChart,
  Line,
  CartesianGrid,
  XAxis,
  YAxis,
  Tooltip,
  ReferenceLine,
} from "recharts";
import {
  metrics,
  metricKeys,
  point,
  displayValue,
  defaultLimits,
  type HistoryRow,
  type HistoryPage,
  type Metric,
  type Point,
} from "../lib/regression";
import type { Plan } from "../lib/planning";
import type { Summary } from "../lib/engine";
import { states } from "./queue";
import { stamp, Select, Empty } from "./shared";

const colors = [
  "#6955e9",
  "#0b9981",
  "#ea8641",
  "#4787eb",
  "#ca4053",
  "#956331",
  "#a556b6",
  "#33718a",
];
const runTime = (ms: number) =>
  stamp(ms) + ":" + String(new Date(ms).getSeconds()).padStart(2, "0");
const nameOf = (r: HistoryRow) =>
  [r.dataset, r.mode === "live" ? "真实" : "模拟", "k=" + r.k, r.rubric ?? "规则"].join(" · ");
const regressed = (r: HistoryRow) => r.comparison?.changes.some((c) => c.hits.length > 0);

function Trend({ rows, fixed }: { rows: HistoryRow[]; fixed?: Summary }) {
  const [metric, selectMetric] = useState<Metric>("pass");
  const [group, selectGroup] = useState("");
  const completed = rows.filter((r) => r.state === "completed" && r.condition);
  const groups = new Map(completed.map((r) => [r.condition!, nameOf(r)]));
  const condition = groups.has(group) ? group : completed[0]?.condition;
  const rounds = completed.filter((r) => r.condition === condition).reverse();
  const agents = [
    ...new Map(rounds.flatMap((r) => r.results.map((v) => [v.agentId, v.agent] as const))),
  ];
  const m = metrics[metric];
  const reference =
    fixed && JSON.stringify([fixed.dataset.id, fixed.k, fixed.mode, fixed.rubric?.id]) === condition
      ? point(fixed)[metric]
      : null;
  const series = rounds.map((row) => ({
    id: row.id,
    stamp: runTime(row.time),
    ...Object.fromEntries(
      agents.map(([id], i) => [
        "v" + i,
        row.results.find((r) => r.agentId === id)?.[metric] ?? null,
      ]),
    ),
  }));
  return (
    <section className="panel plan-trend">
      <div className="panel-head">
        <h2>
          <TrendIcon size={17} />
          指标趋势
        </h2>
        <div className="row">
          {groups.size > 1 && (
            <Select label="趋势评测条件" value={condition ?? ""} onChange={selectGroup}>
              {[...groups].map(([key, label]) => (
                <option key={key} value={key}>
                  {label}
                </option>
              ))}
            </Select>
          )}
          <Select label="趋势指标" value={metric} onChange={(k) => selectMetric(k as Metric)}>
            {metricKeys.map((k) => (
              <option key={k} value={k}>
                {metrics[k].label}（{metrics[k].unit}）
              </option>
            ))}
          </Select>
        </div>
      </div>
      {!rounds.length ? (
        <Empty text="暂无已完成的评测，完成后将在这里显示趋势" />
      ) : (
        <>
          <div className="row trend-key">
            {agents.map(([id, name], i) => (
              <span key={id}>
                <i style={{ background: colors[i % colors.length] }} />
                {name}
              </span>
            ))}
            {reference != null && <span>当前固定基线 {displayValue(reference, metric)}</span>}
          </div>
          {rounds.some((r) => r.results.some((v) => v[metric] != null)) ? (
            <div className="trend-plot">
              <ResponsiveContainer width="100%" height="100%">
                <LineChart data={series} margin={{ left: 0, right: 26, top: 12, bottom: 4 }}>
                  <CartesianGrid vertical={false} stroke="#edeef5" strokeDasharray="4 4" />
                  <XAxis
                    dataKey="id"
                    tickFormatter={(id) => series.find((s) => s.id === id)?.stamp ?? ""}
                    tick={{ fill: "#697084", fontSize: 11 }}
                    axisLine={false}
                    tickLine={false}
                    minTickGap={35}
                    padding={{ left: 12, right: 12 }}
                  />
                  <YAxis
                    domain={metric === "pass" || metric === "judge" ? [0, 100] : [0, "auto"]}
                    allowDecimals={metric !== "unsafe" && metric !== "failed"}
                    width={58}
                    tick={{ fill: "#697084", fontSize: 11 }}
                    axisLine={false}
                    tickLine={false}
                  />
                  <Tooltip
                    labelFormatter={(id) => series.find((s) => s.id === id)?.stamp ?? ""}
                    formatter={(v) => displayValue(Number(v), metric)}
                  />
                  {reference != null && (
                    <ReferenceLine
                      y={reference}
                      ifOverflow="extendDomain"
                      stroke="#66718f"
                      strokeDasharray="5 5"
                    />
                  )}
                  {agents.map(([id, name], i) => (
                    <Line
                      key={id}
                      dataKey={"v" + i}
                      name={name}
                      isAnimationActive={false}
                      stroke={colors[i % colors.length]}
                      strokeWidth={2.5}
                      dot={{ r: 3, fill: "white" }}
                      activeDot={{ r: 5 }}
                    />
                  ))}
                </LineChart>
              </ResponsiveContainer>
            </div>
          ) : (
            <Empty text="这些轮次没有有效的评分" />
          )}
          <p>
            {nameOf(rounds[0])} · 本页同条件的 {rounds.length} 轮完整评测，按入队顺序展示
          </p>
        </>
      )}
    </section>
  );
}

export function PlanHistory({
  space,
  plan,
  runs,
  back,
  view,
  edit,
}: {
  space: string;
  plan: Plan;
  runs: Summary[];
  back: () => void;
  view: (ids: string[]) => void;
  edit: (p: Plan) => Promise<void>;
}) {
  const [data, set] = useState<HistoryPage>();
  const [cursors, page] = useState<string[]>([]);
  const [only, filter] = useState(false);
  const [error, fail] = useState("");
  const [retry, refresh] = useState(0);
  const cursor = cursors.at(-1);
  const latest = plan.lastJob;
  const status = cursor
    ? ""
    : [
        latest?.info.created,
        latest?.state,
        latest?.info.versions.filter((v) => v.reportId).length,
      ].join("/");
  useEffect(() => {
    const controller = new AbortController();
    const params = new URLSearchParams({ space, view: "history", id: plan.id });
    if (cursor) params.set("before", cursor);
    fetch("/api/evals?" + params, { cache: "no-store", signal: controller.signal })
      .then(async (res) => {
        if (!res.ok) throw Error();
        const body = await res.json();
        if (!controller.signal.aborted) {
          set(body);
          fail("");
        }
      })
      .catch(() => {
        if (!controller.signal.aborted) fail("历史数据读取失败，请检查服务。");
      });
    return () => controller.abort();
  }, [space, plan.id, cursor, status, retry]);
  const rows = data?.rows ?? [];
  const baseline = plan.baseline;
  const fixed =
    baseline?.kind === "report" ? runs.find((r) => r.id === baseline.reportId) : undefined;
  const config = plan.request.data;
  const compatible = JSON.stringify([config.datasetId, config.k, config.mode, config.rubricId]);
  async function change(r?: Point) {
    try {
      if (!r) return await edit(plan);
      const limits = { ...(baseline?.limits ?? defaultLimits) };
      if (!config.rubricId) delete limits.judge;
      await edit({ ...plan, baseline: { kind: "report", reportId: r.id, limits } });
    } catch (e) {
      fail((e as Error).message);
    }
  }
  const visible = only ? rows.filter(regressed) : rows;
  return (
    <div className="stack history">
      <div className="between">
        <div className="row">
          <button onClick={back}>
            <ArrowLeft size={15} />
            返回计划
          </button>
          <h2>{plan.template.name}</h2>
        </div>
        {plan.template.automation ? (
          <small>WorkBuddy 实际模型尚未核实。保留单轮报告，暂不计算跨轮趋势和基线。</small>
        ) : (
          <button onClick={() => change()}>
            <GitCompareArrows size={15} />
            配置基线
          </button>
        )}
      </div>
      {error && (
        <div role="alert" className="error">
          {error}
          <button onClick={() => refresh(retry + 1)}>重新加载</button>
        </div>
      )}
      {!data && !error && <Empty text="正在加载历史评测…" />}
      {data && (
        <>
          <Trend rows={rows} fixed={fixed} />
          <section className="panel plan-runs">
            <div className="panel-head">
              <h2>历史评测 · 本页 {rows.length} 轮</h2>
              <button
                className="regression-filter"
                aria-pressed={only}
                onClick={() => filter(!only)}
              >
                仅看回退 · {rows.filter(regressed).length}
              </button>
            </div>
            {!visible.length && (
              <Empty
                text={
                  only ? "本页没有达到回退阈值的轮次" : "暂无执行记录，计划首次执行后可在这里回看"
                }
              />
            )}
            {visible.map((row) => {
              const base = row.comparison?.base;
              const isFixed = row.baseline?.kind === "report";
              const all = row.results.map((r) => r.id);
              const ids = base ? [base.id, ...all.filter((id) => id !== base.id)] : all;
              return (
                <article key={row.id} className="history-run">
                  <div className="between">
                    <div className="row">
                      <strong>
                        {new Date(row.time).getFullYear()}/{runTime(row.time)}
                      </strong>
                      <small>
                        {row.scheduledAt != null ? "定时触发" : "计划加跑"} · {states[row.state]}
                      </small>
                      {regressed(row) ? (
                        <span className="badge fail">指标回退</span>
                      ) : base ? (
                        <span className="badge">未触发回退</span>
                      ) : null}
                    </div>
                    {ids.length > 1 && (
                      <button className="link violet" onClick={() => view(ids)}>
                        查看对比
                      </button>
                    )}
                  </div>
                  <p>
                    {row.k ? nameOf(row) : row.dataset} ·{" "}
                    {base
                      ? (isFixed ? "固定基线" : "同轮基线") + " " + base.agent
                      : row.baseline
                        ? row.state === "cancelled"
                          ? "已停止，未对比"
                          : row.state === "completed"
                            ? "缺少对比数据"
                            : "等待完整结果"
                        : "未配置基线"}
                  </p>
                  {!!row.results.length && (
                    <div className="scroll">
                      <table>
                        <thead>
                          <tr>
                            <th>Agent 版本</th>
                            {metricKeys.map((key) => (
                              <th key={key}>{metrics[key].label}</th>
                            ))}
                            <th>操作</th>
                          </tr>
                        </thead>
                        <tbody>
                          {(base
                            ? [base, ...row.results.filter((r) => r.id !== base.id)]
                            : row.results
                          ).map((r) => {
                            const diff = row.comparison?.changes.find((c) => c.id === r.id);
                            const source = r.id === base?.id;
                            return (
                              <tr key={r.id}>
                                <td>
                                  {r.agent}{" "}
                                  {source && (
                                    <span className="base-tag">
                                      {isFixed ? "历史基线" : "基线"}
                                    </span>
                                  )}
                                </td>
                                {metricKeys.map((key) => {
                                  const d = diff?.delta[key],
                                    bad = diff?.hits.includes(key);
                                  const limit = row.baseline?.limits[key];
                                  return (
                                    <td key={key}>
                                      {displayValue(r[key], key)}
                                      {d != null && (
                                        <small
                                          title={
                                            limit != null
                                              ? "回退阈值 " + limit + metrics[key].change
                                              : "未启用告警"
                                          }
                                          className={
                                            bad
                                              ? "bad"
                                              : d !== 0 && d > 0 === metrics[key].higher
                                                ? "better"
                                                : ""
                                          }
                                        >
                                          {displayValue(d, key, true)}
                                          {bad && " 回退"}
                                        </small>
                                      )}
                                    </td>
                                  );
                                })}
                                <td>
                                  <div className="row">
                                    <button className="link violet" onClick={() => view([r.id])}>
                                      查看报告
                                    </button>
                                    {r.id === fixed?.id ? (
                                      <small>当前固定基线</small>
                                    ) : (
                                      row.state === "completed" &&
                                      !plan.template.automation &&
                                      row.condition === compatible &&
                                      !(source && isFixed) && (
                                        <button className="link" onClick={() => change(r)}>
                                          设为基线
                                        </button>
                                      )
                                    )}
                                  </div>
                                </td>
                              </tr>
                            );
                          })}
                        </tbody>
                      </table>
                    </div>
                  )}
                </article>
              );
            })}
            {(cursor || data.before) && (
              <div className="between history-pages">
                <button
                  disabled={!cursor}
                  onClick={() => {
                    set(undefined);
                    page(cursors.slice(0, -1));
                  }}
                >
                  较新记录
                </button>
                <small>第 {cursors.length + 1} 页</small>
                <button
                  disabled={!data.before}
                  onClick={() => {
                    set(undefined);
                    page([...cursors, data.before!]);
                  }}
                >
                  更早记录
                </button>
              </div>
            )}
          </section>
        </>
      )}
    </div>
  );
}
