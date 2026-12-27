import { useEffect, useState } from "react";
import { ArrowLeft, Download, RefreshCw, ShieldCheck } from "lucide-react";
import type { JobAction } from "../lib/experiments";
import type { GateCheck, ChecksPage } from "../lib/gate-checks";
import { outcomes } from "../lib/gate";
import type { PolicyRow } from "../lib/gates";
import type { Dataset, Workspace } from "../lib/engine";
import { Queue, states } from "./queue";
import { Modal, stamp, download, Empty } from "./shared";
import { useRead, request } from "./requests";
import { Verdict, Rules, explain, labels } from "./gate-result";
import { reportLabel } from "./gate-policy";

export type CheckProps = {
  space: string;
  work: Workspace;
  inspect: (id: string, index?: number) => void;
  compare: (ids: string[]) => void;
  control: (id: string, action: JobAction) => Promise<void>;
};
type Browse = {
  policies: PolicyRow[];
  view: (id?: string) => void;
  start: (policy?: string, prior?: GateCheck) => void;
};
function useChecks<T>(space: string, query: string) {
  const [data, set] = useState<{ query: string; value: T }>(),
    [error, fail] = useState(""),
    [refresh, bump] = useState(0);
  useEffect(() => {
    let active = true,
      timer: number;
    async function pull() {
      try {
        const value = await request<T>(space, query);
        if (active) {
          set({ query, value });
          fail("");
        }
      } catch (e) {
        if (active) {
          fail((e as Error).message);
          set(undefined);
        }
      }
      if (active) timer = window.setTimeout(pull, query.includes("gateCheck&id") ? 1200 : 3000);
    }
    void pull();
    return () => {
      active = false;
      clearTimeout(timer);
    };
  }, [query, space, refresh]);
  const current = data?.query === query ? data.value : undefined;
  return {
    data: current,
    reload: () => bump((n) => n + 1),
    status: error ? (
      <div className="error" role="alert">
        无法确认当前放行资格 · {error}
      </div>
    ) : !current ? (
      <p role="status">正在读取检查…</p>
    ) : null,
  };
}
const available = (r: GateCheck) => r.canRelease && !!r.expiresAt && r.expiresAt > Date.now();
export function CheckList({
  space,
  policies,
  view,
}: { space: string } & Pick<Browse, "policies" | "view">) {
  const [policy, select] = useState(""),
    [outcome, filter] = useState(""),
    [pages, page] = useState<string[]>([]),
    [id, find] = useState("");
  const { data, status } = useChecks<ChecksPage>(
    space,
    "&view=gateChecks" +
      (policy ? "&policyId=" + policy : "") +
      (outcome ? "&outcome=" + outcome : "") +
      (pages.length ? "&before=" + pages.at(-1) : ""),
  );
  return (
    <>
      <div className="between">
        <div className="row">
          <select
            aria-label="按策略筛选"
            value={policy}
            onChange={(e) => {
              select(e.target.value);
              page([]);
            }}
          >
            <option value="">全部策略</option>
            {policies.map((p) => (
              <option key={p.id} value={p.id}>
                {p.active?.name ?? p.draft.name}
              </option>
            ))}
          </select>
          <select
            aria-label="按结论筛选"
            value={outcome}
            onChange={(e) => {
              filter(e.target.value);
              page([]);
            }}
          >
            <option value="">全部结论</option>
            {outcomes.map((o) => (
              <option key={o} value={o}>
                {labels[o]}
              </option>
            ))}
          </select>
        </div>
        <div className="row">
          <input
            aria-label="检查 ID"
            placeholder="粘贴检查 ID"
            value={id}
            onChange={(e) => find(e.target.value.trim())}
          />
          <button disabled={!id} onClick={() => view(id)}>
            查询
          </button>
        </div>
      </div>
      {status}
      {data && (
        <section className="panel">
          {!data.rows.length && (
            <Empty
              text={
                outcome || policy
                  ? "没有匹配的检查"
                  : "还没有正式检查。启用策略后，选择候选版本发起检查。"
              }
            />
          )}
          {data.rows.map((r) => (
            <div key={r.checkId} className="gate-item gate-list">
              <div>
                <h3>
                  {r.snapshot.config.agentName} · {r.expectedVersion}
                </h3>
                <p>
                  {r.snapshot.config.name} v{r.policyVersion} · {stamp(r.createdAt)}
                </p>
              </div>
              <div>
                <Verdict value={r.outcome} />
                <small>
                  实验{states[r.jobState]} · {r.info.versions.reduce((n, x) => n + x.done, 0)}/
                  {r.info.each * r.info.versions.length}
                </small>
              </div>
              <div>
                {available(r) ? "可发布" : "不可发布"}
                <small>
                  {r.releaseReasons.map(explain).join(" · ") ||
                    (r.expiresAt ? stamp(r.expiresAt) + " 到期" : "等待有效结果")}
                </small>
              </div>
              <button onClick={() => view(r.checkId)}>查看检查</button>
            </div>
          ))}
        </section>
      )}
      {(pages.length > 0 || data?.before) && (
        <div className="row">
          <button disabled={!pages.length} onClick={() => page(pages.slice(0, -1))}>
            上一页
          </button>
          第 {pages.length + 1} 页
          <button
            disabled={!data?.before}
            onClick={() => data?.before && page([...pages, data.before])}
          >
            下一页
          </button>
        </div>
      )}
    </>
  );
}

