# EvalKit v1.0 · Agent 实时运行监控

接入后可在运行详情通过[线上问题转评测](./trace-to-eval.md)标记业务偏差、建立脱敏用例并在隔离环境验证。无需为此打开全量内容采集。

## 首次接入

在仓库根目录执行 `npm ci`、`npm run storage:up`、`npm run storage:verify` 和 `npm run dev`。默认为本机 3000 端口，端口变化时将下面的地址替换为实际地址。原有部署升级前请按[存储说明](./storage.md)备份。

1. 切换至目标项目，点击「运行监控 → 接入 Agent → Python SDK → 生成采集密钥」。保存密钥，关闭后仅能查看末八位。示例项目与本地项目使用不同密钥。
2. 在安装了 Python 3.9+ 的环境执行下面的命令，按提示粘贴密钥。示例不调用外部服务，也不会触发评测。

```sh
python -m pip install ./sdk/python
export EVALKIT_ENDPOINT=http://127.0.0.1:3000
python sdk/python/examples/quickstart.py
```

3. 在自动更新的列表中按会话 `demo-orders` 搜索。一次成功运行有五个步骤，另一次演示订单不存在时的异常传播。点击任务查看执行树和瀑布图，展开步骤阅读输入、输出、模型、用量和事件。点击「定位异常」从最深的失败步骤开始查看。支持按平台或状态筛选、复制 Trace ID 和导出整条 JSON。
4. 在真实应用中配置环境变量 `EVALKIT_API_KEY` 和 `EVALKIT_ENDPOINT`。在 Agent 进程启动时初始化，标记嵌套函数。详见 [SDK 接入手册](../sdk/python/README.md)和[可执行示例](../sdk/python/examples/quickstart.py)。

## 选择平台

打开「运行监控 → 接入 Agent」，选择需要接入的平台。Python 接入使用 EvalKit 项目采集密钥，Dify 工作流连接使用 Dify 应用密钥。示例数据仅用于演示，不会触发线上模型调用。

| 来源 | 接入方式 | 追踪范围 |
| --- | --- | --- |
| LangGraph | 安装 `'./sdk/python[langgraph]'`，在 `evalkit.init` 传入 `integrations=["langgraph"]` | 图、节点、模型、工具、检索、异常及中断恢复。同进程的其他 LangChain 回调也会被采集 |
| OpenAI Agents SDK | 安装 `'./sdk/python[openai-agents]'`，传入 `integrations=["openai_agents"]` | 工作流、Agent、模型、工具、安全检查和交接。保留原有追踪处理器，需启用框架追踪 |
| Dify Workflow | 在页面填写应用名称、服务 API 地址和密钥，点击「验证并连接」 | 自动读取工作流日志并订阅可访问的节点事件，不触发业务运行 |
| Dify Agent、Chatflow 或短工作流 | 对已有 streaming 响应调用 `evalkit.dify.observe_stream` 或 `observe_async_stream` | 自动合并节点及工具事件、记录状态和用量，保留原事件给应用消费 |
| 自研 Python | `@evalkit.observe` 或 `with evalkit.span(...)` | 同步、异步和显式事件。已有的 0.9 埋点升级后默认实时上报 |

按需安装对应扩展后，分别执行 `python sdk/python/examples/live.py langgraph` 或 `python sdk/python/examples/live.py openai_agents`。本地工具会等待 6 秒。按会话 `sample-orders` 搜索，进入任务并选中 `lookup_order`，即可观察工具返回前后的变化。完整配置见 [SDK 手册](../sdk/python/README.md) 和[示例代码](../sdk/python/examples/live.py)。

若暂时没有 Dify 应用，可执行 `python sdk/python/examples/dify_stream.py`，在同一会话中查看两个先后执行的工具。该脚本回放模拟事件，页面将其标为「模拟事件」。

### Dify 同步范围

