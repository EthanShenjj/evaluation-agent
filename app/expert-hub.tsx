import { useState } from "react";
import { Plus, RefreshCw, ExternalLink, ClipboardCheck } from "lucide-react";
import type { Run, Workspace } from "../lib/engine";
import type { Board, TaskHead, Assignment } from "../lib/expert";
import { AssignmentFields, defaultAssignment, checkAssignment, ExpertSetup } from "./expert-setup";
import { ExpertDesk } from "./expert-desk";
import { ExpertAnalysis } from "./expert-analysis";
import { Modal, stamp } from "./shared";
import { request, useRead } from "./requests";
import "./expert.css";

export type ExpertSeed = { runId?: string; taskId?: string; setup?: boolean; analysis?: boolean };
function NewTask({
  space,
  work,
  runId,
  close,
  saved,
}: {
  space: string;
  work: Workspace;
  runId?: string;
  close: () => void;
  saved: (id: string) => void;
}) {
  const [name, rename] = useState(""),
    [source, pick] = useState(runId || work.runs[0]?.id || "");
  const [config, change] = useState(defaultAssignment()),
    [busy, lock] = useState(false),
    [error, fail] = useState("");
  const total = work.runs.find((r) => r.id === source)?.stats.total || 0;
  async function create() {
    lock(true);
    fail("");
    try {
      const result = await request<{ id: string }>(space, "", {
        type: "expertCreate",
        name,
        runId: source,
        assignment: checkAssignment(config, total),
      });
      saved(result.id);
    } catch (e) {
      fail((e as Error).message);
    } finally {
      lock(false);
    }
  }
  return (
    <Modal title="新建专家任务" large close={close}>
      <form
        className="ex ex-stack"
        onSubmit={(e) => {
          e.preventDefault();
          void create();
        }}
      >
        <label>
          任务名称
          <input
            required
            maxLength={80}
            placeholder="评审人可见，请勿包含版本或评分信息"
            value={name}
            onChange={(e) => rename(e.target.value)}
          />
        </label>
        <label>
          来源报告
          <select required value={source} onChange={(e) => pick(e.target.value)}>
            {work.runs.map((r) => (
              <option key={r.id} value={r.id}>
                {r.name} · {r.agent.version} · {stamp(r.time)} · {r.stats.total} 次
              </option>
            ))}
          </select>
        </label>
        <label>
          评测方式
          <select
            value={config.mode}
            onChange={(e) =>
              change({ ...config, mode: e.target.value as Assignment["mode"], sample: "all" })
            }
          >
            <option value="expert">专家评测</option>
            <option value="mixed">混合评测 · 自动结果 + 专家复核</option>
          </select>
        </label>
        <AssignmentFields value={config} onChange={change} space={space} total={total} />
        {error && (
          <div className="error" role="alert">
            {error}
          </div>
        )}
        <div className="actions">
          <button type="button" onClick={close}>
            取消
          </button>
          <button className="primary" disabled={!total || busy}>
            创建并分配
          </button>
        </div>
      </form>
    </Modal>
  );
}
const labels = { blind: "待盲评", arbitration: "待仲裁", complete: "已完成", cancelled: "已取消" };
const tabs = ["评测任务", "我的待评", "争议仲裁", "一致性分析", "校准集", "成员与标准"];
const poll = () => 15000;
export function ExpertHub({
  space,
  work,
  open,
  replay,
  seed,
}: {
  space: string;
  work: Workspace;
  open: (id: string, index?: number, taskId?: string) => void;
  seed?: ExpertSeed;
  replay: (run: Run) => void;
}) {
  const { data, status, update } = useRead<Board>(space, "&view=expertBoard", poll);
  const [tab, choose] = useState(seed?.setup ? 5 : seed?.analysis ? 3 : 0),
    [creating, create] = useState(!!seed?.runId),
    [filter, setFilter] = useState("");
  const [active, focus] = useState(seed?.taskId),
    [error, fail] = useState("");
  const [report, view] = useState(seed?.taskId ?? "");
  async function refresh() {
    fail("");
    try {
      update(await request<Board>(space, "&view=expertBoard"));
    } catch (e) {
      fail((e as Error).message);
    }
  }
  async function cancel(t: TaskHead) {
    if (!confirm("取消「" + t.name + "」后将停止收集，已提交的评审不可恢复到进行中。确认取消？"))
      return;
    try {
      await request(space, "", { type: "expertCancel", id: t.id });
      await refresh();
    } catch (e) {
      fail((e as Error).message);
    }
  }
  function move(i: number) {
    choose(i);
    view("");
    fail("");
    focus(undefined);
    setFilter("");
  }
  if (!data) return status;
  const list = data.tasks.filter((t) =>
    tab === 4 ? !!t.setName : tab === 3 ? t.state === "complete" : !filter || t.state === filter,
  );
  const current = list.find((t) => t.id === report) || list[0];
  const name = (id: string) => data.people.find((p) => p.id === id)?.name;
  return (
    <div className="ex ex-stack">
      <div className="between">
        <div className="experiment-tabs">
          {tabs.map((s, i) => (
            <button key={s} aria-pressed={tab === i} onClick={() => move(i)}>
              {s}
            </button>
          ))}
        </div>
        <a href={"#expert-inbox/" + space} target="_blank" rel="noreferrer">
          独立评审入口 <ExternalLink size={14} />
        </a>
      </div>
      {status}
      {error && <div className="error">{error}</div>}
      {tab === 5 ? (
        <ExpertSetup data={data} space={space} reload={refresh} />
      ) : tab === 1 || tab === 2 ? (
        <ExpertDesk
          space={space}
          key={tab}
          role={tab === 1 ? "review" : "arbitrate"}
          refresh={refresh}
        />
      ) : tab === 3 || tab === 4 ? (
        current ? (
          <>
            <label>
              {tab === 4 ? "选择校准集" : "选择已完成任务"}
              <select value={current.id} onChange={(e) => view(e.target.value)}>
                {list.map((t) => (
                  <option key={t.id} value={t.id}>
                    {tab === 4 ? t.setName : t.name} · {t.runName} · {stamp(t.created)}
                  </option>
                ))}
              </select>
            </label>
            <ExpertAnalysis
              replay={replay}
              key={current.id}
              task={current}
              space={space}
              work={work}
              open={(id, index) => open(id, index, current.id)}
              refresh={refresh}
            />
          </>
        ) : (
          <section className="panel padded">
            {tab === 3
              ? "暂无已完成的任务。完成全部盲评和仲裁后，即可查看一致性分析。"
              : "在一致性分析中保存校准集后，即可对比不同评分器的结果。"}
          </section>
        )
      ) : (
        <>
          <div className="between">
            <div className="row">
              <select
                value={filter}
                aria-label="任务状态"
                onChange={(e) => setFilter(e.target.value)}
              >
                <option value="">全部状态（{data.tasks.length}）</option>
                {Object.entries(labels).map(([k, v]) => (
                  <option key={k} value={k}>
                    {v}（{data.tasks.filter((t) => t.state === k).length}）
                  </option>
                ))}
              </select>
              <button onClick={refresh}>
                <RefreshCw size={14} />
                刷新进度
              </button>
            </div>
            <button disabled={!work.runs.length} className="primary" onClick={() => create(true)}>
              <Plus size={16} />
              新建专家任务
            </button>
          </div>
          {!list.length && (
            <section className="panel padded ex-stack ex-welcome">
              <ClipboardCheck size={30} />
              <h2>{filter ? "当前状态下暂无任务" : "从一次独立评审开始"}</h2>
              {!filter && (
                <>
                  <p>
                    添加专家并定义通过标准，再从{work.runs.length ? "现有报告" : "完成的实验报告"}
                    分配任务。也可以在新建实验时选择专家评测或混合评测。
                  </p>
                  <button onClick={() => move(5)}>配置成员与标准</button>
                </>
              )}
            </section>
          )}
          {list
            .slice()
            .sort((a, b) => Number(b.id === active) - Number(a.id === active))
            .map((t) => {
              const s = data.standards.find((s) => s.id === t.standardId);
              const total = t.total * t.reviewers.length;
              return (
                <section
                  key={t.id}
                  className={"panel padded ex-stack" + (active === t.id ? " ex-focus" : "")}
                >
                  <div className="between">
                    <div className="row">
                      <h2>{t.name}</h2>
                      <span className={"ex-mark " + t.state}>{labels[t.state]}</span>
                    </div>
                    <small>
                      {stamp(t.created)}　{t.mode === "expert" ? "专家" : "混合"} · {t.total} 条 ·{" "}
                      {s?.name} v{s?.version}
                    </small>
                  </div>
                  <div className="between">
                    <div>
                      来源　
                      <button className="link" onClick={() => open(t.runId)}>
                        {t.runName}
                      </button>
                    </div>
                    {t.setName && (
                      <button
                        className="link"
                        onClick={() => {
                          move(4);
                          view(t.id);
                        }}
                      >
                        校准集 · {t.setName}
                      </button>
                    )}
                  </div>
                  <div className="ex-cols">
                    <div>
                      盲评进度 {t.submitted} / {total}
                      <progress max={total} value={t.submitted} />
                      <small>
                        {t.reviewers
                          .map((id) => name(id) + " " + (t.counts[id] || 0) + "/" + t.total)
                          .join("　")}
                      </small>
                    </div>
                    {t.arbiter && (
                      <div>
                        争议仲裁 {t.resolved} / {t.disputed}
                        <progress max={t.disputed || 1} value={t.resolved} />
                        <small>
                          {name(t.arbiter)}
                          {t.state === "blind" && " · 等待全部盲评提交"}
                        </small>
                      </div>
                    )}
                  </div>
                  {t.state !== "cancelled" && (
                    <div className="row">
                      {t.state === "complete" ? (
                        <button
                          className="primary"
                          onClick={() => {
                            move(3);
                            view(t.id);
                          }}
                        >
                          查看一致性分析
                        </button>
                      ) : (
                        <>
                          <button onClick={() => move(t.state === "blind" ? 1 : 2)}>
                            {t.state === "blind" ? "进入盲评" : "进入仲裁"}
                          </button>
                          <button className="link" onClick={() => cancel(t)}>
                            取消任务
                          </button>
                        </>
                      )}
                    </div>
                  )}
                </section>
              );
            })}
        </>
      )}
      {creating && (
        <NewTask
          space={space}
          work={work}
          runId={seed?.runId}
          close={() => create(false)}
          saved={(id) => {
            create(false);
            move(0);
            focus(id);
            void refresh();
          }}
        />
      )}
    </div>
  );
}
