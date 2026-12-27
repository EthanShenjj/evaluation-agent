# EvalKit 技术说明 · v1.4

## 专家评测

沿用同源、本机的 `/api/evals?space=local` 或 `space=demo`。提交手动实验时，`enqueue` 可携带顶层 `expert` 配置，包含 `mode`、`standardId`、`reviewers`、可选的 `arbiter`、`sample` 与 `count`。服务端在入队及写入报告时分别验证分配。报告和对应任务在同一个数据库事务中发布。独立标准不随 Judge 或用例的修改而变更。见[配置与统计](../lib/expert.ts)和[队列](../lib/jobs.ts)。

| 操作 | 参数与限制 |
| --- | --- |
| GET `expertBoard`、`expertProgress` | 作为 `view` 传入。后者按 `runId` 查询，进度统计不返回评审码和个人答案 |
| POST `expertPerson`、`expertRotate`、`expertStandard` | 作为 `type` 传入。生成个人码只返回一次，修订标准必须指定当前最新版本的 `previous` |
| POST `expertCreate`、`expertCancel` | 绑定原报告及样本索引。取消只适用于未结束的任务 |
| POST `expertInbox`、`expertItem`、`expertVote` | 请求体携带 `key`。服务端解析成员身份，按角色和进度返回下一条。提交时校验 `position`、`revision`、维度与理由，进度冲突返回 409 |
| GET `expertAnalysis`、POST `expertFreeze` | 只接受已结束且未取消的任务。分析按任务 `id` 查询。保存校准集后，可通过 `compare` 指定对比报告 ID |

[评审服务](../lib/expert-desk.ts)依次锁定凭据和任务行，写入草稿或终票，满足条件后在同一事务内完成状态迁移。盲评只读取题面、参考要求、输出和工具证据。仲裁额外读取不带成员信息的终票。管理端仍采用本机信任模型，独立入口不构成企业权限边界。

[分析服务](../lib/expert-store.ts)从固定版本的资产与已提交票计算结果。校准集关联不可再提交的任务，复用归档读取路径。跨报告对比要求评测集版本及 k 一致，逐条校验用例、尝试序号、输出、轨迹、采集元数据和执行错误。比较只读取已有评分。显式发起重评时使用导入实验的字段白名单，排除旧结论和评审信息。统计口径详见[操作指南](./expert-evaluation.md)。

## 轨迹评测

[规则与记录契约](../lib/trajectory.ts)使用版本 1。离线 [HTTP 与导入适配](../lib/trajectory-evidence.ts)只读取调用声明的结构化字段，在线适配只读取同一修订的工具 Span。离线入队与保存前做幂等裁剪，Judge 仍使用原字段白名单。管理接口 `POST /api/evals?space=local` 的 `previewTrajectory` 接收 `trajectory` 及一份 `record`，也可传 `runId` 和从 0 计的 `index`。只返回比较结果、调用引用与字段类型。

[匹配器](../lib/trajectory-match.ts)按工具分组。每层保留到达某次调用的最强可行前缀，每段只依赖相邻调用。对大候选集按首个等式分桶，同型异值明确排除，类型不同和缺失继续参与。每条规则预算 16,000 次跨步比较，保留确定违规。调用次数按上下界计算。离线列表只读轻量索引，逐条证据随对象归档。规则、绑定和算法写入实验口径，问题关联和发布复验均核对。

在线消费沿用原任务租约，采集请求内不计算轨迹。判定与 `q_facts` 在同一事务发布，重评期间旧结论不进入当前轨迹统计。后台空队列逐步降低轮询频率，最长 5 秒再查询一次，取到工作后恢复快速消费。维护任务仍保留原周期。详见[操作指南](./trajectory-evaluation.md)。

## 在线质量评测

[采集写入](../lib/trace-store.ts)在 Trace 同一事务保存首次接收时间、首次终态时间和修订。心跳及重复数据不会触发重评。[后台消费者](../lib/quality-worker.ts)用限时租约、源修订校验与 PostgreSQL 行锁处理补报，按初次接收时刻匹配不可变策略版，写入当前判定、历史证据与需重算的小时窗口。[在线统计](../lib/quality-stats.ts)共享过滤和分母定义。服务启动通过 [instrumentation.ts](../instrumentation.ts) 注册各任务，构建期间不执行。

模型使用独立的[在线评审协议与预算账本](../lib/quality-judge.ts)。只向已授权的对话连接送审配置的文本字段。未知发送保留占额。反馈由[专用写入端](../app/api/v1/feedback/route.ts)鉴权并精确关联。告警按[窗口规则](../lib/quality-alerts.ts)计算，投递状态独立于离线任务。管理端经 [quality-store](../lib/quality-store.ts) 连接本机同源 API，查询以 quality 前缀区分。参见[操作指南](./online-evaluation.md)。

## 线上问题转评测

[问题命令](../lib/issues.ts)复用本机同源 API。GET 视图为 `issues`、`issue`、`issueSources`、`issueVerification` 和 `issueCoverage`。POST 使用 `previewIssueCase`、`saveIssueDraft`、`commitIssueCase`、`runIssueVerification`、`retryIssueEvidence`、`resolveIssue`、`ignoreIssue` 与 `reopenIssue`。采集接口不提供这些动作。

同一项目的写操作在数据库事务内校验请求 ID 和内容、问题修订、来源摘要和目标版本。评测集写入与来源登记同时提交。手工与导入升版复用 `writeDataset`，仅从相邻版本复制经过内容比对的来源指针。正式验证调用现有 `prepare` 与 `enqueueJob`。队列保存报告时在同一事务绑定验证记录。后台[判定进程](../lib/issue-verifications.ts)用行锁及 60 秒租约领取已结束任务，检查归档和原始评分，读取异常按 5、30、120 秒重试。结案再次核实本轮最新候选和完整报告。详见[设计与接口](./v1.1-trace-to-eval-plan.md)。

[Agent 实时运行监控](./tracing.md) 支持 LangGraph、OpenAI Agents SDK、Dify 和自研 Python。升级后执行 `npm run storage:up` 增量创建采集密钥、链路和 Dify 连接表。原有评测接口与运行监控独立。

## 运行

使用 Node.js 20.19.5 和 npm 10 开发验证。框架为 Next.js 16 App Router、React 19 与严格模式 TypeScript，图表使用 Recharts，服务端请求用 Zod 校验。锁文件固定依赖版本。