EvalKit 服务启动后每 5 秒检查每个连接最近 50 条[工作流日志](https://docs.dify.ai/en/api-reference/workflow-runs/list-workflow-logs)。服务端按连接 ID 和工作流运行 ID 去重。若日志包含终端用户标识，服务端为运行中或暂停的工作流尝试[订阅事件](https://docs.dify.ai/en/api-reference/workflow-runs/stream-workflow-events)，请求状态快照，按节点执行 ID 合并开始和结束。每个服务进程最多同时订阅 12 条流，90 秒后按最新日志重新订阅。后台同步不依赖打开浏览器。

仅有历史日志、未提供用户标识、缺少事件流权限、运行在两次检查间完成时，可能只显示摘要或部分节点。日志窗口以外的运行可能遗漏。需要确保短任务从第一步开始采集时，在调用端使用流式接入，避免对同一工作流同时启用两种方式。断开连接会停止该连接的同步并删除保存的应用密钥，保留历史记录。重新创建连接会重新导入最近的运行。

### 实时查看

- 列表和运行中详情约每秒更新。暂停或失联任务每 2 秒检查一次。若根步骤先结束或尚未收到根步骤，详情会继续等待链路补齐。自最近一次上报起，前 30 秒每 2 秒检查一次，之后每 5 秒检查一次，满 2 分钟后改为每 15 秒检查一次。补齐或满 5 分钟后停止自动检查，仍可手动刷新。隐藏标签页时暂停轮询。页面的「实时更新」开关只控制刷新，不会停止 Agent 或后台采集。
- 列表展示当前执行的叶节点，最多显示 6 个。瀑布图展示全部已上报步骤，条纹表示尚在执行。选中步骤和折叠状态在更新后保留。并行调用按各自开始时间对齐。P95 只统计已结束的任务。
- Python SDK 默认将 25 毫秒内的更新合并，短任务可能直接出现最终状态。每 10 秒为活动任务发送心跳。连续 45 秒未收到更新的运行显示「失去联系」，新心跳或步骤可以恢复显示。显式暂停的任务无需心跳。进程退出、网络中断和队列溢出时可能缺少步骤。
- Python SDK 在根步骤结束时停止心跳。终态过大或无法入队时尝试保留带有 `partial` 标记的最小终态摘要。即使摘要已送达，`flush()` 也会报告内容丢失。
- SDK 0.9、`live=False` 和仅发送已结束 Span 的 OTLP 导出器仍可使用。OTLP 支持分批乱序到达。无法还原来源未提供的节点或采样掉的数据。

## 上报与数据边界

| 路径 | 方法与格式 | 用途 |
| --- | --- | --- |
| `/api/v1/traces` | POST JSON | 每次提交同一 Trace 的一个或多个 Span |
| `/v1/traces` | POST OTLP/HTTP，application/x-protobuf 或 application/json | 兼容标准 Trace 导出器，支持多条 Trace |
| `/api/evals?space=local&view=traces` | GET，本机界面 | 按开始时间倒序分页，每页 25 条。可传 q、status、platform、offset，传 id 获取单条明细 |

两个上报地址均需 `Authorization: Bearer <项目采集密钥>`。不从请求体或 URL 接受项目覆盖。密钥仅允许上报，不能凭此密钥远程查询或管理项目。每项目一把有效密钥，轮换或停用后旧密钥无法再发起上报。不要把本机管理界面暴露到公网。

上报和解压后各限 4 MiB，支持 gzip。每请求最多 256 条 Trace、1024 个 Span。单条链路合并后最多 1024 个 Span、4 MiB，单个 Span 最多 1024 条事件。批次事务提交，重复的相同步骤幂等处理，冲突或循环引用拒绝整批。400 表示数据有误，401 表示密钥无效，413 表示请求过大，415 表示不支持的编码，503 表示暂时无法存储。

### REST 示例

```json
{
  "traceId": "7afc01554b1d40a6891fc187bc06e9c1",
  "agent": "订单助手",
  "version": "v1",
  "sessionId": "demo-orders",
  "sourceRunId": "order-run-7",
  "platform": "REST",
  "spans": [
    {
      "spanId": "ef842ddb97713042",
      "type": "agent",
      "name": "查询订单",
      "status": "success",
      "startMs": 1790000000000,
      "endMs": 1790000000100,
      "input": {"orderId": "demo-001"},
      "output": {"status": "已发货"}
    },
    {
      "spanId": "2a35f12d6a519a96",
      "parentSpanId": "ef842ddb97713042",
      "type": "tool",
      "name": "lookup",
      "status": "success",
      "startMs": 1790000000010,
      "endMs": 1790000000090,
      "events": [{"name": "cache_hit", "timeMs": 1790000000040}]
    }
  ]
}
```

- 步骤更新必须包含 traceId 和非空 spans。Trace ID 为 32 位非全零十六进制，Span ID 为 16 位非全零十六进制。根节点省略 parentSpanId。必填步骤字段为 spanId、type、name、status、startMs。时间使用 Unix 毫秒，可含小数。
- 运行中或暂停用 running、paused，省略 endMs。使用相同的 traceId 和 spanId 提交该步骤的新快照，保持 name、type、startMs 和 parentSpanId 不变。每次更新递增整数 revision，旧更新会被忽略。独立心跳请求体为 `{"traceId":"7afc01554b1d40a6891fc187bc06e9c1","heartbeat":true}`，只更新已存在且运行中的任务。
- 结束时增加 endMs，status 取 success、error、cancelled 或 unset。已结束的步骤不可改写，延迟到达的开始事件不会使其重新运行。步骤支持 input、output、model、inputTokens、outputTokens、totalTokens、costUsd、error、events、attributes 等字段。详见[校验规则](../lib/trace-store.ts)。
- 运行状态采用唯一根节点的执行状态。失败被父级恢复时，父级可以成功，子步骤仍保留异常。没有唯一根节点、缺失父节点、来源标记 partial 或 OTLP 报告丢弃步骤属性、事件、链接时标记链路不全。父节点到达后重新计算。结构完整不能证明所有操作均已采集。
- 耗时取最早开始至最晚结束，避免累加并行时间。Token 优先取每个分支最外层已上报的总量，其次取该步骤已知输入输出量的和。费用独立按相同分支逻辑汇总。未提供的指标留空。执行成功与评测通过分开统计。

### 已有 OpenTelemetry 埋点

为现有 Python TracerProvider 添加 HTTP 导出器，确保环境中已安装 `opentelemetry-sdk` 和 `opentelemetry-exporter-otlp-proto-http`。同一次调用选择一种采集方式，避免独立生成两条链路。

```python
import os
from opentelemetry.exporter.otlp.proto.http.trace_exporter import OTLPSpanExporter
from opentelemetry.sdk.trace.export import BatchSpanProcessor

exporter = OTLPSpanExporter(
    endpoint=os.environ["EVALKIT_ENDPOINT"].rstrip("/") + "/v1/traces",
    headers={"Authorization": "Bearer " + os.environ["EVALKIT_API_KEY"]},
)
provider.add_span_processor(BatchSpanProcessor(exporter))
```

按 OpenInference 的 `openinference.span.kind` 或 GenAI 的 `gen_ai.operation.name` 分类。导入 `service.name`、`service.version`、`session.id`、`gen_ai.agent.name`、`llm.model_name`、`gen_ai.usage.*`、`llm.token_count.*` 等属性。未设置 OTLP 状态时显示「已结束」。只接收 OTLP/HTTP Traces，不接收 gRPC、Metrics 或 Logs。协议依据 [OTLP 规范](https://opentelemetry.io/docs/specs/otlp/)。

## 存储与隐私

- `ek_trace_keys` 保存项目密钥摘要和末八位。`ek_traces` 按项目和 Trace ID 保存摘要及步骤 JSONB，计入存储管理中的 PostgreSQL 用量。列表只查摘要，详情读取整条链路。原有实验、执行轨迹、归档与评分模型不变。运行记录尚未纳入实验自动归档，需关注磁盘使用量和备份。
- `ek_dify` 按项目保存 Dify 服务地址、采集选项和加密的应用密钥。备份需同时保存数据库和项目的 `.master` 文件。默认不保存节点输入输出和异常原文。
- SDK 默认关闭输入输出采集。显式开启内容采集前，请确认已完成脱敏。已有 OTLP、REST 输入由发送端控制。接收端会遮蔽常用结构化凭据字段和可识别的密钥格式，无法识别所有自由文本中的业务信息。导出文件与数据库包含已采集的原文，请妥善存放。
- SDK 和接收端识别常见驼峰字段以及由点、下划线、短横线分隔的凭据字段。运行详情和从该页面导出的 JSON 也会过滤历史步骤。升级不会批量改写数据库、备份或先前导出的文件。

## 验证

1. 在仓库根目录执行 `python -m unittest discover -s sdk/python/tests`、`npm run typecheck` 与 `npm test`。
2. 完成 `npm run build` 后执行 `npm run test:browser -- --traces`。浏览器测试使用本机 Chrome、Playwright 和临时项目。可用 `EVAL_PYTHON` 指定解释器，设置 `EVALKIT_TEST_OTLP=1` 可同时验证官方 Python 导出器的 gzip Protobuf 上报。将 `EVALKIT_FRAMEWORK_PYTHON` 指向安装两个框架的 Python 解释器，可额外验证真实框架运行中和结束后的界面。Dify 用本机模拟日志和 SSE 服务验证，不需要线上密钥。

## 在线质量

v1.2 可以对新运行启用[在线质量评测](./online-evaluation.md)。建议在根步骤的 attributes 指定 environment、scenario 和 origin。对需要成功回执的工具明确上报真实结果，发送工具的尝试和业务送达分开记录。旧版 SDK 仍可采集。反馈需独立的反馈密钥，既有 Trace 密钥只允许写入运行。

## 为轨迹评测采集工具证据

仅将真实工具步骤标记为 `tool`，保留唯一 Span ID、开始时间、结束时间和明确状态。授权与写入需要同一个脱敏业务键。仅在可信同一时钟和采集范围完整时勾选对应声明。无须采集内部推理。参考[接入步骤](./trajectory-evaluation.md)与[Python 示例](../sdk/python/examples/trajectory.py)。
