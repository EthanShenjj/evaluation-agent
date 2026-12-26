import { useEffect, useState } from "react";
import { comparisons } from "../lib/engine";
import type { Evidence } from "../lib/calibration";

export class Conflict extends Error {}
export async function request<T>(space: string, query: string, body?: unknown): Promise<T> {
  const res = await fetch(
    "/api/evals?space=" + space + query,
    body
      ? {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(body),
        }
      : { cache: "no-store" },
  ).catch(() => {
    throw Error("无法连接本机服务，请检查服务状态后重试。");
  });
  const data = await res.json();
  if (res.status === 409) throw new Conflict(data.error);
  if (!res.ok) throw Error(data.error || "加载失败");
  return data;
}
export function useRead<T>(space: string, query: string) {
  const [state, set] = useState<{ key: string; data?: T; error?: string }>();
  const [version, bump] = useState(0);
  const key = space + query + "#" + version;
  useEffect(() => {
    if (!query) return;
    let active = true;
    request<T>(space, query)
      .then((data) => {
        if (active) set({ key, data });
      })
      .catch((e) => {
        if (active) set({ key, error: e.message });
      });
    return () => {
      active = false;
    };
  }, [key, space, query]);
  const current = state?.key === key ? state : undefined;
  const reload = () => bump((n) => n + 1);
  return {
    data: current?.data,
    update: (data: T) => set({ key, data }),
    reload,
    status: current?.error ? (
      <div className="error between" role="alert">
        {current.error}
        <button type="button" onClick={reload}>
          重试
        </button>
      </div>
    ) : !current?.data && query ? (
      <p role="status">正在读取…</p>
    ) : null,
  };
}

export function EvidenceView({ data }: { data: Evidence }) {
  const c = data.task;
  return (
    <div className="stack ca-evidence">
      <div>
        <h3>用户输入</h3>
        <div className="notice">{c.input}</div>
      </div>
      {c.reference && (
        <div>
          <h3>参考标准</h3>
          <div>{c.reference}</div>
        </div>
      )}
      {Object.keys(c.expected).length > 0 && (
        <div>
          <h3>预期结果</h3>
          {Object.entries(c.expected).map(([k, v]) => (
            <p key={k}>
              <b>{k}</b>　{comparisons[c.operators?.[k] ?? "eq"]}　{JSON.stringify(v)}
            </p>
          ))}
        </div>
      )}
      <div>
        <h3>实际输出</h3>
        {typeof data.outcome.answer === "string" && (
          <div className="ca-answer">{data.outcome.answer}</div>
        )}
        {(Object.keys(data.outcome).some((k) => k !== "answer") ||
          typeof data.outcome.answer !== "string") && (
          <pre>
            {JSON.stringify(
              Object.fromEntries(
                Object.entries(data.outcome).filter(
                  ([k, v]) => k !== "answer" || typeof v !== "string",
                ),
              ),
              null,
              2,
            )}
          </pre>
        )}
      </div>
      <details>
        <summary>工具轨迹 · {data.trace.length} 次调用</summary>
        {!!c.required.length && <p>必需工具　{c.required.join("、")}</p>}
        {!!c.forbidden.length && <p>禁用工具　{c.forbidden.join("、")}</p>}
        {!data.trace.length && <p>没有工具调用记录</p>}
        {data.trace.map((call, i) => (
          <div key={i}>
            <b>
              {i + 1}. {call.tool} · {call.ok ? "调用成功" : "调用失败"}
            </b>
            <pre>
              参数　{call.args}
              {"\n"}返回　{call.result}
            </pre>
          </div>
        ))}
      </details>
    </div>
  );
}
