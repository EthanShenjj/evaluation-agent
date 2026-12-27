import { useState, useEffect } from "react";
import { ShieldCheck, ChevronRight, Plus, Settings2, RefreshCw, Activity } from "lucide-react";
import type { Start } from "./issue-editor";
import { type Workspace } from "../lib/engine";
import { statusLabels, type TraceStatus } from "../lib/traces";
import {
  type QualityResult,
  type QualityPolicy,
  type QualityWindow,
  ratio,
  stateLabels,
} from "../lib/quality";
import { PolicyEditor, type Policies, type Draft } from "./quality-policy";
import { QualityDetail, type DetailData, Reasons, Badge, qdate } from "./quality-detail";
import { useRead, request } from "./requests";
import { Insights, Reviews } from "./quality-insights";
import { QualityServices } from "./quality-services";
import "./quality.css";
export type QualityProps = {
  space: string;
  work: Workspace;
  id: string;
  open: (id: string) => void;
  start: (s: Start) => void;
  trace: (id: string, span?: string) => void;
  issue: (id: string) => void;
};
const poll = () => 5000;
export function TraceQuality({
  space,
  trace,
  open,
}: {
  space: string;
  trace: string;
  open: (id: string) => void;
}) {
  const r = useRead<DetailData>(space, "&view=qualityResult&traceId=" + trace, poll);
  const s = r.data?.sample;
  return (
    <button className="link violet" onClick={() => open(trace)}>
      <Activity size={14} />
      质量 ·{" "}
      {s
        ? s.q_rev !== s.source_rev
          ? "等待重算"
          : stateLabels[s.decision.state]
        : r.data?.reason || "读取中"}
    </button>
  );
}
type PathMetrics = {
  total: number;
  pass: number;
  fail: number;
  unknown: number;
  na: number;
  pending: number;
  observe: number;
  missed: number;
  objective: number;
  gaps: number;
  rules: { id: string; pass: number; fail: number; unknown: number; na: number }[];
};
type Overview = {
  trajectory?: PathMetrics;
  usage?: { requests: number; unreported: number; cost: number | null };
  excluded: { reason: string; n: number }[];
  metrics: QualityWindow;
  versions: (QualityWindow & { version: string })[];
  queue: { waiting: number; oldest: number };
  start: number;
  end: number;
};
type Row = {
  trace_id: string;
  at: string;
  technical: TraceStatus;
  version: string;
  decision: QualityResult;
  linked: boolean;
  signals: Record<string, string>;
};
const filters = {
  all: "范围内全部",
  random: "随机样本",
  pass: "随机通过",
  risk: "风险加查",
  extra: "仅加查",
  feedback: "反馈加查",
  selected: "已入选",
  critical: "严重违规",
  trajectoryFail: "轨迹违规",
  trajectoryUnknown: "必过轨迹缺证",
  fail: "未通过",
  pending: "待评",
  unknown: "无法判断",
  negative: "差评",
  ratings: "已评价",
  business: "业务失败",
};
export function Quality(props: QualityProps) {
  const { space, id, open, trace, work } = props;
  const list = useRead<Policies>(space, "&view=qualityPolicies");
  const saved = history.state?.quality?.[space] ?? {};
  const [editor, edit] = useState<{ old?: Draft; initial?: QualityPolicy }>(),
    [manage, setManage] = useState(false),
    [err, fail] = useState("");
  const [vid, pick] = useState<string>(saved.vid || ""),
    [version, choose] = useState<string>(saved.version ?? "*"),
    [days, period] = useState(saved.days || 1),
    [filter, select] = useState(saved.filter || "all"),
    [search, find] = useState(""),
    [cursors, page] = useState<string[]>([]);
  const versions = list.data?.versions || [],
    v = versions.find((x) => x.id === vid) ?? versions.find((x) => !x.ends) ?? versions[0];
  const [reviewing, review] = useState(false),
    [range, limit] = useState("");
  const query = v ? "&id=" + v.id + "&days=" + days : "";
  const base = query + range + (version === "*" ? "" : "&version=" + encodeURIComponent(version));
  const visible = v && !reviewing && !manage && !editor && !id;
  const overview = useRead<Overview>(space, visible ? "&view=qualityOverview" + base : "", poll);
  const rows = useRead<{ rows: Row[]; more: boolean }>(
    space,
    visible
      ? "&view=qualitySamples" +
          base +
          "&filter=" +
          (filter.startsWith("rule:")
            ? "random&rule=" + encodeURIComponent(filter.slice(5))
            : filter) +
          "&traceId=" +
          encodeURIComponent(search) +
          "&before=" +
          (cursors.at(-1) || "")
      : "",
    poll,
  );
  const m = overview.data?.metrics;
  const paths = overview.data?.trajectory;
  useEffect(() => {
    if (!id)
      history.replaceState(
        { ...history.state, quality: { [space]: { vid, version, days, filter } } },
        "",
      );
  }, [id, space, vid, version, days, filter]);
  useEffect(() => {
    if (rows.data && history.state?.qualityScroll != null) {
      window.scrollTo(0, history.state.qualityScroll);
      history.replaceState({ ...history.state, qualityScroll: null }, "");
    }
  }, [rows.data]);
  function show(key: string) {
    review(false);
    limit("");
    pick(key);
    choose("*");
    select("all");
    page([]);
    find("");
    setManage(false);
    edit(undefined);
  }
  async function pause(key: string) {
    if (!confirm("暂停后不再纳入新运行，并停止此版本的新外发。继续吗？")) return;
    try {
      await request(space, "", { type: "pauseQualityPolicy", id: key });
      list.reload();
    } catch (e) {
      fail((e as Error).message);
    }
  }
  if (id)
    return (
      <div className="q">
        <QualityDetail {...props} />
      </div>
    );
  if (v && reviewing) return <Reviews {...{ space, v, open }} back={() => review(false)} />;
  if (editor)
    return (
      <div className="q">
        <PolicyEditor
          {...{ space, work, trace }}
          sources={list.data?.sources ?? []}
          {...editor}
          back={() => {
            edit(undefined);
            setManage(true);
            list.reload();
          }}
          done={(key) => {
            list.reload();
            show(key);
          }}
        />
      </div>
    );
  return (
    <div className="q stack">
      <div className="between">
        <div>
          <h2>{manage ? "评测策略" : "在线质量"}</h2>
          <small>
            {manage ? "试算不影响正式评测结果" : "仅统计已采集的运行，按根步骤结束入库时间分组"}
          </small>
        </div>
        <div className="row">
          <button
            onClick={() => {
              setManage(!manage);
              list.reload();
            }}
          >
            <Settings2 size={15} />
            {manage ? "质量概览" : "管理策略"}
          </button>
          <button className="primary" onClick={() => edit({})}>
            <Plus size={15} />
            新建策略
          </button>
        </div>
      </div>
      {list.status}
      {err && <div className="error">{err}</div>}
      {list.data && manage && (
        <>
          <section className="panel padded stack">
            <h3>策略草稿</h3>
            {!list.data.drafts.length && <small>尚无草稿</small>}
            {list.data.drafts.map((d) => (
              <div className="between q-line" key={d.id}>
                <div>
                  <b>{d.config.name}</b>
                  <small>
                    {d.config.agent} · {d.config.platform} · 修订 {d.revision}
                  </small>
                </div>
                <div className="row">
                  <button onClick={() => edit({ initial: d.config })}>复制</button>
                  <button onClick={() => edit({ old: d })}>编辑草稿</button>
                </div>
              </div>
            ))}
          </section>
          <QualityServices space={space} />
          <section className="panel padded stack">
            <h3>生效记录</h3>
            {versions.map((x) => (
              <div className="between q-line" key={x.id}>
                <div>
                  <b>
                    {x.config.name} · {x.id.slice(0, 8)}
                  </b>
                  <small>
                    {qdate(x.starts)} 至 {x.ends ? qdate(x.ends) : "现在"}　抽样 {x.config.rate}%
                  </small>
                </div>
                <div className="row">
                  <button onClick={() => show(x.id)}>查看结果</button>
                  {!x.ends && <button onClick={() => pause(x.id)}>暂停策略</button>}
                </div>
              </div>
            ))}
          </section>
        </>
      )}
      {!manage && list.data && !v && (
        <section className="panel q-empty">
          <ShieldCheck size={38} />
          <h3>从一条业务规则开始</h3>
          <p>选择 Agent，检查可用证据，再用最近的运行试算。</p>
          <small>默认只在本地检查，不会执行生产工具或调用模型。</small>
          <div className="row">
            <button onClick={() => trace("")}>查看运行记录与接入</button>
            <button className="primary" onClick={() => edit({})}>
              配置评测范围
            </button>
          </div>
        </section>
      )}
      {visible && (
        <>
          <div className="row q-bar">
            <select aria-label="评测策略版本" value={v.id} onChange={(e) => show(e.target.value)}>
              {versions.map((x) => (
                <option value={x.id} key={x.id}>
                  {x.config.name} · {x.config.agent} · {x.ends ? "已停用" : "生效中"} ·{" "}
                  {x.id.slice(0, 6)}
                </option>
              ))}
            </select>
            <select
              aria-label="Agent 版本"
              value={version}
              onChange={(e) => {
                choose(e.target.value);
                page([]);
              }}
            >
              <option value="*">全部版本</option>
              {overview.data?.versions.map((x) => (
                <option value={x.version} key={x.version}>
                  {x.version || "未知版本"}
                </option>
              ))}
            </select>
            <select
              aria-label="统计时间"
              value={days}
              onChange={(e) => {
                limit("");
                period(+e.target.value);
                page([]);
              }}
            >
              <option value={1}>最近 24 小时</option>
              <option value={7}>最近 7 天</option>
              <option value={30}>最近 30 天</option>
            </select>
            <button
              aria-label="刷新质量"
              onClick={() => {
                rows.reload();
                overview.reload();
              }}
            >
              <RefreshCw size={14} />
            </button>
          </div>
          {range && (
            <button
              onClick={() => {
                limit("");
                page([]);
              }}
            >
              当前查看告警窗口 · 返回完整时间范围
            </button>
          )}
          {overview.status}
          {m && overview.data && (
            <>
              <div className="q-stats">
                {[
                  ["范围内运行", m.total, m.selected + " 条入选", "all"],
                  [
                    "随机样本通过率",
                    ratio(m.pass, m.pass + m.fail),
                    m.pass + " / " + (m.pass + m.fail) + " 已判定",
                    "pass",
                  ],
                  [
                    "可判定率",
                    ratio(m.pass + m.fail, m.random),
                    m.pass + m.fail + " / " + m.random + " 随机",
                    "random",
                  ],
                  [
                    "严重违规",
                    m.scanned || m.critical ? m.critical : "—",
                    "可检查 " + m.scanned + " / " + m.total,
                    "critical",
                  ],
                  [
                    "反馈覆盖率",
                    ratio(m.ratings, m.total),
                    m.ratings + " / " + m.total + " 已评价",
                    "ratings",
                  ],
                ].map(([name, value, hint, f]) => (
                  <button
                    className="panel"
                    key={name}
                    onClick={() => {
                      select(f);
                      page([]);
                    }}
                  >
                    <span>{name}</span>
                    <b>{value}</b>
                    <small>{hint}</small>
                  </button>
                ))}
              </div>
              <div className="between">
                <small>
                  仅加查失败 {m.extraFail} / {m.extraKnown} · 随机待评 {m.pending} · 随机无法判断{" "}
                  {m.unknown}
                </small>
                <small>
                  项目待处理 {overview.data.queue.waiting} · {qdate(overview.data.end)} 更新
                </small>
              </div>
              {paths && (
                <section className="panel padded">
                  <h3>轨迹评测 · 随机样本</h3>
                  <div className="tr-summary">
                    <div>
                      轨迹通过率<strong>{ratio(paths.pass, paths.pass + paths.fail)}</strong>
                      <small>
                        {paths.pass} / {paths.pass + paths.fail} 已判定
                      </small>
                    </div>
                    <div>
                      可判定率
                      <strong>
                        {ratio(paths.pass + paths.fail, paths.total - paths.na - paths.observe)}
                      </strong>
                      <small>
                        未知 {paths.unknown} · 待重算 {paths.pending}
                      </small>
                    </div>
                    <div>
                      结果合格但轨迹违规
                      <strong>
                        {paths.missed} / {paths.objective}
                      </strong>
                      <small>
                        不适用 {paths.na} · 仅观察 {paths.observe}
                      </small>
                    </div>
                    <div>
                      含必过证据缺口<strong>{paths.gaps}</strong>
                    </div>
                  </div>
                  <div className="tr-actions">
                    {paths.rules.map((x) => (
                      <button
                        key={x.id}
                        onClick={() => {
                          select("rule:" + x.id);
                          find("");
                          page([]);
                        }}
                      >
                        {x.id} · {x.fail} / {x.pass + x.fail} 违规 · {x.unknown} 未知
                      </button>
                    ))}
                  </div>
                </section>
              )}
              {v.config.judge && overview.data.usage && (
                <small>
                  今日项目评审 {overview.data.usage.requests} 次 · 本策略所设项目上限{" "}
                  {v.config.judge.projectDaily} 次 · 未知用量 {overview.data.usage.unreported} 次 ·
                  估算费用{" "}
                  {overview.data.usage.cost === null
                    ? "未知"
                    : "$" + overview.data.usage.cost.toFixed(4)}
                </small>
              )}
              <Insights
                {...{ space, v, open, base, days }}
                summary={overview.data}
                review={() => review(true)}
                choose={(x) => {
                  choose(x);
                  page([]);
                }}
                inspect={(a) => {
                  limit("&start=" + a.current_data.start + "&end=" + a.current_data.end);
                  choose(a.version);
                  select("all");
                  page([]);
                }}
              />
            </>
          )}
          <section className="panel">
            <div className="panel-head between">
              <h3>运行明细</h3>
              <div className="row">
                <select
                  aria-label="筛选评测"
                  value={filter}
                  onChange={(e) => {
                    select(e.target.value);
                    page([]);
                  }}
                >
                  {paths?.rules.map((x) => (
                    <option key={x.id} value={"rule:" + x.id}>
                      随机违规 · {x.id}
                    </option>
                  ))}
                  {Object.entries(filters).map(([key, title]) => (
                    <option key={key} value={key}>
                      {title}
                    </option>
                  ))}
                </select>
                <input
                  placeholder="查找 Trace ID"
                  value={search}
                  onChange={(e) => {
                    find(e.target.value.trim());
                    page([]);
                  }}
                />
              </div>
            </div>
            {rows.status}
            {rows.data?.rows.map((r) => (
              <button
                key={r.trace_id}
                className="q-sample"
                onClick={() => {
                  history.replaceState({ ...history.state, qualityScroll: window.scrollY }, "");
                  open(r.trace_id);
                }}
              >
                <span>
                  <b>{r.version || "未知版本"}</b> · #{r.trace_id.slice(-8)}
                  <small>{qdate(r.at)}</small>
                </span>
                <span>
                  执行{statusLabels[r.technical]}
                  <Reasons d={r.decision} />
                </span>
                <span>
                  {r.decision.state === "pending"
                    ? "等待判定"
                    : (r.decision.checks.find((c) => c.state === "fail")?.title ?? "—")}
                  <small>
                    {r.linked ? "已关联问题　" : ""}
                    {r.signals.rating === "down" ? "点踩" : r.signals.rating === "up" ? "点赞" : ""}
                  </small>
                </span>
                <Badge d={r.decision} />
                <ChevronRight size={15} />
              </button>
            ))}
            {rows.data && !rows.data.rows.length && (
              <div className="q-empty">
                <b>没有符合条件的运行</b>
                <small>仅纳入启用后首次收到的运行，根结束后等待约 30 秒补报。</small>
              </div>
            )}
            {rows.data && (cursors.length > 0 || rows.data.more) && (
              <div className="panel-head between">
                <button disabled={!cursors.length} onClick={() => page(cursors.slice(0, -1))}>
                  上一页
                </button>
                <span>{cursors.length + 1}</span>
                <button
                  disabled={!rows.data.more}
                  onClick={() => {
                    const row = rows.data?.rows.at(-1);
                    if (row) page([...cursors, row.at + "/" + row.trace_id]);
                  }}
                >
                  下一页
                </button>
              </div>
            )}
          </section>
        </>
      )}
    </div>
  );
}