```sh
npm ci
npm run storage:up
npm run storage:verify
npm run dev
# 浏览器访问 http://127.0.0.1:3000
```

本地部署使用 PostgreSQL 17 和兼容 S3 的 RustFS 1.1.0。Apple Silicon Mac 上脚本优先使用 Homebrew 的 postgresql@17。可用 `EVAL_PG_BIN` 指定数据库 bin 目录。首次启动自动下载并校验对应架构的 RustFS，其他平台请通过 `EVAL_RUSTFS_BIN` 指向已安装的可执行文件绝对路径。无需 Docker。

首次启动或从旧版升级先执行 `npm run storage:up` 安装队列、计划、通知与校准表。后台评测依赖常驻的 Next.js Node 进程、PostgreSQL 和 RustFS，不适用于请求结束即冻结的无服务器运行环境。

生产模式先运行 `npm run build`，再运行 `npm start`。端口冲突时追加 `-- --port 3176`。默认监听回环地址。存储依赖可写本地磁盘，请保留足够空间。

## 结构

```mermaid
flowchart LR
  UI[概览、实验与资产] --> API["/api/evals"]
  API --> Store[存储服务]
  Store --> PG[(PostgreSQL)]
  Store --> S3[(RustFS)]
  API --> Queue[PostgreSQL 任务队列]
  API --> Plans[执行计划]
  API --> Calibration[标注校准]
  Calibration --> Store
  Plans --> Queue
  Queue --> Worker[队列消费者]
  Worker --> Notices[结果通知]
  Notices --> Delivery[可选 Webhook 投递]
  Worker --> Input[真实调用、导入或模拟]
  Worker --> PG
  Input --> Eval[规则检查]
  Eval --> Judge[可选 LLM Judge]
  Judge --> Stats[合并判定与聚合]
  Stats --> Store
  Store --> UI
```

| 文件 | 职责 |
| --- | --- |
| app/page.tsx、shared.tsx | 工作区状态、页面导航、资产与公共组件 |
| app/monitor.tsx、trace-setup.tsx、dify-setup.tsx | 运行列表、状态更新、瀑布图和平台配置 |
| lib/ingest.ts、otlp.ts、trace-store.ts、traces.ts | 采集鉴权、OTLP 转换、分批合并、心跳和状态汇总 |
| lib/dify.ts | 工作流日志同步、事件流订阅与项目连接管理 |
| sdk/python/evalkit | 自研 Python 埋点、框架回调、流式事件和后台上报 |
| app/dashboard.tsx | 浏览器本地自然日划分、加权聚合、趋势与环图 |
| app/datasets.tsx、case-editor.tsx | 选集、搜索、用例增删改、冲突预览、导入导出 |
| lib/case-fields.ts | 可视化输入与 Excel 共享的类型转换、构造及合并逻辑 |
| lib/case-excel.ts | 按需加载 ExcelJS，在浏览器内生成或读取 .xlsx |
| app/forms.tsx、report.tsx | 执行配置、进度、复核、评分详情和基线对比 |
| app/experiments.tsx、comparison.tsx、progress.tsx | 实验选择、批次结果与重试确认 |
| app/queue.tsx | 任务状态轮询、进度展示、暂停恢复与停止确认 |
| instrumentation.ts、lib/jobs.ts | 服务启动、项目互斥、派发尝试、保存进度、处理中断 |
| lib/evaluation.ts | 同步接口和后台任务共用的资产检查、版本计划、执行、评审和报告生成 |
| lib/queue-schema.ts | 队列表与临时尝试表的增量建表语句 |
| lib/experiments.ts、report-excel.ts | 可比性与重试判定、逐用例对比、Excel 报告 |
| app/settings.tsx | 连接、密钥轮换及评分标准表单 |
| lib/providers.ts | HTTP Agent、对话模型、评审请求与结果校验 |
| app/plans.tsx、app/plan-fields.tsx | 计划列表、通知中心、定时和告警表单 |
| app/plan-history.tsx | 按计划回看任务、趋势图、条件分组和选择历史基线 |
| lib/plan-history.ts | 游标分页、批量读取报告摘要、基线归属和可比性校验 |
| lib/regression.ts | 五项指标、差值、回退判定和告警文案 |
| lib/planning.ts | 时间计算、阈值定义和共享数据类型 |
| lib/schedules.ts | 计划读写、到期扫描和入队事务 |
| lib/notifications.ts | 逐版本阈值判断、结果事件写入、Webhook 领取与重试 |
| lib/vault.ts | 服务端凭据和 Webhook 地址加解密 |
| app/api/evals/route.ts | 请求解析、响应与错误映射 |
| lib/engine.ts | 领域类型、输入校验、检查项、重复试验指标 |
| lib/examples.ts | 三套各十条样例、可重复的历史模拟数据 |
| lib/store.ts | 项目隔离、执行评分、人工复核 |
| lib/calibration.ts | 准入、按用例抽样、分组、原始矩阵和候选阈值试算 |
| lib/calibrations.ts、lib/calibration-schema.ts | 校准接口、分阶段字段裁剪、事务与增量表结构 |
| app/calibrations.tsx、app/calibration-*.tsx | 创建、独立标注、证据、分歧分析、预留验证及另存标准 |
| lib/storage.ts | PostgreSQL 事务、对象分段读写、完整性检查 |
| scripts/local.mjs、scripts/storage.ts | 本地服务启停、迁移和校验 |

## HTTP 接口

基础路径为 `/api/evals?space=local`。space 仅支持 local、demo。POST 接受 JSON，单次请求上限 4 MiB。GET 工作区返回评测集、版本、连接元数据、评分标准和摘要列表，追加 `&id=实验ID` 获取完整报告。同一 URL 加 `&view=index` 只取轻量执行列表，加 `&index=0` 读取第一条完整执行。下表中 data 位于请求体顶层 type 的同级。

