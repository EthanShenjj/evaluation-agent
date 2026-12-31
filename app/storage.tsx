import { useState, useEffect } from "react";
import {
  Archive,
  TriangleAlert,
  Database,
  HardDrive,
  RefreshCw,
  ArrowUpRight,
  Clock3,
  ShieldCheck,
} from "lucide-react";
import { categories, defaults, type Policy, type Usage, type History } from "../lib/retention";
import { num, stamp, Modal } from "./shared";

function size(n: number) {
  const units = ["B", "KiB", "MiB", "GiB", "TiB"];
  let i = 0;
  while (n >= 1024 && i < units.length - 1) {
    n /= 1024;
    i++;
  }
  return Number(n.toFixed(1)) + " " + units[i];
}
function status(job: History) {
  const groups = [
    job.runs && job.runs + " 个实验中的到期数据",
    job.inbox && job.inbox + " 条采集轨迹",
    job.lab && job.lab + " 个实验室证据包",
  ].filter(Boolean);
  const error = job.failed ? "有 " + job.failed + " 项失败，下次扫描重试" : "";
  if (!groups.length) return error || "没有到期数据";
  return "已归档 " + groups.join("、") + (error ? "。" + error : "");
}

type StorageProps = { space: string; open: (id: string) => void };
export function StorageManager(props: StorageProps) {
  return <ProjectStorage key={props.space} {...props} />;
}
function ProjectStorage({ space, open }: StorageProps) {
  const [info, set] = useState<Usage>(),
    [policy, edit] = useState<Policy>(defaults);
  const [message, notify] = useState(""),
    [error, fail] = useState(""),
    [busy, pending] = useState(false),
    [confirm, ask] = useState(false);
  const dirty =
    !!info &&
    Object.keys(policy).some((k) => policy[k as keyof Policy] !== info.policy[k as keyof Policy]);
  async function request(action?: "policy" | "archive") {
    pending(true);
    fail("");
    notify("");
    try {
      const res = await fetch(
        "/api/evals?space=" + space + "&view=storage",
        action
          ? {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify(
                action === "policy" ? { type: action, data: policy } : { type: action },
              ),
            }
          : { cache: "no-store" },
      );
      const response = await res.json();
      if (!res.ok) throw Error(response.error || "操作失败");
      const next: Usage = action ? response.usage : response;
      set(next);
      edit(next.policy);
      if (action === "policy") notify("保留策略已保存");
      if (action === "archive") notify(status(response.job));
    } catch (e) {
      fail((e as Error).message);
    } finally {
      pending(false);
    }
  }
  useEffect(() => {
    void request();
  }, [space]);
  if (!info)
    return error ? (
      <div className="error">
        {error}
        <button onClick={() => request()}>重试</button>
      </div>
    ) : (
      <p>正在统计用量…</p>
    );
  const total = info.database + info.hot + info.cold;
  const items = [
    { name: "PostgreSQL 记录", icon: Database, bytes: info.database, color: "#7158e8" },
    { name: "在线详情", icon: HardDrive, bytes: info.hot, color: "#2ba895" },
    { name: "压缩归档", icon: Archive, bytes: info.cold, color: "#efa545" },
  ];
  const last = info.history[0];
  const due = info.due;
  const forecast = `${num(due.traces)} 条 Trace（实验）、${num(due.scores)} 条评分、${num(due.media)} 组媒体、${num(due.logs)} 条日志、${num(info.inbox.due)} 条采集轨迹、${num(info.lab.due)} 个实验室证据包`;
  return (
    <div className="storage stack">
      <section className="panel padded stack">
        <div className="between">
          <h2>项目用量</h2>
          <button disabled={busy || dirty} onClick={() => request()}>
            <RefreshCw size={14} />
            刷新用量
          </button>
        </div>
        <div className="usage-hero">
          <div>
            <strong>{size(total)}</strong>
            <small>估算用量</small>
          </div>
          <p>
            本机磁盘可用 {size(info.diskFree)} / {size(info.diskTotal)}
          </p>
        </div>
        {info.diskFree < 2 * 1024 ** 3 && (
          <div role="alert" className="disk-low">
            <TriangleAlert size={17} />
            <span>本机可用空间不足 2 GiB。归档会先写入新对象，建议腾出空间后再批量导入或归档。</span>
          </div>
        )}
        <div className="usage-bar" aria-hidden>
          {items.map((i) => (
            <span
              key={i.name}
              style={{ width: (total ? (100 * i.bytes) / total : 0) + "%", background: i.color }}
            />
          ))}
        </div>
        <div className="usage-legend">
          {items.map(({ name, icon: Icon, bytes, color }) => (
            <div key={name}>
              <span>
                <Icon size={16} color={color} />
                {name}
              </span>
              <b>{size(bytes)}</b>
            </div>
          ))}
        </div>
        <small>按当前项目的数据库行和压缩对象大小估算，不含索引、服务开销、备份或原始 JSON。</small>
        <div className="scroll">
          <table>
            <thead>
              <tr><th>数据来源</th><th>总数</th><th>已归档</th><th>数据库及在线对象</th><th>归档对象</th></tr>
            </thead>
            <tbody>
              <tr>
                <td>采集轨迹</td><td>{num(info.inbox.total)}</td><td>{num(info.inbox.archived)}</td>
                <td>{size(info.inbox.database)}</td><td>{size(info.inbox.cold)}</td>
              </tr>
              <tr>
                <td>实验室证据包</td><td>{num(info.lab.total)}</td><td>{num(info.lab.archived)}</td>
                <td>{size(info.lab.database + info.lab.hot)}</td><td>{size(info.lab.cold)}</td>
              </tr>
            </tbody>
          </table>
        </div>
      </section>
      <div className="storage-grid">
        <section className="panel padded stack">
          <div className="between">
            <h2>保留周期</h2>
            <button
              className="link violet"
              disabled={busy}
              onClick={() => {
                edit(defaults);
                notify("");
              }}
            >
              恢复默认值
            </button>
          </div>
          <p>
            从实验完成时间起算。到期后移入本机归档，仍可查看、对比和导出。延长周期不会迁回已归档数据。
          </p>
          <form
            onSubmit={(e) => {
              e.preventDefault();
              void request("policy");
            }}
          >
            <fieldset disabled={busy}>
              {categories.map(([key, label]) => (
                <label key={key} className="retention-line">
                  {label}
                  <span>
                    <input
                      type="number"
                      aria-label={label + "保留天数"}
                      min={1}
                      max={3650}
                      step={1}
                      required
                      value={policy[key] || ""}
                      onChange={(e) => {
                        edit({ ...policy, [key]: Number(e.target.value) });
                        notify("");
                      }}
                    />{" "}
                    天
                  </span>
                </label>
              ))}
              <label className="retention-line">
                归档独立采集轨迹
                <input
                  type="checkbox"
                  style={{ width: 18, minHeight: 18, accentColor: "var(--purple)" }}
                  checked={policy.inbox}
                  onChange={(e) => {
                    edit({ ...policy, inbox: e.target.checked });
                    notify("");
                  }}
                />
              </label>
              <small>
                此项默认关闭。开启后，SDK 和 OTLP 采集轨迹从最近一次新增节点开始计时，含异常节点的沿用失败 Trace 周期，其余沿用成功周期。关闭后手动归档也会跳过。
              </small>
              <label className="retention-line">
                自动归档
                <input
                  role="switch"
                  type="checkbox"
                  checked={policy.enabled}
                  onChange={(e) => {
                    edit({ ...policy, enabled: e.target.checked });
                    notify("");
                  }}
                />
              </label>
            </fieldset>
            <div className="between">
              <small>{dirty ? "有未保存的更改" : "仅对当前项目生效"}</small>
              <button className="primary" disabled={busy || !dirty}>
                保存策略
              </button>
            </div>
          </form>
          {message && (
            <p role="status" className="good">
              {message}
            </p>
          )}
          {error && (
            <p role="alert" className="error">
              {error}
            </p>
          )}
        </section>
        <div className="stack">
          <section className="panel padded stack">
            <div className="between">
              <h2>归档任务</h2>
              <span className={"badge " + (info.policy.enabled ? "" : "paused")}>
                {info.policy.enabled ? "自动归档已开启" : "自动归档已暂停"}
              </span>
            </div>
            <div className="archive-counts">
              {[
                ["实验 Trace", info.total],
                ["已归档实验 Trace", info.archived],
                ["长期保护", info.protected],
              ].map(([s, n]) => (
                <div key={s}>
                  <small>{s}</small>
                  <b>{num(+n)}</b>
                </div>
              ))}
            </div>
            <div className="archive-plan">
              <h3>当前待归档</h3>
              <p>{forecast}</p>
            </div>
            <div className="row">
              <Clock3 size={15} />
              {info.policy.enabled ? "应用启动时检查，运行期间每小时检查一次" : "可随时手动执行"}
            </div>
            {!!info.pending && <p className="bad">另有 {info.pending} 个已替换的对象等待清理</p>}
            <div className="between">
              <small>{last ? "上次检查 " + stamp(last.time) : "暂无检查记录"}</small>
              <button disabled={busy || dirty} onClick={() => ask(true)}>
                <Archive size={15} />
                立即归档
              </button>
            </div>
          </section>
          <section className="panel padded stack">
            <div className="row">
              <ShieldCheck className="good" size={18} />
              <h2>长期保留</h2>
            </div>
            <p>
              评测集、Agent
              和提示词版本、评分标准及实验汇总长期保留。在执行详情里标记重要或添加复核后，该条记录将跳过后续归档。
            </p>
          </section>
        </div>
      </div>
      <section className="panel">
        <div className="panel-head">
          <h2>对象用量最高的实验</h2>
          <small>按在线详情与归档合计排序</small>
        </div>
        {info.top.length ? (
          <div className="scroll">
            <table>
              <thead>
                <tr>
                  <th>实验</th>
                  <th>完成时间</th>
                  <th>在线详情</th>
                  <th>归档</th>
                  <th>合计</th>
                </tr>
              </thead>
              <tbody>
                {info.top.map((r) => (
                  <tr key={r.id}>
                    <td>
                      <button className="link violet" onClick={() => open(r.id)}>
                        {r.name}
                        <ArrowUpRight size={14} />
                      </button>
                    </td>
                    <td>{stamp(r.time)}</td>
                    <td>{size(r.hot)}</td>
                    <td>{size(r.cold)}</td>
                    <td>{size(r.hot + r.cold)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : (
          <p className="padded">暂无实验数据</p>
        )}
      </section>
      <section className="panel padded stack">
        <h2>最近归档记录</h2>
        {info.history.length ? (
          info.history.map((job, i) => (
            <div className="archive-job" key={i}>
              <small>
                {stamp(job.time)} · {job.manual ? "手动" : "自动"}
              </small>
              <span className={job.failed ? "bad" : ""}>{status(job)}</span>
              <small>
                Trace {job.traces} · 评分 {job.scores} · 媒体 {job.media} · 日志 {job.logs}
              </small>
            </div>
          ))
        ) : (
          <p>暂无归档记录</p>
        )}
      </section>
      {confirm && (
        <Modal title="归档到期数据" close={() => ask(false)}>
          <div className="stack">
            <p>按当前策略，预计归档 {forecast}。执行时会重新检查到期情况，归档数据仍可读取。</p>
            <div className="actions">
              <button onClick={() => ask(false)}>取消</button>
              <button
                className="primary"
                onClick={() => {
                  ask(false);
                  void request("archive");
                }}
              >
                确认归档
              </button>
            </div>
          </div>
        </Modal>
      )}
    </div>
  );
}
