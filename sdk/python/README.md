# EvalKit Python SDK 1.3

基础包支持 Python 3.9 及以上版本，无必需的第三方依赖。支持 LangGraph、OpenAI Agents SDK 自动采集，Dify 事件流，以及自研 Python 函数的装饰器和上下文管理器。

## 运行示例

在 EvalKit 的「运行监控 → 接入 Agent → Python SDK」生成当前项目的只写密钥。在仓库根目录执行以下命令。地址改为页面实际的服务地址，按提示输入密钥。示例使用虚构的订单和本地函数，不调用外部模型。

```sh
python -m pip install ./sdk/python
export EVALKIT_ENDPOINT=http://127.0.0.1:3000
python sdk/python/examples/quickstart.py
```

在「运行监控」中，查看一次失败和一次成功。点击任务名进入瀑布图，选择检索、工具或模型步骤，查看输入、输出、事件、耗时和异常。示例中的 Token 数量为手动填写的示例值。

## 自动接入 Python 框架

按需安装其中一个扩展，使用符合框架要求的 Python 环境。以下示例使用真实框架、本地订单函数和模拟模型，工具会等待 6 秒，便于打开运行中的任务。OpenAI 示例只在独立演示进程中移除默认导出器。示例使用虚构数据并开启内容采集。

```sh
python -m pip install './sdk/python[langgraph]'
python sdk/python/examples/live.py langgraph

python -m pip install './sdk/python[openai-agents]'
python sdk/python/examples/live.py openai_agents
```

在自己的应用中设置环境变量 `EVALKIT_API_KEY` 和 `EVALKIT_ENDPOINT`，在首次执行前调用一次初始化。保留现有的图和 Runner 调用。将下例中的 `"langgraph"` 换成 `"openai_agents"` 即可切换。两个扩展均已安装时也可同时启用。

```python
import evalkit

evalkit.init(agent_name="客服助手", integrations=["langgraph"])
# 在这里照常执行 graph.invoke、graph.ainvoke、Runner.run 等
evalkit.flush()  # 短脚本退出前等待后台上报
```