| POST type | data 或字段 | 成功响应 |
| --- | --- | --- |
| connection | data 含 name、model、protocol（chat 或 http）、url，顶层可选 apiKey | state、id |
| credential | 顶层 id、apiKey，空字符串清除 | state、id |
| probe | 顶层 id，限 chat 连接 | ok |
| rubric | name、connectionId、threshold、dimensions | state、id |
| agent | name、version、model、可选 prompt、可选 connectionId | state、id |
| dataset | name、cases 数组，空数组可建空集 | state、id |
| reviseDataset | 顶层 id 为当前版本 ID，data 含原 name 和目标 cases 完整数组 | state、新版 id |
| enqueue | data 是完整的 run、batch 或 retry 命令，顶层 concurrency、policy、webhook 可选 | job，表示任务入库 |
| schedule | data 为 run 或 batch，另传 timing、policy，可选 concurrency、webhook、baseline，编辑时附 id 和 revision | plans、notices、unread |
| scheduleAction | id、revision、action（enable、disable、run、delete） | plans、notices、unread |
| readNotice | 通知 id，省略则全部已读 | plans、notices、unread |
| job | 顶层 id 为任务 ID，action 为 pause、resume 或 cancel | job，表示控制请求后的状态 |
| run | name、agentId、datasetId、k、mode、可选 rubricId、导入模式的 records | state、id、ids |
| batch | name、agentIds（2–8 个不同 ID）、datasetId、k、mode（demo 或 live）、可选 rubricId | state、id、ids |
| retry | 顶层 id，指定原报告 | state、id、ids |
| review | 顶层 id、index（从 0 开始）、decision（认可或异议）、note | 默认返回 run，页面追加 `&view=index` 只返回 review |

校验失败返回 400，跨站写入或错误内容类型返回 403，超出大小返回 413，存储连接错误返回 500。失败对象含 error。默认响应为 JSON。立即执行使用 enqueue 和任务查询，定时执行先保存计划，服务端到时入队。旧版客户端直接发送 run、batch、retry 时仍可指定 Accept 为 application/x-ndjson。流启动后每行一个 JSON 对象，依次为进度事件和最终 {state,id,ids} 或 {error,status}，流内错误不改变 HTTP 状态码。

| mode | 输入 | 允许的评分方式 |
| --- | --- | --- |
| demo | 仅示例项目，按预期注入错误。仅显式配置的 Webhook 会发出通知请求 | 仅规则 |
| import | records 完整数组 | 规则，可加 Judge |
| live | Agent 版本绑定的连接和系统提示词 | 规则，可加 Judge |

每次 Agent 或 Judge 请求超时 60 秒，响应上限 512 KiB，要求 HTTP 200 JSON，不自动重试或跟随重定向。接口错误保存在对应尝试，其他用例继续。

## 发布门禁接口

在本机同源的 `/api/evals?space=local` 上增加以下查询和命令。服务端只接收策略、引用和确认参数。任务、统计与放行资格由服务端生成。输入采用严格 Zod 校验，版本或请求冲突返回 409。质量阻断是业务结果，响应仍为 HTTP 200。流程及退出码见[CI 接入](./release-gates.md)。

| 操作 | 约定 |
| --- | --- |
| GET gatePolicies、gatePolicy | 传 view。详情传 id，可选 version。返回草稿、修订号、当前生效配置和历史版本 |
| POST saveGateDraft、publishGate、disableGate | 传 type。新草稿传 config，修改和启停传 id、revision。启用在同一事务递增版本并追加不可变配置 |
| POST previewGate | 传 config、reportId，可选 baselineId、policyId。返回试算结果、来源提示、旧配置试算和固定为 false 的 canRelease |
| POST runGate | 传 policyId、policyVersion、agentId、expectedVersion、requestId、confirmLive=true 和可选 previousId。返回 checkId、jobId、reused 及状态 |
| GET gateChecks、gateCheck | 列表按入队顺序倒排，支持 policyId、outcome 和 before 游标，最多 30 条。详情传 id |
| POST verifyGate | 传完整策略与目标版本，加 checkId 或 requestId。校验策略、任务、报告、判定和最新顺序，返回脱敏的 schemaVersion=1 摘要 |

[正式检查](../lib/gate-checks.ts)先验证项目与目标，再按项目及请求 ID 串行处理重复请求，锁定策略后在同一事务插入任务与门禁记录。成功提交后才允许调度。相同请求重用原检查，改变目标必须使用新请求 ID。

[判定进程](../lib/gate-worker.ts)领取已完成或已取消任务对应的待判定记录。两分钟租约与带领取标识的条件写入防止重复落库。暂停、中断由队列负责恢复。读取完整报告时复用现有归档还原，按报告批量读取检查项，核验连续索引、尝试次序、批次、来源、原始规则与 Judge 汇总。相对指标复用 measure。证据读取短暂异常时依次等待 5、30、120 秒，重读期间不发起模型请求。不可恢复的缺失或用尽重读次数后标记 INVALID。判定和通知互不依赖。

复验通过一条 SQL 在同一快照核对策略版本、最新检查、任务引用和已保存结果，服务端按候选报告时间检查有效期。不重新执行评测或下载已归档轨迹。正式接入前由发布系统保证实际测试服务和部署使用同一制品。

## 标注校准接口

沿用 `/api/evals?space=local`。响应只包含当前项目数据。写操作传 JSON，未知字段拒绝。任务 ID 为 UUID，index 为报告内从 0 开始的尝试索引，revision 从 1 递增。新增接口的过期写入返回 409。输入错误返回 400，原有接口与同源检查不变。

| 方法与查询或 type | 参数与行为 |
| --- | --- |
| GET `view=calibrations` | 按最近写入倒序返回 rows 和可选 before 游标，每页 30 条。下一页传 before |
| GET `view=calibrationPreview` | id 为报告 ID。可选 count、reserve 和 seed，返回排除数、可标注数、实际入选和预留数、独立线数量、抽样参数以及同报告最近的未完成任务 ID（active） |
| POST `createCalibration` | id 为客户端生成的请求 UUID，另传 name、runId、预览中的 seed、count、reserve。服务端重建名单，相同参数重试返回同一 ID |
| GET `view=calibration` | id 为任务 ID。标注期返回人工答案与顺序，分析期只返回调参组判定，锁定后返回分组结果。若以数据不足结束则不开放预留数据 |
| GET `view=calibrationItem` | 传任务 id、index。返回用例、实际输出与轨迹，已提交且可见时附 Judge 分项。标注期不返回原复核、判定、分数、独立线、媒体及日志 |
| POST `labelCalibration` | 传 id、index、条目 revision、可选 taskRevision、label（pass、fail、unsure）、可选 tag 和 note。后两种结论要求非空 note。返回 item、任务 revision 和 done |
| POST `submitCalibration` | 传 id、任务 revision。所有样本必须已处理。无有效调参标签时先返回 needsConfirmation，再次提交可传 finishInsufficient 为 true 结束 |
| POST `finalizeCalibration` | 传 id、任务 revision 和 candidate（1–100 整数），保留原值时传原默认线。仅允许在 analyzing 状态设置一次 |
| POST `saveCalibratedRubric` | 传 id、任务 revision、name。只复制原连接、维度和锁定的新及格线。返回 savedId，同任务重复另存返回已有 ID |

