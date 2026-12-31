import { useState } from "react";
import {
  AreaChart,
  Area,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
  CartesianGrid,
  PieChart,
  Pie,
  Cell,
} from "recharts";
import {
  FlaskConical,
  Layers,
  Timer,
  ArrowUpRight,
  ArrowDownRight,
  ArrowRight,
  Target,
} from "lucide-react";
import { reasons, type Summary } from "../lib/engine";
import { stamp, pct, num, Select, RunTable, Empty } from "./shared";

const colors = ["#6955e9", "#468ef7", "#ffa94d", "#f4768d", "#15b49c", "#ac71dc"];
function aggregate(runs: Summary[]) {
  const s = { total: 0, passed: 0, ms: 0, all: 0, count: 0, correct: 0, tools: 0, first: 0 };
  for (const r of runs)
    for (const key of Object.keys(s) as (keyof typeof s)[]) s[key] += r.stats[key];
  const ratio = (a: number, b: number) => (b ? (100 * a) / b : null);
  return {
    runs: runs.length,
    total: s.total,
    success: ratio(s.passed, s.total),
    time: s.total ? s.ms / s.total / 1000 : null,
    stable: ratio(s.all, s.count),
    correct: ratio(s.correct, s.tools),
    first: ratio(s.first, s.count),
  };
}
type Props = { runs: Summary[]; days: number; open: (id: string) => void; more: () => void };
export function Dashboard({ runs: allRuns, days, open, more }: Props) {
  const sourceOf = (r: Summary) =>
    (r.mode === "demo" ? "演示" : r.mode === "live" ? "在线" : "导入") +
    " · " +
    (r.agent.environment ?? "test");
  const sources = [...new Set(allRuns.map(sourceOf))];
  const [selected, select] = useState("");
  const source = sources.includes(selected) ? selected : sources[0];
  const runs = allRuns.filter((r) => sourceOf(r) === source);
  const [metric, setMetric] = useState("quality");
  const date = (offset: number) => {
    const d = new Date();
    d.setHours(0, 0, 0, 0);
    d.setDate(d.getDate() + offset);
    return +d;
  };
  const range = (start: number, end: number) =>
    runs.filter((r) => r.time >= date(start) && r.time < date(end));
  const recent = range(1 - days, 1),
    current = aggregate(recent),
    prev = aggregate(range(1 - days * 2, 1 - days));
  const series = Array.from({ length: days }, (_, i) => ({
    day: stamp(date(i - days + 1), true),
    ...aggregate(range(i - days + 1, i - days + 2)),
  }));
  const failures = reasons
    .map((name, i) => ({
      name,
      color: colors[i],
      value: recent.reduce((sum, r) => sum + (r.stats.failures[name] ?? 0), 0),
    }))
    .filter((f) => f.value > 0)
    .sort((a, b) => b.value - a.value);
  const failed = failures.reduce((s, f) => s + f.value, 0);
  const lines =
    metric === "quality"
      ? [
          ["success", "任务成功率"],
          ["stable", "全部通过率"],
        ]
      : [
          ["correct", "工具调用正确率"],
          ["first", "首次成功率"],
        ];
  const cards = [
    { key: "runs", label: "评测实验", icon: FlaskConical, color: colors[0] },
    { key: "total", label: "执行次数", icon: Layers, color: colors[1] },
    { key: "success", label: "任务成功率", icon: Target, color: colors[4] },
    { key: "time", label: "平均耗时", icon: Timer, color: "#f39b38" },
  ] as const;
  return (
    <>
      {sources.length > 1 && (
        <div className="row">
          <span className="muted">统计来源</span>
          <Select label="统计来源" value={source} onChange={select}>
            {sources.map((s) => (
              <option value={s} key={s}>
                {s}
              </option>
            ))}
          </Select>
        </div>
      )}
      <div className="metrics">
        {cards.map(({ key, label, icon: Icon, color }) => {
          const v = current[key],
            p = prev[key],
            diff = p && v !== null ? ((v - p) / p) * 100 : null;
          const Up = diff !== null && diff < 0 ? ArrowDownRight : ArrowUpRight;
          return (
            <section key={key} className="panel stat">
              <div className="stat-label">
                <i style={{ color, background: color + "17" }}>
                  <Icon size={17} />
                </i>
                {label}
              </div>
              <strong>
                {v === null
                  ? "—"
                  : key === "time"
                    ? v.toFixed(2)
                    : key === "success"
                      ? v.toFixed(1)
                      : num(v)}
                {v !== null && (key === "time" ? <span> s</span> : key === "success" ? "%" : "")}
              </strong>
              <div className="delta">
                较上期{" "}
                {diff === null ? (
                  "—"
                ) : (
                  <b className={(key === "time" ? diff > 0 : diff < 0) ? "bad" : "good"}>
                    <Up size={14} />
                    {Math.abs(diff).toFixed(1)}%
                  </b>
                )}
              </div>
              <div className="mini">
                <ResponsiveContainer width="100%" height="100%">
                  <AreaChart
                    data={series}
                    margin={{ top: 4, right: 1, left: 1, bottom: 1 }}
                    accessibilityLayer={false}
                  >
                    <defs>
                      <linearGradient id={key} x1="0" x2="0" y1="0" y2="1">
                        <stop stopColor={color} stopOpacity={0.24} />
                        <stop offset="100%" stopColor={color} stopOpacity={0} />
                      </linearGradient>
                    </defs>
                    <YAxis hide domain={["dataMin", "dataMax"]} />
                    <Area
                      dataKey={key}
                      stroke={color}
                      strokeWidth={2}
                      fill={"url(#" + key + ")"}
                      type="monotone"
                      isAnimationActive={false}
                    />
                  </AreaChart>
                </ResponsiveContainer>
              </div>
            </section>
          );
        })}
      </div>
      <div className="charts">
        <section className="panel trend">
          <div className="panel-head">
            <h2>评测趋势</h2>
            <Select label="趋势指标" value={metric} onChange={setMetric}>
              <option value="quality">任务表现</option>
              <option value="tools">工具与首测</option>
            </Select>
          </div>
          <div className="legend">
            {lines.map(([key, name], i) => (
              <span title={key === "stable" ? "每条用例的所有尝试均成功的比例" : name} key={key}>
                <i style={{ background: colors[i ? 4 : 0] }} />
                {name}
              </span>
            ))}
          </div>
          <div className="plot">
            {!recent.length ? (
              <Empty />
            ) : (
              <ResponsiveContainer width="100%" height="100%">
                <AreaChart data={series} margin={{ top: 10, left: 0, right: 20, bottom: 2 }}>
                  <defs>
                    {[0, 4].map((i) => (
                      <linearGradient key={i} id={"line" + i} x1="0" x2="0" y1="0" y2="1">
                        <stop stopColor={colors[i]} stopOpacity={0.14} />
                        <stop offset="100%" stopColor={colors[i]} stopOpacity={0.005} />
                      </linearGradient>
                    ))}
                  </defs>
                  <CartesianGrid vertical={false} strokeDasharray="4 4" stroke="#e5e7ef" />
                  <XAxis
                    dataKey="day"
                    axisLine={false}
                    tickLine={false}
                    tickMargin={10}
                    minTickGap={22}
                    tick={{ fill: "#81879a", fontSize: 12 }}
                  />
                  <YAxis
                    tickCount={6}
                    domain={[(v: number) => Math.max(0, Math.floor((v - 3) / 10) * 10), 100]}
                    axisLine={false}
                    tickLine={false}
                    tickMargin={9}
                    tickFormatter={(v) => v + "%"}
                    width={48}
                    tick={{ fill: "#81879a", fontSize: 12 }}
                  />
                  <Tooltip
                    formatter={(v) => Number(v).toFixed(1) + "%"}
                    contentStyle={{ borderRadius: 9, fontSize: 13, borderColor: "#e7e8f1" }}
                  />
                  {lines.map(([key, name], i) => (
                    <Area
                      key={key}
                      name={name}
                      type="monotone"
                      dataKey={key}
                      isAnimationActive={false}
                      stroke={colors[i ? 4 : 0]}
                      fill={"url(#line" + (i ? 4 : 0) + ")"}
                      strokeWidth={2.5}
                      dot={{ r: 3.5, fill: "#fff", strokeWidth: 2 }}
                    />
                  ))}
                </AreaChart>
              </ResponsiveContainer>
            )}
          </div>
        </section>
        <section className="panel failures">
          <div className="panel-head">
            <h2>失败原因分布</h2>
          </div>
          {!failed ? (
            <Empty text="暂无失败记录" />
          ) : (
            <div className="breakdown">
              <div className="ring">
                <ResponsiveContainer width="100%" height="100%">
                  <PieChart>
                    <Pie
                      data={failures}
                      dataKey="value"
                      innerRadius="72%"
                      outerRadius="98%"
                      startAngle={90}
                      endAngle={-270}
                      paddingAngle={1.6}
                      stroke="none"
                      isAnimationActive={false}
                    >
                      {failures.map((f) => (
                        <Cell key={f.name} fill={f.color} />
                      ))}
                    </Pie>
                  </PieChart>
                </ResponsiveContainer>
                <div>
                  <strong>{num(failed)}</strong>失败次数
                </div>
              </div>
              <div className="f-list">
                {failures.map((f) => (
                  <div key={f.name}>
                    <i style={{ background: f.color }} />
                    {f.name}
                    <b>{f.value}</b>
                    <span>{pct(f.value, failed)}</span>
                  </div>
                ))}
              </div>
            </div>
          )}
        </section>
      </div>
      <section className="panel">
        <div className="panel-head">
          <h2>最近实验</h2>
          <button onClick={more} className="link violet">
            查看全部 <ArrowRight size={15} />
          </button>
        </div>
        <RunTable runs={recent.slice(0, 6)} open={open} />
      </section>
    </>
  );
}
