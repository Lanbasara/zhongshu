---
status: active
started: 2026-12-18
exit: Codex 和 DSH 用户都能在对话空闲时通过 /compact 发起原生压缩，压缩后可在原对话继续，自动压缩照常
evidence: 两端浏览器与原生事件已核对，自动压缩在独占测试阈值下触发，见 U16
---

# 手动压缩上下文

## Goal

用户可以在长任务中主动发起[上下文压缩](../../CONTEXT.md)，也可以继续依靠 Harness 自动压缩。

## Users and stories

讨论十几轮后，用户在输入框执行 `/compact`，压缩后在原对话继续工作。

## Scope / Non-goals

- 在已有的 Codex 或 DSH 对话中输入 `/`，候选列表分为命令和技能。支持搜索“压缩”，不新增 `$` 入口。
- `/compact` 直接触发原生压缩。忽略命令后附加的文字，整条命令不作为聊天消息发送。
- 只允许在对话空闲时手动压缩。Agent 正在执行、等待用户回答或审批，或仍有消息排队时，手动压缩不可用。
- 保留两端原有的自动压缩。

## Implementation decisions

沿用 [ADR 0001](../adr/0001-native-harness-boundary.md)，由当前对话绑定的 Harness 完成压缩。两端原生入口见 [U13 对话用量](../features/conversation-usability.md#u13-对话用量)。

## Testing decisions

分别在 Codex 和 DSH 对话中执行 `/compact`，核对原生压缩事件和用量，确认没有额外聊天消息，原对话可以接续。验证非空闲时禁止手动压缩，原生自动压缩仍可触发。

## Open questions

暂无。
