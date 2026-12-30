# 工作区文件阅读与编辑

## Sub-features

- 可编辑格式为 UTF-8 的 Markdown、TXT、JSON、YAML、TOML、INI，上限 256 KiB。Markdown 可预览当前稿件；超过 64 KiB 时默认打开原文，按需分页渲染预览。HTML 和 HTM 只读，上限 1 MiB。报告保留支持的结构、样式、静态 SVG 与嵌入位图。脚本和网络资源不加载。
- TypeScript、JavaScript、CSS、Python、Shell、Go、Rust、Java、C、C++ 和 SQL 的常用源码扩展名以 UTF-8 原文只读打开，上限 256 KiB。
- 目录仅接受已登记工作区内的相对路径。列表隐藏隐藏项与符号链接，文件内容拒绝符号链接、硬链接和特殊文件。目录一次最多显示 200 项。
- [运维登记的归档目录](../../README.md#preserving-paths-when-archiving-folders)可由旧路径打开。登记仅在同一工作区的根目录标记精确匹配时生效。对话、选取文件、图片和条件保存使用同一份当前文件。归档不限制 Agent 的访问权限。
- 写入要求操作者满足 [managedWrites 配置前提](../../README.md#harness-connections)。相交目录内全部已关联对话都须经过原生空闲核对。等待、排队、失联、结果未知或仍保留中断状态时暂停保存。保存时检查版本，同一旧版本的后续提交会被拒绝。
- DSH 工作区点「编辑」进入维护模式。中书先确认空闲并禁止新执行，控制器确认专用 Host 退出后才开放编辑。维护门禁单独查询原生状态及任务终态，聊天正文同步由对话路径处理。保存成功、退出编辑或返回对话时恢复原 Host。浏览器直接关闭时维护状态保留，重新打开阅读器可点「恢复 Agent」。
- 草稿留在当前页面内存。保存被拒绝时保留稿件。「重新打开」会在确认放弃草稿后读取远程版本。

## How to get to it (user POV)

在已登录工作台的侧栏选择「工作区文件」。进入阅读器后，点顶部文件名按钮展开或收起文件列表浮层。选择文件后浮层关闭。桌面可并排或展开，手机从全屏阅读器返回对话。工作区可切换，已有对话仅用于预选所属工作区。

也可从对话结果末尾的「本轮文件」打开对应工作区的当前文件，见[本轮文件验收](conversation-usability.md#u11-本轮文件)。

## Driving it with Harness

遵循[共同入口](README.md#独立执行验收)。fixture 可从[标准启动入口](README.md#launch从干净克隆开始)启动，合成工作区位于本次 root 的 `workspace-a` 和 `workspace-b`，已启用条件保存。受管写入（原地保存）场景先读目标工作区的 `GET /api/private/workbench/workspaces/<id>/edit-status`：返回 `editable:false` 且 reason 为 `workspace_writes_unmanaged` 说明实例没有启用 managedWrites 协调，受管写入相关步骤记 BLOCKED（缺操作者前提，不是产品缺陷）；真实 Codex 的受管写入需要操作者提供带 `"managedWrites": true` 的 harness 配置。真实 Codex 与 DSH 按[真实 Host 前提](README.md#native真实接入分支)各跑一轮。使用全新的合成工作区和管理员会话，准备 Markdown、TXT、一个配置文件及一份有长文、宽表、图形的自包含报告。报告放在子目录，分别链接一个存在、一个不存在和一个越界的底稿。以测试专用的合成私有请求和脚本标记检查报告隔离。

1. 从桌面和手机侧栏打开报告，核对版式和可读内容。从滚动后的位置点开工作区内的底稿，再返回，观察原位置。拒绝越界和不存在的目标，报告不发出私有请求，脚本标记不出现。
2. 双页面打开同一 Markdown 版本。在一端编辑、预览、保存，独立检查原文件字节并在另一页面重读。另一端保存旧版本时核对冲突、草稿及磁盘仍是先保存的版本。另测试 TXT、配置样本和 HTML 只读。
3. Codex 和 DSH 分别从同一工作区的另一段对话执行可观察的合成任务。运行时保持阅读，核对编辑不可用、未保存稿保留，直接调用保存也被拒绝。空闲后分别验证未变更可保存和已变更触发冲突。验证执行与保存竞争、失联及停止后的拒绝行为。
4. 核验实例能否启用原地保存时，另在自有隔离工作区驱动有超时上限的后台写入工具。让父命令退出、原生对话回到空闲，独立核对子进程仍存活且能否在手动保存后写回文件。用实际 PID、工作目录和磁盘字节区分原生空闲与写入已收束；Host 在容器里时 PID 属于容器的进程命名空间，须在该执行环境内核对，进不去时这一项记 BLOCKED，可用工具定时写入的标记文件作为替代证据，但要写明它不证明进程已退出。在 DSH 上进入编辑后，核对容器和写入进程确实退出，保存后尝试释放旧工具，磁盘仍须保留手动内容。退出编辑，核对原生会话身份和同会话下一轮。暂停或恢复结果未知时，核对保存和派发均被拒绝。

5. 性能复验用 1、20、100 段同工作区对话及接近 256 KiB 的文本。分别测点击反馈、原生空闲核对、Host 退出和文件读回。核对门禁没有调用聊天历史同步、隐藏标签页停止轮询、支持 Web Locks 的同浏览器可见页共享兜底查询、Markdown 原文和预览往返后选区与滚动保持。使用超长单行配置和含中文、表格及代码块的 Markdown，保存后独立核对字节。

## Gotchas

原生轮次状态与独立进程是否仍在写入分别核对。容器隔离工作区外的文件，仍需另外约束工作区内的后台写入。保存成功以实际文件字节为准。

### W01 归档前的链接

用共同入口的独立 fixture 初始化并登录，停止本次服务。以下准备只在该 fixture 的 root 操作，按原端口和 root 重启后从页面验证。这里用报告固定一条移动前已有的链接，无需模型生成。

```sh
(
  set -eu
  umask 077
  cd "$zh_verify_root"
  printf '%s\n' '[{"workspaceId":"a","archive":"archive","directories":["old"]}]' > data/workspace-archives.json
  cd workspace-a
  mkdir old archive
  printf '%s\n' 'archive-before' > old/note.md
  printf '%s\n' '<a href="old/note.md">先前链接</a> <a href="other/note.md">未登记链接</a>' > links.html
  mv old archive/old
  ln -s archive/old old
  ln -s archive/old other
)
```

1. 从「工作区文件」选择 Fixture A，根列表有 archive 和 links.html，没有 old 或 other。打开报告，点「先前链接」，核对正文为 archive-before。
2. 通过该旧入口编辑并保存为 archive-after，独立读取磁盘上两个路径，确认字节相同且都是新内容。刷新后在列表逐层打开 archive/old/note.md，核对正文。
3. 重新打开报告，点「未登记链接」，应拒绝打开，不展示目标正文。记录两次链接的实际读取请求路径与状态、磁盘结果和浏览器观察。按共同入口清理。

## Implementation and regression

定向回归入口为 `node --test test/resources.test.ts test/workbench.test.ts test/workspace-archives.test.ts`。它验证认证、CSRF、路径、只读类型、旧版本和发送竞争的服务端行为，原生状态使用替身。真实浏览器及两个原生 Host 各自留证。
