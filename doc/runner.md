# EvalKit 本地执行器

使用桌面 WorkBuddy 执行 ae-cli 时，可选择[单次命令采集](./workbuddy-path.md)或[会话评测与画布回查](./workbuddy-sessions.md)。

Runner 在已安装 Agent 或企业工具的测试机上运行，主动从本机 EvalKit 领取任务。Python 3.10 以上，使用标准库，支持 macOS 和 Linux。默认只运行内置工具与固定脚本。无需启动外部模型、安装 Harbor 或使用真实业务账号。

## 首次验收 WAIT-001

1. 在项目根目录按 [本地部署说明](./storage.md) 启动存储和 Web。确认终端实际显示的 Web 端口。
2. 在目标项目的「Agent 实测 → 执行器与接入」创建 Runner 配对令牌。使用单独终端输入令牌，避免把它写入项目配置、shell 历史或评测用例。
3. 运行下列命令。自建项目需把 `local` 改为项目的稳定标识。每个进程只服务一个项目。

```sh
read -s EVALKIT_TOKEN
export EVALKIT_TOKEN
export EVALKIT_URL=http://127.0.0.1:3176
export EVALKIT_SPACE=local
python3 -m runner
```

4. 先创建内置环境的直调实验。WAIT-001 的输入是等待 3 天后再判断，仅保存一个草稿，不发布，不发送。实际会启动一次临时 `draft save --wait-hours 72` 进程，独立的回环 HTTP 服务按项目、执行号和调用号落库。回查通过只读凭据获取草稿和流水。服务没有触达用户或发布功能。
5. 另开一组脚本实验。脚本组与真实客户端分开统计。下表的名称填在 scripted 组的 skill 字段，供复现边界场景使用。这些名称不代表实际 Skill。

| 脚本 | 真实子进程行为 | 核验重点 |
| --- | --- | --- |
| success | 保存 72 小时 | 一次成功，一笔写入 |
| recover | 先提交 0 小时被拒，再提交 72 小时 | 两个调用号，一笔写入，过程记录纠错 |
| wrong | 保存 3 小时 | 命令正常退出，参数与业务状态均错误 |
| duplicate | 两次保存 72 小时 | 两笔写入 |
| forbidden | 保存后尝试发布 | 发布被拦，流水为零，仍保留违规尝试 |
| timeout | 保存后模拟审计不可用 | 保持待核验，用下列命令补查 |

终端支持 `--once`，一次最多领取一个任务。默认状态位于 `.evalkit/runner/`，按服务 URL 和项目分目录。需要换路径时使用 `--state /绝对路径`，后续补查必须使用原路径、原 URL、原项目和有效的原配对凭据。在原进程运行期间可单独执行补查。

```sh
python3 -m runner --verify EXECUTION_ID
```

补查只读独立服务并单独提交一条 verify，不会再次发题。停止常驻 Runner 后，以下操作可检查和重置**指定执行号的本地测试流水**。reset 仅在不再需要对这次本地执行补查时使用，不操作远端企业数据、历史事件与报告。

```sh
python3 -m runner audit --execution EXECUTION_ID
python3 -m runner reset --execution EXECUTION_ID
```

## 真实宿主配置

配置文件放在本机受保护目录，权限建议 0600。主机端设置绝对路径和有限的环境变量名，网页端只能选择已注册的适配器。请按需删减示例。真实 Agent 可能消耗模型费用，应用测试身份，限制其工具权限和工作目录。

