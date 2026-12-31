import { versionLabel } from "../lib/tracing";
import { useEffect, useRef, type ReactNode } from "react";
import {
  ChevronDown,
  X,
  Bot,
  ChartNoAxesCombined,
  Headset,
  Search,
  Inbox,
  CheckCircle2,
} from "lucide-react";
import type { Agent, Summary } from "../lib/engine";
export const pct = (a: number, b: number) => (b ? ((a / b) * 100).toFixed(1) + "%" : "—");
export const num = (n: number) => n.toLocaleString("en-US");
const pad = (n: number) => String(n).padStart(2, "0");
export function stamp(time: number, short = false) {
  const d = new Date(time);
  return (
    pad(d.getMonth() + 1) +
    "/" +
    pad(d.getDate()) +
    (short ? "" : " " + pad(d.getHours()) + ":" + pad(d.getMinutes()))
  );
}
export function download(value: unknown, name: string) {
  const a = document.createElement("a");
  a.href = URL.createObjectURL(
    new Blob([JSON.stringify(value, null, 2)], { type: "application/json" }),
  );
  a.download = name + ".json";
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}
export function Select({
  value,
  onChange,
  children,
  icon,
  label,
}: {
  value: string;
  onChange: (v: string) => void;
  children: ReactNode;
  icon?: ReactNode;
  label: string;
}) {
  return (
    <span className="select">
      {icon}
      <select aria-label={label} value={value} onChange={(e) => onChange(e.target.value)}>
        {children}
      </select>
      <ChevronDown size={14} />
    </span>
  );
}
export function Modal({
  title,
  children,
  close,
  large = false,
}: {
  title: string;
  children: ReactNode;
  close: () => void;
  large?: boolean;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const el = ref.current!;
    el.showModal();
    return () => el.close();
  }, []);
  return (
    <dialog
      ref={ref}
      className={large ? "large" : ""}
      onCancel={(e) => {
        e.preventDefault();
        close();
      }}
      aria-label={title}
    >
      <div className="modal-title">
        <h2>{title}</h2>
        <button className="icon" aria-label="关闭" onClick={close}>
          <X size={19} />
        </button>
      </div>
      <div className="modal-content">{children}</div>
    </dialog>
  );
}
export function Empty({ text = "暂无数据" }: { text?: string }) {
  return (
    <div className="empty">
      <Inbox size={28} />
      {text}
    </div>
  );
}
export function SearchBox({ query, set }: { query: string; set: (s: string) => void }) {
  return (
    <label className="search">
      <Search size={16} />
      <input
        placeholder="搜索名称或关键词"
        type="search"
        value={query}
        onChange={(e) => set(e.target.value)}
      />
    </label>
  );
}
export function AgentName({ agent }: { agent: Omit<Agent, "prompt"> }) {
  const i = agent.id.startsWith("agent1") ? 1 : agent.id.startsWith("agent2") ? 2 : 0;
  const Icon = [Bot, ChartNoAxesCombined, Headset][i];
  return (
    <span className="agent">
      <i className={"agent" + i}>
        <Icon size={16} />
      </i>
      {agent.name} <small>{versionLabel(agent)}</small>
    </span>
  );
}
type Selection = {
  selected: string[];
  blocked: (r: Summary) => boolean;
  toggle: (r: Summary) => void;
  batch: (id: string) => void;
  count: (id: string) => number;
};
export function RunTable({
  runs,
  open,
  selection,
}: {
  runs: Summary[];
  open: (id: string) => void;
  selection?: Selection;
}) {
  if (!runs.length) return <Empty text="没有符合条件的实验" />;
  return (
    <div className="scroll">
      <table>
        <thead>
          <tr>
            {selection && <th>对比</th>}
            {["实验名称", "Agent", "评测集", "状态", "任务成功率", "创建时间"].map((s) => (
              <th key={s}>{s}</th>
            ))}
          </tr>
        </thead>
        <tbody>
          {runs.map((r) => {
            const rate = (r.stats.passed / r.stats.total) * 100;
            return (
              <tr key={r.id} className="click" onClick={() => open(r.id)}>
                {selection && (
                  <td onClick={(e) => e.stopPropagation()}>
                    <input
                      type="checkbox"
                      aria-label={
                        "选择 " +
                        r.name +
                        " " +
                        r.agent.name +
                        " " +
                        (r.agent.environment ? versionLabel(r.agent) : r.agent.version)
                      }
                      checked={selection.selected.includes(r.id)}
                      disabled={selection.blocked(r)}
                      onChange={() => selection.toggle(r)}
                    />
                  </td>
                )}
                <td>
                  <button className="link name" title={r.name}>
                    {r.name}
                  </button>
                  {selection && r.batch && (
                    <button
                      className="link batch-link"
                      disabled={selection.count(r.batch.id) < 2}
                      onClick={(e) => {
                        e.stopPropagation();
                        selection.batch(r.batch!.id);
                      }}
                    >
                      批次对比 · {selection.count(r.batch.id)}/{r.batch.size} 版
                    </button>
                  )}
                  {selection && r.retry && <small>重试 {r.retry.indices.length} 次</small>}
                </td>
                <td>
                  <AgentName agent={r.agent} />
                </td>
                <td>
                  {r.dataset.name} <small>v{r.dataset.version ?? 1}</small>
                </td>
                <td>
                  <span className="badge">
                    <CheckCircle2 size={13} />
                    已完成
                  </span>
                </td>
                <td>
                  <div className="rate">
                    <span>
                      <i style={{ width: rate + "%" }} />
                    </span>
                    {rate.toFixed(1)}%
                  </div>
                </td>
                <td className="muted" title={new Date(r.time).toLocaleString()}>
                  {stamp(r.time)}
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

export function saveExcel(name: string, bytes: ArrayBuffer) {
  const link = document.createElement("a");
  link.href = URL.createObjectURL(
    new Blob([bytes], {
      type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    }),
  );
  link.download = name + ".xlsx";
  link.click();
  setTimeout(() => URL.revokeObjectURL(link.href), 3000);
}
