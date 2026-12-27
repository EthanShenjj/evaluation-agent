import { createContext, useContext, useState, useEffect, type ReactNode } from "react";
import {
  ArrowLeft,
  ArrowUpRight,
  BookmarkPlus,
  FilePlus2,
  ChevronRight,
  RefreshCw,
} from "lucide-react";
import type { Dataset, Workspace } from "../lib/engine";
import { categories, risks, phases } from "../lib/issue";
import type { Issue, IssueDetail, SourceRef } from "../lib/issues";
import { useRead } from "./requests";
import { CaseSummary, IssueEditor, type Start } from "./issue-editor";
import { Empty } from "./shared";
import { VerificationPanel, type Actions } from "./issue-verification";
import "./issues.css";
import {Quality,TraceQuality} from "./quality";
const Target = createContext<{
  work: Workspace;
  actions: Actions;
  space: string;
  start: (a: Start) => void;
  show: (id: string) => void;
  quality: (id: string) => void;
} | null>(null);
export function TraceIssues({ ids }: { ids: string[] }) {
  const ctx = useContext(Target)!;
  const r = useRead<SourceRef[]>(
    ctx.space,
    ids.length ? "&view=issueSources&traceId=" + ids.join("&traceId=") : "",
  );
  if (!r.data?.length) return null;
  return (
    <div className="row is-tools is-trace-links">
      <small>本页关联问题</small>
      {r.data.map((x) => (
        <button key={x.id} className="link violet" onClick={() => ctx.show(x.id)}>
          {x.category} · {x.trace_id.slice(0, 8)}
          <ArrowUpRight size={13} />
        </button>
      ))}
    </div>
  );
}
export function SourceActions({ traceId, spanId = "" }: { traceId: string; spanId?: string }) {
  const ctx = useContext(Target)!;
  const refs = useRead<SourceRef[]>(ctx.space, "&view=issueSources&traceId=" + traceId);
  const found = refs.data?.filter((r) => r.span_id === spanId) ?? [];
  return (
    <div className="row is-tools">
      {!spanId && <TraceQuality space={ctx.space} trace={traceId} open={ctx.quality}/>}
      {found.map((x) => (
        <button key={x.id} className="link violet" onClick={() => ctx.show(x.id)}>
          {x.category} <ArrowUpRight size={14} />
        </button>
      ))}
      <button onClick={() => ctx.start({ traceId, spanId, mark: true })}>
        <BookmarkPlus size={15} />
        {spanId ? "标记步骤问题" : "标记问题"}
      </button>
      <button className={spanId ? "" : "primary"} onClick={() => ctx.start({ traceId, spanId })}>
        <FilePlus2 size={15} />
        {spanId ? "从此步骤转用例" : "转为评测用例"}
      </button>
    </div>
  );
}
export function useSources(space: string, datasetId?: string) {
  return useRead<SourceRef[]>(
    space,
    datasetId ? "&view=issueSources&datasetId=" + encodeURIComponent(datasetId) : "",
  );
}
export function Origin({
  refs,
  caseId,
  show,
}: {
  refs?: SourceRef[];
  caseId: string;
  show: (id: string) => void;
}) {
  return (
    <>
      {refs
        ?.filter((r) => r.case_id === caseId)
        .map((r) => (
          <button
            key={r.id}
            className="link violet is-origin"
            onClick={(e) => {
              e.stopPropagation();
              show(r.id);
            }}
            title={r.category}
          >
            线上问题 {r.kind === "inherit" ? "· 沿用" : ""}
            <ArrowUpRight size={12} />
          </button>
        ))}
    </>
  );
}
function Phase({ x }: { x: Issue }) {
  return (
    <span className="is-phase" data-phase={x.phase}>
      {x.phase}
    </span>
  );
}
const date = (ms: string) => new Date(Number(ms)).toLocaleString("zh-CN", { hour12: false });
type Props = {
  actions: Actions;
  space: string;
  work: Workspace;
  refresh: () => void;
  children: ReactNode;
};

