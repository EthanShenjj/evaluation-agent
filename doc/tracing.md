# EvalKit 本机采集与回归指南

## 运行和升级

在仓库根目录执行以下命令。已有项目升级前先备份本机存储和凭据。无须清空数据库。启动应用可能恢复原有自动执行计划，请先确认本机连接和工具权限。

```sh
npm ci
npm run storage:up
npm run storage:verify
npm run dev
```

打开 http://127.0.0.1:3000 ，切换至 **本地项目 → 执行轨迹 → 采集轨迹**。首次进入默认展示示例项目。采集独立于评测运行，上报本身不调用 Agent 或 Judge。选择「实验轨迹」查看实验内的执行记录。

## 两分钟试用

在另一个终端从仓库根目录运行。Python 3.9+ SDK 只使用标准库。

```sh
export PYTHONPATH="$PWD/sdk/python"
python3 -m evalkit capture --agent shop --version v1 --environment test --name checkout --input '查询补货时间' -- python3 -c 'print("ok")'
```

点击「刷新」并打开 checkout 查看节点。若要生成多层级执行树，给命令中的实际业务函数加上 SDK。CLI 向子进程传递 `EVALKIT_TRACE_ID` 和 `EVALKIT_PARENT_SPAN_ID`，两个 SDK 均可读取。未插桩程序只记录进程级节点、耗时与退出状态。

## Python SDK

可用 `python3 -m pip install ./sdk/python` 在项目虚拟环境安装，随后也可以直接调用 `evalkit`。以下代码可保存为 `shop.py` 并执行 `python3 shop.py`。

```python
from evalkit import Client

client = Client("shop", "v1", "test", strict=True)

@client.observe(kind="tool")
def lookup(sku):
    return {"days": 3}

@client.observe("estimate", kind="agent")
def estimate(sku):
    return lookup(sku)["days"]

with client.span("reorder", input="查询补货时间") as root:
    root["output"] = {"days": estimate("A01")}
    root["attributes"] = {"source": "example"}
```

装饰器支持普通函数和 async 函数。异步上下文使用 `async with client.async_span("chat", "llm", input=prompt) as span`。将此节点自身的 Token 和美元费用分别写入 `span["tokens"]` 和 `span["cost"]`，不要在父节点重复计入子节点用量。手动批量上传使用 `client.send(spans)`。

## TypeScript SDK

支持 Node.js 20+。在仓库根目录执行 `npm run sdk:build` 生成 CommonJS 和类型声明。其他项目可以使用 `npm install /绝对路径/sdk/typescript` 引入本地构建，也可在 sdk/typescript 中执行 `npm pack` 后安装生成的 tgz。

```ts
import { Client } from "@evalkit/local";

const client = new Client({ agent: "shop", version: "v1", environment: "test" });
const lookup = client.observe("lookup", "tool", async (sku: string) => ({ sku, days: 3 }));

async function main() {
  await client.span("reorder", "agent", "查询补货时间", async () => {
    const result = await lookup("A01");
    return client.span("summarize", "llm", result, metrics => {
      metrics.tokens = 15;
      metrics.cost = 0.0002;
      return { answer: result.days };
    });
  });
}
main().catch(console.error);
```

在同一个 Client 上调用，嵌套和并行操作会继承当前上下文。包装后的函数返回 Promise，请等待调用完成。手动批量上报使用 `await client.send(spans)`。

两个 SDK 的构造参数均优先于环境变量。默认值为 `EVALKIT_URL=http://127.0.0.1:3000`、`EVALKIT_SPACE=local`、`EVALKIT_VERSION=v1`、`EVALKIT_ENV=test`。建议设置 `EVALKIT_AGENT` 与注册名称保持一致。通过 SDK 采集时，每个节点结束后发送一次，默认超时 5 秒。失败会输出警告，开启 strict 后向调用方报告发送失败。业务函数抛出的异常仍会传回调用者。

自建项目使用 `GET /api/projects` 返回的 `space`，格式为 `p-` 加 UUID。可在项目下拉菜单的「重命名项目」查看该标识。Python 与 TypeScript SDK 可设置 `EVALKIT_SPACE` 或构造参数 `space`，Python CLI 支持 `evalkit --space 项目标识 upload spans.jsonl`。HTTP 与 OTLP 端点可追加 `?space=项目标识`。省略时兼容旧客户端并使用 `local`，空值、重复参数、未知项目均会被拒绝。

**隐私**　自动采集默认包含输入输出，可用 Python `capture_io=False` 或 TypeScript `captureIO:false` 关闭。字符串可能截断，异常默认只记录类型。服务端在新节点入库前遮盖常见密钥和凭据，用项目内稳定的代号替换部分个人信息。旧记录不会被批量重写。自由文本或位置参数中的敏感数据仍可能漏检，发送前请自行检查。使用本机回环地址，不要将接口代理到公网。

## CLI 与本地 Runner

