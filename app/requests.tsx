import { useEffect, useState } from "react";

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
export function useRead<T>(space: string, query: string, poll?: (value: T) => number) {
  const [state, set] = useState<{ key: string; data?: T; error?: string }>();
  const [version, bump] = useState(0);
  const key = space + query + "#" + version;
  useEffect(() => {
    if (!query) return;
    let active = true;
    let timer: ReturnType<typeof setTimeout>;
    let loading = false;
    let stopped = false;
    async function read() {
      if (loading || stopped) return;
      clearTimeout(timer);
      loading = true;
      let delay = 3000;
      try {
        const data = await request<T>(space, query);
        if (!active) return;
        set({ key, data });
        delay = poll?.(data) ?? 0;
      } catch (e) {
        if (active)
          set((old) => ({
            key,
            data: old?.key === key ? old.data : undefined,
            error: (e as Error).message,
          }));
      } finally {
        loading = false;
        if (active && poll) {
          stopped = !delay;
          if (delay && !document.hidden) timer = setTimeout(read, delay);
        }
      }
    }
    function visibility() {
      if (document.hidden) clearTimeout(timer);
      else void read();
    }
    if (poll) document.addEventListener("visibilitychange", visibility);
    void read();
    return () => {
      active = false;
      clearTimeout(timer);
      document.removeEventListener("visibilitychange", visibility);
    };
  }, [key, space, query, poll]);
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
