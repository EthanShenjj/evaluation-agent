# WorkBuddy 官方接入核验

以[公开接口](https://open.workbuddy.cn/docs/openapi)和[应用授权说明](https://open.workbuddy.cn/docs/third-party-app)为协议依据。2026-12-27，项目未发现已配置的官方应用与授权。下表区分实现和可用性，当前无真实官方样本。

| 探针 | 需由获批测试账号核实的内容 | 实测状态 |
| --- | --- | --- |
| P1 | 应用类型、回调、实际 scope、刷新方式与费用 | 待授权 |
| P2 | 初始提示是否自动执行、空闲边界、后续回合 | 待授权 |
| P3 | 两次任务独立 ID、历史和记忆隔离 | 待授权 |
| P4 | 票据更新、SSE 断线、回放与取消 | 待授权 |
| P5 | XLSX 快照、下载域、工作簿和受控交互 | 待授权 |
| P6 | 目标设备唯一性、会话边界和消息关联 | 待授权 |

[合成契约](../../tests/fixtures/workbuddy/openapi/contracts.json)和历史 v1 人工结果均不作为 v2 真实验收凭证。
