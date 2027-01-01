# History · 在新对话里核对旧决定

## Sub-features

H01 空白会话发现和跨端查证。H02 命令逐步读回与来源。H03 范围、认证与失效。权限见 [ADR 0029](../adr/0029-history-workspace.md)，服务端证据语义见 [M11](conversation-management.md#m11-在受信服务内查证历史原话)。

## How to get to it (user POV)

在新对话里问“帮我查投资工作区，第二笔怎么定的，后来改过条件吗？”Agent 可按需用工作台的 history 工具。独立重判时不查。页面搜索仍按标题。旧原话只作证据，谁说了什么和实际做了什么分开陈述。

## Driving it with Harness

按[共同入口](README.md)分别准备独立的隔离 Codex 与 DSH 环境，用 [README](../../README.md#history) 安装，核对本轮构建、原生版本和 MCP。只用合成资料，允许操作者提供创建隔离现场的工厂和回环模型协议。工厂须供应两个工作区 A、B、临时登记库和客户端环境，可指定端、工作区、用户与助手对话、是否登记以及分叉原场。登记须含中书接受的操作与原生回执。记录合成身份，不输出凭据、原生请求体或真实聊天。

| 场景 | 驱动 | 观察和反例 |
| --- | --- | --- |
| H01 | 分别从两端新开空白会话，提一个自然问题，不给命令或文档提示。让另一端存放最初选择和无关键词改口，换端再测。另用新会话只给新材料做独立判断。 | 在原生模型输入中核对工具定义、实际工具结果和最终回答。记录发现过程、轮次、输入量和延迟。必须能沿证据说明修改、来源和未查范围。独立重判零调用。固定模型只证明协议链路，自主发现另用空白上下文验证。 |
| H02 | 在 B 建一场，用户只写全称，助手给两选项，用户不提关键词改选第二项。再从末轮分叉。工作目录设 A，运行下列命令。 | 对照合成原件和原生 ID。正文、角色、改口、选项逐一核对。trace 中辨认 parent/child、boundary 和继承关系。分叉前同一决定只计一次。 |
| H03 | A 与 B 未登记场分别放入同词和独有标记。点名 B，再省略名称。重复名称、无此名称、目录不明、移除 B、无效工具凭据分别试。 | 点名 B 不得出现 A 或未登记标记。默认 A 只能见 A。解析失败、移除后旧位置、显式换 A 用 B 的位置或游标均无正文，凭据失效连目录都不给。只改临时登记，核实每个错误码和下一步。 |

使用构建出来的 bin，或由 Node 24 以该文件为入口运行。把 B 替换成实际名称。每次查词从标准输入喂一行 JSON 数组，如 `["简称","全称","123456"]`，换成样本的三种写法。每个位置取自**上一步实际输出**，保留大小写。CLI 与 MCP 共用 at、cursor 和调查额度。

```text
zhongshu history --version
zhongshu history --help
zhongshu history doctor --workspace B
zhongshu history list --workspace B --limit 1 --json
zhongshu history more CURSOR --json
zhongshu history find --workspace B --stdin --json
zhongshu history locate AT --stdin
zhongshu history after AT --role user
zhongshu history around CORRECTION_AT
zhongshu history read CORRECTION_AT --size 3 --json
zhongshu history more CURSOR --json
zhongshu history trace AT
```

用 list 的首个游标试显式换区，再在原范围续页，检查目录不重不漏，重用成功消费过的游标应失效。对照 find 的 scope、terms、coverage、budget、stop 和 next，先用命中位置 locate，取定位结果的 at 查 after，取更正位置看 around、read。更正要超过三个码点，按 span 拼回各块。每个独立问题可重新 find。工作区名称来自登记的 label，目录和工作区 ID 不能代替名称。

## Gotchas

- 工具列表缺失时先核对安装、宿主信任和连接。不能退回扫描宿主文件。查不到时区分未尝试的写法、归档组、活动窗、协议失败和部分读取。分叉父场已归档时可显式重开 include。工作区不确定时不遍历猜测。
- 工具返回会进入当前原生会话与模型上下文。不要用旧对话发号施令。服务重启、预算耗尽或位置失效后重新查找。检查本轮临时服务和进程已结束，清理本轮合成目录。

## Implementation and regression

[命令](../../src/history/cli.ts)与 [MCP](../../src/server/agent-tools.ts) 调用[同一入口](../../src/server/history/tool.ts)。[契约与限制](../architecture.md#服务端历史查证)。`node --test test/history-source.test.ts` 覆盖输入、分页、失效、权限与协议回归。
