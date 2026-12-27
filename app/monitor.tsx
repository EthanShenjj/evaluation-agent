import { useEffect, useState } from "react";
import {
  Activity,
  ArrowLeft,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  CircleAlert,
  CircleDashed,
  CircleMinus,
  Clock3,
  Download,
  GitBranch,
  RefreshCw,
  PauseCircle,
  Radio,
  WifiOff,
  Search,
  XCircle,
} from "lucide-react";
import { download, num, Select, stamp } from "./shared";
import { useRead } from "./requests";
import { CopyText } from "./trace-setup";
import {
  detailInterval,
  spanLabels,
  spanTokens,
  spanTree,
  statusLabels,
  type TraceDetail,
  type TracePage,
  type TraceSummary,
  type TraceSpan,
  type TraceStatus,
} from "../lib/traces";
import "./monitor.css";
import {SourceActions,TraceIssues} from "./issues";

const ms = (n: number | null) =>
  n == null
    ? "—"
    : n >= 60000
      ? (n / 60000).toFixed(2) + " min"
      : n >= 1000
        ? (n / 1000).toFixed(2) + " s"
        : n > 0 && n < 0.01
          ? "<0.01 ms"
          : Number(n.toFixed(2)) + " ms";
const tokens = (n?: number | null) => (n == null ? "—" : num(n));
const cost = (n?: number) =>
  n == null ? "—" : "$" + n.toLocaleString("en-US", { maximumFractionDigits: 8 });
const datetime = (n: number) =>
  new Date(n).toLocaleString("zh-CN", { hour12: false }) +
  "." +
  String(Math.floor(n) % 1000).padStart(3, "0");
