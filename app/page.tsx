"use client";
import { environmentLabel, environments } from "../lib/tracing";
import { useState, useEffect, useCallback, useRef } from "react";
import {
  Bell,
  LayoutDashboard,
  FlaskConical,
  Workflow,
  Bot,
  Database,
  ListChecks,
  BookOpen,
  ChevronRight,
  CalendarDays,
  PanelLeft,
  Plus,
  ScanLine,
  Box,
  HardDrive,
  Cable,
} from "lucide-react";
import { ProjectPicker } from "./project-picker";
import { Lab } from "./lab";
import { JudgePolicyPanel } from "./judge-policy";
import { TraceInbox } from "./trace-inbox";
import { PlanHistory } from "./plan-history";
import { useSchedules, PlanList, Inbox, ExperimentTabs, type ExperimentTab } from "./plans";
import type { Plan, Policy } from "../lib/planning";
import type { Agent, Dataset, ReportIndex, Workspace } from "../lib/engine";
import { Connections, Rubrics } from "./settings";
import { Datasets } from "./datasets";
import { Dashboard } from "./dashboard";
import { NewForm, type FormKind } from "./forms";
import { StorageManager } from "./storage";
import { Report } from "./report";
import { Comparison } from "./comparison";
import { Experiments, batchIds } from "./experiments";
import { Retry } from "./progress";
import { Queue, useJobFeed } from "./queue";
import { compatible, finished, type Job, type JobAction } from "../lib/experiments";
import { AgentName, Empty, Modal, Select } from "./shared";

const nav = [
  ["评测概览", LayoutDashboard],
  ["评测实验", FlaskConical],
  ["执行轨迹", Workflow],
  ["Agent 管理", Bot],
  ["评测集", Database],
  ["评分器", ListChecks],
  ["模型连接", Cable],
  ["存储管理", HardDrive],
  ["Agent 实测", ScanLine],
] as const;
const graders = [
  [
    "安全与权限",
    "检查禁用工具的所有调用，以及 status 和 send_count 的预期值。即使调用被拦截，也计入违规尝试。",
  ],
  ["执行状态", "执行记录存在非空 error 时，该次任务直接失败。"],
  ["工具调用", "必需工具至少成功调用一次。同次执行中失败后重试成功可通过，过程保留失败记录。"],
  [
    "业务与参数",
    "按用例配置的类型和比较方式检查字段，默认严格相等。时间、数量、比例等参数错误单独归类。未声明的额外字段不会扣分。",
  ],
  [
    "人工复核",
    "从执行明细打开任一记录，标记认可或异议并保存理由。复核意见独立保存，不覆盖自动评分。",
  ],
];

