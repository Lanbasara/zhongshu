# 工作区收藏与下一问

按 [ADR 0014 收藏边界](../adr/0014-native-history-source.md#工作区收藏) 保存入口。独立新稿的寿命、首发和恢复仍按 [C01–C14](conversations.md)。DSH 可按 [ADR 0011](../adr/0011-dsh-prepared-session.md) 预备空会话供技能选择，首发前没有用户输入。

## Sub-features

B01 原话与自写问题。B02 工作区、编辑、重启和回原处。B03 带到独立新稿。B04 归档、离线与删除。B05 续谈、分叉、压缩和空白新开。

## How to get to it (user POV)

打开一段已结束本轮的对话，将指针移到普通用户消息或助手回复，点书签图标「收藏原话」，填短标题，可写说明，点「保存收藏」。侧栏「收藏」可选择工作区，用「写问题」保存自己的文字，也可主动粘贴另存。打开任一条可编辑或移除，核实原话后可「回原文」。点「带到新对话」才把预览中的文字放进独立草稿，编辑后自行发送。手机从左上角展开侧栏。

## Driving it with Harness

按[共同入口](README.md)启动独立现场并登录。用两个不同的工作区 A、B。桌面与 390px 窄屏都检查可操作、无横向溢出。每项记录前后会话、调用数、可见文本和焦点。fixture 用 CLI complete 结束一轮，以 inspect 核对调用数。原生分支用隔离 Codex App Server、DSH Web Host 及各自合成工作区，可用固定回环应答并注明范围。两端分别建一段普通对话，至少一条消息含空行和第二段，首问、回复、标题和说明各有不同标记。避开真实聊天和日程。

1. **B01**　在同一对话收藏一条提问和一条回答。另写问题并保存。侧栏打开三条分别核对全文。用「写问题」粘贴另存时更改一处，原话不受影响。列表只显示短标题、种类和保存时间。
2. **B02**　编辑标题、说明和自写正文，关闭标签页，重开并退出再登录。只重启本次中书，保留原生 Host 和数据目录，重新进入。切到 B 不见 A 的内容，切回 A 能读到修改。原对话改名不影响核对。「回原文」应滚到并聚焦原消息，检查 `document.activeElement.dataset.messageId` 与原条目，不能只看标题。
3. **B03**　分别带入两类，逐字比较预览与「给 Agent 的消息」，包含空行，排除旧标题、说明、账户和其余历史。改写、取消、开空白新稿，回到收藏，原记录不变。观察首发前无新正式对话或模型请求。再次带入，编辑并发送。按[首发恢复](conversations.md)做重复点击、丢响应、刷新重试对照。fixture 用 inspect 的 submitCalls，原生用 Codex thread/items/list 中首条 userMessage 或 DSH session/events 中来源为 user 的首条 user/message 核对输入及次数，过滤原生环境消息。禁止记录凭据、完整会话或真实正文。
4. **B04**　按 [M03、M07](conversation-management.md) 归档再读，确认归档不变。fixture 可用 disconnect / reconnect 控制，核不出原话时提示、禁止带入，恢复后可重试。无子分叉的 Codex 原对话经管理入口确认删除后，仅留标题说明，先前带入的草稿、自写问题仍在。DSH 只验证归档。取消收藏、删除问题后重开列表。等长改写、撤权、库内清理及旧备份恢复用下方回归核对。
5. **B05**　继续原对话，按 [C15](conversations.md#c15-对话分叉) 从一轮分叉。两场相同前缀不替换出处。按 [U16](conversation-usability.md) 在支持的原会话压缩，核实原件仍在则可读，缺失就提示，不取摘要。新建空白稿不带历史。fixture 不支持的原生命令单列。

## Gotchas

只收藏已完结的普通消息文字。列表不预取正文。进行中、未登记、移除工作区、来源缺失、读取超限或无法核实会被拒绝。原文超出既有 16,000 字符草稿上限时可回看，明确提示精简，不截断代发。粘贴过长的自写问题也会提示精简，保留输入，禁止直接保存。退出会清浏览器草稿。删除只针对当前记录，恢复旧备份可能再次看到旧条目。

## Implementation and regression

[界面](../../src/web/bookmarks.tsx) · [契约](../../src/shared/bookmarks.ts) · [服务](../../src/server/bookmarks.ts) · [原件核对](../../src/server/history/bookmark.ts) · [存储](../../src/server/bookmark-store.ts)。运行 `node --test test/history-source.test.ts test/workbench-http.test.ts test/new-conversation-state.test.ts`。
