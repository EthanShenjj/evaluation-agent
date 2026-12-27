import { useState, type FormEvent } from "react";
import { Plug, RefreshCw } from "lucide-react";
import { request, useRead } from "./requests";

type Connection = {
  id: string;
  name: string;
  url: string;
  capture: boolean;
  checked: number;
  problem?: string;
};

export function DifySetup({ space }: { space: string }) {
  const list = useRead<Connection[]>(space, "&view=dify");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [confirm, setConfirm] = useState("");
  async function change(data: Record<string, unknown>) {
    setBusy(true);
    setError("");
    try {
      list.update(await request<Connection[]>(space, "", { type: "dify", ...data }));
      setConfirm("");
      return true;
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }
  async function connect(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const form = e.currentTarget;
    const values = new FormData(form);
    if (
      await change({
        action: "connect",
        name: values.get("name"),
        url: values.get("url"),
        apiKey: values.get("apiKey"),
        capture: values.has("capture"),
      })
    )
      form.reset();
  }
  return (
    <>
      <div className="between">
        <h3>已连接的 Dify 工作流</h3>
        <button disabled={busy} onClick={list.reload}>
          <RefreshCw size={14} />
          检查同步
        </button>
      </div>
      {list.status}
      {list.data?.length === 0 && <p>当前项目还没有连接。</p>}
      {list.data?.map((item) => (
        <div key={item.id} className="notice stack">
          <div className="between">
            <b>{item.name}</b>
            {confirm === item.id ? (
              <div className="row">
                <button onClick={() => setConfirm("")}>取消</button>
                <button
                  disabled={busy}
                  onClick={() => change({ action: "disconnect", id: item.id })}
                >
                  确认断开
                </button>
              </div>
            ) : (
              <button onClick={() => setConfirm(item.id)}>断开连接</button>
            )}
          </div>
          <small>
            {item.url} · {item.capture ? "采集输入输出" : "仅采集元数据"} · 最近同步{" "}
            {new Date(item.checked).toLocaleString()}
          </small>
          {item.problem && <div className="error">{item.problem}</div>}
          {confirm === item.id && <p>断开后停止同步并删除应用密钥，已采集的运行记录会保留。</p>}
        </div>
      ))}
      <form onSubmit={connect} className="stack tm-connect">
        <h3>连接 Dify Workflow 应用</h3>
        <p>
          EvalKit 每 5 秒读取最近 50
          条工作流日志，并尝试订阅运行中的节点事件。已结束的历史运行、未提供用户标识或不支持事件流的工作流仅显示摘要。连接不会触发运行。
        </p>
        <label>
          Agent 名称
          <input name="name" placeholder="例如，订单处理助手" required maxLength={128} />
        </label>
        <label>
          服务 API 地址
          <input name="url" type="url" defaultValue="https://api.dify.ai/v1" required />
        </label>
        <label>
          应用 API Key
          <input type="password" name="apiKey" placeholder="app-…" required autoComplete="off" />
        </label>
        <small>请核对地址。应用密钥将发送到该服务，并在本地加密保存。</small>
        <label className="row">
          <input type="checkbox" name="capture" />
          采集节点输入、输出和异常原文
        </label>
        {error && (
          <div role="alert" className="error">
            {error}
          </div>
        )}
        <div>
          <button className="primary" disabled={busy}>
            <Plug size={15} />
            {busy ? "正在验证…" : "验证并连接"}
          </button>
        </div>
      </form>
    </>
  );
}