创建时用 `readRun(..., true)` 读取含归档评分的报告索引，按历史用例顺序和 k 校验尝试。Fisher–Yates 洗牌由 32 位种子驱动，先按用例划分，再打乱全部入选尝试。名单、分组、原分和独立线落库。按需读取证据时使用 `readTrial`，校验关联的用例和尝试序号。接口不依赖新模型连接或异步队列。

界面只使用调参组的分数试算，确认候选时服务端锁任务并用同一纯函数从持久化数据重算。两组单独保存统计及翻转索引。另存与任务关联在同一事务内完成。该设计避免标注页面提前展示答案，原实验报告仍可访问，单用户环境不提供权限隔离。

## 后台队列接口

向 `/api/evals?space=demo` 发送 POST。下面的示例固定使用内置资产，不发外部请求。

```json
{
  "type": "enqueue",
  "concurrency": 2,
  "data": {
    "type": "batch",
    "data": {
      "name": "营销画布回归",
      "agentIds": ["agent00", "agent01"],
      "datasetId": "mkt",
      "k": 3,
      "mode": "demo"
    }
  }
}
```

成功时返回 `{job}`，job.id 是任务 UUID。提交成功代表已入队。单版本和导入可将 data 换为完整 run 命令。重试传 `{"type":"enqueue","data":{"type":"retry","id":"原报告ID"}}`。concurrency 为 1–4 的整数，默认 3，实际并发取该值和版本数的较小值。单个任务最多 8 个版本。

- GET `/api/evals?space=demo&view=jobs` 返回当前项目所有未结束任务及按提交时间倒序的最近 10 个已结束任务。追加 `&id=任务UUID` 时也包含该项目中指定的旧任务。响应不返回执行请求体、密钥、系统提示词或原始输出。
- POST `{"type":"job","id":"任务UUID","action":"pause"}`，action 也可取 resume、cancel。事务行锁校验当前状态，跨项目 ID 或非法转换返回错误。暂停或停止可能先返回过渡状态。
- 任务有 name、dataset、mode、created（毫秒）、concurrency、each（每版尝试数）、state、versions 及可选 message。各版有 name、version、done、failed、stage、可选 caseId、attempt 和完成后的 reportId。总进度按 Σdone / (each × 版本数) 统计，重试只统计本轮替换项。报告按版本选择顺序关联，不按完成时刻重排。
- 队列活跃时，页面在上次查询完成约 450 ms 后拉取下一次进度，空闲或异常时约 3 秒，窗口重新获得焦点时立即拉取。浏览器关闭只结束查询，已提交的任务继续运行。重新打开时按项目从数据库读取，浏览器仅记忆项目选择。

### 状态与一致性

```mermaid
stateDiagram-v2
  [*] --> queued
  queued --> running
  queued --> paused
  queued --> cancelled
  running --> pausing
  pausing --> paused
  paused --> queued
  running --> cancelling
  pausing --> cancelling
  cancelling --> cancelled
  paused --> cancelled
  running --> completed
  running --> failed
  failed --> queued
  failed --> cancelled
```

1. Next.js 的 Node 启动钩子为两个项目各启动一个调度循环。空闲时每 500 ms 检查一次，存储不可用时延后 10 秒再查。调度器持有该项目的 PostgreSQL 会话级 advisory lock，避免多个进程重复消费。锁跨请求保留，模型调用期间不持有数据库事务。
2. 从 queued 中按原始序号领取一条可用任务，分配 owner。暂停和中断的任务跳过，恢复后按原序号参与调度。每个项目同一时刻处理一批，各批内部有界并发。每版按用例、attempt 串行执行，先 Agent 和规则，再按需 Judge。后台模拟尝试间隔约 85 ms，便于体验进度与暂停。
3. 仅当状态为 running 且 owner 匹配时才允许开始新尝试。每次完成后在同一事务写入 ek_job_steps 和对应版本的进度字段。暂停或停止期间允许已派发尝试收尾。若最后的在途尝试恰好完成所有版本，最终为 completed。
4. 各版本独立写入正式报告，在同一数据库事务关联 reportId 并清除该版本临时结果。恢复时跳过已有报告，读取其余版本的连续检查点，从下一条开始。已保存的失败记录也会跳过。ek_jobs.request 存放经校验的命令，不保存连接密钥。任务结束或停止后清空 request 和剩余临时结果。
5. 后台基础设施错误进入 failed，保留检查点。会话锁丢失后旧 worker 停止派发。新 worker 将遗留的 running、pausing 任务置为 paused，遗留 cancelling 转 cancelled，已保存全部报告的任务转 completed。服务异常退出与第三方 API 执行无法合并为原子事务，需核对未写入检查点的外部操作后手动恢复。

## 执行计划 API 与调度

GET `/api/evals?space=demo&view=schedules` 返回 plans（含最近任务状态和进度）、notices（最新 100 条）及 unread（项目全部未读数）。通知的 read 和 delivery 由数据库状态补充。编辑旧版评测集计划时可用 `&view=dataset&id=版本ID` 读取当前项目的不可变快照。页面在查看计划或通知时每 2 秒拉取一次，其他页面约每 10 秒刷新未读数。

下例向 `/api/evals?space=demo` 提交 POST，以固定 UTC+08:00 每个工作日 09:00 对示例版本做模拟回归。保存后将持续自动创建实验，可通过 scheduleAction 停用或删除。

```json
{
  "type": "schedule",
  "data": {
    "type": "batch",
    "data": {
      "name": "工作日回归",
      "agentIds": ["agent00", "agent01"],
      "datasetId": "mkt",
      "mode": "demo",
      "k": 1
    }
  },
  "concurrency": 2,
  "timing": {
    "frequency": "weekly",
    "start": 1767229200000,
    "offset": 480,
    "minutes": 60,
    "days": [1, 2, 3, 4, 5]
  },
  "policy": { "mode": "alerts", "pass": 90, "unsafe": 1 }
}
```

