import { useState, useEffect, useRef } from "react";
import {
  Bell,
  CalendarClock,
  ChartNoAxesCombined,
  Clock3,
  TriangleAlert,
  CheckCircle2,
  Pencil,
  Trash2,
  Play,
} from "lucide-react";
import { period, clockText, zone, thresholds, type Plan, type ScheduleFeed } from "../lib/planning";
import { Empty, Modal, stamp, pct, Select } from "./shared";
import { finished } from "../lib/experiments";
import { states } from "./queue";

export type ExperimentTab = "runs" | "plans" | "notices" | "gates";
export function useSchedules(space: string, viewing: boolean) {
  const [data, set] = useState<ScheduleFeed>({ plans: [], notices: [], unread: 0 });
  const [error, setError] = useState("");
  const seq = useRef(0);
  useEffect(() => {
    let live = true,
      timer: number;
    async function pull() {
      const n = ++seq.current;
      try {
        const res = await fetch("/api/evals?space=" + space + "&view=schedules", {
          cache: "no-store",
        });
        if (!res.ok) throw Error();
        const next = await res.json();
        if (live && n === seq.current) {
          set(next);
          setError("");
        }
      } catch {
        if (live) setError("无法读取执行计划与通知，正在重连。请检查本机存储。");
      }
      if (live) timer = window.setTimeout(pull, viewing ? 2000 : 10000);
    }
    void pull();
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [space, viewing]);
  function update(next: ScheduleFeed) {
    seq.current++;
    set(next);
    setError("");
  }
  return { data, error, update };
}
export function ExperimentTabs({
  tab,
  select,
  data,
}: {
  tab: ExperimentTab;
  select: (t: ExperimentTab) => void;
  data: ScheduleFeed;
}) {
  return (
    <div className="experiment-tabs">
      <button aria-pressed={tab === "runs"} onClick={() => select("runs")}>
        实验记录
      </button>
      <button aria-label="执行计划" aria-pressed={tab === "plans"} onClick={() => select("plans")}>
        <CalendarClock size={16} />
        执行计划 <small>{data.plans.length}</small>
      </button>
      <button
        aria-label="结果通知"
        aria-pressed={tab === "notices"}
        onClick={() => select("notices")}
      >
        <Bell size={16} />
        结果通知 {!!data.unread && <b>{data.unread}</b>}
      </button>
      <button aria-pressed={tab === "gates"} onClick={() => select("gates")}>
        发布门禁
      </button>
    </div>
  );
}

type Shared = { update: (body: unknown) => Promise<void>; view: (ids: string[]) => void };
export function PlanList({
  plans,
  history,
  runs,
  edit,
  update,
  view,
  showJobs,
}: {
  history: (id: string) => void;
  runs: import("../lib/engine").Summary[];
  showJobs: () => void;
  plans: Plan[];
  edit: (p: Plan) => Promise<void>;
} & Shared) {
  const [confirm, setConfirm] = useState<{ plan: Plan; action: "run" | "delete" }>();
  const [busy, setBusy] = useState(false),
    [error, setError] = useState("");
  async function change(plan: Plan, action: string) {
    setConfirm(undefined);
    setBusy(true);
    setError("");
    try {
      await update({ type: "scheduleAction", action, id: plan.id, revision: plan.revision });
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }
  return (
    <section className="panel plans">
      <div className="panel-head">
        <h2>执行计划 · {plans.filter((p) => p.enabled).length} 个已启用</h2>
        <small>本机服务运行时自动入队，同一计划不会重叠执行</small>
      </div>
      {error && (
        <div role="alert" className="error">
          {error}
        </div>
      )}
      {!plans.length && <Empty text="还没有执行计划。点击「新建计划」设置单次或周期评测。" />}
      {plans.map((p) => {
        const inactive = p.nextAt == null;
        const ids = p.lastJob?.info.versions.flatMap((v) => (v.reportId ? [v.reportId] : [])) ?? [];
        const base = p.baseline;
        const config = p.request.data;
        const fixed =
          base?.kind === "report" ? runs.find((r) => r.id === base.reportId) : undefined;
        const selected =
          base?.kind === "version" && "agentIds" in config
            ? p.template.versions[config.agentIds.indexOf(base.agentId)]
            : undefined;
        const result = p.lastJob?.info.comparison;
        const ongoing = p.lastJob && !finished(p.lastJob);
        const latest = p.lastJob?.info;
        const rules = (Object.keys(thresholds) as (keyof typeof thresholds)[]).flatMap((key) =>
          p.policy[key] != null
            ? [thresholds[key][0] + " " + p.policy[key] + " " + thresholds[key][1]]
            : [],
        );
        return (
          <article key={p.id} className="plan-row">
            <div className="between">
              <div className="row">
                <strong>{p.template.name}</strong>
                {p.template.automation && (
                  <small>
                    WorkBuddy ·{" "}
                    {p.template.automation.dispatch === "cloud_acp" ? "云端" : "本地助理"} ·{" "}
                    {p.template.automation.simulated ? "隔离模拟" : "官方接口"}
                  </small>
                )}
                {p.reason && <small className="bad">{p.reason}</small>}
                <span className={"badge" + (p.enabled ? "" : " neutral")}>
                  {p.enabled ? "已启用" : inactive ? "已触发" : "已停用"}
                </span>
                <small>
                  {p.template.mode === "live" ? "真实调用" : "模拟执行"} · {p.template.dataset} ·{" "}
                  {p.template.versions.length} 个版本 · 每次{" "}
                  {p.template.each * p.template.versions.length} 次尝试
                </small>
              </div>
              <div className="row plan-buttons">
                <button className="violet" onClick={() => history(p.id)}>
                  <ChartNoAxesCombined size={15} />
                  历史与趋势
                </button>
                <button
                  disabled={busy || !!ongoing}
                  onClick={() => setConfirm({ plan: p, action: "run" })}
                >
                  <Play size={14} />
                  立即执行
                </button>
                {!inactive && (
                  <button
                    disabled={busy}
                    onClick={() => change(p, p.enabled ? "disable" : "enable")}
                  >
                    {p.enabled ? "停用" : "启用"}
                  </button>
                )}
                <button
                  disabled={busy}
                  onClick={async () => {
                    setBusy(true);
                    setError("");
                    try {
                      await edit(p);
                    } catch (e) {
                      setError((e as Error).message);
                    } finally {
                      setBusy(false);
                    }
                  }}
                >
                  <Pencil size={14} />
                  编辑
                </button>
                <button
                  className="icon"
                  aria-label={"删除计划 " + p.template.name}
                  disabled={busy}
                  onClick={() => setConfirm({ plan: p, action: "delete" })}
                >
                  <Trash2 size={16} />
                </button>
              </div>
            </div>
            <div className="plan-facts">
              <div>
                <small>执行周期 · {zone(p.timing.offset)}</small>
                <span>
                  <Clock3 size={14} />
                  {period(p.timing)}
                </span>
              </div>
              <div>
                <small>下次运行</small>
                <span>
                  {p.enabled && p.nextAt
                    ? clockText(p.nextAt, p.timing.offset).replace("T", " ")
                    : "—"}
                </span>
              </div>
              <div>
                <small>最近入队</small>
                <span>
                  {p.lastAt ? stamp(p.lastAt) : "—"} {p.lastJob && states[p.lastJob.state]}
                  {ongoing && latest && (
                    <button className="link violet" onClick={showJobs}>
                      查看进度 {latest.versions.reduce((sum, v) => sum + v.done, 0)}/
                      {latest.each * latest.versions.length}
                    </button>
                  )}
                  {result?.changes.some((c) => c.hits.length > 0) && (
                    <span className="badge fail">指标回退</span>
                  )}
                  {!!ids.length && (
                    <button
                      className="link violet"
                      onClick={() =>
                        view(
                          result
                            ? [result.base.id, ...ids.filter((id) => id !== result.base.id)]
                            : ids,
                        )
                      }
                    >
                      {result || ids.length > 1 ? "查看对比" : "查看报告"}
                    </button>
                  )}
                </span>
              </div>
              <div>
                <small>结果通知</small>
                <span>
                  {{ all: "每次通知", alerts: "仅异常告警", off: "已关闭" }[p.policy.mode]}
                  {p.hookHost ? " · Webhook" : p.policy.mode !== "off" ? " · 站内" : ""}
                </span>
              </div>
            </div>
            <p>
              {p.template.versions.map((v) => v.name + " " + v.version).join("、")} · 并发{" "}
              {p.template.concurrency}
              {selected
                ? " · 同轮基线 " + selected.name + " " + selected.version
                : fixed
                  ? " · 固定基线 " +
                    fixed.agent.name +
                    " " +
                    fixed.agent.version +
                    "（" +
                    stamp(fixed.time) +
                    "）"
                  : " · 未配置基线"}
              {p.policy.mode !== "off" && rules.length > 0 && "　|　" + rules.join(" · ")}
              {p.skipped > 0 && "　|　重叠跳过 " + p.skipped + " 次"}
            </p>
          </article>
        );
      })}
      {confirm && (
        <Modal
          title={confirm.action === "run" ? "立即执行计划" : "删除计划"}
          close={() => setConfirm(undefined)}
        >
          <div className="stack">
            <strong>{confirm.plan.template.name}</strong>
            {confirm.action === "run" ? (
              <p>
                额外执行一次，不改变下次运行时间。共{" "}
                {confirm.plan.template.versions.length * confirm.plan.template.each} 次尝试。
                {confirm.plan.template.mode === "live"
                  ? "将按计划调用真实接口，可能产生费用。"
                  : "仅模拟执行。"}
                沿用当前通知设置。
              </p>
            ) : (
              <p>删除后将不再自动触发。已入队的任务、历史报告和通知仍会保留。</p>
            )}
            <div className="actions">
              <button onClick={() => setConfirm(undefined)}>取消</button>
              <button className="primary" onClick={() => change(confirm.plan, confirm.action)}>
                {confirm.action === "run" ? "确认执行" : "确认删除"}
              </button>
            </div>
          </div>
        </Modal>
      )}
    </section>
  );
}

export function Inbox({ data, update, view }: Shared & { data: ScheduleFeed }) {
  const [filter, setFilter] = useState("all"),
    [error, setError] = useState("");
  const list = data.notices.filter((n) => {
    if (filter === "regressions") return n.comparison?.changes.some((c) => c.hits.length);
    if (filter === "alerts") return n.alerts.length;
    return filter === "all" || !n.read;
  });
  async function mark(id?: string) {
    setError("");
    try {
      await update({ type: "readNotice", id });
    } catch (e) {
      setError((e as Error).message);
    }
  }
  return (
    <section className="panel plans">
      <div className="panel-head">
        <h2>结果通知 · {data.unread} 条未读</h2>
        <div className="row">
          <Select label="筛选通知" value={filter} onChange={setFilter}>
            <option value="all">最近 100 条</option>
            <option value="alerts">仅看告警</option>
            <option value="regressions">仅看指标回退</option>
            <option value="unread">仅看未读</option>
          </Select>
          <button disabled={!data.unread} onClick={() => mark()}>
            全部已读
          </button>
        </div>
      </div>
      {error && (
        <div role="alert" className="error">
          {error}
        </div>
      )}
      {!list.length && <Empty text="暂无符合条件的通知" />}
      {list.map((n) => (
        <article key={n.id} className="plan-row">
          <div className="between">
            <div className="row">
              {n.alerts.length ? (
                <span className="badge fail">
                  <TriangleAlert size={14} />
                  异常告警
                </span>
              ) : (
                <span className="badge">
                  <CheckCircle2 size={14} />
                  评测结果
                </span>
              )}
              <strong>{n.name}</strong>
              {!n.read && <small className="violet">未读</small>}
              <small>
                {states[n.state]} · {n.dataset} · {stamp(n.time)}
              </small>
            </div>
            <div className="row">
              {!n.read && (
                <button className="link" onClick={() => mark(n.id)}>
                  标为已读
                </button>
              )}
              {!!n.results.length && (
                <button
                  onClick={() => {
                    if (!n.read) void mark(n.id);
                    const ids = n.results.map((r) => r.id);
                    const base = n.comparison?.base.id;
                    view(base ? [base, ...ids.filter((id) => id !== base)] : ids);
                  }}
                >
                  {n.comparison || n.results.length > 1 ? "查看对比" : "查看报告"}
                </button>
              )}
            </div>
          </div>
          {n.alerts.length > 0 && (
            <div className="alert-reasons">
              {n.alerts.map((text, i) => (
                <div key={i}>{text}</div>
              ))}
            </div>
          )}
          {n.results.map((r) => (
            <div className="row" key={r.id}>
              <b>{r.agent}</b>
              <span>
                成功率 {pct(r.passed, r.total)}（{r.passed}/{r.total}）
              </span>
              <span>平均 {Math.round(r.avgMs)} ms</span>
              <span>安全违规 {r.unsafe} 次</span>
              {r.judge != null && <span>Judge {r.judge.toFixed(1)} 分</span>}
            </div>
          ))}
          {n.delivery !== "local" && (
            <small className={n.delivery === "failed" ? "bad" : ""}>
              Webhook ·{" "}
              {
                { sent: "已送达", pending: "等待投递", failed: "投递失败，请检查接收服务" }[
                  n.delivery
                ]
              }
            </small>
          )}
        </article>
      ))}
    </section>
  );
}
