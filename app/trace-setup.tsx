import { useState } from "react";
import { Check, Copy, KeyRound } from "lucide-react";
import { DifySetup } from "./dify-setup";
import { Modal } from "./shared";
import { request, useRead } from "./requests";

export function CopyText({ value, label = "复制" }: { value: string; label?: string }) {
  const [info, set] = useState("");
  return (
    <button
      type="button"
      className="link violet"
      onClick={async () => {
        try {
          await navigator.clipboard.writeText(value);
          set("已复制");
        } catch {
          set("请手动复制");
        }
        setTimeout(() => set(""), 2000);
      }}
    >
      {info === "已复制" ? <Check size={14} /> : <Copy size={14} />}
      {info || label}
    </button>
  );
}
function Snippet({ code }: { code: string }) {
  return (
    <div className="tm-snippet">
      <pre>{code}</pre>
      <CopyText value={code} />
    </div>
  );
}
export function TraceSetup({ space, close }: { space: string; close: () => void }) {
  const [tab, select] = useState("Python SDK");
  const integration =
    tab === "LangGraph" ? "langgraph" : tab === "OpenAI Agents SDK" ? "openai_agents" : "";
  const key = useRead<{ suffix?: string }>(space, "&view=traceKey");
  const [token, setToken] = useState("");
  const [pending, setPending] = useState<"replace" | "revoke">();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const suffix = key.data?.suffix;
  async function change(action: string) {
    setBusy(true);
    setError("");
    try {
      const result = await request<{ token?: string }>(space, "", {
        type: "traceKey",
        action,
        suffix,
      });
      setToken(result.token ?? "");
      key.update({ suffix: result.token?.slice(-8) });
      setPending(undefined);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }
  const origin = location.origin;
  return (
    <Modal title="接入 Agent" large close={close}>
      <div className="stack tm-setup">
        <div className="row tm-tabs">
          {["Python SDK", "LangGraph", "OpenAI Agents SDK", "Dify"].map((v) => (
            <button key={v} aria-pressed={tab === v} onClick={() => select(v)}>
              {v}
            </button>
          ))}
        </div>
        {tab === "Dify" ? (
          <>
            <DifySetup space={space} />
            <details>
              <summary>从 Python 接入 Dify Agent、Chatflow 或短工作流</summary>
              <p>
                在 Python SDK 页签安装并配置采集密钥。将现有 streaming 请求返回的 SSE
                行或已解析的事件传给
                observe_stream，继续按原方式消费。对同一个工作流只选一种接入方式。
              </p>
              <Snippet
                code={`import evalkit
from evalkit.dify import observe_stream

evalkit.init(agent_name="客服助手", endpoint="${origin}")
for line in observe_stream(response.iter_lines()):
    handle_line(line)
evalkit.flush()`}
              />
              <p>
                使用异步客户端时可改用 observe_async_stream。尚未连接 Dify
                时可在仓库根目录运行本地模拟示例。
              </p>
              <Snippet code="python sdk/python/examples/dify_stream.py" />
            </details>
          </>
        ) : (
          <>
            <div>
              <h3>1　获取{space === "demo" ? "示例" : "本地"}项目的采集密钥</h3>
              <p>
                每个项目有一把只写密钥，所有使用它的应用都会将链路写入此项目。密钥只在生成时显示一次。
              </p>
            </div>
            {key.status}
            {error && (
              <div role="alert" className="error">
                {error}
              </div>
            )}
            {key.data &&
              (!suffix ? (
                <div className="row">
                  <button disabled={busy} onClick={() => change("create")}>
                    <KeyRound size={15} />
                    生成采集密钥
                  </button>
                </div>
              ) : (
                <>
                  {token && (
                    <div className="notice stack">
                      <b>请在关闭前保存密钥</b>
                      <code>{token}</code>
                      <CopyText key={token} label="复制密钥" value={token} />
                    </div>
                  )}
                  {pending ? (
                    <div className="notice stack">
                      <b>
                        {pending === "replace" ? "重新生成" : "停用"}
                        后，使用原密钥的应用将无法继续上报。历史记录保留。
                      </b>
                      <div className="row">
                        <button onClick={() => setPending(undefined)}>取消</button>
                        <button disabled={busy} onClick={() => change(pending)}>
                          {pending === "replace" ? "确认重新生成" : "确认停用"}
                        </button>
                      </div>
                    </div>
                  ) : (
                    <div className="row">
                      <code>ek_••••{suffix}</code>
                      <button onClick={() => setPending("replace")}>重新生成</button>
                      <button onClick={() => setPending("revoke")}>停用密钥</button>
                    </div>
                  )}
                </>
              ))}
            <div>
              <h3>2　在 EvalKit 仓库根目录安装</h3>
              {integration ? (
                <>
                  <p>
                    在 Agent 使用的 Python 环境中安装。将上方的密钥配置为环境变量 EVALKIT_API_KEY。
                  </p>
                  <Snippet
                    code={`python -m pip install './sdk/python[${integration.replace("_", "-")}]'
export EVALKIT_ENDPOINT="${origin}"`}
                  />
                </>
              ) : (
                <>
                  <p>
                    使用 Agent 所在的 Python 3.9+ 环境。运行示例时按提示粘贴密钥，也可以提前设置
                    EVALKIT_API_KEY。
                  </p>
                  <Snippet
                    code={`python -m pip install ./sdk/python
export EVALKIT_ENDPOINT="${origin}"
python sdk/python/examples/quickstart.py`}
                  />
                </>
              )}
            </div>
            <div>
              {integration ? (
                <>
                  <h3>3　启用 {tab} 自动采集</h3>
                  <p>
                    在应用启动时执行一次，然后照常调用{" "}
                    {tab === "LangGraph"
                      ? "graph.invoke 或 graph.astream"
                      : "Runner.run 或 Runner.run_sync"}
                    。运行列表和执行链路会自动更新。
                  </p>
                  <Snippet
                    code={`import evalkit

evalkit.init(agent_name="客服助手",
             endpoint="${origin}",
             integrations=["${integration}"])`}
                  />
                  <p>
                    {tab === "LangGraph"
                      ? "自动监听当前进程的 LangGraph 和 LangChain 回调。可通过 thread_id 关联会话。"
                      : "请保留 Agents SDK 的 tracing。EvalKit 会追加处理器，原有导出目标保持不变。"}
                  </p>
                  <p>短脚本在结束前调用 evalkit.flush() 等待上报完成。</p>
                  <details>
                    <summary>运行本地示例</summary>
                    <p>使用本地演示数据，工具会等待 6 秒，方便查看运行中的步骤。</p>
                    <Snippet code={`python sdk/python/examples/live.py ${integration}`} />
                  </details>
                </>
              ) : (
                <>
                  <h3>3　标记需要追踪的函数</h3>
                  <p>下例从环境变量读取密钥。执行时可在运行列表中查看当前步骤和耗时。</p>
                  <Snippet
                    code={`import evalkit

evalkit.init(agent_name="客服助手", agent_version="v1",
             endpoint="${origin}")

@evalkit.observe(type="tool")
def lookup(order_id):
    return {"status": "已发货"}

@evalkit.observe(type="agent")
def run(order_id):
    return lookup(order_id)

run("demo-001")
evalkit.flush()`}
                  />
                </>
              )}
              <p>
                默认不采集输入输出原文。确认数据已脱敏后，可在 init 中加入
                capture_content=True。自定义属性和事件会随链路上报。
              </p>
            </div>
            <details>
              <summary>已有 OpenTelemetry 埋点或使用 REST</summary>
              <p>
                OTLP/HTTP 支持 Protobuf、JSON 和 gzip。REST 接收单条 JSON 链路。请用 Authorization
                请求头传递 Bearer 密钥。
              </p>
              <pre>
                OTLP　{origin}/v1/traces{"\n"}REST　{origin}/api/v1/traces
              </pre>
              <p>现有埋点的内容由发送端控制，请先配置脱敏。</p>
            </details>
          </>
        )}
      </div>
    </Modal>
  );
}