export function StartGate({
  space,
  work: w,
  policies,
  selected,
  previous,
  close,
  view,
}: {
  space: string;
  work: Workspace;
  selected?: string;
  previous?: GateCheck;
  close: () => void;
} & Pick<Browse, "policies" | "view">) {
  const enabled = policies.filter((p) => p.enabled && p.active);
  const [id, select] = useState(selected ?? enabled[0]?.id),
    [agentId, choose] = useState(""),
    [expectedVersion, set] = useState(""),
    [busy, wait] = useState(false),
    [error, fail] = useState("");
  const [requestId, renew] = useState(() => crypto.randomUUID());
  const policy = enabled.find((p) => p.id === id),
    c = policy?.active,
    b = c?.baseline;
  const a = w.agents.find((x) => x.id === agentId),
    agents = w.agents.filter(
      (x) =>
        x.name === c?.agentName && x.connectionId && (b?.kind !== "version" || x.id !== b.agentId),
    );
  const base = b?.kind === "version" ? w.agents.find((x) => x.id === b.agentId) : undefined;
  const fixed = b?.kind === "report" ? w.runs.find((x) => x.id === b.reportId) : undefined;
  const { data: ds, status } = useRead<Dataset>(space, c ? "&view=dataset&id=" + c.datasetId : "");
  const count = (ds?.cases.length ?? 0) * (c?.k ?? 0) * (base ? 2 : 1);
  const rubric = w.rubrics.find((r) => r.id === c?.rubricId);
  const host = (id?: string) => {
    const conn = w.connections.find((x) => id === x.id);
    return conn
      ? conn.name + " · " + (conn.url ? new URL(conn.url).host : "WorkBuddy 仅限手动实验")
      : "未连接";
  };
  function reset() {
    renew(crypto.randomUUID());
    fail("");
  }
  async function start() {
    wait(true);
    fail("");
    try {
      const r = await request<{ checkId: string }>(space, "", {
        type: "runGate",
        policyId: id,
        policyVersion: policy?.version,
        agentId,
        expectedVersion,
        requestId,
        previousId: previous?.policyId === id ? previous.checkId : undefined,
        confirmLive: true,
      });
      view(r.checkId);
      close();
    } catch (e) {
      fail((e as Error).message + "。如连接中断，请保留当前选择重试以复用请求。");
    } finally {
      wait(false);
    }
  }
  return (
    <Modal
      title="发起正式检查"
      close={() => {
        if (!busy) close();
      }}
    >
      <div className="gate">
        <fieldset className="stack" disabled={busy}>
          <label>
            启用策略
            <select
              value={id}
              onChange={(e) => {
                select(e.target.value);
                choose("");
                set("");
                reset();
              }}
            >
              {enabled.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.active!.name} v{p.version}
                </option>
              ))}
            </select>
          </label>
          <label>
            候选版本
            <select
              value={agentId}
              onChange={(e) => {
                choose(e.target.value);
                set("");
                reset();
              }}
            >
              <option value="">选择已绑定连接的候选 Agent</option>
              {agents.map((a) => (
                <option key={a.id} value={a.id}>
                  {a.name} · {a.version}
                </option>
              ))}
            </select>
          </label>
          {!agents.length && <p>请先登记与基线不同的目标版本并绑定连接。</p>}
          {a && (
            <small>
              {a.id} · {a.model} · {host(a.connectionId)}
            </small>
          )}
          <label>
            预期构建版本
            <input
              value={expectedVersion}
              maxLength={100}
              placeholder="输入本次发布的精确版本"
              onChange={(e) => {
                set(e.target.value);
                reset();
              }}
            />
          </label>
          {a && expectedVersion && expectedVersion !== a.version && (
            <span className="gate-block">构建版本和登记版本不匹配</span>
          )}
          {status}
          {c && ds && (
            <div className="gate-note">
              {ds.name} v{ds.version ?? 1} · {ds.cases.length} 条 × {c.k} 次 · {c.critical.length}{" "}
              条关键用例
              <br />
              {base
                ? "同轮基线 " + base.name + " " + base.version + " · " + host(base.connectionId)
                : fixed
                  ? "固定基线 " + reportLabel(fixed)
                  : "无基线"}
              <br />
              最多调用 Agent {count} 次
              {rubric
                ? "，Judge " + count + " 次 · " + rubric.name + " · " + host(rubric.connectionId)
                : " · 仅规则检查"}
              。真实调用可能计费并产生外部写入，请确认使用隔离测试服务。提交后同一候选的旧结论将失效。
            </div>
          )}
          {error && (
            <div role="alert" className="error">
              {error}
            </div>
          )}
          <button
            className="primary"
            disabled={busy || !a || a.version !== expectedVersion || !ds}
            onClick={start}
          >
            <ShieldCheck size={16} />
            确认真实调用并检查
          </button>
        </fieldset>
      </div>
    </Modal>
  );
}

