# 中书领域语言

中书是可自托管的个人 Agent 工作台，让用户在电脑和手机上发起工作、接续对话并处理成果。

## Language

**工作区（Workspace）**：
用户选定的工作目录及其资料，是对话开展工作的上下文。
_Avoid_：项目目录、仓库根、workspace root

**工作区登记（Workspace registration）**：
中书实例内关联工作目录与对话的记录。同一登记拥有稳定身份，显示名和是否启用可以变化。

**对话（Conversation）**：
用户与一个 Agent 持续交流的单位，可以包含多轮运行。
_Avoid_：会话（session）、聊天（channel）

**Harness**：
提供 Agent 执行、工具、上下文及原生子 Agent 能力的运行系统。当前接入 Codex App Server 与 DSH Web Host。
_Avoid_：Agent 后端、原生服务（作为业务概念时）

**上下文压缩（Context compaction）** 指 **Harness** 用摘要替代部分早期内容，为同一段**对话**的后续交流腾出上下文空间。它可以由 **Harness** 自动触发，也可以由用户手动发起。

**主 Agent（Main agent）**：
一段对话直接对应的原生执行者，接收用户的输入，并可在执行中派生子 Agent。
_Avoid_：根会话、lead（作为通用业务概念时）

**子 Agent（Sub-agent）**：
在一段对话的执行中，由主 Agent 或另一个子 Agent 通过 Harness 原生派生的下级执行者，有自己的原生身份和执行过程。
_Avoid_：子会话、子线程、子代理、worker（作为业务概念时）

**团队（Agent Team）**：
DSH 中以主 Agent 为负责人、以若干子 Agent 为成员并共享任务清单的原生协作形式。
_Avoid_：小组、工作组

**Agent 预设（Agent preset）**：
DSH 中决定 Agent 工具与工作方式的一组原生组合，例如标准、PTC。
_Avoid_：profile（DSH 的 profile 指 Host 的运行形态，如 web、desktop）、模式（单独使用时）

**插件的全局范围（Instance-wide plugin scope）**：
一个中书实例内，所选 Harness 的原生插件安装与启用范围。界面称「实例共享」。

**轮（Turn）**：
Harness 接受一次用户输入后的一段原生执行。
_Avoid_：运行（当只指单次输入时）

**运行（Run）**：
Harness 接受输入后的一段执行过程；一次追加输入不一定对应一次新的运行。
_Avoid_：轮次（当需要区分原生 turn 时）

**操作（Operation）**：
用户的一次明确动作，例如发送、追加、停止或回答；一次操作的多次网络重试仍是同一次操作。
_Avoid_：请求、命令

**待处理请求（Pending Request）**：
Agent 等待用户回答的问题或等待批准的具体操作。
_Avoid_：审批（只指其中一种）

**自动任务（Automation）**：
由 Harness 原生保存、按时间把一段指令投递给 Agent 的任务，包括什么时候、指令、投递目标和状态。
_Avoid_：提醒（指给人的提醒）、定时器、cron（只是时间写法之一）

**投递目标（Delivery target）**：
自动任务每次投递的去处：一段已有对话；首次投递新建、之后复用的对话；或每次投递新建的对话。

**主动通知（Agent notification）**：
Agent 判断需要用户关注时发出的一句话摘要，以及结果所在的位置。
_Avoid_：提醒、告警

## Relationships

- 一个**工作区**可以有多段**对话**；每段对话固定一个 **Harness**、模型和权限；DSH 对话另固定一个 **Agent 预设**。
- 一段**对话**包含多次**轮**和**运行**；一次**操作**对应一个稳定编号。
- **待处理请求**绑定原生会话和有效代次，多端只处理一次。
- 一段**对话**有一个**主 Agent**，可以有多个**子 Agent**；子 Agent 属于派生它的那段对话，可以再派生子 Agent。
- **团队**属于一段 DSH 对话；团队成员都是这段对话的子 Agent。
- 一个**自动任务**每次投递，在它的**投递目标**里引起一次**运行**；这次运行可以发出**主动通知**。

## 规则

- 只定义项目特有概念，不收通用编程术语。
- 定义“它是什么”，不是“它怎么做”。
- 不写实现、规格或状态；这些属于 ADR、spec 和 feature map。
