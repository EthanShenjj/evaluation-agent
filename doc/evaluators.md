# 专项评测与项目评审授权

## 在本机运行

项目初始为纯规则模式。原有确定性业务检查与 MCP 请求检查均可本地运行。若在实验中启用专项评测，EvalKit 会另外尝试调用独立 Python 进程。默认解释器为项目根目录下的 `.evalkit/evaluators/bin/python`，Windows 对应 `Scripts/python.exe`。以下命令在仓库根目录执行。

```sh
uv venv --python 3.11 .evalkit/evaluators
uv pip install --python .evalkit/evaluators/bin/python -r evaluators/requirements.lock
npm run storage:up
npm run dev
```

锁文件记录在 macOS 和 Python 3.11 上验证的依赖。其他平台可用 `evaluators/requirements.txt` 安装固定版本的 DeepEval 及平台适配依赖。使用自备环境时，启动应用前设置 `EVALKIT_DEEPEVAL_PYTHON` 为 Python 解释器的绝对路径。运行时不自动安装依赖。解释器不存在或版本不匹配时，报告中显示跳过原因。

## 授权步骤

1. 在“模型连接”添加 Chat Completions 兼容接口。使用本地服务时指定回环地址。企业私有或公有云接口使用 HTTPS，确认接收端及其数据处理约定。
2. 打开“评分器”的“项目评审策略”，选择方式和连接。私有和公有云由项目使用者按实际部署声明，软件无法推断外部服务的数据流向。
3. 勾选指标和允许发送的字段。展开预览可核对字段类别和脱敏示例。预览本身不会请求模型。确认后保存，返回新的策略版本。
4. 原有实验需要选择同一连接的评分标准。专项实验的模型指标按授权运行，工具与参数的确定性对照无需模型。完成后刷新评审页，可查看最近 15 次请求的模型、字段类别、提交版本、实际发送版本、令牌数与耗时。
5. 点击“停用模型评审”后，后续请求会被阻止，已经发出的请求仍可能结束。该策略仅管控评审请求。主动发送到被测 Agent 的任务与连接探测属于不同操作。

| 指标 | 必需字段 | 可选字段 |
| --- | --- | --- |
| 原有评分标准 | 用户需求、实际结果、标准和权重 | 参考答案、预期与比较条件、工具名称及状态、参数、返回值 |
| 参数语义 | 用户需求、工具名称、参数 | 无 |
| 任务完成度与步骤效率 | 用户需求、实际回复、工具名称及状态、参数、返回值 | 无 |
| 工具与参数确定性对照 | 在本机比较指定工具与实际调用 | 不发模型请求 |

原有即时运行、流式运行、队列、计划及失败重试都在发题前验证授权。新提交的请求和报告保留策略修订号。计划按保存时的修订号执行。升级前已有的模型评审任务若缺少授权版本，需要重新提交实验或重新保存计划；旧报告仍可阅读。授权收紧时，只发送当前、提交时与指标要求三者都允许的字段。收紧后再放宽也不能超过提交时的最大授权。重新对已经采集的轨迹发起专项评分时，按新提交的范围重新检查。

每次评审请求发送前重新核对项目、接收方与授权版本，不自动切换模型。评审凭据只在服务端读取。审计表不保存完整提示词和模型原始回答。程序脱敏只能覆盖已知格式，在启用外部评审前应检查业务字段和自由文本中是否仍有不应发送的信息。

## DeepEval 的边界

`evaluators/worker.py` 固定使用 DeepEval 4.3.7，以 JSON 行和本机应用交换数据。每项指标在独立临时目录中运行。进程没有模型密钥，关闭遥测和 dotenv，使用 Python 审计钩子阻止直接网络连接。该措施不构成操作系统级沙箱，应仅安装可信依赖。

- [工具正确性](https://deepeval.com/docs/metrics-tool-correctness)会比较工具名和输入参数。多一次合法查询、重复创建、禁止发送被拦截等情形需要另看业务规则。报告中的浮点分数不直接作为业务通过标志。
- [参数语义](https://deepeval.com/docs/metrics-argument-correctness)只评估已采集且有参数的调用。缺失全部调用、采集不完整或工具标识冲突时跳过。
- [任务完成度](https://deepeval.com/docs/metrics-task-completion)和[步骤效率](https://deepeval.com/docs/metrics-step-efficiency)要求完整轨迹和回复。模型通过父进程请求，逐次校验项目策略。模型回包必须符合 JSON 约定。语义评价作为诊断记录，不替代独立的业务状态回查。

同一 Web 进程最多同时运行两个 Python 评审进程。每项输入最多 1 MiB，子进程最长 120 秒，每项最多发四次模型请求。未满足条件时保留规则结果和跳过或失败原因。费用由实际模型计费规则决定，界面使用返回的令牌用量，未提供用量的接口显示 0。

## MCP 与 Harbor

MCP 事件使用 `kind=mcp`，并提供 `server`、`method`、`name`、`invocationId`、`args`、`output`。支持 `tools/call`、`resources/read`、`prompts/get`。可带 `turnId`、`sessionId` 和 `capabilities` 快照，快照中的 `tools`、`resources`、`prompts` 为字符串或带名称的对象数组。请求按服务、会话、轮次、方法和调用标识去重。分别统计传输失败、工具返回错误、未知请求与有证据的成功请求。MCP 成功率不证明业务写入成功。

[Harbor ATIF](https://docs.harborframework.com/agents/atif) 导入时使用以下数据结构。示例中的字符串可直接替换为原始轨迹文件内容。命令行环境可将 `trajectory` 设置为完整的 JSON 对象或 JSONL 字符串。

```json
{
  "jobId": "isolation-test",
  "trialId": "trial-1",
  "trajectory": {
    "schema_version": "ATIF-v1.8",
    "steps": [
      {"step_id": 1, "source": "user", "message": "列出草稿"},
      {"step_id": 2, "source": "agent", "message": "没有可用的草稿"}
    ]
  },
  "rewardTxt": "0"
}
```

- ATIF v1 关联 `tool_call_id` 与 `source_call_id`。v2 读取合并过的 `trajectory.atif.jsonl`，多分支时只导入主轨迹并标为不完整。请先合并原始事件流。不会读取隐藏推理段，也不会追随外部文件引用。
- 相同作业与尝试只产生一个导入标识。重复导入前保持两者不变。[独立验证器](https://docs.harborframework.com/tasks/verifier)的 `rewardJson` 接受指标对象的 JSON 字符串，优先于单值字符串 `rewardTxt`。也可直接传 `reward` 数字或数值对象。零分和无验证结果分别保留。所得 `harborReward` 仅供核验，不会伪造业务项目或资源编号。

## 复验

```sh
node --import tsx --test tests/evaluators.test.ts tests/live.test.ts
```

测试使用临时项目、本机模拟服务和预置模型回复，不向实际模型或企业项目发请求。Python 指标测试在未安装独立环境且未指定解释器时跳过。安装后可复现实参正确、参数错误、业务状态不符、合法附加查询、重复写入、禁止发送六组结果。
