import { useState } from "react";
import { ChevronDown, ChevronRight, Circle } from "lucide-react";
import { summarizeTrace, type Span } from "../lib/tracing";

const kinds = {
  agent: "Agent",
  llm: "LLM",
  tool: "工具",
  retriever: "检索",
  chain: "流程",
  other: "节点",
};
export function ms(value: number) {
  return value.toLocaleString("zh-CN", { maximumFractionDigits: 3 }) + " ms";
}
export function TraceTree({
  spans,
  onConvert,
  sessionLink,
}: {
  spans: Span[];
  onConvert?: (s: Span) => void;
  sessionLink?: string;
}) {
  const summary = summarizeTrace(spans);
  const [active, select] = useState("");
  const [folded, fold] = useState<string[]>([]);
  const children = new Map<string, Span[]>();
  const ids = new Set(spans.map((s) => s.spanId));
  for (const s of [...spans].sort((a, b) => a.startTime - b.startTime)) {
    const key = s.parentSpanId && ids.has(s.parentSpanId) ? s.parentSpanId : "";
    const group = children.get(key) ?? [];
    group.push(s);
    children.set(key, group);
  }
  const root = children.get("")!.find((s) => !s.parentSpanId) ?? children.get("")![0];
  const current = spans.find((s) => s.spanId === active) ?? root;
  const total = Math.max(summary.endTime - summary.startTime, 0.001);
  function branch(parent: string, depth: number): React.ReactNode {
    return children.get(parent)?.map((s) => {
      const open = !folded.includes(s.spanId);
      const elapsed = s.endTime - s.startTime;
      return (
        <div key={s.spanId}>
          <div
            className="span-line"
            data-active={s === current}
            style={{ paddingLeft: Math.min(depth, 8) * 13 + 6 }}
          >
            {children.has(s.spanId) ? (
              <button
                className="link"
                aria-label={(open ? "折叠 " : "展开 ") + s.name}
                aria-expanded={open}
                onClick={() =>
                  fold(open ? [...folded, s.spanId] : folded.filter((id) => id !== s.spanId))
                }
              >
                {open ? <ChevronDown size={15} /> : <ChevronRight size={15} />}
              </button>
            ) : (
              <Circle size={8} />
            )}
            <button className="link span-node" onClick={() => select(s.spanId)} title={s.name}>
              <span className={s.status === "error" || s.error ? "bad" : "violet"}>
                {kinds[s.kind]}
              </span>
              <b>{s.name}</b>
              <span className="span-track">
                <i
                  className={s.status === "error" || s.error ? "failed" : ""}
                  style={{
                    left: ((s.startTime - summary.startTime) / total) * 100 + "%",
                    width: (elapsed / total) * 100 + "%",
                  }}
                />
              </span>
              <small>{ms(elapsed)}</small>
            </button>
          </div>
          {open && branch(s.spanId, depth + 1)}
        </div>
      );
    });
  }
  return (
    <div className="stack tree">
      <div>
        <div className="between">
          <h3>执行树 · {spans.length} 个节点</h3>
          <small>
            {ms(summary.endTime - summary.startTime)} ·{" "}
            {summary.usageMissing
              ? "Token 与费用未上报"
              : summary.tokens + " Tokens · $" + summary.cost.toFixed(5)}
          </small>
        </div>
        <small>Trace ID　{summary.traceId}</small>
      </div>
      <div className="span-list">{branch("", 0)}</div>
      <div className="between">
        <h3>
          {current.name}{" "}
          <small>
            {" "}
            ·{" "}
            {current.status === "error" || current.error
              ? "异常"
              : current.status === "ok"
                ? "成功"
                : "未标注"}
          </small>
        </h3>
        {sessionLink && typeof current.attributes?.taskId === "string" && (
          <a
            className="link violet"
            href={sessionLink + "&task=" + encodeURIComponent(current.attributes.taskId)}
          >
            查看任务评分
          </a>
        )}
        {onConvert && (
          <button className="primary" onClick={() => onConvert(current)}>
            转为评测用例
          </button>
        )}
      </div>
      <div>
        <small>
          {current.agent} {current.version} {current.environment}　Span ID　{current.spanId}
          　父节点　{current.parentSpanId ?? "无"}
          {current.parentSpanId && !ids.has(current.parentSpanId) ? "（尚未收到）" : ""}
        </small>
        <p>
          {new Date(current.startTime).toLocaleString()} · +
          {ms(current.startTime - summary.startTime)} 至 +{ms(current.endTime - summary.startTime)}{" "}
          · {current.tokens ?? "—"} Tokens ·{" "}
          {current.cost != null ? "$" + current.cost : "未上报费用"}
        </p>
      </div>
      {current.error && <p className="error">{current.error}</p>}
      <div className="span-io">
        {(["input", "output"] as const).map((k) => (
          <div key={k}>
            <h3>{k === "input" ? "输入" : "输出"}</h3>
            <pre>{current[k] === undefined ? "未上报" : JSON.stringify(current[k], null, 2)}</pre>
          </div>
        ))}
      </div>
      {current.attributes && (
        <details>
          <summary>节点属性</summary>
          <pre>{JSON.stringify(current.attributes, null, 2)}</pre>
        </details>
      )}
    </div>
  );
}