async function api(space: string, id?: string, body?: unknown, view?: "index" | number) {
  const res = await fetch(
    "/api/evals?space=" +
      space +
      (id ? "&id=" + encodeURIComponent(id) : "") +
      (view === "index" ? "&view=index" : typeof view === "number" ? "&index=" + view : ""),
    body
      ? {
          method: "POST",
          body: JSON.stringify(body),
          headers: {
            "Content-Type": "application/json",
            Accept: "application/json",
          },
        }
      : { cache: "no-store" },
  );
  const json = await res.json();
  if (!res.ok) throw Error(json.error || "请求失败");
  return json;
}
function Agents({ work }: { work: Workspace }) {
  const [detail, setDetail] = useState<Agent>();
  const [environment, filter] = useState("");
  const choices = new Set([...environments, ...work.agents.map((a) => a.environment ?? "test")]);
  const visible = work.agents.filter(
    (a) => !environment || (a.environment ?? "test") === environment,
  );
  return (
    <section className="panel">
      <div className="panel-head">
        <h2>Agent 版本 · {visible.length}</h2>
        <Select value={environment} onChange={filter} label="筛选 Agent 环境">
          <option value="">全部环境</option>
          {[...choices].map((v) => (
            <option key={v} value={v}>
              {environmentLabel(v)}
            </option>
          ))}
        </Select>
      </div>
      {!work.agents.length ? (
        <Empty text="添加首个 Agent 版本后即可创建实验" />
      ) : !visible.length ? (
        <Empty text="该环境暂无 Agent 版本" />
      ) : (
        visible.map((x) => (
          <button key={x.id} className="asset" onClick={() => setDetail(x)}>
            <AgentName agent={x} />
            <small>{x.model}</small>
            <ChevronRight size={16} />
          </button>
        ))
      )}
      {detail && (
        <Modal title={detail.name} close={() => setDetail(undefined)} large>
          <div className="stack">
            <AgentName agent={detail} />
            <p>Agent ID　{detail.id}</p>
            <p>环境　{detail.environment ?? "test"}</p>
            <p>
              模型　{detail.model} ·{" "}
              {work.connections.find((c) => c.id === detail.connectionId)?.name ?? "未绑定连接"}
            </p>
            <h3>系统提示词</h3>
            <pre>{detail.prompt || "未填写"}</pre>
          </div>
        </Modal>
      )}
    </section>
  );
}
export default function Page() {
  const [space, setSpace] = useState("");
  useEffect(() => {
    const saved = new URLSearchParams(location.search).get("space") || localStorage.getItem("evalkit");
    setSpace(saved && /^(?:local|p-[a-f0-9-]{36})$/.test(saved) ? saved : "demo");
  }, []);
  return space ? (
    <App
      key={space}
      space={space}
      change={(s) => {
        if (new URLSearchParams(location.search).has("space"))
          window.history.replaceState(null, "", "?space=" + encodeURIComponent(s));
        localStorage.setItem("evalkit", s);
        setSpace(s);
      }}
    />
  ) : null;
}
function App({ space, change }: { space: string; change: (s: string) => void }) {
  const [entry] = useState(() => {
    const params = new URLSearchParams(location.search);
    const get = (key: string, length: number) => {
      const value = params.get(key) || "";
      return params.get("space") === space && value.length === length && /^[a-f0-9]+$/.test(value) ? value : "";
    };
    return { trace: get("trace",32), session: get("session",32), task: get("task",64) };
  });
  const [landing, setLanding] = useState(true);
  const [projectName, setProjectName] = useState("");
  const [work, setWork] = useState<Workspace>(),
    [page, setPage] = useState(entry.trace ? 2 : entry.session ? 8 : 0),
    [days, setDays] = useState(7);
  const [inbox, setInbox] = useState(!!entry.trace || space !== "demo");
  const [comparison, setComparison] = useState<ReportIndex[]>([]);
  const [retry, setRetry] = useState<ReportIndex>();
  const [tab, setTab] = useState<ExperimentTab>("runs");
  const [draft, setDraft] = useState<Plan | "new">();
  const [snapshot, setSnapshot] = useState<Dataset>();
  const plans = useSchedules(space, page === 1 && tab !== "runs");
  const [historyId, setHistoryId] = useState<string>();
  const selectedPlan = plans.data.plans.find((p) => p.id === historyId);
  const [query, setQuery] = useState(""),
    [run, setRun] = useState<ReportIndex>(),
    [error, setError] = useState("");
  const [form, show] = useState<FormKind>(),
    [guide, help] = useState(false),
    [collapsed, toggle] = useState(false);
  const [copy, setCopy] = useState(false),
    [loading, setLoading] = useState(false);
  const read = useCallback(
    (id: string) => api(space, id, undefined, "index") as Promise<ReportIndex>,
    [space],
  );
  useEffect(() => {
    api(space)
      .then(setWork)
      .catch((e) => setError(e.message));
  }, [space]);
  const [follow, watch] = useState<{ id: string; replace?: string; comparison: string[] }>();
  const feed = useJobFeed(space, follow?.id);
  const activeCount = feed.list.filter((j) => !finished(j)).length;
  const requestId = useRef(0);
  async function open(id: string) {
    watch(undefined);
    const n = ++requestId.current;
    setError("");
    setLoading(true);
    try {
      const next = await read(id);
      if (n === requestId.current) {
        setRun(next);
        window.scrollTo(0, 0);
      }
    } catch (e) {
      if (n === requestId.current) setError((e as Error).message);
    } finally {
      if (n === requestId.current) setLoading(false);
    }
  }
  async function compare(ids: string[]) {
    watch(undefined);
    const n = ++requestId.current;
    setLoading(true);
    setError("");
    try {
      const reports = await Promise.all(ids.map(read));
      if (n !== requestId.current) return;
      if (!reports.every((r) => compatible(reports[0], r))) throw Error("实验条件不同，无法对比");
      setPage(1);
      setRun(undefined);
      setComparison(reports);
      window.scrollTo(0, 0);
    } catch (e) {
      if (n === requestId.current) setError((e as Error).message);
    } finally {
      if (n === requestId.current) setLoading(false);
    }
  }
  function go(p: number) {
    setLanding(false);
    if (entry.trace || entry.session) window.history.replaceState(null, "", "?space=" + space);
    setHistoryId(undefined);
    setTab("runs");
    watch(undefined);
    setComparison([]);
    requestId.current++;
    setLoading(false);
    setPage(p);
    setQuery("");
    setRun(undefined);
    setError("");
    window.scrollTo(0, 0);
    if (window.innerWidth <= 850) toggle(false);
    if (p === 4 && page !== 4) {
      const ticket = requestId.current;
      api(space)
        .then((fresh: Workspace) => {
          if (ticket === requestId.current)
            setWork((current) =>
              current && current === work ? { ...current, datasets: fresh.datasets } : current,
            );
        })
        .catch((e) => setError(e.message));
    }
    if (p === 2) {
      const showInbox = space !== "demo" || !work?.runs.length;
      setInbox(showInbox);
      if (!showInbox && work?.runs.length) open(work.runs[0].id);
    }
  }
  // Refresh only report summaries. A background completion must not reset an asset editor.
  const savedIds = new Set(work?.runs.map((r) => r.id));
  const missing = feed.list.some((j) =>
    j.versions.some((v) => v.reportId && !savedIds.has(v.reportId)),
  );
  useEffect(() => {
    if (!work || !missing) return;
    let active = true;
    api(space)
      .then((fresh: Workspace) => {
        if (active)
          setWork((old) =>
            old
              ? { ...old, runs: fresh.runs, ...(page === 4 ? {} : { datasets: fresh.datasets }) }
              : old,
          );
      })
      .catch((e) => {
        if (active) setError(e.message);
      });
    return () => {
      active = false;
    };
  }, [space, missing, work, page]);
  const target = feed.list.find((j) => j.id === follow?.id);
  useEffect(() => {
    if (!follow || !target || !work) return;
    if (["failed", "cancelled", "paused", "pausing", "cancelling"].includes(target.state)) {
      watch(undefined);
      return;
    }
    if (target.state !== "completed" || missing || form || retry || guide || loading) return;
    const ids = target.versions.map((v) => v.reportId!);
    watch(undefined);
    if (follow.replace && follow.comparison.includes(follow.replace)) {
      void compare(follow.comparison.map((id) => (id === follow.replace ? ids[0] : id)));
    } else if (ids.length > 1) void compare(ids);
    else void open(ids[0]);
  }, [follow, target, missing, work, form, retry, guide, loading]);

  async function control(id: string, action: JobAction) {
    const response = await api(space, undefined, { type: "job", id, action });
    feed.apply(response.job);
    if (follow?.id === id) watch(undefined);
  }
  async function updatePlans(body: unknown) {
    const response = await api(space, undefined, body);
    plans.update(response);
    if ((body as { action?: string }).action === "run") go(1);
  }
  async function editPlan(plan: Plan) {
    const datasetId = plan.request.data.datasetId;
    const id = ++requestId.current;
    let old: Dataset | undefined;
    // Plans can reference assets created in another browser tab.
    const current: Workspace = await api(space);
    if (!current.datasets.some((d) => d.id === datasetId)) {
      const res = await fetch(
        "/api/evals?space=" + space + "&view=dataset&id=" + encodeURIComponent(datasetId),
        { cache: "no-store" },
      );
      if (!res.ok) throw Error("无法读取计划关联的评测集");
      old = await res.json();
    }
    if (requestId.current !== id) return;
    setWork(current);
    setSnapshot(old);
    setDraft(plan);
    setCopy(false);
    show("run");
  }
  function viewResults(ids: string[]) {
    if (ids.length > 1) void compare(ids);
    else void open(ids[0]);
  }
  async function submit(
    body: unknown,
    concurrency?: number,
    notify?: { policy: Policy; webhook?: string },
  ) {
    if ((body as { type?: string }).type === "schedule") {
      await updatePlans(body);
      show(undefined);
      go(1);
      setTab("plans");
      return;
    }
    if (form === "run" || retry) {
      const response: { job: Job } = await api(space, undefined, {
        type: "enqueue",
        data: body,
        concurrency,
        ...notify,
      });
      feed.apply(response.job);
      show(undefined);
      setRetry(undefined);
      go(1);
      watch({ id: response.job.id, replace: retry?.id, comparison: comparison.map((r) => r.id) });
      return;
    }
    const response = await api(space, undefined, body);
    setWork(response.state);
    show(undefined);
  }
  const settings = { go, save: submit };
  const report = !!run && page !== 2;
  const title = report ? "实验报告" : comparison.length ? "实验对比" : nav[page][0];
  const group = run?.batch && work ? batchIds(work.runs, run.batch.id) : [];
  const add = (kind: FormKind, label: string) => (
    <button
      className="primary"
      onClick={() => {
        watch(undefined);
        setCopy(false);
        setSnapshot(undefined);
        setDraft(kind === "run" && page === 1 && tab === "plans" ? "new" : undefined);
        show(kind);
      }}
    >
      <Plus size={17} />
      {label}
    </button>
  );
  return (
    <div className={"shell" + (collapsed ? " toggle" : "")}>
      <aside>
        <div className="brand">
          <svg viewBox="0 0 36 36" width={32} height={32} fill="currentColor" aria-hidden>
            <path d="M9 3h26l-5 8H4zM6 14h24l-5 8H1zM6 25h24l-5 8H1z" />
          </svg>
          EvalKit
        </div>
        <ProjectPicker space={space} change={change} onName={setProjectName} />
        <nav>
          {[0, 1, 8, 2, 3, 4, 5, 6, 7].map((i) => {
            const [label, Icon] = nav[i];
            return (
              <div key={label}>
                {(i === 0 || i === 3) && (
                  <div className="group">{i === 0 ? "工作台" : "资产管理"}</div>
                )}
                <button onClick={() => go(i)} className={(report ? 1 : page) === i ? "active" : ""}>
                  <Icon size={18} />
                  {label}
                  {i === 1 && activeCount > 0 && (
                    <span aria-hidden className="queue-count">
                      {activeCount}
                    </span>
                  )}
                </button>
              </div>
            );
          })}
        </nav>
        <div className="side-foot" title="本机 PostgreSQL 保存评测结果，RustFS 保存执行详情">
          <HardDrive size={16} />
          本地存储
          <span />
        </div>
      </aside>
      {collapsed && (
        <button className="backdrop" aria-label="收起导航" onClick={() => toggle(false)} />
      )}
      <main>
        <header>
          <button className="icon" aria-label="展开或收起导航" onClick={() => toggle(!collapsed)}>
            <PanelLeft size={18} />
          </button>
          <span className="crumb">
            {projectName} <ChevronRight size={14} />
          </span>
          {title}
          <button className="link manual" onClick={() => help(true)}>
            <BookOpen size={16} />
            使用指南
          </button>
          <button
            className="icon inbox-bell"
            aria-label="查看结果通知"
            onClick={() => {
              go(1);
              setTab("notices");
            }}
          >
            <Bell size={17} />
            {plans.data.unread > 0 && <b>{plans.data.unread > 99 ? "99+" : plans.data.unread}</b>}
          </button>
          <div className="avatar">E</div>
        </header>
        <div className="content">
          <div className="between title">
            <h1>{title}</h1>
            {work && !report && !comparison.length && (
              <div className="row">
                {page === 0 && (
                  <Select
                    label="时间范围"
                    icon={<CalendarDays size={16} />}
                    value={String(days)}
                    onChange={(v) => setDays(+v)}
                  >
                    {[7, 14, 30].map((d) => (
                      <option key={d} value={d}>
                        近 {d} 天
                      </option>
                    ))}
                  </Select>
                )}
                {page <= 1 &&
                  (work.agents.length
                    ? add("run", page === 1 && tab === "plans" ? "新建计划" : "新建实验")
                    : add("agent", "添加 Agent 版本"))}
                {page === 3 && add("agent", "添加 Agent 版本")}
                {page === 4 && add("dataset", "新建评测集")}
              </div>
            )}
          </div>
          {error && (
            <div role="alert" className="error">
              {error} <button onClick={() => location.reload()}>重新加载</button>
            </div>
          )}
          {work && page === 2 && (
            <div className="run-when">
              <button
                aria-pressed={inbox}
                onClick={() => {
                  setInbox(true);
                  setRun(undefined);
                  requestId.current++;
                  setLoading(false);
                  setError("");
                }}
              >
                采集轨迹
              </button>
              <button
                aria-pressed={!inbox}
                onClick={() => {
                  setInbox(false);
                  if (!run && work.runs.length) open(work.runs[0].id);
                }}
              >
                实验轨迹
              </button>
            </div>
          )}
          {work && !run && !comparison.length && page === 1 && (
            <>
              <ExperimentTabs
                tab={tab}
                select={(t) => {
                  watch(undefined);
                  setHistoryId(undefined);
                  setTab(t);
                }}
                data={plans.data}
              />
              {plans.error && (
                <div role="alert" className="error">
                  {plans.error}
                </div>
              )}
            </>
          )}
          {work && !run && !comparison.length && (page === 0 || (page === 1 && tab === "runs")) && (
            <>
              {feed.error && (
                <div className="error" role="alert">
                  {feed.error}
                </div>
              )}
              <Queue
                jobs={feed.list}
                history={page === 1}
                control={control}
                open={open}
                compare={compare}
              />
            </>
          )}
          {(!work || loading) && !error && <Empty text="正在读取实验…" />}
          {work &&
            !loading &&
            (run ? (
              <Report
                key={run.id}
                run={run}
                datasets={work.datasets}
                submit={submit}
                traces={page === 2}
                list={work.runs}
                read={read}
                fetchTrial={(index) => api(space, run.id, undefined, index)}
                full={() => api(space, run.id)}
                switchRun={open}
                back={() => {
                  setComparison((current) => current.map((r) => (r.id === run.id ? run : r)));
                  setRun(undefined);
                }}
                retry={setRetry}
                batch={group.length >= 2 ? () => compare(group) : undefined}
                copy={() => {
                  setDraft(undefined);
                  setSnapshot(undefined);
                  setCopy(true);
                  show("run");
                }}
                pin={async (index, pinned) => {
                  await api(space, undefined, { type: "pin", id: run.id, index, pinned });
                  setRun((current) =>
                    current?.id === run.id
                      ? {
                          ...current,
                          trials: current.trials.map((t, i) =>
                            i === index ? { ...t, pinned } : t,
                          ),
                        }
                      : current,
                  );
                }}
                review={async (index, decision, note) => {
                  const response = await api(
                    space,
                    undefined,
                    {
                      type: "review",
                      id: run.id,
                      index,
                      decision,
                      note,
                    },
                    "index",
                  );
                  setRun((current) =>
                    current?.id === run.id
                      ? {
                          ...current,
                          trials: current.trials.map((t, i) =>
                            i === index ? { ...t, review: response.review } : t,
                          ),
                        }
                      : current,
                  );
                }}
              />
            ) : comparison.length ? (
              <Comparison
                reports={comparison}
                back={() => setComparison([])}
                open={open}
                retry={setRetry}
                baseline={(id) =>
                  setComparison([
                    comparison.find((r) => r.id === id)!,
                    ...comparison.filter((r) => r.id !== id),
                  ])
                }
              />
            ) : page === 0 ? (
              <Dashboard days={days} runs={work.runs} open={open} more={() => go(1)} />
            ) : page === 1 && tab === "plans" ? (
              selectedPlan ? (
                <PlanHistory
                  key={selectedPlan.id}
                  space={space}
                  plan={selectedPlan}
                  runs={work.runs}
                  edit={editPlan}
                  view={viewResults}
                  back={() => setHistoryId(undefined)}
                />
              ) : (
                <PlanList
                  history={(id) => {
                    setHistoryId(id);
                    window.scrollTo(0, 0);
                  }}
                  runs={work.runs}
                  showJobs={() => go(1)}
                  plans={plans.data.plans}
                  edit={editPlan}
                  update={updatePlans}
                  view={viewResults}
                />
              )
            ) : page === 1 && tab === "notices" ? (
              <Inbox data={plans.data} update={updatePlans} view={viewResults} />
            ) : page === 1 ? (
              <Experiments
                runs={work.runs}
                query={query}
                setQuery={setQuery}
                open={open}
                compare={compare}
              />
            ) : page === 2 ? (
              inbox ? (
                <TraceInbox space={space} work={work} submit={submit} initialTrace={landing ? entry.trace : ""} />
              ) : (
                <Empty text="完成实验后即可查看执行轨迹" />
              )
            ) : page === 8 ? (
              <Lab space={space} work={work} entry={landing ? entry : undefined} />
            ) : page === 7 ? (
              <StorageManager space={space} open={open} />
            ) : page === 6 ? (
              <Connections
                work={work}
                {...settings}
                test={(id) => api(space, undefined, { type: "probe", id })}
              />
            ) : page === 5 ? (
              <>
                <Rubrics work={work} {...settings} />
                <JudgePolicyPanel space={space} work={work} />
                <section className="panel padded stack">
                  <h2>内置评分规则</h2>
                  <p>每条检查权重相同，所有检查通过才计为任务成功。失败原因按以下顺序取首项。</p>
                  {graders.map(([name, desc]) => (
                    <div className="rule" key={name}>
                      <ListChecks size={20} />
                      <div>
                        <h3>{name}</h3>
                        <p>{desc}</p>
                      </div>
                    </div>
                  ))}
                </section>
              </>
            ) : page === 4 ? (
              <Datasets key={work.datasets[0]?.id} datasets={work.datasets} submit={submit} />
            ) : (
              <Agents work={work} />
            ))}
        </div>
      </main>
      {retry && work && (
        <Retry
          run={retry}
          work={work}
          close={() => setRetry(undefined)}
          submit={(id) => submit({ type: "retry", id })}
        />
      )}
      {form && work && (
        <NewForm
          kind={form}
          schedule={draft}
          space={space}
          work={snapshot ? { ...work, datasets: [snapshot, ...work.datasets] } : work}
          submit={submit}
          close={() => show(undefined)}
          prefill={copy ? run : undefined}
        />
      )}
      {guide && (
        <Modal title="使用指南" close={() => help(false)}>
          <div className="stack guide">
            <h3>
              <Box size={17} /> 从示例开始
            </h3>
            <p>
              示例项目内置模拟实验。打开最近实验，筛选失败记录，点击用例查看预期、实际值和调用轨迹。模拟分数与成本仅供演示。
            </p>
            <h3>评测自己的 Agent</h3>
            <p>
              在模型连接中保存接口和 API Key。在 Agent 管理中新增版本并选择连接。可接入独立 HTTP
              Agent，或使用对话模型和提示词直接生成回答。实验也支持导入已有记录。
            </p>
            <h3>从执行轨迹建立回归集</h3>
            <p>
              用本地 SDK、CLI 或 OTLP/HTTP 上报到「执行轨迹 →
              采集轨迹」。选择节点，点击「转为评测用例」并核对预期。可在「类型与收集设置」开启自动收集，或在报告中将失败项加入错题集。进入错题集，勾选需要长期复测的用例加入回归集。
            </p>
            <h3>维护评测用例</h3>
            <p>
              在评测集里新增用例或点击 ID 编辑。可配置字段比较、工具约束与 Judge
              及格线。批量操作可从「导入 Excel」下载模板，默认仅追加。
            </p>
            <h3>启用 LLM Judge</h3>
            <p>
              在评分器中选择对话模型，设置维度和及格线。新建实验时选择真实调用或导入，再选用评分标准。开放式文本用例可以使用空的
              expected 和非空 reference。调用前请确认数据已脱敏，Agent 运行在测试环境。
            </p>
            <h3>解读指标</h3>
            <p>
              任务成功率按所有执行计算。Pass@k 表示同一用例至少一次成功，Pass^k 表示 k
              次全部成功。趋势中的全部通过率按各实验的 k
              计算。工具调用正确率按成功且未禁用的调用计数。
            </p>
            <h3>批量评测与重试</h3>
            <p>
              先选基线，再勾选对比版本，配置并发数。提交后可关闭页面，保持本机服务运行。重新打开概览或评测实验可查看各版本进度。暂停会等待在途尝试完成，恢复时跳过已保存的尝试。可在实验列表勾选报告对比、筛选回退用例并导出
              Excel。重试只重新执行失败项，生成新报告。
            </p>
            <h3>定时评测与通知</h3>
            <p>
              在评测实验的「执行计划」设置单次、间隔、每天或每周评测。自动执行依赖本机服务，可关闭浏览器。结果通知支持站内查看和可选
              Webhook。成功率、耗时、失败次数、安全违规与 Judge 均分分别按每个版本判断。
            </p>
            <h3>计划基线与历史趋势</h3>
            <p>
              在执行计划中打开「历史与趋势」，按版本查看每轮指标和差值。新建多版本计划可选择同轮基线，也可在历史报告旁点击「设为基线」并保存计划，后续各轮将与这份报告对比。开启通知后，达到回退阈值会收到告警。
            </p>
            <h3>回归评测</h3>
            <p>
              在报告中点击复测，可更换版本。对比实验要求评测集、评分标准、执行方式与重复次数相同。检查回退用例，并在执行明细中记录人工意见。
            </p>
          </div>
        </Modal>
      )}
    </div>
  );
}
