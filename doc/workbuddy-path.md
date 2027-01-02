# 用 WorkBuddy 自动评测 ae-cli

要查看对话、Skill 调用、多轮任务和业务核验，请按[会话评测说明](./workbuddy-sessions.md)额外授权会话采集。下文介绍仅采集单次命令的模式。

此入口用于 macOS 桌面版 WorkBuddy。让 Agent 在工作区里照常运行 `ae-cli xxx`，EvalKit 自动采集每次调用，并在「Agent 实测 → 运行记录」显示结果。无需修改 ae-cli、Skill、应用包、全局 PATH 或 shell 启动文件。原有的[显式命令包装](./runner.md#被动包装第三方-cli)可继续独立使用。

## 首次使用

1. 从仓库根目录启动 [EvalKit](http://127.0.0.1:3176)，已运行时直接打开即可。要求 Python 3.10 及以上、支持现有 ae-cli 的 Node 环境及已安装的 WorkBuddy。若尚未部署，按[本机存储说明](./storage.md)初始化。

   ```sh
   npm run storage:up
   npm run build
   npm run start -- --port 3176
   ```

2. 切换至「本地项目」或独立的测试项目。打开「Agent 实测 → 执行器与接入 → WorkBuddy · ae-cli 自动评测」，点击「填入观测范围」。检查下方「被动观测」里的宿主、工具并点击「保存采集范围」。同一项目中勾选的宿主共享允许的工具名单，需要独立范围时请使用单独项目。
3. 在「配对本机执行器」生成一枚专用令牌，妥善保存。令牌只在创建时显示。输入 WorkBuddy 实际工作目录的绝对路径。目录只用于生成启动命令，不会随配置保存。建议先选择独立测试目录。不要选择整个用户目录。
4. 点击「复制自检命令」，在仓库根目录的终端执行，按提示粘贴令牌。这步用真实 `ae-cli --version` 检查代理、权限及上报，不会打开 WorkBuddy。列表里自检单独计数。自检成功只能说明启动器里的 PATH 生效。
5. 保存工作并完全退出已有的 WorkBuddy，包含后台实例。点击「复制启动命令」并从仓库根目录运行，按提示输入该令牌。也可用下方命令，将项目、端口和目录改为实际值。令牌只在终端输入，切勿粘贴到 WorkBuddy 对话或放进 Skill。

   ```sh
   python3 -m runner.workbuddy --url http://127.0.0.1:3176 --space local --workspace "/绝对路径/测试项目"
   ```

6. 保持启动终端开启。在新打开的 WorkBuddy 中**选择同一工作目录**并创建会话。将下面的只读检查发给 Agent。先对照第一步路径，再允许第二步。若需要授权，核对命令内容。

   > 请在当前工作目录用终端执行 `pwd` 和 `command -v ae-cli`，把原始结果返回给我。

   > 请只运行 `ae-cli --version` 和 `ae-cli --no-update-check engage-flow flow save --help`，根据命令帮助列出保存画布草稿的必填参数。禁止访问业务数据或执行实际保存。

7. 第一步的命令路径应与启动器打印的临时路径一致。`command -v ae-cli` 和 `which ae-cli` 只查路径，预期调用次数为 0。第二步应在 EvalKit 产生两条「WorkBuddy PATH」记录。搜索 `flow save` 或按 CLI 状态过滤，点击「详情」检查时间线与评分依据。版本查询和帮助命令不会证明具备真实业务权限。

## 记录与评分

![临时桌面程序和模拟 CLI 的验收结果](./images/workbuddy-path.png)

上图使用独立测试库和模拟桌面进程。列表将自检与实际采集分开统计。每个通过代理执行的进程有独立调用号，同一启动器进程有相同的 `pathSession`。该标识不代表聊天会话。一个 WorkBuddy 可以有多条对话，系统不会按时间猜测任务归属。该目录下通过此入口运行的用户终端命令也可能计入。

| 检查 | 当前判定 |
| --- | --- |
| 进程执行 | 非零退出码或信号判失败。记录毫秒耗时和原始状态 |
| AE 返回内容 | 识别常见 JSON 成功和错误标志，退出码为零但返回错误也判失败。无可识别状态时保留待核验 |
| 版本、帮助与预览 | 识别版本、帮助、校验及试运行参数。帮助和版本检查可见输出，免于业务必填参数检查 |
| 画布参数 | 对 flow list、get、save 和 operation-log query 检查必填参数、正整数项目 ID。保存命令另检查请求中的 operation。若 AE 返回 `data.result.status = need_input`，即使请求成功，也会提示待补充输入。不会打开参数引用的文件 |
| 评分 | 命令分为已通过检查数除以全部适用检查数乘以 100，四舍五入。已知错误优先，证据不足显示待核验 |
| 业务结果 | 命令通过仅表示本次可检查的项目通过。默认未绑定用户需求，业务保留待核验。可在详情中补齐预期、重新评分、提交独立回查或人工核验证据 |

单独使用 PATH 无法直接取得对话、确认 Skill 加载、判断未调用的工具或证明完整任务终态。正式对比请使用[固定用例及独立业务核验](./agent-lab.md)。实际写入仍由原命令执行，采集器不限制账号权限。请使用隔离项目，勿直接以生产写入做测试。

## 采集与停止

- 启动器从启动前的 PATH 定位真实命令，也可指定 `--ae-cli /绝对路径/ae-cli` 和 `--app /Applications/WorkBuddy.app`。只在该 WorkBuddy 子进程的环境中把临时目录放在 PATH 首位。代理只转发一次，在启动真实程序前移除临时路径和采集环境变量。
- macOS 版 WorkBuddy 启动时会从登录 Shell 重新读取环境。对 zsh、bash 和 sh，启动器通过临时入口运行原 Shell，在用户配置加载后将代理目录放回 PATH 首位，并恢复原 SHELL。选择授权目录后，直接执行普通 `ae-cli` 命令即可，无需加载激活脚本。不会改动现有 Shell 启动文件、CLI 或 Skill。直接从 Dock 启动的其他实例不会自动加载临时代理。
- 工作目录及子目录按实际路径检查。授权范围外、身份不符、连接不上采集服务或权限被撤销时，真实命令继续执行，不新增采集。已有绝对路径、别名、重置 PATH 或清理启动器环境的终端可能绕过此入口。若无法命中，先检查 `pwd`、`command -v ae-cli` 和是否复用了旧进程。「启动器在线」仅代表服务收到了心跳。
- 标准输入与交互终端正文不采集。参数总量上限 64 KiB，非终端 stdout 与 stderr 每路上限 64 KiB。二进制或超限正文整体丢弃，原因记录在 missing。可加 `--max-bytes 0` 关闭输出采集。JSON 请求体在脱敏后存入 `args.req`，参数数组对应位置显示 `[JSON]`。常见凭据和个人标识会在本机脱敏。自由文本、未识别业务字段可能仍含敏感信息。
- 令牌由启动器读取，向 WorkBuddy 只暴露临时回执通道。项目授权通过后，待上传回执脱敏写入 `.evalkit/runner/capture/`，使用同一项目、URL、状态目录及令牌启动会重传已入队的回执。不会重放 CLI。未能确认授权期间的调用不会补采。
- 完全退出 WorkBuddy 或在启动器终端按 Ctrl+C 停止。下次普通启动使用原环境。如需立即撤权，在项目关闭被动观测并保存，或撤销对应配对。不会强制退出正在使用的 WorkBuddy。

## 测试

```sh
python3 tests/workbuddy_path.py -v
python3 tests/runner_capture.py -v
npm run typecheck
npm run build
node scripts/test-storage.mjs unit browser --lab --labui --workbuddy
```

另可在装有 WorkBuddy 的 Mac 上运行 `node scripts/test-storage.mjs browser --ae-readonly`。如本机 CLI 启动脚本依赖原 HOME，请用 `EVALKIT_AE_CLI` 指向可在独立 HOME 下运行的真实绝对路径。该可选测试读取 WorkBuddy 版本、运行 ae-cli 的版本和本地帮助，不启动真实客户端或访问业务数据。