- `evalkit capture -- COMMAND [ARGS...]` 保留子进程退出码。默认不上传参数、标准输入或终端输出。可显式指定 `--input`，或在 `--` 前加 `--capture-io`，同时保存 stdout、stderr 的前 32000 字节。建议只对无敏感信息的非交互脚本开启。
- `evalkit upload spans.jsonl` 逐行导入一个节点或一个含 spans 数组的对象。省略文件时从 stdin 读取，适合本机工具的完成回调。每行独立提交。
- `evalkit run request.json` 或 `evalkit run -` 调用本机运行中的 EvalKit 引擎，等待并输出报告摘要。支持 [run、batch、retry 请求](./technical.md#http-接口)。退出码 0 表示所有尝试通过，1 表示存在失败，2 表示输入或请求错误。真实调用、重试和 Judge 可能产生外部费用或业务操作。
- 全局选项放在子命令之前，例如 `evalkit --url http://127.0.0.1:3176 --space demo upload data.jsonl`。

## HTTP 和 OpenTelemetry

`POST /api/traces?space=local` 接收 application/json，允许同一批中包含多个 Trace。可以直接执行下面的请求。

```sh
curl -f http://127.0.0.1:3000/api/traces -H 'Content-Type: application/json' -d '{
  "spans": [
    {"traceId":"ff00112233445566778899aabbccddee","spanId":"0102030405060708","name":"reorder","kind":"agent","agent":"shop","version":"v1","environment":"test","startTime":1780000000000,"endTime":1780000000400,"input":"查询补货时间","output":{"days":3}},
    {"traceId":"ff00112233445566778899aabbccddee","spanId":"1112131415161718","parentSpanId":"0102030405060708","kind":"tool","name":"lookup","startTime":1780000000100,"endTime":1780000000360,"status":"ok","input":{"sku":"A01"},"output":{"days":3}}
  ]
}'
```

| 字段 | 约定 |
| --- | --- |
| traceId、spanId、parentSpanId | Trace ID 为 32 位十六进制，节点 ID 为 16 位，均不可全零。根节点省略父 ID |
| name、startTime、endTime | 必填。Unix 毫秒，允许小数，结束不得早于开始 |
| kind、status | agent、llm、tool、retriever、chain、other。状态为 ok、error、unset |
| input、output、attributes | 输入和输出可用任意 JSON 值，属性为键值对象 |
| agent、version、environment、error、tokens、cost | 均可选。按根节点名称、版本和环境匹配 Agent。各节点的 tokens 和 cost 求和 |

响应包括 accepted、duplicates、traceIds。支持乱序和重复请求，同项目同 ID 内容不同、形成环或深度超过 128 层时整批回滚。单请求最多 1000 个节点，压缩前后各限 4 MiB。单条合并轨迹上限 2000 个节点及 8 MiB。缺失父节点的分支暂时独立展示。

- `GET /api/traces?space=local` 返回 items 和 more。每页 30 条，按最近接收顺序排列。支持 offset、q、environment、agent、version、failed 过滤。
- `GET /api/traces?space=local&id=TRACE_ID` 返回 summary 和 spans。独立采集的轨迹默认保存在 PostgreSQL 的 ek_traces 表。在[存储管理](./storage.md)开启独立采集归档后，到期节点将移到对象存储，仍可使用此接口读取。
- [OTLP/HTTP](https://opentelemetry.io/docs/specs/otlp/#otlphttp) 使用 `POST /v1/traces`，支持 application/x-protobuf、application/json 和 gzip。设置 `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT=http://127.0.0.1:3000/v1/traces` 以及 `OTEL_EXPORTER_OTLP_TRACES_PROTOCOL=http/protobuf`。只接收 HTTP Trace 信号，不提供 gRPC。提取资源和节点属性、状态、纳秒时间、service.name、service.version、deployment.environment.name、gen_ai.operation.name、gen_ai.usage.*、input.value 和 output.value 等。事件和 links 等额外字段暂不保留。

## 从采集到回归

1. 在「Agent 管理」注册名称、版本和环境，分别绑定对应连接。旧记录按测试环境处理。登记生产环境不会限制外部工具权限。
2. 新建基准集，按需勾选「自动收集」。旧集合可在「类型与收集设置」保存新版本。历史报告和计划仍指向原版本。
3. 在「采集轨迹」按 Agent 或环境过滤，点开一条记录，选择执行树节点，再点「转为评测用例」。检查输入，填写正确预期和工具规则。保存时记录来源 Trace ID 和 Span ID。
4. 运行实验。导入记录或 HTTP Agent 返回的结果可用同一 Trace 的 spans 数组代替扁平 trace，保留 outcome 和原有执行指标。工具节点参与评分，若同时传入两种轨迹，按工具名称和成功状态合并相同次数的调用。失败的根 Agent 会计为执行异常。实验中可直接打开节点树，老数据沿用原有工具列表。
5. 在报告点击「失败加入错题集」，或使用自动收集。自动收集按源评测集快照与用例 ID 去重，保留原始预期，记录首次收集的报告 ID。错题集不会递归收集自身。已有数据不会被追溯修改。
6. 进入错题集，点「加入回归集」，勾选用例并选择目标或新建集合。重复 ID 会阻止覆盖。再用相同回归集版本运行多版本实验。JSON 保留来源信息，现有 Excel 模板只交换用例和规则。

## 验证命令

```sh
npm run typecheck
npm test
npm run build
npm run test:browser -- --tracing
```

测试需要本地存储。浏览器测试还需要 Python Playwright 和 Chrome。若已安装 Python 的 OpenTelemetry SDK 与 OTLP HTTP exporter，可用 `EVALKIT_TEST_OTLP=1 npm run test:browser -- --tracing` 验证真实导出器。