const kindClass = (span: TraceSpan) => (span.type === "agent" ? "agent-kind" : span.type);
export function traceHash(space: string) {
  const parts = location.hash.split("/");
  if (parts[0] === "#traces" && (!parts[1] || parts[1] === space))
    return /^[0-9a-f]{32}$/.test(parts[2]) ? parts[2] : "";
}
const listInterval = () => 1000;
function stepStatus(span: TraceSpan, trace: TraceDetail): TraceStatus {
  if (span.endMs != null) return span.status;
  if (trace.status === "running") return span.status;
  return trace.status === "paused" || trace.status === "stale" ? trace.status : "partial";
}
function elapsed(row: TraceSummary) {
  const until =
    row.status === "running"
      ? Date.now()
      : row.status === "stale" || row.status === "paused"
        ? row.lastSeen
        : undefined;
  return Math.max(row.duration, (until ?? row.startMs) - row.startMs);
}
function LiveSwitch({ live, toggle }: { live: boolean; toggle: (on: boolean) => void }) {
  return (
    <button
      className="tm-live"
      aria-pressed={live}
      onClick={() => toggle(!live)}
      title={live ? "暂停自动刷新" : "恢复自动刷新"}
    >
      <Radio size={14} />
      {live ? "实时更新" : "已停止刷新"}
    </button>
  );
}
function Status({ value }: { value: TraceStatus }) {
  const Icon = {
    running: Activity,
    paused: PauseCircle,
    stale: WifiOff,
    success: CheckCircle2,
    error: XCircle,
    unset: CircleMinus,
    partial: CircleDashed,
    cancelled: CircleMinus,
  }[value];
  return (
    <span className={"badge tm-" + value}>
      <Icon size={13} />
      {statusLabels[value]}
    </span>
  );
}
function Values({ rows }: { rows: [string, string][] }) {
  return (
    <div className="scores">
      {rows.map(([label, value]) => (
        <div key={label}>
          {label}
          <strong>{value}</strong>
        </div>
      ))}
    </div>
  );
}
function Field({ title, value }: { title: string; value: unknown }) {
  return (
    <div>
      <h3>{title}</h3>
      {value === undefined ? (
        <p>未采集</p>
      ) : (
        <pre>
          {typeof value === "string" && value !== "" ? value : JSON.stringify(value, null, 2)}
        </pre>
      )}
    </div>
  );
}
function Inspector({
  item,
  start,
  until,
  state,
}: {
  item: TraceSpan;
  start: number;
  until: number;
  state: TraceStatus;
}) {
  return (
    <section className="tm-inspector stack" aria-label="步骤详情">
      <div className="between">
        <span className={"tm-kind " + kindClass(item)}>{spanLabels[item.type]}</span>
        <Status value={state} />
      </div>
      <div>
        <h2>{item.name}</h2>
        <p>
          {datetime(item.startMs)} · 耗时 {ms((item.endMs ?? until) - item.startMs)}
        </p>
      </div>
      {item.error && <div className="error">{item.error}</div>}
      {(item.model || spanTokens(item) != null || item.costUsd != null) && (
        <div className="tm-usage">
          {item.model && <b>{item.model}</b>}
          <p>
            Token 合计 {tokens(spanTokens(item))}　输入 {tokens(item.inputTokens)}　输出{" "}
            {tokens(item.outputTokens)}
          </p>
          {item.costUsd != null && <p>费用 {cost(item.costUsd)}</p>}
        </div>
      )}
      <Field title="输入" value={item.input} />
      <Field
        title="输出"
        value={state === "running" && item.output === undefined ? "等待步骤完成…" : item.output}
      />
      {!!item.events?.length && (
        <div>
          <h3>事件 · {item.events.length}</h3>
          {item.events.map((e, i) => (
            <div className="tm-event" key={i}>
              <small>+{ms(e.timeMs - start)}</small> {e.name}
              {e.attributes && Object.keys(e.attributes).length > 0 && (
                <pre>{JSON.stringify(e.attributes, null, 2)}</pre>
              )}
            </div>
          ))}
        </div>
      )}
      {item.attributes && <Field title="属性" value={item.attributes} />}
      <div className="tm-identifiers">
        <div>
          Span ID　<code>{item.spanId}</code>
        </div>
        <div>
          父节点　<code>{item.parentSpanId ?? "根节点"}</code>
        </div>
        <div>结束时间　{item.endMs != null ? datetime(item.endMs) : "—"}</div>
      </div>
    </section>
  );
}
function Waterfall({ trace }: { trace: TraceDetail }) {
  const tree = spanTree(trace.spans);
  const [selected, select] = useState(()=>location.hash.split("/")[3]??"");
  const [folds, fold] = useState<string[]>([]);
  const item = trace.spans.find((s) => s.spanId === selected) ?? tree[0].span;
  const failures = tree
    .filter(({ span }) => span.status === "error")
    .sort((a, b) => b.depth - a.depth);
  let hidden = Infinity;
  const shown = elapsed(trace);
  const duration = shown || 1;
  const until = trace.startMs + shown;
  function nextError() {
    const next = failures[(failures.findIndex((r) => r.span === item) + 1) % failures.length].span;
    fold([]);
    select(next.spanId);
    requestAnimationFrame(() =>
      document.getElementById("span-" + next.spanId)?.scrollIntoView({ block: "nearest" }),
    );
  }
  return (
    <>
      <section className="panel padded stack tm-summary">
        <div className="between">
          <div className="row">
            <h2>{trace.name}</h2>
            <Status value={trace.status} />
          </div>
          <small>
            {datetime(trace.startMs)} · {trace.platform}
          </small>
        </div>
        <div className="row">
          <b>
            {trace.agent} {trace.version}
          </b>
          <code>Trace ID　{trace.traceId}</code>
          <CopyText label="复制 ID" value={trace.traceId} />
          {trace.sessionId && <span>会话　{trace.sessionId}</span>}
          {trace.sourceRunId && <span>来源运行　{trace.sourceRunId}</span>}
        </div>
        <SourceActions traceId={trace.traceId}/>
        <Values
          rows={[
            [trace.status === "running" ? "已运行" : "总耗时", ms(shown)],
            ["执行步骤", trace.count + " 步"],
            ["Token 用量", tokens(trace.tokens)],
            ["费用（USD）", cost(trace.costUsd)],
          ]}
        />
        {trace.status === "stale" && (
          <div className="notice">
            超过 45 秒没有收到更新，以下是最后一次上报的状态。恢复连接后会自动更新。
          </div>
        )}
        {trace.current?.length && trace.status === "running" ? (
          <div className="tm-now">
            <Activity size={15} /> 正在执行　{trace.current.join(" · ")}
          </div>
        ) : null}
        {trace.partial && (
          <div className="notice">
            {trace.platform === "Dify"
              ? "链路不全，未收到全部 Dify 节点事件。仅有历史日志时可查看运行摘要。"
              : "链路不全，存在缺失的节点、多个根节点或上报时丢弃的数据。耗时和用量仅覆盖已收到的步骤。"}
          </div>
        )}
      </section>
      <section className="panel">
        <div className="panel-head">
          <h2>执行链路</h2>
          <div className="row">
            {folds.length > 0 && <button onClick={() => fold([])}>全部展开</button>}
            {!!failures.length && (
              <button className="tm-problem" onClick={nextError}>
                <CircleAlert size={14} />
                定位异常 · {failures.length}
              </button>
            )}
            <SourceActions traceId={trace.traceId} spanId={item.spanId}/>
          </div>
        </div>
        <div className="tm-split">
          <div className="tm-tree">
            <div className="tm-scale">
              <span>步骤名称</span>
              <span>
                0 <i>{ms(shown / 2)}</i> <em style={{ fontStyle: "normal" }}>{ms(shown)}</em>
              </span>
              <span>耗时</span>
            </div>
            {tree.map(({ span, depth, missing, branch }) => {
              if (depth > hidden) return null;
              const closed = folds.includes(span.spanId);
              hidden = closed ? depth : Infinity;
              const elapsed = (span.endMs ?? until) - span.startMs;
              const state = stepStatus(span, trace);
              return (
                <div
                  id={"span-" + span.spanId}
                  key={span.spanId}
                  className={"tm-step" + (item === span ? " current" : "")}
                >
                  <div style={{ paddingLeft: Math.min(depth, 6) * 13 + 5 }}>
                    {branch ? (
                      <button
                        className="icon"
                        aria-expanded={!closed}
                        aria-label={(closed ? "展开 " : "折叠 ") + span.name}
                        onClick={() => {
                          fold(
                            closed
                              ? folds.filter((id) => id !== span.spanId)
                              : [...folds, span.spanId],
                          );
                          if (!closed) select(span.spanId);
                        }}
                      >
                        {closed ? <ChevronRight size={14} /> : <ChevronDown size={14} />}
                      </button>
                    ) : (
                      <span className="tm-join">{depth ? "└" : ""}</span>
                    )}
                  </div>
                  <button
                    className="tm-node"
                    title={span.name + " · " + statusLabels[state]}
                    aria-pressed={item === span}
                    onClick={() => select(span.spanId)}
                  >
                    <span className={"tm-kind " + kindClass(span)}>{spanLabels[span.type]}</span>
                    <span className="tm-name">
                      {missing ? "[缺父节点] " : ""}
                      {span.name}
                    </span>
                    {span.endMs == null && (
                      <span className={"tm-open " + state} aria-label={statusLabels[state]} />
                    )}
                    {span.status === "error" && (
                      <XCircle className="bad" size={14} aria-label="失败" />
                    )}
                    <span className="tm-bar">
                      <i
                        className={
                          span.status === "error"
                            ? "error-bar"
                            : span.endMs == null
                              ? "tm-active-bar " + state
                              : kindClass(span)
                        }
                        style={{
                          left: ((span.startMs - trace.startMs) / duration) * 100 + "%",
                          width: (elapsed / duration) * 100 + "%",
                        }}
                      />
                    </span>
                    <span className="tm-time">{ms(elapsed)}</span>
                  </button>
                </div>
              );
            })}
          </div>
          <Inspector
            key={item.spanId}
            item={item}
            start={trace.startMs}
            until={until}
            state={stepStatus(item, trace)}
          />
        </div>
      </section>
    </>
  );
}
function Detail({ space, id, back }: { space: string; id: string; back: () => void }) {
  const [live, toggle] = useState(true);
  const query = useRead<TraceDetail>(
    space,
    "&view=traces&id=" + id,
    live ? detailInterval : undefined,
  );
  return (
    <div className="stack tm">
      <div className="between">
        <button className="link violet" onClick={back}>
          <ArrowLeft size={15} />
          返回运行列表
        </button>
        <div className="row">
          {query.data && !!detailInterval(query.data) && <LiveSwitch live={live} toggle={toggle} />}
          <button onClick={query.reload}>
            <RefreshCw size={14} />
            刷新
          </button>
          <button disabled={!query.data} onClick={() => download(query.data, "trace-" + id)}>
            <Download size={14} />
            导出 JSON
          </button>
        </div>
      </div>
      {query.status}
      {query.data && <Waterfall trace={query.data} />}
    </div>
  );
}
export function Monitor({ space, setup }: { space: string; setup: () => void }) {
  const [id, select] = useState(() => traceHash(space) ?? "");
  const [text, setText] = useState("");
  const [query, search] = useState("");
  const [live, toggle] = useState(true);
  const [platform, setPlatform] = useState("");
  const [state, filter] = useState("");
  const [offset, move] = useState(0);
  useEffect(() => {
    const path = location.pathname + location.search;
    history.replaceState(history.state, "", path + "#traces/" + space + (id ? "/" + id + (location.hash.split("/")[2]===id && location.hash.split("/")[3]?"/"+location.hash.split("/")[3]:"") : ""));
    return () => {if(location.hash.startsWith("#traces/"))history.replaceState(history.state, "", path)};
  }, [id, space]);
  useEffect(() => {
    const timer = setTimeout(() => {
      search(text.trim());
      move(0);
    }, 220);
    return () => clearTimeout(timer);
  }, [text]);
  function open(next: string) {
    select(next);
    window.scrollTo(0, 0);
  }
  const list = useRead<TracePage>(
    space,
    id
      ? ""
      : "&view=traces&offset=" +
          offset +
          "&q=" +
          encodeURIComponent(query) +
          "&status=" +
          state +
          "&platform=" +
          encodeURIComponent(platform),
    live ? listInterval : undefined,
  );
  if (id) return <Detail id={id} space={space} back={() => open("")} />;
  const page = list.data;
  const filtered = !!(query || state || platform);
  return (
    <div className="stack tm">
      {page&&<TraceIssues ids={page.rows.map(x=>x.traceId)}/>}
      {page && page.total > 0 && (
        <Values
          rows={[
            ["运行中 / 总次数", num(page.running) + " / " + num(page.total)],
            ["执行失败", num(page.failed)],
            ["P95 耗时", ms(page.p95)],
            ["已上报 Token", tokens(page.tokens)],
          ]}
        />
      )}
      <section className="panel">
        <div className="panel-head">
          <div className="row">
            <h2>运行列表</h2>
            <LiveSwitch live={live} toggle={toggle} />
          </div>
          <div className="row">
            <label className="search">
              <Search size={15} />
              <input
                type="search"
                value={text}
                maxLength={512}
                onChange={(e) => setText(e.target.value)}
                placeholder="搜索 Agent、任务、会话或 ID"
                aria-label="搜索运行"
              />
            </label>
            <Select
              label="运行平台"
              value={platform}
              onChange={(v) => {
                setPlatform(v);
                move(0);
              }}
            >
              <option value="">全部平台</option>
              {["LangGraph", "OpenAI Agents SDK", "Dify", "Python SDK", "OTLP", "REST"].map((v) => (
                <option key={v}>{v}</option>
              ))}
            </Select>
            <Select
              label="运行状态"
              value={state}
              onChange={(v) => {
                filter(v);
                move(0);
              }}
            >
              <option value="">全部状态</option>
              {Object.entries(statusLabels).map(([k, v]) => (
                <option key={k} value={k}>
                  {v}
                </option>
              ))}
            </Select>
            <button onClick={list.reload}>
              <RefreshCw size={14} />
              刷新
            </button>
          </div>
        </div>
        {list.status && <div className="padded">{list.status}</div>}
        {page &&
          (page.rows.length ? (
            <div className="scroll">
              <table>
                <thead>
                  <tr>
                    {[
                      "任务 / Trace ID",
                      "Agent",
                      "状态",
                      "步骤",
                      "耗时",
                      "Token",
                      "费用（USD）",
                      "开始时间",
                    ].map((t) => (
                      <th key={t}>{t}</th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {page.rows.map((row) => (
                    <tr key={row.traceId} className="click" onClick={() => open(row.traceId)}>
                      <td>
                        <button className="link name" title={row.name}>
                          {row.name}
                        </button>
                        <small title={row.traceId}>
                          <code>{row.traceId.slice(0, 12)}…</code>
                        </small>
                      </td>
                      <td>
                        <div className="tm-agent" title={row.agent}>
                          {row.agent}
                        </div>
                        <small>
                          {row.platform} {row.version}
                        </small>
                      </td>
                      <td>
                        <Status value={row.status} />
                        {row.status === "running" && !!row.current?.length && (
                          <small title={row.current.join(" · ")}>{row.current.join(" · ")}</small>
                        )}
                        {row.partial && row.status !== "partial" && <small>链路不全</small>}
                      </td>
                      <td>
                        <span className="tm-steps">
                          <GitBranch size={13} />
                          {row.count}
                          {row.errors > 0 && <small className="bad">{row.errors} 异常</small>}
                        </span>
                      </td>
                      <td>{ms(elapsed(row))}</td>
                      <td>{tokens(row.tokens)}</td>
                      <td>{cost(row.costUsd)}</td>
                      <td className="muted" title={datetime(row.startMs)}>
                        {stamp(row.startMs)}:
                        {String(new Date(row.startMs).getSeconds()).padStart(2, "0")}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : (
            <div className="empty tm-empty">
              <Activity size={30} />
              <h2>{filtered ? "没有匹配的运行" : "还没有运行记录"}</h2>
              {filtered ? (
                <button
                  onClick={() => {
                    setText("");
                    filter("");
                    setPlatform("");
                    move(0);
                  }}
                >
                  清除筛选
                </button>
              ) : (
                <>
                  <p>
                    接入 LangGraph、OpenAI Agents SDK、Dify 或自研 Python Agent，实时查看运行步骤。
                  </p>
                  <button onClick={setup}>查看接入步骤</button>
                </>
              )}
            </div>
          ))}
        {page && (page.total > 0 || offset > 0) && (
          <div className="panel-head tm-footer">
            <small>
              <Clock3 size={13} /> 按开始时间排序 · {offset + 1}–{offset + page.rows.length} /{" "}
              {page.total}
            </small>
            <div className="row">
              {offset > 0 && <button onClick={() => move(Math.max(0, offset - 25))}>上一页</button>}
              {page.more && <button onClick={() => move(offset + 25)}>下一页</button>}
            </div>
          </div>
        )}
      </section>
      {page && page.total > 0 && (
        <small>
          仅统计当前筛选中的运行，P95
          仅计入已结束的任务。已结束表示来源未指定成功或失败，缺失的用量和费用显示为「—」。
        </small>
      )}
    </div>
  );
}
