import { useState, useEffect } from "react";
import { RefreshCw } from "lucide-react";
import { environmentLabel, environments, type Span, type TraceSummary } from "../lib/tracing";
import { datasetLabels, type Workspace } from "../lib/engine";
import { CaseEditor } from "./case-editor";
import { TraceTree, ms } from "./trace-tree";
import { Empty, Modal, SearchBox, Select, download, stamp } from "./shared";

type Detail = { summary: TraceSummary; spans: Span[]; session?: string };
type Feed = { items: TraceSummary[]; more: boolean };
async function get<T>(
  space: string,
  options: Record<string, string>,
  signal?: AbortSignal,
): Promise<T> {
  const res = await fetch("/api/traces?" + new URLSearchParams({ space, ...options }), {
    signal,
    cache: "no-store",
  });
  const data = await res.json();
  if (!res.ok) throw Error(data.error);
  return data;
}
export function TraceInbox({
  initialTrace,
  space,
  work,
  submit,
}: {
  initialTrace?: string;
  space: string;
  work: Workspace;
  submit: (body: unknown) => Promise<void>;
}) {
  const [query, search] = useState(""),
    [env, filter] = useState(""),
    [failed, status] = useState("");
  const [page, setPage] = useState(0),
    [tick, refresh] = useState(0);
  const [feed, setFeed] = useState<Feed>(),
    [error, setError] = useState("");
  const [detail, inspect] = useState<Detail>(),
    [selected, convert] = useState<Span>();
  const [agentId, bind] = useState("");
  const agent = work.agents.find((a) => a.id === agentId);
  const [datasetId, target] = useState("");
  const dataset = work.datasets.find((d) => d.id === datasetId) ?? work.datasets[0];
  const [editing, edit] = useState(false),
    [busy, setBusy] = useState(false);
  const [notice, notify] = useState("");
  useEffect(() => {
    if (!initialTrace) return;
    const controller = new AbortController();
    get<Detail>(space, { id: initialTrace }, controller.signal)
      .then((d) => {
        if (!controller.signal.aborted) inspect(d);
      })
      .catch((e) => {
        if (!controller.signal.aborted) setError(e.message);
      });
    return () => controller.abort();
  }, [space, initialTrace]);
  useEffect(() => {
    const controller = new AbortController();
    const timer = setTimeout(() => {
      setError("");
      get<Feed>(
        space,
        {
          q: query,
          environment: env,
          agent: agent?.name ?? "",
          version: agent?.version ?? "",
          failed,
          offset: String(page * 30),
        },
        controller.signal,
      )
        .then(setFeed)
        .catch((e) => {
          if (!controller.signal.aborted) setError(e.message);
        });
    }, 150);
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [space, query, env, failed, page, tick, agent]);
  async function open(id: string) {
    setBusy(true);
    setError("");
    notify("");
    try {
      inspect(await get<Detail>(space, { id }));
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }
  const choices = new Set([
    ...environments,
    ...work.agents.map((a) => a.environment ?? "test"),
    ...(feed?.items.map((s) => s.environment) ?? []),
    env,
  ]);
  return (
    <section className="panel">
      <div className="panel-head">
        <h2>采集轨迹</h2>
        <div className="row">
          <SearchBox
            query={query}
            set={(v) => {
              search(v);
              setPage(0);
            }}
          />
          <Select
            label="已注册 Agent"
            value={agentId}
            onChange={(id) => {
              bind(id);
              const chosen = work.agents.find((a) => a.id === id);
              filter(chosen ? (chosen.environment ?? "test") : "");
              setPage(0);
            }}
          >
            <option value="">全部 Agent</option>
            {work.agents.map((a) => (
              <option key={a.id} value={a.id}>
                {a.name} · {a.version} · {environmentLabel(a.environment)}
              </option>
            ))}
          </Select>
          <Select
            label="轨迹环境"
            value={env}
            onChange={(v) => {
              bind("");
              filter(v);
              setPage(0);
            }}
          >
            <option value="">全部环境</option>
            {[...choices].filter(Boolean).map((e) => (
              <option key={e} value={e}>
                {environmentLabel(e)}
              </option>
            ))}
          </Select>
          <Select
            label="轨迹状态"
            value={failed}
            onChange={(v) => {
              status(v);
              setPage(0);
            }}
          >
            <option value="">全部状态</option>
            <option value="true">有异常</option>
            <option value="false">无异常</option>
          </Select>
          <button
            onClick={() => {
              setPage(0);
              refresh(tick + 1);
            }}
          >
            <RefreshCw size={15} />
            刷新
          </button>
        </div>
      </div>
      {notice && (
        <p className="notice" role="status">
          {notice}
        </p>
      )}
      {error && <p className="error">{error}</p>}
      {!feed?.items.length ? (
        <Empty
          text={
            error
              ? "请稍后重试。"
              : !feed
                ? "正在读取轨迹…"
                : query || env || agent || failed
                  ? "未找到匹配的轨迹"
                  : "暂无上报记录。下方可查看本机接入方式。"
          }
        />
      ) : (
        <div className="scroll">
          <table>
            <thead>
              <tr>
                {[
                  "轨迹 / Trace ID",
                  "Agent 版本",
                  "环境",
                  "状态",
                  "节点",
                  "耗时",
                  "Tokens",
                  "费用",
                  "开始时间",
                ].map((h) => (
                  <th key={h}>{h}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              {feed.items.map((s) => (
                <tr key={s.traceId}>
                  <td>
                    <button
                      className="link violet trace-label"
                      disabled={busy}
                      onClick={() => open(s.traceId)}
                    >
                      {s.name}
                    </button>
                    <small>{s.traceId}</small>
                  </td>
                  <td>
                    {s.agent ?? "—"} {s.version}
                  </td>
                  <td>{environmentLabel(s.environment)}</td>
                  <td className={s.failed ? "bad" : s.pending ? "" : "good"}>
                    {s.failed ? "异常" : s.pending ? "待核验" : "无异常"}
                  </td>
                  <td>{s.count}</td>
                  <td>{ms(s.endTime - s.startTime)}</td>
                  <td>{s.usageMissing ? "—" : s.tokens}</td>
                  <td>{s.usageMissing ? "—" : "$" + s.cost.toFixed(5)}</td>
                  <td>{stamp(s.startTime)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      <div className="panel-head">
        <details className="trace-note">
          <summary>接入 SDK、CLI 或 OpenTelemetry</summary>
          <p>本机 HTTP POST，时间使用 Unix 毫秒。请先脱敏，默认写入本地项目。</p>
          <pre>
            {location.origin}/api/traces?space={space}
            {"\n"}
            {location.origin}/v1/traces?space={space}
          </pre>
          <p>Python 与 TypeScript 示例见 doc/tracing.md。点击轨迹名称查看各节点并转为用例。</p>
        </details>
        <div className="row">
          <button disabled={!page} onClick={() => setPage(page - 1)}>
            上一页
          </button>
          {page + 1}
          <button disabled={!feed?.more} onClick={() => setPage(page + 1)}>
            下一页
          </button>
        </div>
      </div>
      {detail && !selected && (
        <Modal title="轨迹详情" large close={() => inspect(undefined)}>
          {detail.session && (
            <div className="between">
              <a className="link violet" href={`?space=${space}&session=${detail.session}`}>
                查看会话评测
              </a>
              <button disabled={busy} onClick={() => open(detail.summary.traceId)}>
                刷新轨迹
              </button>
            </div>
          )}
          {!!detail.spans[0]?.attributes?.omitted && detail.session && (
            <p className="notice">长会话已精简部分节点，请在会话评测中查阅完整事件。</p>
          )}
          <TraceTree
            spans={detail.spans}
            onConvert={convert}
            sessionLink={detail.session ? `?space=${space}&session=${detail.session}` : undefined}
          />
          <button onClick={() => download({ spans: detail.spans }, detail.summary.traceId)}>
            导出轨迹
          </button>
        </Modal>
      )}
      {selected && !editing && (
        <Modal title="选择评测集" close={() => convert(undefined)}>
          <div className="stack">
            <p>
              将「{selected.name}」的输入带入用例。请人工填写正确预期，避免把失败输出当成标准答案。
            </p>
            <select
              aria-label="目标评测集"
              value={dataset?.id}
              onChange={(e) => target(e.target.value)}
            >
              {work.datasets.map((d) => (
                <option key={d.id} value={d.id}>
                  {datasetLabels[d.category ?? "benchmark"]} · {d.name}（{d.cases.length}/100）
                </option>
              ))}
            </select>
            <button
              className="primary"
              disabled={!dataset || dataset.cases.length >= 100}
              onClick={() => edit(true)}
            >
              填写预期
            </button>
          </div>
        </Modal>
      )}
      {selected && editing && dataset && (
        <CaseEditor
          cases={dataset.cases}
          initialInput={
            typeof selected.input === "string"
              ? selected.input
              : selected.input == null
                ? ""
                : JSON.stringify(selected.input)
          }
          close={() => {
            edit(false);
            convert(undefined);
          }}
          save={async (cases) => {
            const entry = cases[cases.length - 1];
            entry.origin = { traceId: selected.traceId, spanId: selected.spanId };
            await submit({
              type: "reviseDataset",
              id: dataset.id,
              data: { name: dataset.name, cases },
            });
            notify("已将 " + entry.id + " 加入「" + dataset.name + "」");
            inspect(undefined);
          }}
        />
      )}
    </section>
  );
}