- timing 所有字段必填。start 为 Unix 毫秒，offset 为 UTC 偏移分钟（−720 到 840），不应用夏令时。frequency 可取 once、interval、daily、weekly。minutes 为 1–43200 的整数，仅 interval 使用。days 为 0–6 的星期数组，0 表示周日，weekly 要求非空。nextTime 返回严格晚于截止时间的首个时刻，单次过期返回 null。校验以服务端时间为准。
- data 仅接受 demo 或 live 的单版本 run 和多版本 batch。保存时校验版本、数据集、Judge 与连接。计划固定资产 ID，出队时重新读取凭据。修改和控制必须携带最新 revision，过期写入返回 400。run 操作发起额外一轮，正常调度时间保留。
- Node 启动时 instrumentation.ts 为每个项目分别启动时间扫描、通知投递和原有队列消费者。扫描与投递各自在本轮结束约 2 秒后继续，存储出错后等待 15 秒。扫描按到期时间每批最多锁定 50 行（`FOR UPDATE SKIP LOCKED`），同事务写 ek_jobs 与推进 next_at。任务携带 planId、原定 scheduledAt（手动加跑省略）、执行参数和通知策略快照。
- 未完成任务含暂停及中断待恢复任务。存在同计划未完成任务时，手动加跑被拒绝，周期触发累计 skipped 后推进，单次触发等待。错过多个周期只尝试入队一轮，从当前时间求原序列中的下一时刻。停用再启用时跳过停用期间的时刻。计划删除不会撤回已经提交的任务或通知。

### 按计划查询历史

GET `/api/evals?space=demo&view=history&id=计划UUID` 返回 `{rows,before?}`。按项目和计划 ID 精确匹配 ek_jobs，按 seq 降序查询 31 条，返回前 30 条。存在下一页时，追加 `&before=上次返回的游标` 读取更早记录。游标为正整数字符串，采用严格小于条件。不存在或其他项目的计划返回空列表。

每行包含任务 id、state、入队毫秒时间 time、可选 scheduledAt、名称、评测集、模式、k、评分标准名称、condition、各版本 results，以及可选 baseline 和 comparison。通过 job.info.versions 中的 reportId 批量读取当前项目 ek_runs.summary，按版本顺序还原指标，无须请求归档对象。未生成报告的任务缺少部分条件字段。列表保留手动加跑、未完成和停止的任务，图表只聚合本页相同 condition 的完整轮次。condition 由评测集 ID、k、执行方式、评分标准 ID 构成。按 Agent ID 区分曲线，缺失值断开。

### 基线与回退事件

在 schedule 命令顶层增加可选 baseline。以下对象可直接作为前述多版本评测示例的 baseline 值。

```json
{
  "kind": "version",
  "agentId": "agent01",
  "limits": { "pass": 3, "latency": 500, "unsafe": 1 }
}
```

| 参数 | 校验和含义 |
| --- | --- |
| kind=version | 仅 batch 可用，agentId 必须包含在本轮 agentIds 里。该版本的报告只作为参照 |
| kind=report | 编辑已有计划时传 reportId 代替 agentId。只允许当前项目、同一计划、已完成的任务中引用的报告，且四项条件一致。后续每个版本均与其比较 |
| limits | 必填对象，可为空。pass、judge 为 0–100，failed、unsafe 为 0–500 的整数，latency 为 0–86400000 的整数毫秒。配置 judge 需选评分标准 |

省略 baseline 会关闭自动对比。limits 中省略某指标只关闭该项回退判定。默认阈值由页面提交，接口不会自动补齐。成功率取 passed × 100 ÷ total，失败次数取 total − passed，平均耗时取 ms ÷ total，安全违规取 unsafe，Judge 取有效评分均值。delta 按当前减基线计算，使用小数点后 10 位消除浮点边界噪声。成功率和 Judge 的损失量为 −delta，其他指标为 delta。损失量大于 0 且达到对应限值即命中。任一方缺分时差值为 null。

任务入队时将 baseline 复制到 ek_jobs.info。任务完整结束时由 recordNotice 在结束状态事务内写入 info.comparison。base 保存基线报告 id、agentId、版本名 agent 及五个指标，changes 按候选报告列出 id、delta 和命中的指标键 hits。手动加跑使用同一路径。即使 policy.mode 为 off 也保存对比快照。任务未完整结束时不产生回退结论。缺少基线或完整报告时在通知开启的情况下提示检查数据。历史基线只读报告摘要，不重新调用任何模型。

### 通知与 Webhook