export function CheckDetail({
  id,
  space,
  view,
  start,
  policies,
  inspect,
  compare,
  control,
}: CheckProps & Browse & { id: string }) {
  const {
    data: r,
    status,
    reload,
  } = useChecks<GateCheck>(space, "&view=gateCheck&id=" + encodeURIComponent(id));
  const cfg = r?.snapshot.config;
  const back = (
    <button className="link" onClick={() => view()}>
      <ArrowLeft size={16} />
      检查记录
    </button>
  );
  if (!r || !cfg)
    return (
      <>
        {back}
        {status}
      </>
    );
  const reportId = r.reportId,
    base = r.baselineId;
  const enabled = policies.some((p) => p.id === r.policyId && p.enabled);
  const result = r.result;
  const issue = result?.rules.find((rule) => rule.status === "block" && rule.indices.length)
    ?.indices[0];
  return (
    <>
      <div className="between">
        {back}
        <div className="row">
          <button onClick={reload}>
            <RefreshCw size={14} />
            刷新
          </button>
          {result && (
            <button
              onClick={() =>
                download(
                  {
                    schemaVersion: 1,
                    checkId: r.checkId,
                    requestId: r.requestId,
                    policyId: r.policyId,
                    policyVersion: r.policyVersion,
                    agentId: r.agentId,
                    expectedVersion: r.expectedVersion,
                    reportId,
                    baselineId: base,
                    createdAt: r.createdAt,
                    decidedAt: r.decidedAt,
                    expiresAt: r.expiresAt,
                    result,
                    releaseReasons: r.releaseReasons,
                  },
                  "gate-" + r.checkId,
                )
              }
            >
              <Download size={14} />
              导出脱敏 JSON
            </button>
          )}
          {enabled && result && (
            <button className="primary" onClick={() => start(r.policyId, r)}>
              重新检查
            </button>
          )}
        </div>
      </div>
      <section className="panel padded stack">
        <div className="between">
          <div>
            <h2>
              {cfg.agentName} · {r.expectedVersion}
            </h2>
            <p>
              {cfg.name} v{r.policyVersion} · {stamp(r.createdAt)} · 实验{states[r.jobState]}
            </p>
          </div>
          <div className="row">
            <Verdict value={r.outcome} />
            <b>{available(r) ? "当前可发布" : "当前不可发布"}</b>
          </div>
        </div>
        <p>
          {r.snapshot.dataset} · 每条 {cfg.k} 次 · {r.snapshot.rubric ?? "仅规则检查"} ·{" "}
          {r.snapshot.model} ·{" "}
          {cfg.baseline.kind === "version"
            ? "同轮基线"
            : cfg.baseline.kind === "report"
              ? "历史基线"
              : "无基线"}
          {r.expiresAt ? " · " + new Date(r.expiresAt).toLocaleString() + " 到期" : ""}
        </p>
        {issue != null && reportId && result && (
          <div className="gate-issue between">
            <div>
              <b>
                {result.rules
                  .filter((x) => x.status === "block")
                  .map((x) => x.label)
                  .join(" · ")}
              </b>
              <p>
                首条异常　{result.cases[Math.floor(issue / cfg.k)]} · 第 {(issue % cfg.k) + 1} 次
              </p>
            </div>
            <button onClick={() => inspect(reportId, issue)}>查看失败证据</button>
          </div>
        )}
        {r.releaseReasons.length > 0 && (
          <div className="gate-note">{r.releaseReasons.map(explain).join(" · ")}</div>
        )}
        {r.lastError && <p>证据暂时不可读，正在重试判定。</p>}
        <details>
          <summary>检查 ID 与版本信息</summary>
          <p>
            检查 ID　{id}
            <br />
            请求 ID　{r.requestId}
            <br />
            策略 ID　{r.policyId}
            <br />
            候选 ID　{r.agentId}
            <br />
            报告 ID　{reportId ?? "待生成"}
            <br />
            基线报告 ID　{base ?? "无"}
          </p>
        </details>
        <div className="row">
          {reportId && <button onClick={() => inspect(reportId)}>查看原报告</button>}
          {reportId && base && (
            <button onClick={() => compare([base, reportId])}>查看版本对比</button>
          )}
          {r.previousId && <button onClick={() => view(r.previousId!)}>上次检查</button>}
        </div>
      </section>
      {!result && (
        <>
          <p>暂停或中断后，请先核对外部执行状态再恢复，避免重复写入。</p>
          <Queue
            jobs={[{ ...r.info, id: r.jobId, state: r.jobState }]}
            history={false}
            control={async (j, a) => {
              await control(j, a);
              reload();
            }}
            open={inspect}
            compare={compare}
          />
        </>
      )}
      {result && (
        <section className="panel padded stack">
          <h2>规则判定</h2>
          <Rules
            decision={result}
            report={{ k: cfg.k }}
            inspect={reportId ? (i) => inspect(reportId, i) : undefined}
          />
          {reportId && result.affected.length > 0 && (
            <details open>
              <summary>相关证据 · {result.affected.length} 次尝试</summary>
              <div className="row">
                {result.affected.map((i) => (
                  <button key={i} onClick={() => inspect(reportId, i)}>
                    {result.cases[Math.floor(i / cfg.k)]} · 第 {(i % cfg.k) + 1} 次
                  </button>
                ))}
              </div>
            </details>
          )}
        </section>
      )}
    </>
  );
}
