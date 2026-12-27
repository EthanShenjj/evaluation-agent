import { useEffect, useRef, useState } from "react";
import { CheckCircle2, GitCompareArrows, Play, ShieldCheck, RotateCcw } from "lucide-react";
import type { Verification } from "../lib/issue-verifications";
import type { Coverage } from "../lib/issue-coverage";
import type { Issue, IssueLink, Refs } from "../lib/issues";
import type { JobAction } from "../lib/experiments";
import { template, type GatePolicy } from "../lib/gate";
import { needsJudge, type Dataset, type Workspace } from "../lib/engine";
import { Modal } from "./shared";
import { request, useRead } from "./requests";

export type Actions = {
  inspect: (id: string, index?: number) => void;
  compare: (ids: string[]) => void;
  control: (id: string, action: JobAction) => Promise<void>;
  manage: (tab: "plans" | "gates", preset?: GatePolicy) => void;
};
type Props = {
  space: string;
  work: Workspace;
  issue: Issue;
  dataset?: Dataset;
  link?: IssueLink;
  actions: Actions;
  reload: () => void;
};
const labels = {
  pass: "通过",
  fail: "未通过",
  invalid: "证据不一致",
  unknown: "无法判断",
  cancelled: "已取消",
  unavailable: "证据不可读",
};
const states = {
  waiting_external: "等待桌面任务",
  queued: "排队中",
  running: "验证中",
  cancelling: "正在停止",
  cancelled: "正在记录取消",
  pausing: "正在暂停",
  paused: "已暂停",
  failed: "执行中断",
  completed: "正在核实证据",
};
const poll = (rows: Verification[]) => (rows.some((x) => !x.result) ? 1200 : 0);
const titles = {
  original: "复现旧版",
  candidate: "验证修复版",
  resolve: "确认解决",
  ignore: "忽略问题",
  reopen: "重新打开",
};
type Dialog = keyof typeof titles;
export function VerificationPanel({
  space,
  work,
  issue: x,
  dataset: ds,
  link,
  actions,
  reload,
}: Props) {
  const [dialog, open] = useState<Dialog>(),
    [agentId, select] = useState(""),
    [k, times] = useState(2),
    [rubricId, choose] = useState("");
  const [confirmed, confirm] = useState(false),
    [note, describe] = useState(""),
    [error, fail] = useState(""),
    [busy, wait] = useState(false);
  const requestId = useRef({ key: "", value: "" });
  const feed = useRead<Verification[]>(space, "&view=issueVerification&id=" + x.id, poll);
  const coverage = useRead<Coverage>(space, link ? "&view=issueCoverage&id=" + x.id : "");
  const rows = feed.data ?? [],
    pending = rows.find((v) => !v.result);
  const current = rows.filter((v) => v.cycle === x.cycle && v.link_id === link?.id),
    candidate = current.find((v) => v.role === "candidate"),
    original = current.find((v) => v.role === "original");
  const prior = x.phase === "验证中";
  useEffect(() => {
    if (prior && feed.data && !pending) reload();
  }, [prior, !!feed.data, !!pending]);
  const agent = work.agents.find((a) => a.id === agentId);
  const judge = work.rubrics.find((r) => r.id === rubricId);
  const host = (id?: string) => {
    const c = work.connections.find((c) => c.id === id);
    return c ? (c.url ? new URL(c.url).host : "WorkBuddy 仅限手动实验") : "未绑定连接";
  };
  const demo = space === "demo";
  const eligible =
    x.state === "open" && !pending && !prior && candidate?.result?.status === "pass" && !demo;
  const groupFailed =
    !!candidate?.result && candidate.result.total !== candidate.result.groupPassed;
  const compatible =
    original?.report_id &&
    candidate?.report_id &&
    original.k === candidate.k &&
    original.rubric_id === candidate.rubric_id &&
    original.mode === candidate.mode;
  const latest = work.datasets.find((d) => d.name === ds?.name);
  function begin(kind: Dialog) {
    select(
      work.agents.find(
        (a) =>
          a.name === x.source_flags.agent &&
          (kind === "original"
            ? a.version === x.source_flags.version
            : a.version !== x.source_flags.version),
      )?.id ?? "",
    );
    choose(current[0]?.rubric_id ?? "");
    times(current[0]?.k ?? 2);
    confirm(false);
    describe("");
    fail("");
    open(kind);
  }
  async function send(command: object) {
    if (busy) return;
    wait(true);
    fail("");
    const body = { id: x.id, revision: x.revision, ...command };
    const key = JSON.stringify(body);
    if (requestId.current.key !== key) requestId.current = { key, value: crypto.randomUUID() };
    try {
      await request<Refs>(space, "", { ...body, requestId: requestId.current.value });
      open(undefined);
      reload();
    } catch (e) {
      fail((e as Error).message);
    } finally {
      wait(false);
    }
  }
  async function control(v: Verification, action: JobAction) {
    if (action === "cancel" && !window.confirm("停止后无法恢复本轮验证。确定停止？")) return;
    if (
      action === "resume" &&
      !window.confirm("请核实上次在途调用是否已执行。恢复可能产生费用或重复操作，确定继续？")
    )
      return;
    wait(true);
    fail("");
    try {
      await actions.control(v.job_id, action);
      feed.reload();
    } catch (e) {
      fail((e as Error).message);
    } finally {
      wait(false);
    }
  }
  const executing = dialog === "candidate" || dialog === "original";
  const proof = coverage.data;
  return (
    <>
      <section className="panel padded stack">
        <div className="between">
          <h2>回归验证</h2>
          <div className="row">
            {x.state === "open" && !pending && !prior ? (
              <>
                {!eligible && <button onClick={() => begin("ignore")}>忽略问题</button>}
                {link && ds && (
                  <>
                    <button onClick={() => begin("original")}>
                      <RotateCcw size={14} />
                      复现旧版
                    </button>
                    <button
                      className={eligible ? "" : "primary"}
                      onClick={() => begin("candidate")}
                    >
                      <Play size={14} />
                      验证修复版
                    </button>
                  </>
                )}
                {eligible && (
                  <button className="primary" onClick={() => begin("resolve")}>
                    <CheckCircle2 size={15} />
                    确认解决
                  </button>
                )}
              </>
            ) : x.state !== "open" ? (
              <button onClick={() => begin("reopen")}>重新打开</button>
            ) : null}
          </div>
        </div>
        {feed.status}
        {demo && <div className="notice">示例项目只做模拟，不可用于确认解决或发布。</div>}
        {ds && latest && latest.id !== ds.id && (
          <div className="notice">
            当前固定 v{ds.version ?? 1}，最新为 v{latest.version ?? 1}
            。请通过「更换关联用例」显式换版。
          </div>
        )}
        {!rows.length && (
          <small>
            {ds
              ? "可分别运行旧版和修复版。只有目标用例的每次尝试都通过，才能确认解决。"
              : "关联评测用例后可发起验证。"}
          </small>
        )}
        {rows.map((v) => (
          <div className="is-run stack" key={v.id}>
            <div className="between">
              <div>
                <b>
                  {v.role === "original" ? "旧版复现" : "修复验证"}　{v.info.versions[0].name} ·{" "}
                  {v.agent_version}
                </b>
                <small>
                  第 {v.cycle} 轮 · {v.info.dataset} · {v.case_id} · k={v.k} ·{" "}
                  {work.rubrics.find((r) => r.id === v.rubric_id)?.name ?? "规则评测"} ·{" "}
                  {new Date(Number(v.created_at)).toLocaleString("zh-CN")}
                </small>
              </div>
              <div className="row">
                {v.result && v.result.passed != null && (
                  <>
                    <b>
                      目标用例 {v.result.passed}/{v.k}
                    </b>
                    <span>
                      整组 {v.result.groupPassed}/{v.result.total}
                    </span>
                  </>
                )}
                <span className={"is-verdict " + v.result?.status}>
                  {v.result ? labels[v.result.status] : states[v.state]}
                </span>
              </div>
            </div>
            {!v.result ? (
              <div className="between">
                <span>
                  已处理 {v.info.versions[0].done} / {v.info.each}{" "}
                  {v.attempts > 0 && " · 正在重读证据"}
                </span>
                <div className="row">
                  {["running", "queued"].includes(v.state) && (
                    <button disabled={busy} onClick={() => control(v, "pause")}>
                      暂停
                    </button>
                  )}
                  {["paused", "failed"].includes(v.state) && (
                    <button disabled={busy} onClick={() => control(v, "resume")}>
                      恢复
                    </button>
                  )}
                  {["running", "paused", "failed", "queued", "pausing"].includes(v.state) && (
                    <button disabled={busy} onClick={() => control(v, "cancel")}>
                      停止
                    </button>
                  )}
                </div>
              </div>
            ) : (
              <div className="between">
                <div className="row">
                  {v.result.trials?.map((t, i) => (
                    <button
                      key={t.index}
                      className={t.status === "fail" ? "bad" : ""}
                      onClick={() => actions.inspect(v.report_id!, t.index)}
                    >
                      第 {i + 1} 次 · {labels[t.status]}
                      {t.status === "fail" && t.reason ? " · " + t.reason : ""}
                    </button>
                  ))}
                  {v.result.status === "unavailable" &&
                    x.state === "open" &&
                    v.cycle === x.cycle &&
                    !pending && (
                      <button
                        disabled={busy}
                        onClick={() => send({ type: "retryIssueEvidence", verificationId: v.id })}
                      >
                        重新读取证据
                      </button>
                    )}
                </div>
                {v.report_id && v.result.status !== "invalid" && (
                  <button className="link violet" onClick={() => actions.inspect(v.report_id!)}>
                    查看完整报告
                  </button>
                )}
              </div>
            )}
          </div>
        ))}
        {candidate?.result?.status === "pass" && groupFailed && (
          <div className="notice">本用例已通过，整组仍有其他失败。请单独核对报告。</div>
        )}
        {candidate?.result && !original && <small>未复现旧版。当前结果仅反映修复版表现。</small>}
        {original?.result?.status === "pass" && (
          <small>旧版本次未见问题，暂时无法证明版本改善。</small>
        )}
        {original?.report_id &&
          candidate?.report_id &&
          (compatible ? (
            <button
              className="link violet"
              onClick={() => actions.compare([original.report_id!, candidate.report_id!])}
            >
              <GitCompareArrows size={16} />
              查看版本对比
            </button>
          ) : (
            <small>执行次数或评分条件不同，请在相同条件下重新验证后对比。</small>
          ))}
        {!dialog && error && (
          <p role="alert" className="error">
            {error}
          </p>
        )}
      </section>
      {link && ds && (
        <section className="panel padded stack">
          <div className="between">
            <h2>发布门禁覆盖</h2>
            <div className="row">
              <button onClick={() => actions.manage("plans")}>查看计划</button>
              <button onClick={() => actions.manage("gates")}>查看策略</button>
              <button
                onClick={() =>
                  actions.manage("gates", {
                    ...template(),
                    datasetId: ds.id,
                    critical: [link.case_id],
                    agentName: proof?.agent ?? x.source_flags.agent,
                    rubricId: candidate?.rubric_id ?? undefined,
                    k: candidate?.k ?? 2,
                    name: (ds.name + " · 回归门禁").slice(0, 80),
                  })
                }
              >
                <ShieldCheck size={15} />
                创建策略草稿
              </button>
            </div>
          </div>
          {coverage.status}
          {proof && !proof.rules.length && <small>{proof.agent} · 暂无匹配策略</small>}
          {proof?.rules.map((r, i) => (
            <div className="between is-rule" key={i}>
              <div>
                <b>{r.name}</b> · {r.version ? "策略 v" + r.version : "草稿"}
                <small>
                  {r.dataset}　最近检查 · {r.last ?? "暂无"}
                </small>
              </div>
              <span>
                {r.coverage}
                {r.draft && " · 草稿" + r.draft}
              </span>
            </div>
          ))}
          {proof?.plans.map((r, i) => (
            <div className="between is-rule" key={i}>
              <div>
                计划 · {r.name} {r.enabled ? "" : "（停用）"}
                <small>{r.dataset}</small>
              </div>
              {r.coverage}
            </div>
          ))}
          <small>
            覆盖情况按策略固定的评测集计算。结案不会更改计划或放行资格，请在发布前单独检查和复验。
          </small>
        </section>
      )}
      {dialog && (
        <Modal
          title={titles[dialog]}
          close={() => {
            if (!busy) open(undefined);
          }}
        >
          <form
            className="is-wrap"
            onSubmit={(e) => {
              e.preventDefault();
              if (executing)
                void send({
                  type: "runIssueVerification",
                  role: dialog,
                  linkId: link?.id,
                  agentId,
                  expectedVersion: agent?.version,
                  k,
                  rubricId: rubricId || undefined,
                  confirmExecution: confirmed,
                });
              else if (dialog === "resolve")
                void send({
                  type: "resolveIssue",
                  note,
                  verificationId: candidate?.id,
                  acceptOtherFailures: confirmed,
                });
              else void send({ type: dialog === "ignore" ? "ignoreIssue" : "reopenIssue", note });
            }}
          >
            {executing && ds ? (
              <>
                <label>
                  选择 Agent 版本
                  <select
                    required
                    value={agentId}
                    onChange={(e) => {
                      select(e.target.value);
                      confirm(false);
                    }}
                  >
                    <option value="">请选择已登记的版本</option>
                    {work.agents.map((a) => (
                      <option key={a.id} disabled={!demo && !a.connectionId} value={a.id}>
                        {a.name} · {a.version}
                        {!demo && !a.connectionId ? "（未绑定）" : ""}
                      </option>
                    ))}
                  </select>
                </label>
                {agent && (
                  <small>
                    来源 · {x.source_flags.agent} {x.source_flags.version}　
                    {agent.name !== x.source_flags.agent || !x.source_flags.version
                      ? "请核对来源与测试实例的映射。"
                      : ""}
                  </small>
                )}
                {!demo && !work.agents.some((a) => a.connectionId) && (
                  <p className="notice">
                    请在「模型连接」配置测试地址，再在「Agent 管理」中绑定版本。
                  </p>
                )}
                <label>
                  每条执行次数
                  <select
                    value={k}
                    onChange={(e) => {
                      times(Number(e.target.value));
                      confirm(false);
                    }}
                  >
                    {[1, 2, 3, 4, 5].map((i) => (
                      <option key={i}>{i}</option>
                    ))}
                  </select>
                </label>
                <label>
                  评分标准
                  <select
                    required={ds.cases.some(needsJudge)}
                    disabled={demo}
                    value={rubricId}
                    onChange={(e) => {
                      choose(e.target.value);
                      confirm(false);
                    }}
                  >
                    <option value="">
                      {ds.cases.some(needsJudge) ? "必须启用 Judge" : "仅规则检查"}
                    </option>
                    {work.rubrics.map((r) => (
                      <option key={r.id} value={r.id}>
                        {r.name}
                      </option>
                    ))}
                  </select>
                </label>
                <div className="notice">
                  {ds.name} v{ds.version ?? 1} · 将执行全部 {ds.cases.length} 条用例，目标为{" "}
                  {link?.case_id}。
                  {demo ? (
                    "模拟执行，无外部调用。"
                  ) : (
                    <>
                      最多 {ds.cases.length * k} 次 Agent 调用（{host(agent?.connectionId)}）
                      {judge &&
                        "及 " +
                          ds.cases.length * k +
                          " 次 Judge 调用（" +
                          host(judge.connectionId) +
                          "）"}
                      。真实调用可能产生费用和工具副作用。
                    </>
                  )}
                </div>
                <label className="is-check">
                  <input
                    type="checkbox"
                    required
                    checked={confirmed}
                    onChange={(e) => confirm(e.target.checked)}
                  />
                  {demo ? "确认模拟执行" : "已核对版本、输入和隔离测试环境，确认真实调用"}
                </label>
              </>
            ) : (
              <>
                {dialog === "resolve" && (
                  <>
                    <div className="notice">
                      确认 {candidate?.agent_version} 已满足本用例预期。该操作不改变发布门禁。
                      {original?.result?.status !== "fail" && "旧版未证实失败，请说明结案依据。"}
                    </div>
                    {groupFailed && (
                      <label className="is-check">
                        <input
                          type="checkbox"
                          required
                          checked={confirmed}
                          onChange={(e) => confirm(e.target.checked)}
                        />
                        整组仍有失败，我仅确认当前问题
                      </label>
                    )}
                  </>
                )}
                <label>
                  处理说明
                  <textarea
                    required
                    maxLength={1000}
                    rows={3}
                    value={note}
                    onChange={(e) => describe(e.target.value)}
                    placeholder="简述依据，移除敏感信息"
                  />
                </label>
              </>
            )}
            {error && (
              <p role="alert" className="error">
                {error}
              </p>
            )}
            <div className="actions">
              <button type="button" onClick={() => open(undefined)} disabled={busy}>
                取消
              </button>
              <button className="primary" disabled={busy}>
                {executing ? "确认运行" : "确认提交"}
              </button>
            </div>
          </form>
        </Modal>
      )}
    </>
  );
}