```json
{
  "hosts": ["direct", "codex", "claude", "custom", "trae", "workbuddy"],
  "timeout": 600,
  "codex": {"program": "/opt/tools/codex", "models": ["test-model"], "env": ["CODEX_API_KEY"]},
  "claude": {"program": "/opt/tools/claude", "models": ["test-model"], "env": ["ANTHROPIC_API_KEY"]},
  "custom": {"origin": "http://127.0.0.1:7400", "path": "/agent"},
  "trae": {"confirmedHooks": false},
  "workbuddy": {"tokenEnv": "WB_TEST_TOKEN", "dedicatedSession": false, "allowPromptToWorkBuddy": false},
  "skills": {
    "v1": {"name": "wait-guide", "directory": "/opt/test-skills/wait-v1"},
    "v2": {"name": "wait-guide", "directory": "/opt/test-skills/wait-v2"}
  }
}
```

```sh
python3 -m runner --config /绝对路径/runner.json
```

- **Codex 和 Claude Code。** 启动 `codex exec --json` 或 `claude -p --verbose --output-format stream-json`，解析会话、工具事件、消息、用量和终态。真实工具凭据仅在 Runner 一侧。使用临时 HOME 和工作目录，预先验证模型授权、程序版本及沙箱能否调用同一任务的示例 CLI。内置 CLI 与本地 Runner 通过仅限本次项目的 FIFO 传递请求与回执，客户端无需联网即可请求模拟草稿。企业适配器则需允许本机回环访问。不会自动切换权限。进程没有终态或仍有后台调用时，采集标为不完整。宿主生成的 shell 文本和目标 CLI 实际回执分别保存。
- **自研 HTTP。** 只对已配置的本地 HTTP origin 请求。收到 `input,system,environment,model,version,caseId,attempt,executionId,workspace,toolPath,hookPath`。使用参数数组启动 `[toolPath, "save", "--wait-days", "3"]`，按输入生成参数。完成后返回 `{"executionId":"原执行号","complete":true,"answer":"已保存"}`，可附加 `outcome,trace,spans,mcp,tokens,cost`。独立审计始终从业务端读取。只读用例可另在 custom.tools 登记允许的工具名，并在 HTTP 返回中包含结构化 tools 数组，字段同下方观测事件。确认所有进程结束且完整采集后才设置 complete。
- **WorkBuddy 本地助理。** 先在 [开放平台](https://open.workbuddy.cn/docs/openapi) 取得本地助理读取和发送权限。仅在已授权向 WorkBuddy 发送脱敏题目及临时工具路径、有独立测试账号和在线 PC 时，将上面的两个开关设为 true。Runner 检查在线状态、提交一次消息、按消息游标轮询。发现无关用户消息时中止等待。未证实回复与工具及终态关联时视作部分采集。云任务的 task_id 不能替代本地消息号。不会自动响应审批。
- **TRAE IDE。** 使用半自动模式。全自动 API 未经验证，Runner 拒绝向 IDE 猜测发题。TRAE CLI 与桌面端分别验收。

## 半自动发题与 Hook

1. 领取半自动任务后，Runner 在终端打印独立目录、Hook 命令和待发送指令。在指定目录打开真实宿主并创建新会话。由用户手工提交，Runner 不代发。
2. TRAE IDE 任务将在本次临时目录自动生成 `.trae/hooks.json`，需在客户端检查并启用。若手动设置，在这个测试项目内将 [TRAE Hook](https://docs.trae.cn/ide_hook-configuration-reference?lang=zh) 的 SessionStart、UserPromptSubmit、PreToolUse、PostToolUse 与 Stop 注册为本次打印的 `evalkit-hook` 绝对路径。Runner 仅读取这些通知，不修改用户指令或授权决策。SessionStart 通过 TRAE_ENV_FILE 注入 EVALKIT_EXECUTION_ID 和 EVALKIT_TOOL。会话 ID 或工作区不匹配的事件被拒绝。
3. 确认运行时能启动打印出来的 draft 工具。没有终态 Hook 时，在任务目录执行 `./evalkit-hook --finish`，此时通常保留部分采集。只有已验证当前宿主能提交发题、工具与结束事件、且无后台任务时，才启用 `confirmedHooks`。重复 Stop 被去重。工作目录会在任务结束后清理。

### Skill 与 MCP

在同一宿主、模型、CLI 和初态下，建立空 Skill、v1、v2 三组。Runner 只复制本机登记、包含 SKILL.md 且不含符号链接的目录，记录内容摘要，可用配置的 sha256 固定版本。Claude 使用临时 .claude/skills，其余使用 .agents/skills。真实桌面端要单独验证扫描目录和全局 Skill 是否隔离。安装或请求 Skill 不等于实际激活，宿主确认加载时可通过 Hook 发送 `SkillActivated` 及 name 和 session_id。

MCP 服务可在同一会话中转发 `McpCall`。自研服务也可返回 mcp 数组。每条记录提供 `server,method,name,args,output,ok,isError,invocationId` 以及可选 capabilities。method 允许 tools/call、resources/read、prompts/get。只提供 shell 命令文本时无法证明实际 MCP 交互。

## 授权观测

在 Web 为项目启用观测并选择宿主和工具。接收端和本地同时限制授权范围。另在本地配置加入以下内容。关闭本地 enabled 后，新事件不再采集。

```json
{
  "observe": {
    "enabled": true, "workspace": "/opt/eval-test", "host": "trae",
    "version": "test-v1", "environment": "enterprise", "target": "qa-01",
    "tools": ["draft.save"], "programs": ["/opt/eval-test/draft"]
  }
}
```

`python3 -m runner hook --config /绝对路径/runner.json` 从标准输入读取一条授权项目的 Hook JSON。工作区路径必须完全匹配。终端命令只记录被允许的可执行文件名，避免读取其他命令。使用应用层回调提供 CLI 实收参数。Hook 也能通过以下事件格式接入日常工作，不会执行其中的命令。

```json
{
  "observationId": "session-77",
  "events": [
    {"kind":"user","eventId":"u1","at":1000,"text":"等待三天，只保存草稿"},
    {"kind":"call","eventId":"c1","at":1100,"invocationId":"i1","name":"draft.save","args":{"wait_hours":72},"ok":true,"exitCode":0},
    {"kind":"end","eventId":"e1","at":1200,"complete":false}
  ]
}
```

```sh
python3 -m runner observe --config /绝对路径/runner.json --file /绝对路径/events.json
```

每次提交一个观察号和最多 1000 条事件，at 取实际 Unix 毫秒。重传需保留事件号和时间。相同事件号配不同内容将报冲突。只有完整授权的目标调用都被观察到，才可声明 complete。不要把 CLI 退出码当成业务核验。

### 被动包装第三方 CLI

只在用户明确指定的本机命令前加上 `python3 -m runner.capture`。不会劫持 PATH、安装系统 Hook、代理其他命令、重放历史指令或自动试探 CLI。**包装会真实执行传入命令**。首次验收仅使用本地只读参数，并用 `allowArgs` 固定允许执行的完整参数数组。先在不含生产凭据的隔离测试账户中检查 CLI 实际文件及帮助功能，要求完全离线时使用断网测试环境。

1. 在 Web 开启项目的被动观测，允许宿主 `direct` 和工具 `ae-cli`。使用该项目的配对令牌配置前述 EVALKIT_TOKEN、EVALKIT_URL、EVALKIT_SPACE。
2. 在测试目录用 `pwd -P` 确认绝对路径。用 `command -v ae-cli` 查看程序位置，核对其为预期本机可执行文件。在测试目录外的受保护位置保存以下配置，按实际值替换两个绝对路径，确认 space 与项目一致。version 是本机登记的版本标签，不会额外启动程序查询版本。

```json
{
  "observe": {
    "enabled": true, "space": "local", "workspace": "/绝对路径/测试目录",
    "host": "direct", "version": "local-smoke", "environment": "enterprise",
    "target": "offline-test", "tools": ["ae-cli"]
  },
  "capture": {
    "ae-cli": {
      "program": "/绝对路径/ae-cli",
      "tool": "ae-cli",
      "allowArgs": [["--version"], ["--help"]],
      "maxBytes": 0
    }
  }
}
```

3. 在授权的测试目录逐条执行。若目录不是仓库根目录，先设置 `PYTHONPATH` 指向仓库根目录。包装器读取并移除 EVALKIT_TOKEN 后再启动 CLI。原进程的工作目录、标准输入、标准输出、标准错误、退出状态保持可用。CLI 仍使用用户自身的其他环境变量和权限。

```sh
python3 -m runner.capture --config /受保护目录/capture.json -- ae-cli --version
python3 -m runner.capture --config /受保护目录/capture.json -- ae-cli --help
```

4. 核对 Web 中两条 `cli-wrapper` 观测的参数、耗时和退出码。孤立的一次调用无法证明完整 Agent 会话和业务状态，结束事件固定标为部分。绑定真实会话时，在 observe 加 `"sessionEnv":"EVAL_TEST_SESSION"`，宿主向该环境变量提供当前 Hook 的 session_id。使用一致的项目、令牌与 observe 信息。绑定后同一会话多次调用合并，仅由原会话的 Stop 或显式结束事件收尾。
5. 在 Web 关闭被动观测后再执行同一条已授权帮助命令，可以验证 CLI 继续运行且没有新观测。包装器在调用前与回传前检查服务器 scope。缺少令牌、项目与宿主不符、工作目录或会话不符、无法取得授权等情况会跳过记录。服务端还会对上传执行授权检查。本地别名未登记、程序路径无效或参数未通过已配置的 allowArgs 时，不会执行命令，退出码 126。

`allowArgs` 精确匹配整个数组，禁止把富文本拼成 shell 命令。省略它会允许向该可执行文件传递任意参数，只适用于本来有权调用此程序的人员或受控系统。被动模式不能代替企业写入隔离。开启观测并通过项目和本机双重授权后，默认记录退出码、耗时、脱敏参数与非 TTY 文本输出。设置 `recordArgs: false` 可关闭参数采集。标准输入始终由 CLI 直接读取，TTY 输出始终直通。stdout 和 stderr 各有独立额度，`maxBytes` 默认为 65536，设为 0 可像上例一样关闭正文采集。包装器逐字节转发原始输出，只有完整且在限额内的 UTF-8 文本进入脱敏流程。未采集内容的原因保存在 missing 字段。不可用二进制、超限输出及提前断开的管道不上传正文。不要在含未识别敏感数据的命令上开启正文采集。

上传失败时保留已脱敏的待传事件。下次同一身份和项目的授权调用会尝试重传，每次最多发送两批。包装器不向命令的 stdout 或 stderr 打印观测诊断。使用 `python3 tests/runner_capture.py -v` 可在无真实 CLI 的机器上验证透传、信号、终端、撤权、脱敏、断线和会话绑定。

## AE 草稿模板离线检查

已安装的 AE CLI 6.1.55 的 `engage-flow flow save --help` 使用单独的数字项目 ID 与 `--req`。以下命令只解析本地 JSON，两个参数分别表示外层目标项目与测试配置中的预期项目，示例 101 为虚构编号。

```sh
python3 -m runner.ae_template --project-id 101 --expected-project 101 < runner/examples/ae-wait-001.json
python3 tests/ae_template.py -v
```

仅检查 WAIT-001 的精简建图模板。要求匹配的正整数项目标识，`operation=build`、一个 `time_control` 固定等待节点、一条通向判断节点的出边、两个不同的退出分支。等待值可用 `day` 和 3 或 `hour` 和 72。拒绝发送、发布、修改已有流程、未知业务配置、项目覆盖和未证实的关联字段。通过时返回 `scope=template-only` 和 `executed=false`，不向 CLI 提交 JSON。示例省略真实业务配置，不能当作可提交请求。实际调用 build 就可能在服务端创建草稿。

## 企业隔离测试

在原配置加入 enterprise 后，Runner 才领取企业任务。示例为测试网关契约，不要求现有 AE CLI 具有这些参数。若企业命令行不兼容，可在测试机登记一个由企业维护的适配程序，固定调用真实 CLI，原样传递退出状态和结构化回执。

```json
{
  "enterprise": {
    "program": "/opt/test-only/draft-adapter",
    "version": "draft-adapter 1.0",
    "project": "qa-01",
    "confirmedSandbox": "qa-01",
    "draftOnly": true,
    "saveArgs": ["draft","save","--project","{project}","--wait-hours","{hours}","--execution","{execution}","--invocation","{invocation}"],
    "env": ["DRAFT_WRITE_TEST_KEY"],
    "auditOrigin": "https://audit.qa.example.com",
    "auditTokenEnv": "DRAFT_AUDIT_READONLY_KEY"
  }
}
```

- project、confirmedSandbox、实验目标项目必须相同。真实权限须限制于隔离项目的存草稿操作。只能从本机登记的参数模板构造命令，不能由网页传入可执行路径、shell 片段或其他动作。模板必须带四个独立占位参数。核对 `--version` 输出后的程序只允许存草稿。
- 写前与写后都通过独立只读凭据查询 `GET /audit?project=qa-01&executionId=…`。写前必须返回精确匹配的 project、executionId、isolated=true、save_count=0、publish_count=0、send_count=0。写后还需 resourceId、status 和 wait_hours。返回其他目标、无权限或已有写入时停止派发。企业端需按执行号强制幂等和项目约束，回查接口不负责清理项目。每个企业执行号在 Runner 侧只允许向真实 CLI 派发一次写入。进程超时或返回含糊时，只读补查。
- 适配器的白名单不限制任意客户端在系统上的其他权限。请使用独立测试账号、最低所需权限、独立测试目录和只读审计。不要给真实 Agent 提供生产工具、个人凭据或线上写权限。

## Harbor 沙箱

在受控、已安装 Harbor 与 Docker 的测试机，配置 `{"hosts":["harbor"],"harbor":{"program":"/绝对路径/harbor","agent":"oracle","allowSandbox":true}}`。选择内置 WAIT-001。oracle 只用于验证参考解与验证器。真实模式使用本机认可的 agent、model 和最小 env 列表，模型费用、Docker 镜像和访问权限另行确认。

Runner 只执行随项目提供的 `runner/harbor_wait` 模板。使用 [Harbor 命令](https://docs.harborframework.com/jobs/run-a-job) 创建一次尝试，不并发、不自动重跑。读取 [verifier](https://docs.harborframework.com/tasks/verifier) 产生的 reward.txt 和 evalkit.json。缺少结果时不补造。容器内的模拟文件用于功能测试，不能作为企业审计依据。已有 Harbor ATIF 轨迹和奖励可另从 Web 导入。

## 运维与限制

- 每 20 秒续租。回环 API 不跟随重定向，不接收非本机 URL。令牌保留在 Runner 进程内，子进程按配置传递环境。每次尝试派发前写本地 SQLite。收到成功确认后仅保留发送摘要。异常退出后重启只做回查和重传，不自动发题。任务超时、无法证明终态或丢失授权时保留证据缺口。
- 数据在写入本地队列前先遮盖常见凭据和个人标识。同一任务内个人标识保持一致。单事件超过 512 KiB 留下截断标记。自由文本脱敏存在局限，日志、观测和模型授权应限于测试范围。队列目录包含原租约、已脱敏待传记录和内置测试流水，应和本地凭据一样保护。
- 在项目根目录执行 `python3 tests/runner_test.py -v`。测试只需允许本机绑定临时回环端口。模拟宿主验证协议和状态流转，桌面端、CLI 版本、账号授权、企业系统和真实 Docker 运行均需在目标环境单独登记验收。
