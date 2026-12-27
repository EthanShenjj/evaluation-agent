import { useEffect, useState } from "react";
import { Pause, Play, Square, ListTodo, ArrowUpRight } from "lucide-react";
import {
  finished,
  needsAttention,
  type Job,
  type JobAction,
  type JobState,
} from "../lib/experiments";
import { DesktopTask } from "./workbuddy";
import { Modal, stamp } from "./shared";

export const states: Record<JobState, string> = {
  waiting_external: "等待 WorkBuddy",
  queued: "排队中",
  running: "运行中",
  pausing: "正在暂停",
  paused: "已暂停",
  cancelling: "正在停止",
  cancelled: "已停止",
  completed: "已完成",
  failed: "执行中断",
};
export function useJobFeed(space: string, focus?: string) {
  const [list, setList] = useState<Job[]>([]);
  const [error, setError] = useState("");
  const [revision, refresh] = useState(0);
  useEffect(() => {
    let live = true,
      timer: number;
    const controller = new AbortController();
    async function read() {
      let delay = 3000;
      try {
        const res = await fetch(
          "/api/evals?space=" +
            space +
            "&view=jobs" +
            (focus ? "&id=" + encodeURIComponent(focus) : ""),
          { cache: "no-store", signal: controller.signal },
        );
        const body = await res.json();
        if (!res.ok) throw Error(body.error);
        if (!live) return;
        setList(body);
        setError("");
        if (body.some((j: Job) => ["queued", "running", "pausing", "cancelling"].includes(j.state)))
          delay = 450;
      } catch {
        if (live) setError("进度更新中断，正在重新连接。请检查本机服务和存储。");
      }
      if (live) timer = window.setTimeout(read, document.hidden ? 10000 : delay);
    }
    void read();
    const wake = () => refresh((n) => n + 1);
    window.addEventListener("focus", wake);
    return () => {
      live = false;
      controller.abort();
      clearTimeout(timer);
      window.removeEventListener("focus", wake);
    };
  }, [space, focus, revision]);
  function apply(job: Job) {
    setList((prev) =>
      [job, ...prev.filter((j) => j.id !== job.id)].sort((a, b) => b.created - a.created),
    );
    refresh((n) => n + 1);
  }
  return { list, error, apply };
}

type Props = {
  jobs: Job[];
  history: boolean;
  control: (id: string, action: JobAction) => Promise<void>;
  open: (id: string) => void;
  compare: (ids: string[]) => void;
};
function Task({
  job,
  control,
  open,
  compare,
}: { job: Job } & Pick<Props, "control" | "open" | "compare">) {
  const [confirm, setConfirm] = useState(false);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  async function change(action: JobAction) {
    setConfirm(false);
    setBusy(true);
    setError("");
    try {
      await control(job.id, action);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }
  const total = job.each * job.versions.length;
  const done = job.versions.reduce((n, v) => n + v.done, 0);
  const ids = job.versions.flatMap((v) => (v.reportId ? [v.reportId] : []));
  const canPause =
    job.state === "waiting_external" || job.state === "running" || job.state === "queued";
  const canResume = job.state === "paused" || job.state === "failed";
  const terminal = finished(job);
  return (
    <article className={"task " + job.state}>
      <div className="between">
        <div className="task-name">
          <span className="task-state">{states[job.state]}</span>
          <strong>{job.name}</strong>
          <small>
            {job.planId && (job.scheduledAt != null ? "定时触发 · " : "计划加跑 · ")}
            {job.dataset} · {{ demo: "模拟", live: "真实调用", import: "导入" }[job.mode]} ·{" "}
            {job.versions.length} 个版本 · 并发 {job.concurrency} · {stamp(job.created)}
          </small>
        </div>
        <div className="row task-actions">
          <strong>
            {done} / {total}　{Math.floor((100 * done) / total)}%
          </strong>
          {canPause && (
            <button disabled={busy} onClick={() => change("pause")}>
              <Pause size={14} />
              暂停评测
            </button>
          )}
          {canResume && job.desktop?.state !== "uncertain" && (
            <button disabled={busy} onClick={() => change("resume")}>
              <Play size={14} />
              恢复评测
            </button>
          )}
          {!terminal && job.state !== "cancelling" && (
            <button disabled={busy} onClick={() => setConfirm(true)}>
              <Square size={13} />
              停止评测
            </button>
          )}
          {ids.length > 1 && <button onClick={() => compare(ids)}>查看对比</button>}
          {terminal && ids.length === 1 && <button onClick={() => open(ids[0])}>查看报告</button>}
        </div>
      </div>
      {job.desktop && <DesktopTask key={job.desktop.ref} job={job} />}
      {!terminal && (
        <>
          <progress aria-label="总进度" max={total} value={done} />
          <div className="task-versions">
            {job.versions.map((v, i) => {
              const stage = v.reportId
                ? "已保存"
                : canResume || job.state === "queued"
                  ? states[job.state]
                  : v.stage;
              return (
                <div className="task-version" key={i}>
                  <span>
                    {v.name} · {v.version}
                  </span>
                  <span className="task-bar">
                    <i style={{ width: (100 * v.done) / job.each + "%" }} />
                  </span>
                  <span>
                    {v.done} / {job.each}
                  </span>
                  <span className={v.failed ? "bad" : ""}>{v.failed} 次失败</span>
                  {v.reportId ? (
                    <button className="link violet" onClick={() => open(v.reportId!)}>
                      已保存 · 报告
                      <ArrowUpRight size={14} />
                    </button>
                  ) : (
                    <span className="task-stage">
                      {["执行", "评审"].includes(stage)
                        ? v.caseId + " · 第 " + v.attempt + " 次 · " + stage + "中"
                        : stage}
                    </span>
                  )}
                </div>
              );
            })}
          </div>
        </>
      )}
      {(job.state === "pausing" || job.state === "cancelling") && (
        <p>正在等待已发出的尝试完成，期间不会启动新的尝试。</p>
      )}
      {job.message && <div className="notice">{job.message}</div>}
      {error && (
        <div role="alert" className="error">
          {error}
        </div>
      )}
      {confirm && (
        <Modal title="停止评测" close={() => setConfirm(false)}>
          <div className="stack">
            <p>
              停止「{job.name}
              」后无法恢复。已保存的版本报告会保留，未完成版本的临时结果将被清除。已发出的请求仍可能计费。
            </p>
            {job.desktop && <p>仅停止平台收件和模拟写入。请在 WorkBuddy 检查并停止外部会话。</p>}
            <div className="actions">
              <button onClick={() => setConfirm(false)}>取消</button>
              <button className="primary" onClick={() => change("cancel")}>
                确认停止
              </button>
            </div>
          </div>
        </Modal>
      )}
    </article>
  );
}

export function Queue({ jobs, history, ...actions }: Props) {
  const active = jobs.filter(needsAttention).reverse();
  const recent = jobs.filter((j) => !needsAttention(j)).slice(0, 10);
  if (!active.length && !history) return null;
  return (
    <section className="panel queue">
      <div className="panel-head">
        <h2>
          <ListTodo size={18} />
          后台任务 · {active.length}
        </h2>
        <small>{active.length ? "可关闭页面，保持本机服务运行即可" : "暂无进行中的任务"}</small>
      </div>
      {active.map((job) => (
        <Task key={job.id} job={job} {...actions} />
      ))}
      {history && recent.length > 0 && (
        <details>
          <summary>近期已结束任务 · {recent.length}</summary>
          {recent.map((job) => (
            <Task key={job.id} job={job} {...actions} />
          ))}
        </details>
      )}
    </section>
  );
}