function List({ list, setList }: { list: string; setList: (s: string) => void }) {
  const { space, show } = useContext(Target)!;
  const params = new URLSearchParams(list);
  const query = useRead<{ rows: Issue[]; more: boolean }>(space, "&view=issues&" + list);
  const offset = Number(params.get("offset") || 0);
  function filter(key: string, v: string) {
    if (v) params.set(key, v);
    else params.delete(key);
    if (key !== "offset") params.delete("offset");
    setList(params.toString());
  }
  return (
    <section className="panel is-wrap">
      <div className="panel-head">
        <div>
          <h2>线上问题</h2>
          <small>从运行记录标记偏差，补充预期并验证修复版本。</small>
        </div>
        <button onClick={query.reload}>
          <RefreshCw size={14} />
          刷新
        </button>
      </div>
      <div className="row is-filters">
        <input
          aria-label="搜索问题"
          type="search"
          placeholder="Agent、问题、Trace ID 或编号"
          value={params.get("q") ?? ""}
          onChange={(e) => filter("q", e.target.value)}
        />
        {(
          [
            ["phase", "状态", phases],
            ["category", "类型", categories],
            ["severity", "风险", risks],
          ] as const
        ).map(([key, label, options]) => (
          <select
            key={key}
            aria-label={label}
            value={params.get(key) ?? ""}
            onChange={(e) => filter(key, e.target.value)}
          >
            <option value="">全部{label}</option>
            {options.map((t) => (
              <option key={t}>{t}</option>
            ))}
          </select>
        ))}
      </div>
      {query.status}
      {query.data?.rows.map((x) => (
        <button key={x.id} className="is-row" onClick={() => show(x.id)}>
          <span>
            <b>{x.description}</b>
            <small>
              {x.source_flags.agent} · {x.source_flags.version}　#{x.id.slice(0, 8)}
            </small>
          </span>
          <span>
            {x.category}
            <small className={x.severity === "高" ? "bad" : ""}>{x.severity}风险</small>
          </span>
          <Phase x={x} />
          <small>{date(x.updated_at)}</small>
          <ChevronRight size={16} />
        </button>
      ))}
      {query.data && !query.data.rows.length && (
        <Empty
          text={list ? "没有匹配的问题" : "在运行详情中点击「标记问题」或「转为评测用例」开始。"}
        />
      )}
      {(!!offset || query.data?.more) && (
        <div className="panel-head">
          <button disabled={!offset} onClick={() => filter("offset", String(offset - 25))}>
            上一页
          </button>
          <small>第 {1 + offset / 25} 页</small>
          <button
            disabled={!query.data?.more}
            onClick={() => filter("offset", String(offset + 25))}
          >
            下一页
          </button>
        </div>
      )}
    </section>
  );
}
function Detail({ id, trace }: { id: string; trace: (id: string, span: string) => void }) {
  const { space, work, actions, start, show, quality } = useContext(Target)!;
  const detail = useRead<IssueDetail>(space, "&view=issue&id=" + id);
  const d = detail.data,
    x = d?.issue,
    link = d?.links.find((l) => l.id === x?.current_link_id);
  const ds = useRead<Dataset>(space, link ? "&view=dataset&id=" + link.dataset_id : "");
  const item = ds.data?.cases.find((c) => c.id === link?.case_id);
  const edit = () => x && start({ traceId: x.trace_id, spanId: x.span_id, old: x });
  return (
    <div className="stack is-wrap">
      <div className="between">
        <button className="link violet" onClick={() => show("")}>
          <ArrowLeft size={15} />
          线上问题
        </button>
        <button onClick={detail.reload}>
          <RefreshCw size={14} />
          刷新
        </button>
      </div>
      {detail.status}
      {x && d && (
        <>
          <section className="panel padded stack">
            <div className="between">
              <div className="row">
                <Phase x={x} />
                <b>{x.category}</b>
                <span className={x.severity === "高" ? "bad" : ""}>{x.severity}风险</span>
              </div>
              <small>
                问题 #{x.id.slice(0, 8)} · 第 {x.cycle} 轮
              </small>
            </div>
            <h2>{x.description}</h2>
            <div><TraceQuality space={space} trace={x.trace_id} open={quality}/></div>
            <div className="between is-rule">
              <div>
                <b>
                  {x.source_flags.agent}　{x.source_flags.version}
                </b>{" "}
                · {x.source_flags.platform}
                <small>
                  Trace　{x.trace_id}
                  {x.span_id && " · 步骤 " + x.span_id}
                </small>
              </div>
              {d.sourceAvailable ? (
                <button onClick={() => trace(x.trace_id, x.span_id)}>
                  查看来源{x.span_id ? "步骤" : "运行"}
                  <ArrowUpRight size={14} />
                </button>
              ) : (
                <span>原始运行不可用</span>
              )}
            </div>
          </section>
          <section className="panel padded stack">
            <div className="between">
              <div>
                <h2>关联用例</h2>
                {link && (
                  <small>
                    {link.name} · v{link.version} · {ds.data?.cases.length} 条用例
                  </small>
                )}
              </div>
              {x.state === "open" && x.phase !== "验证中" && (
                <button className={link ? "" : "primary"} onClick={edit}>
                  <FilePlus2 size={15} />
                  {link ? "更换关联用例" : x.draft?.input ? "继续编辑草稿" : "转为评测用例"}
                </button>
              )}
            </div>
            {ds.status}
            {item && <CaseSummary item={item} />}
            {!link && <small>为本次问题补充正确预期，或关联已有用例。保存时不调用 Agent。</small>}
            {d.links.length > 1 && (
              <details>
                <summary>查看关联版本 · {d.links.length}</summary>
                {d.links.map((l) => (
                  <p key={l.id}>
                    {l.name} v{l.version} · {l.case_id}　
                    {l.kind === "inherit" ? "沿用来源" : "已关联"}
                    {l.id === link?.id ? " · 当前验证版本" : ""}
                  </p>
                ))}
              </details>
            )}
          </section>
          <VerificationPanel
            space={space}
            issue={x}
            work={work}
            actions={actions}
            link={link}
            dataset={ds.data}
            reload={detail.reload}
          />
          <section className="panel padded stack">
            <h2>处理记录</h2>
            {d.events.map((e, i) => (
              <div key={i} className="between">
                <span>
                  {
                    {
                      saveIssueDraft: "保存问题与草稿",
                      commitIssueCase: "关联用例",
                      resolveIssue: "确认解决",
                      ignoreIssue: "已忽略",
                      reopenIssue: "重新打开",
                      runIssueVerification: "发起验证",
                      retryIssueEvidence: "重新读取证据",
                    }[e.action]
                  }{" "}
                  {e.refs.caseId}　{e.note}
                </span>
                <small>
                  第 {e.cycle} 轮 · {date(e.created_at)}
                </small>
              </div>
            ))}
          </section>
        </>
      )}
    </div>
  );
}
export function MonitorHub({ space, work, actions, refresh, children }: Props) {
  const initial = location.hash.split("/");
  const [issue, focus] = useState<string | undefined>(
    initial[0] === "#issues" ? (initial[2] ?? "") : undefined,
  );
  const [editor, start] = useState<Start>(),
    [list, setList] = useState<string>(() => history.state?.issueFilters?.[space] ?? "");
  const [qualityId,selectQuality]=useState<string|undefined>(initial[0]==="#quality"?(initial[2]??""):undefined);
  function quality(id:string){
    focus(undefined);
    selectQuality(id);
    history.replaceState(history.state,"","#quality/"+space+(id?"/"+id:""));
    window.scrollTo(0,0);
  }
  const [seed, remount] = useState(0);
  useEffect(() => {
    const filters = new URLSearchParams(list);
    // Persist non-sensitive filters only. Search text can include private input.
    filters.delete("q");
    if (!issue && issue !== undefined)
      history.replaceState({ ...history.state, issueFilters: { [space]: filters.toString() } }, "");
  }, [list, issue, space]);
  function navigate(id?: string, span = "") {
    const hash =
      id === undefined ? "#traces/" + space + span : "#issues/" + space + (id ? "/" + id : "");
    history.replaceState(history.state, "", location.pathname + location.search + hash);
    selectQuality(undefined);
    focus(id);
    remount((s) => s + 1);
    window.scrollTo(0, 0);
  }
  const show = (id: string) => navigate(id);
  useEffect(() => {
    if (issue !== undefined)
      history.replaceState(history.state, "", "#issues/" + space + (issue ? "/" + issue : ""));
  }, [issue, space]);
  return (
    <Target.Provider value={{ space, work, actions, start, show, quality }}>
      <div className="stack">
        <div className="experiment-tabs">
          <button aria-pressed={issue === undefined && qualityId === undefined} onClick={() => navigate()}>
            运行记录
          </button>
          <button aria-pressed={issue !== undefined} onClick={() => show("")}>
            线上问题
          </button>
          <button aria-pressed={qualityId!==undefined} onClick={()=>quality("")}>在线质量</button>
        </div>
        {qualityId!==undefined ? <Quality space={space} work={work} id={qualityId} open={quality} start={start} issue={show} trace={(id,span)=>navigate(undefined,"/"+id+(span?"/"+span:""))}/> : issue === undefined ? (
          <div key={seed} style={{ minWidth: 0 }}>
            {children}
          </div>
        ) : issue ? (
          <Detail
            key={issue + seed}
            id={issue}
            trace={(id, span) => navigate(undefined, "/" + id + (span ? "/" + span : ""))}
          />
        ) : (
          <List list={list} setList={setList} />
        )}
        {editor && (
          <IssueEditor
            {...{ space, refresh }}
            start={editor}
            datasets={work.datasets}
            close={() => start(undefined)}
            saved={(r) => {
              start(undefined);
              show(r.id);
              refresh();
            }}
          />
        )}
      </div>
    </Target.Provider>
  );
}