- LangGraph 通过 [LangChain 回调](https://reference.langchain.com/python/langchain-core/callbacks/base/BaseCallbackHandler)记录图、节点、模型、工具、检索和异常。启用后，同进程其他 LangChain 调用也会被监听。建议传递 `config={"configurable":{"thread_id":"业务会话 ID"}}`。同进程、同名图、同一 thread_id 下以 `Command(resume=...)` 恢复时可接续之前的中断。内存最多保留 32 个待恢复项，重启或淘汰后的恢复会生成新链路。
- OpenAI Agents SDK 通过 [TracingProcessor](https://openai.github.io/openai-agents-python/tracing/) 追加监听，记录工作流、Agent、生成、工具、交接和安全检查。保留框架 tracing 开关和现有处理器，EvalKit 的采集设置只控制发往 EvalKit 的内容。会话取 group_id。自定义模型需要自行发出框架的生成事件。
- 同一次调用只选择一种自动接入或手动埋点方式，避免重复记录。若框架关闭回调或丢弃了事件，EvalKit 只能展示收到的部分。

## 接入 Dify

Workflow 可在「运行监控 → 接入 Agent → Dify」配置工作流 API 地址和应用密钥。EvalKit 每 5 秒检查最近 50 条日志，并为可访问的运行订阅节点事件。已结束的历史运行、短任务和不支持事件订阅的服务可能只有摘要。

使用 [Dify Agent](https://docs.dify.ai/en/api-reference/guides/agent)、Chatflow 或需要从第一步开始跟踪的 Workflow 时，可直接观察已有的 streaming 响应。以下代码中的 `response` 和 `handle_line` 来自应用原有的流式调用。对同一次运行请在连接器与流式采集之间二选一。

```python
import evalkit
from evalkit.dify import observe_stream

evalkit.init(agent_name="客服助手")
for line in observe_stream(response.iter_lines(), name="售后咨询"):
    handle_line(line)
evalkit.flush()
```

可传入已解码的事件字典或单行 SSE 数据，原样返回每项。异步客户端用 `async for line in observe_async_stream(response.aiter_lines())`，从 `evalkit.dify` 导入该函数。SDK 按执行 ID 合并节点和工具更新，忽略 `agent_thought` 中的思考文本。未收到终止事件就断流时标记链路不全，调用方仍能收到原异常。

## 接入自己的 Agent

在应用进程启动时调用一次 `init`。推荐通过应用环境变量或密钥管理器设置 `EVALKIT_API_KEY`，也可显式传入 `api_key`。服务地址由 `endpoint` 或 `EVALKIT_ENDPOINT` 提供，默认 http://127.0.0.1:3000。远端接收服务需使用 HTTPS。项目由采集密钥决定。

```python
import evalkit

evalkit.init(agent_name="客服助手", agent_version="v2", capture_content=False)

@evalkit.observe(type="tool")
def get_balance(account):
    return 120

def answer(question, session_id, request_id):
    with evalkit.span("余额查询", type="agent", input=question,
                      session_id=session_id, source_run_id=request_id) as root:
        balance = get_balance("example")
        root.add_event("查询完成", {"cache_hit": False})
        with evalkit.span("生成回复", type="llm", model="demo") as model:
            result = f"当前余额为 {balance}"
            model.set_output(result)
            model.set_usage(input_tokens=21, output_tokens=6, cost_usd=0)
        root.set_output(result)
        return result

answer("余额多少？", "example-session", "example-request")
if not evalkit.flush(timeout=10):
    print("部分链路未送达或等待超时")
```

- 最外层调用生成一个 Trace，每次嵌套调用创建一个 Span。可用类型为 agent、llm、tool、retrieval、rerank、embedding、guardrail、memory、handoff、custom。支持 generation、tool_call、retriever 别名。通过 `evalkit.current_span()` 获取当前步骤，可读取 `trace_id`、`span_id`，添加 `set_attribute`、`add_event`、`set_usage`、`set_error`。
- 装饰器支持普通函数和协程。上下文通过 contextvars 传递。请在最外层退出前等待子任务结束，线程池需自行传递上下文。流式接口用 `with evalkit.span(...)` 包住整个消费过程。多进程在各自进程启动后初始化。框架自动采集需在初始化时显式启用。
- 默认不记录函数输入、输出和异常消息，保留异常类型。仅在允许记录业务数据时开启 `capture_content=True`。SDK 对嵌套属性、事件等结构中的常见凭据字段做遮蔽，包含 `clientSecret`、`dbPassword`、`sessionToken` 及下划线形式。属性、事件、名称、模型和关联 ID 始终上报，自由文本和自定义字段仍须事先脱敏。
- 超过 16000 字符的内容、100 项的集合和超过 8 层的嵌套会裁剪。无法序列化的自定义对象只记录类型名。通过应用调用的真实返回值填写用量，未上报的字段留空。失败的子步骤不会覆盖已经恢复的根步骤状态。
- 默认异步发送开始、事件和结束更新，约 25 毫秒内的更新会合并。运行中每 10 秒发送心跳，45 秒无更新后页面显示「失去联系」。仅需结束后一次上报时设置 `live=False`。内存队列最多 2048 条更新或 32 MiB，网络异常、5xx 或 429 最多尝试 3 次。发送失败写入日志，不重放 Agent。进程正常退出前自动冲刷，短脚本建议显式检查 `flush()`。异常退出、队列溢出或超时可能丢失记录，无本地持久队列。
- 根步骤暂停或结束时停止心跳。终态上报超过 4 MiB 或队列空间不足时，SDK 尝试仅上报根步骤的身份、时间、状态及链路不完整标记。即使精简摘要送达，第一次 `flush()` 仍返回 `False`，提示有数据丢失。若连摘要都无法发送，最后收到的运行中记录将在无更新 45 秒后显示「失去联系」。
- 在仓库根目录执行 `python -m unittest discover -s sdk/python/tests` 即可测试本地源码，无需预装本项目包。没有安装可选框架时会跳过对应测试。REST 和 OTLP 接收格式见仓库 `doc/tracing.md`。

## 业务服务端反馈

在「运行监控 → 在线质量 → 管理策略」生成反馈密钥，保存为服务端环境变量 `EVALKIT_FEEDBACK_KEY`。反馈只写入配置的 `EVALKIT_ENDPOINT`。不会复用采集密钥。可独立于采集 SDK 初始化使用。根步骤的 `trace_id` 需要随业务响应关联到评价事件。

~~~python
import time
import evalkit

def send_rating(trace_id, event_id, timestamp_ms):
    return evalkit.feedback(
        trace_id, event_id=event_id, kind="rating", value="down",
        occurred_at=timestamp_ms, reason_code="wrong_action",
    )
~~~

`occurred_at` 为业务事件发生时的 UTC 毫秒数，例如 `int(time.time() * 1000)`。重复上报须复用相同 ID 和时间。方法同步发送一次，超时为 2 秒，返回是否被受理。建议由服务端异步任务调用，失败时不阻塞用户操作。不得在浏览器暴露写入密钥。

更正事件传入新的 `event_id`、`action="replace"` 和 `replaces_event_id`，撤销使用 `action="retract"` 并省略值。业务结果使用 `kind="outcome"`、`outcome_key="draft_saved"` 与 `value="achieved"`，需配置可信来源。详见[反馈字段与完整示例](../../doc/online-evaluation.md)。

## 轨迹评测

在隔离测试项目设置 `EVALKIT_ENDPOINT` 和 `EVALKIT_API_KEY` 后，运行 `python sdk/python/examples/trajectory.py`。该示例用虚构分群 ID 模拟两次草稿创建，第一条用错对象，第二条使用获准对象。在线策略选择「轨迹演示」、平台「Python SDK」和环境 `test`。按[轨迹指南](../../doc/trajectory-evaluation.md)导入用例并试算。示例显式启用内容采集，常规接入仍默认关闭。