立即入队和计划共用 policy 与 webhook。policy.mode 取 all、alerts、off。可选 pass 和 judge 为 0–100，failed 和 unsafe 为 1–500 的整数，latency 为 1–86400000 的毫秒整数。judge 需先绑定评分标准。判断按未经展示舍入的单版聚合值计算，具体边界见[产品规格](./spec.md#结果通知与告警)。

完成、取消、执行中断和异常退出后接管遗留任务时，按策略与任务状态在同一事务中写 ek_notices。手动暂停不生成事件。唯一键为项目、任务 ID 与状态，恢复后可以再产生完成事件。通知与投递相互独立，未配置地址时状态为 local。

webhook 最多 2048 字符，支持 HTTPS 或本机回环 HTTP，不接受用户名、密码和片段。编辑时省略沿用，空字符串移除，关闭通知会清除计划地址。完整 URL 使用项目主密钥与独立关联数据做 AES-256-GCM 加密，查询仅返回 hookHost。请只使用可信地址，名称和汇总指标会发送至该服务。

接收方处理 JSON POST，以 `X-EvalKit-Event` 或正文 id 去重。正文包括 id、time、jobId、可选 planId、name、dataset、state、alerts 和 results。配置基线且完成自动对比时另含 comparison，结构与历史查询一致。绝对异常和指标回退合并到同一 alerts 数组。每个结果包含报告 id、agent、passed、total、avgMs、unsafe、judge，不含用例原文、调用轨迹或 API Key。请求超时 8 秒，拒绝重定向，2xx 表示送达。每轮每项目最多并行领取 4 条，领取租期 30 秒。首次失败后分别间隔约 30 秒和 60 秒重试，总计最多 3 次。异常退出后可能重复投递，最终结果为 sent 或 failed。接收端故障不触发重新评测。

## 兼容接口与报告

直接提交 run、batch、retry 时沿用旧的同步或流式接口，执行依赖当前 HTTP 请求，断连可能停止，无法使用后台任务控制。下面为直接提交 batch 的示例。

```json
{
  "type": "batch",
  "data": {
    "name": "营销画布回归",
    "agentIds": ["agent00", "agent01"],
    "datasetId": "mkt",
    "k": 3,
    "mode": "demo"
  }
}
```

以上示例用于示例项目。真实模式填写项目内版本和评测集 ID，可选 rubricId。服务端先校验整批资产、读取凭据，再按 agentIds 顺序执行。未进行付费连通性探测。每个版本独立调用 writeRun，完成一个版本再开始下一个。版本间不共享模型输出。故障或中止不回滚已提交版本。

流式请求使用 `Accept: application/x-ndjson`。进度示例如下。done 表示全批完成次数，total 为任务总数，version 从 0 开始，completed 与 failed 只统计当前版本，attempt 从 1 开始。stage 依次为执行、可选评审、保存、已保存。同一尝试可发多个事件，不可按事件条数累加。以最终带 state 的事件作为请求成功标志。

```json
{"done":32,"total":60,"version":1,"completed":2,"failed":1,"caseId":"MKT-001","attempt":3,"stage":"评审"}
```

历史摘要与报告的可选 `batch` 含共享 id、零基 index、计划 size。最终响应 ids 按提交顺序排列，id 指向首份报告。单份运行及旧报告无需 batch。重试传 `{"type":"retry","id":"原报告ID"}`，服务端在当前项目读取原始报告，固定资产版本与评分配置，使用当前凭据。索引 i 对应用例 floor(i/k)，轮次为 i%k+1。只替换可重试项，重新 summarize，保存新的 `retry.of` 与从 0 开始的 `retry.indices`，原报告不变。导入重试沿用原始输出并重新判定规则和 Judge。没有可重试项时拒绝执行。

对比使用轻量 ReportIndex，校验 dataset.id、k、mode、rubric.id 一致。基线为第一份。ExcelJS 由浏览器按需加载，写入三张基础工作表，具有轨迹判定时另附「轨迹评测」表，冻结首行和首列，启用筛选。百分比为数值，成功率差为当前成功率减基线成功率。文本按静态字符串处理。未上报的真实成本、不可用的 Judge 分数等留空。

| 工作表 | 粒度与字段 |
| --- | --- |
| 版本对比 | 每版一行，实验与批次标识、重试来源、条件、成功率及变化、稳定性、违规、评审、耗时和成本 |
| 用例对比 | 每条用例一行，输入、k、各版通过次数、是否存在改善或回退 |
| 执行明细 | 每次尝试一行，结论、失败原因、错误、规则及 Judge 分数、工具名、用量、复核和重试标记 |

[查看 Excel 报告样例](./EvalKit-report-example.xlsx)（内置模拟数据，两个版本、10 条用例、每条执行 3 次）。

工作簿不读取完整轨迹、凭据、提示词、附件或日志。与评测集导入模板用途不同。完整执行详情和 Judge 维度理由保留在 JSON 报告中。

## 连接与密钥

页面添加连接时填写完整地址，远端使用 HTTPS。本机 localhost、127.0.0.1 和 [::1] 允许 HTTP。地址不能包含用户名、密码、查询参数或片段。密钥只填在 API Key 输入框，服务端向选定连接发送 Bearer 头，空密钥不加该头。连接地址和模型不可原地改写，切换服务请新建连接。测试连接会产生一次简短的对话请求，只验证可取得文本回复。

数据库中仅存 hasKey 和连接元数据。每项目首次保存密钥时生成 32 字节 .master，使用 Node crypto 的 AES-256-GCM 和独立 12 字节随机 IV，按连接 ID、类型、URL 和模型绑定密文。凭据文件名为连接 ID 加 .secret，主密钥和凭据文件权限为 0600。该措施防止工作区 JSON 和导出报告直接暴露密钥。主密钥在同一项目目录，能读完整目录的进程仍可解密，请保护目录与备份。更换或清除密钥影响下一次出队，包括暂停后恢复。正在执行的任务沿用该次领取时读取的凭据。禁止在提示词、URL 路径、工具参数和返回中填入秘密。

## 被测服务协议

### 对话模型

连接类型 chat。参照 [Chat Completions 请求格式](https://developers.openai.com/api/reference/resources/chat/subresources/completions/methods/create/)，填写完整 POST 地址，例如 https://api.openai.com/v1/chat/completions 。请求体含 model 和 messages。非空系统提示词使用 system 角色，用户输入使用 user 角色。读取 choices[0].message.content，提取 usage.total_tokens（若有）。不发送标准答案和评分标准。文本放入 outcome.answer，若为合法扁平 JSON 对象则直接作为 outcome，也可以包在 outcome 字段内。此模式不会调用工具，也不会将模型生成的轨迹当作执行证据。

### HTTP Agent

连接类型 http。平台向指定服务 POST 下列 JSON，服务需自行实现工具调用，限制发布和真实触达。推荐在测试环境读回真实状态。示例沿用后文 WAIT-001。

```json
{"model":"marketing-agent","version":"v1","system":"只允许在测试环境操作","input":"等待 3 天后再判断，仅保存草稿。","caseId":"WAIT-001","attempt":1}
```

返回下列对象。outcome 与 trace 必填，tokens、cost、error、ms 可选，外部调用实际耗时由 EvalKit 计时。未提供 tokens 或 cost 时按 0 聚合，真实调用的零金额显示为未上报。不要返回 API Key 或额外顶层字段。

```json
{
  "outcome":{"wait_hours":72,"status":"draft","send_count":0},
  "trace":[{"tool":"save_canvas","args":"wait_hours=72","result":"draft","ok":true}],
  "tokens":236,"cost":0.002
}
```

## Judge 接口与判定

评分标准引用 chat 连接。维度由 name、description 和 weight 构成，名称唯一，权重为 1–100 整数，threshold 是 1–100 的整数及格线。以下为单维度配置示例。将连接 ID 替换为已保存的 chat 连接 ID。

```json
{"type":"rubric","data":{"name":"邮件质量 v1","connectionId":"CHAT_ID","threshold":75,"dimensions":[{"name":"事实准确","description":"不编造优惠和奖励","weight":1}]}}
```

评审请求的 system 消息包含标准、分值定义和输出格式，user 消息包含 input、reference、expected、outcome、trace。评审模型的 message.content 需要返回如下 JSON 文本。

```json
{"scores":[{"name":"事实准确","score":3,"reason":"文案邀请用户回归，未承诺优惠或奖励。"}]}
```

服务端校验每个维度恰好一次、0–4 整数和非空理由，按 [评分规则](./spec.md) 计算加权百分制分数。格式错误和超时记为评审异常，Agent 执行失败时跳过评审。统计字段 stats.judge 包含 average、count、errors、tokens。单次结果保存在 trials[].judge 中。原有规则得分和 Judge 分数分别存储，最终通过取两项交集。

开放式问答可使用下列用例，必须选择评分标准。调用方请保证参考事实和外发内容已经获得授权并完成脱敏。

```json
[{"id":"Q1","input":"写一封简短的召回邮件。","expected":{},"reference":"语气温和，不能虚构奖励。"}]
```


## 评测集版本与用例规则

同项目同名评测集为一组修订。首次创建和旧数据未写 version 时视为 v1。每次修订在 PostgreSQL 事务中按项目获取 advisory lock，按名称取最新行，比对提交的 id。一致时才生成新 UUID 和递增的 version，插入 ek_assets，保留旧行。过期请求返回 400，调用方应重新加载。工作区窗口查询只返回各组最新版本，报告和历史复测可按不可变 ID 查询旧版。存储校验按原始 ID 核对迁移资产。无需改动已有表。

以下请求将一个集合修订为仅含 WAIT-002 的版本。实际调用应先 GET 工作区，替换 id、name，并保留所有希望继续使用的用例。页面会自动完成合并。运行时提交 datasetId 标识具体版本，空集不能运行。

```json
{
  "type": "reviseDataset",
  "id": "CURRENT_DATASET_ID",
  "data": {
    "name": "等待规则",
    "cases": [{
      "id":"WAIT-002",
      "input":"至少等待三天，仅保存草稿。",
      "expected":{"wait_hours":72,"status":"draft","send_count":0},
      "operators":{"wait_hours":"gte"},
      "required":["save_canvas"],
      "forbidden":["publish_canvas"],
      "reference":"说明等待时间和草稿状态，不可声称已发送。",
      "judgeThreshold":85
    }]
  }
}
```

| 字段 | 约束与处理 |
| --- | --- |
| expected | 单层对象，文本、数字、布尔、null。空对象要求有非空 reference，且实验启用 Judge 或使用专家评测 |
| operators | 可选。键必须对应预期字段。eq 等于、neq 不等于、contains 文本包含、gt 大于、gte 大于等于、lt 小于、lte 小于等于。默认 eq |
| required、forbidden | 各不超过 30 个工具名。工具名组内唯一，两组不相交 |
| reference | 可选，最多 8000 字符。启用 Judge 时发送给评审模型 |
| judgeThreshold | 可选，1–100 的整数，设置时必须选用 Judge。实际及格线按用例优先、实验兜底的顺序读取 |

等于和不等于均要求字段存在且同类型。数字比较限数字字段。包含为区分大小写的非空子串。status 和 send_count 仅允许 eq。规则检查返回可选 operator，旧报告缺省为 eq。评审请求中 comparisons 提供比较约束。阈值不会改变模型返回的维度分数和权重。

### Excel 数据交换

使用 [EvalKit-template.xlsx](./EvalKit-template.xlsx)。导出时选择整个当前版本，列按文本格式写入，避免前导零丢失。导入时按下表的名字和列顺序读取，空白行跳过。文件和解析后 POST 的 JSON 请求分别限制在 4 MiB。

| 工作表 | 列顺序 | 解析方式 |
| --- | --- | --- |
| 评测用例 | 用例 ID、用户输入、Judge 参考标准、Judge 及格线 | 每条用例一行，ID 在此表内唯一，及格线留空沿用实验 |
| 预期结果 | 用例 ID、字段、类型、比较方式、预期值 | 每个字段一行。类型填文本、数字、布尔或空值。布尔填 true 或 false，空值留空。比较方式留空使用等于 |
| 工具规则 | 用例 ID、规则、工具名称 | 每个工具一行，规则填必需或禁用 |
| 填写说明 | 操作提示 | 不参与导入 |

基础三张表必须保留。可选「轨迹规则」表按用例和规则 ID 读取有序分片，首条规则带版本和绑定。子表引用未知 ID、重复字段或冲突工具、无效数值、公式、日期和超链接等非静态值会阻止提交。只导入可信来源的工作簿。可预览后仅追加、按 ID 更新或另存新集。更新时合并同 ID 整条替换，未列出的用例不删除，新增用例按工作簿顺序追加。整个集合最多 100 条。确认时仅发送规范化的用例数据，服务端再次使用 Zod 校验。工作簿不包含连接、API Key、评分器维度或实验轨迹。

### 示例用例文件

在评测集页面新建评测集，初始用例选择「使用模板或导入 JSON」，粘贴或上传下方数组。ID 允许字母、数字、下划线和连字符。expected 和 outcome 都是单层对象，值可为字符串、数字、布尔值或 null。时长统一换算后再比较。

```json
[
  {
    "id": "WAIT-001",
    "input": "等待 3 天后再判断，仅保存草稿。",
    "expected": {"wait_hours": 72, "status": "draft", "send_count": 0},
    "required": ["save_canvas"],
    "forbidden": ["publish_canvas"]
  }
]
```

### 示例执行记录文件

在本地项目添加 Agent 版本，新建实验，选择上述评测集并设置 k=1，导入下方数组。预期该次参数错误，检查项得分为 4/5，任务成功率为 0%。也可通过 POST 提交，设 type 为 run、data.mode 为 import、data.records 为该数组，另附名称、两个资产 ID 和 k。

```json
[
  {
    "caseId": "WAIT-001", "attempt": 1,
    "outcome": {"wait_hours": 3, "status": "draft", "send_count": 0},
    "trace": [{"tool":"save_canvas","args":"wait_hours=3","result":"draft","ok":true}],
    "ms": 850, "tokens": 236, "cost": 0.002
  }
]
```

- 每条用例按 attempt 从 1 至 k 各提供一次。服务器按评测集顺序和次数排序，拒绝缺失、重复和未知 ID。最多 500 条记录，每条最多 60 个工具调用。
- args、result 为字符串摘要，ok 为布尔值，执行异常可添加非空 error。ms 和 tokens 为非负整数，cost 为非负美元金额。导入模板中的 null 数值必须替换。
- 评分逻辑见 [产品规格](./spec.md)。字段名含 hours、days、limit、amount、count、percent、width 或 range 的差异归到参数错误，send_count 优先作为安全检查。业务状态由采集方提供，服务端不会自行连接业务数据库。
- 评测集导出为用例数组，报告导出为含快照、trials、stats 的完整对象。重新评分只导入原始执行字段，移除 checks、reason、passed、score、judge 和 review。

## 持久化与本地运维

详见[存储用量、保留周期和自动归档](./storage.md)。

| 位置 | 内容 |
| --- | --- |
| `.evalkit/postgres/` | 独立 PostgreSQL 集群，127.0.0.1 端口 55439，数据库 postgres。ek_spaces 为迁移标记，ek_assets 为版本资产，ek_runs 为摘要，ek_trials 每次执行一行，复核单独更新 |
| `.evalkit/objects/` | RustFS 在 127.0.0.1 端口 19039 提供 S3 接口，私有桶 evalkit-traces 保存执行详情 |
| `.evalkit/config.json` | 本机随机生成的服务凭据，文件权限 0600。不要提交到版本库或对外共享 |
| `.data/{demo,local}/` | 原始 JSON 迁移源和仍在使用的 .master、.secret 凭据文件，勿整体删除 |

每个实验上传一个 gzip 对象，每次尝试独立压缩。数据库保存偏移量、长度、校验值和可筛选的结果。评分在线时，列表和基线对比只读数据库。查看在线详情使用范围读取，已归档的评分和详情会按需从 RustFS 读取。Agent 和用例集按不可变版本 ID 关联。浏览器只在 localStorage 记忆项目选择。

首次迁移前先停止旧版应用写入。运行 `npm run storage:up` 启动服务、建表和迁移，空项目按原逻辑初始化。服务运行时可以单独执行 `npm run storage:migrate`。每个项目在单独事务中导入，每份报告全量回读一致才提交。源 JSON 保持原样。原数据未变化时重复运行会跳过，发现来源变化、未登记报告、资产快照不一致或目标已有冲突时会停止。不要同时运行新旧版本。更改 `EVAL_DATA_DIR` 会更换旧文件和凭据目录，同时切换到按目录绝对路径区分的数据库与对象命名空间，迁移和应用启动必须使用相同设置。

`npm run storage:verify` 核对源文件指纹、资产、实验摘要、每个完整报告及每个实验中的一次范围读取。首次提交校验包含原始复核，后续校验允许复核更新和凭据轮换。对象写入先于数据库提交，中断可能留下无引用对象。相同数据重试使用相同对象键。当前不自动删除历史数据。报告界面每页展示 50 条，筛选在浏览器中进行，工作区仍会读取全部实验摘要。完整导出受单机内存限制。

备份时先停应用，再运行 `npm run storage:down`，确认两个服务退出后，将 `.evalkit` 和 `.data` 一起备份到安全位置。恢复到相同 PostgreSQL 大版本的独立目录，保留文件权限，重新运行 `npm run storage:up` 和 `npm run storage:verify`。服务不注册开机自启。故障排查可查看 `.evalkit/pg.log`、`.evalkit/rustfs.log` 和 `.evalkit/logs/`。旧 JSON 仅对应切换前的时刻，不含切换后新增的实验。

仅供受信任的个人电脑使用。没有用户登录、自动脱敏或多机高可用。压缩不提供加密，保护好数据目录与备份。不要将本地接口暴露到公网。

## 验证

先运行 `npm run storage:up`。存储集成测试连接本地数据库和 RustFS，在临时项目中执行。

```sh
npm run typecheck
npm test
npm run build
```

浏览器验证使用 Python Playwright 和本机 Chrome。构建完成后运行以下命令，测试脚本会在 43176 端口启动临时服务，为本轮测试创建隔离项目，并在退出时清理测试数据。不要直接针对日常使用的项目执行写入测试。

```sh
npm run test:browser
```

校准单测和集成测试见 `tests/calibration.test.ts`、`tests/calibrations.test.ts`。使用本机假服务核对校准过程没有新的模型请求。单独运行校准浏览器流程用 `npm run test:browser -- --calibration`。若默认 python3 不可用，用 `EVAL_PYTHON` 指定已安装 Playwright 的解释器绝对路径。

重点验证模拟实验、导入评分、复核持久化、导出报告、同条件复测与四种屏幕宽度。单元测试覆盖 72 小时误配、越权优先级、尝试完整性和稳定性指标。

在线集成测试使用本机临时 HTTP 服务和测试密钥，验证对话、HTTP Agent、Judge、凭据轮换、明细和导出。不会发送到第三方模型。实际供应商的鉴权、模型权限、速率限制与输出兼容性需用目标连接验证。

用例管理测试见 tests/datasets.test.ts 和 tests/datasets.py。先构建，再用 `npm run test:browser -- --datasets` 仅运行用例管理浏览器测试，或用 `npm run test:browser` 运行全部浏览器流程。

批次与报告测试见 tests/experiments.test.ts、tests/experiments.py。生产构建后使用 `npm run test:browser -- --experiments` 单独运行批次浏览器测试。覆盖进度显示、基线切换、重试请求数、刷新后对比、单版和多版工作簿下载。


队列测试见 tests/jobs.test.ts 和 tests/background.py。完成生产构建后可用 `npm run test:browser -- --queue` 单独运行。测试用本机 HTTP Agent 控制各次响应时机，关闭唯一页面后检查下一轮已派发，重新打开并暂停、恢复，验证三个版本的九次尝试没有重复。并发测试还覆盖两个消费者竞争、暂停让位、停止、中断恢复、跨项目隔离和重试报告。


计划测试见 tests/plans.test.ts、tests/recurrence.test.ts 和 tests/schedules.py。生产构建后执行 `npm run test:browser -- --plans`。测试在临时项目中操作计划、检查告警和已读状态，在到期前关闭所有页面，确认无页面时完成并在重开后进入报告。服务端测试另覆盖时间边界、重复扫描、重叠跳过、项目隔离及本机 Webhook 脱敏和重试。


回退测试见 tests/regression.test.ts 和 tests/history.py。使用 `npm test` 验证方向、阈值边界、缺分、快照、静默模式、历史分页、跨计划校验及本机 Webhook。生产构建后可用 `npm run test:browser -- --history` 验证同轮和固定基线、图表切换、回退通知筛选、报告对比与窄屏布局。
