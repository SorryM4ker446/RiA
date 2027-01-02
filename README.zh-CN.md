# RiA

[English](README.md) · **简体中文**

**运行在 Windows 桌面上的本地优先 AI 助手。它能在工作区读写文件、执行命令并核验结果，由你控制工具权限。**

![RiA 根据用户自己的资料回答问题并注明出处](docs/images/chat.png)

对话、文档、记忆和设置都保存在你的电脑上。对话可以使用 OpenRouter，也可以直连 DeepSeek、OpenAI 或 Anthropic。OpenRouter 和 OpenAI 还提供图像和嵌入模型。桌面设置里可[添加自定义网关](docs/model-catalog.md#supported-connections)。[哪些内容会发给外部服务](#隐私)

Windows x64 · [项目版本 0.1.29](package.json) · [开始使用](#开始使用) · [文档导航](docs/README.md) · [下载安装包](https://github.com/SorryM4ker446/RiA/releases)

本指南按最新开发进度编写，已安装版本的功能可能有所不同。

## 在执行过程中调整方向

RiA 工作时，可以用**引导**调整当前回复，用**排队**把另一件事留到下一轮，或用**停止**中断执行。下图中，RiA 根据引导只保留了报销期限和逾期处理办法，翻译成英文的请求则在排队。

![当前回复已按引导精简，英文版请求在输入框上方排队](docs/images/steering.png)

- 在同一条回复里按实际顺序查看思考过程、工具调用和每次引导，确认引导是否已交给模型。停止会让尚未应用的引导过期，排队消息仍可能继续发送，已开始的操作也可能完成。
- 切到其他会话时，当前工作可以继续。桌面端按会话保存草稿、排队消息和待确认的提交。重新连接后，如有发送状态未确认的消息，先核对再重发。
- 展开**执行记录**可以查看步骤、来源、子代理报告、本次回复累计消耗的 Token 和已知费用。输入框旁的圆环显示最近一次记录或估算的上下文占用。

[会话](docs/conversation-management.md) · [执行记录](docs/execution-history.md) · [单次回复用量](docs/model-usage.md#turn-usage)

## 输入 / 就能用工具

![斜杠菜单列出读取文档、知识检索和创建任务等工具](docs/images/slash-menu.png)

在输入框里打 `/`，可以选择工具、Skill 或助理模板。模型也能自己选择工具，按需加载更多工具的说明。你可以让它检索知识库、把文档转成 Word、阅读网页或设置定时任务。

处理项目时，先选择工作区，再输入 `@` 引用文件或文件夹。RiA 可以搜索文件、跳转查看 TypeScript 代码、跨文件编辑、在后台运行 PowerShell 命令并检查日志。你可以跟着任务清单查看进度，遇到需要决定的地方直接回答。

主助手可以把审阅等独立工作交给子代理，在前台等待结果或让它在后台运行。子代理默认只读，凭任务说明开始工作。主助手也可以附上摘要或经过筛选的会话快照。共享上下文不会扩大权限。引导会请求停止本轮仍在执行旧计划的子代理，主助手可以按新要求重新委派。

[工具](docs/tool-readiness.md) · [任务清单与提问](docs/plans-and-questions.md) · [子代理上下文](docs/subagents.md#choosing-context) · [助理模板](docs/assistant-templates.md)

## 控制工具怎样执行

![审批卡对比财务窗口服务时间修改前后的内容](docs/images/approval.png)

每段会话都能单独选择审批规则。**询问**会在编辑或整理文件、执行命令、调用扩展前等待批准。**自动接受编辑**允许直接编辑文本。**自动**还会先审查文件整理、命令和扩展调用，再决定是否询问。**完全访问**允许在已配置的权限范围内直接执行。

**即使选择“询问”，读取文件也可能直接把内容发送给模型，无需另行审批**。未选择文件夹时也能读取支持的单个本地文件，包括工作区外的文件。PowerShell 需要已授权的工作区，命令以当前 Windows 用户的权限运行，工作目录并不构成沙箱。

可以按回复查看文件差异，在保留的版本可用时撤销或重做符合条件的修改。[审批规则](docs/terminal-tools.md#approval-rules) · [单个文件](docs/terminal-tools.md#files-outside-the-workspace) · [撤销与重做](docs/terminal-tools.md#undoing-a-replys-file-changes)

## 从你的资料里找答案

![知识库里按主题整理的文档](docs/images/knowledge.png)

导入 PDF、Word、Markdown 或文本文件，预览提取出的文字，再按主题整理。可以同步文件夹来跟进资料变化，用本地 OCR 识别扫描版 PDF。地址和定义这类简短信息可以存为知识条目。

本地关键词检索可以直接使用。选择嵌入模型后，还能按语义检索。RiA 分批建立索引，文档更新时可以复用未变的分块。对话会保留引用时的摘录。打开来源可以查看当前文档，如果内容有变化，RiA 会提示你。[知识库](docs/document-knowledge.md) · [文档处理](docs/document-processor.md)

## 保留重要信息

![设置“你的 RiA”中按主题整理的长期记忆](docs/images/memory.png)

打开会话的长期记忆后，RiA 可以把你的偏好和项目背景等长期信息记入 **MEMORY.md**。在**设置 → 你的 RiA** 里可以按主题查看、修改或删除记忆。

在同一段长对话里，上下文快满时，RiA 可以把较早的内容压缩成摘要。你也可以从 `/` 菜单手动压缩，并说明需要保留什么。模型需要核实细节时仍能查阅消息原文。[长期记忆](docs/long-term-memory.md) · [上下文管理](docs/context-management.md)

## 模型和密钥都是你的

![我的模型里来自 OpenRouter 的对话、图片和嵌入模型](docs/images/models.png)

搜索并选择服务商，从目录添加模型，为不同用途选择默认模型。不支持工具调用的对话模型仍可回答文本问题。你可以配置备用模型，还可以选择**内部子代理模型**处理摘要和审批审查等工作。

更换 API 密钥后，模型库和默认选择会保留，RiA 会刷新相关目录。服务商明确拒绝访问时，受影响的模型或用途会暂停使用。你可以在模型库中[验证权限](docs/model-usage.md#after-changing-an-api-key)，确认后会发送一次可能计费的固定样例。

用量可以按请求或按回复查看。回复用量计入委派任务的调用，区分服务商报告的费用、估算费用和未知费用。独立的后台索引调用可以在用量历史中查看。[模型与用量](docs/model-usage.md)

## 扩展

- **社区 Skill** 来自 skills.sh，按需提供说明和参考文件。安装 Skill 不会运行脚本，也不会授予文件权限。
- **MCP 服务和 HTTP 接口**可以自行配置。MCP 服务支持 Streamable HTTP 和本地 stdio，也可以从官方 MCP Registry 发现。调用遵循当前会话的审批规则。[连接](docs/extensions.md)
- **RiA 插件包**（`.ria-plugin.json`）可以把 Skill 和连接一起安装。[插件](docs/plugin-packages.md)

## 还有这些

| 功能 | 用途 |
| --- | --- |
| 对话 | 支持流式回答、代码高亮、公式、Mermaid 图，以及图片、PDF 和 Word 附件。支持搜索、标签、未读标记、归档和导出。[会话](docs/conversation-management.md) |
| 媒体 | 通过 OpenRouter 或 OpenAI 生成、编辑图片。在本地私有媒体库中查看、播放和下载历史视频。[媒体库](docs/media-library.md) |
| 任务 | 提示词任务有独立会话，可以运行一次或定期执行。也可以单独设置定时备份、备份提醒和通知偏好。[任务](docs/tasks.md) |
| 桌面 | 托盘、全局快捷键、命令面板（**Ctrl+K**）、回答或任务完成时的通知、应用内更新、浅色和深色主题、中英文界面。[桌面](docs/desktop.md) |
| 你的数据 | 备份与恢复、存储清理、定时备份任务、工作区回顾，以及把数据或缓存移到其他磁盘。[备份](docs/workspace-backups.md) · [存储](docs/media-storage.md) · [数据位置](docs/data-location.md) |

![浅色主题下的同一段对话](docs/images/chat-light.png)

<sub>截图来自 Windows 上运行的 RiA 0.1.28 开发版（Electron），使用演示数据和模拟的模型回复。</sub>

## 开始使用

1. 在 Windows x64 上，从 [Releases](https://github.com/SorryM4ker446/RiA/releases) 下载带 RiA 安装界面的 `RiA-Setup-<version>-x64.exe`，或选择 Windows Installer 版 `RiA-<version>-x64.msi`。本地出包见[构建安装包](#构建安装包)。
2. 打开**设置 → API 密钥**，选择服务商，填入密钥，保存并重启本地服务。图像与嵌入可选 OpenRouter、OpenAI 或兼容的自定义连接。
3. 在**设置 → 模型**里把模型加入“我的模型”，并选一个默认对话模型。要操作文件、按需读取 Skill 参考资料或在对话中检索知识库，请选支持工具调用的模型。要按语义检索，再选一个嵌入模型。
4. 在**工作区权限**里授权文件夹，再到输入框上方把它选为当前会话的工作区。输入 `/` 选择工具，或在**知识库**导入希望跨会话检索的文档。

不配置任何模型服务，也可以查看历史、做本地关键词检索和定时备份。任务在 RiA 运行时执行，最小化到托盘也可以。

## 隐私

桌面安装版默认把工作区数据保存在 `%APPDATA%\RiA\data`。在**设置 → 存储**里可以分别搬迁数据和缓存。桌面端使用操作系统提供的加密能力保护 API 密钥。便携备份不包含设置中的 API 密钥、本地访问凭据和保存桌面草稿与队列的数据库。**备份文件未加密**，消息或文档中写入的敏感信息仍可能包含在内。

模型请求可能包含对话历史、附件、文件片段、记忆、指令和工具结果。选择嵌入模型意味着允许后台索引把文档片段、相关上下文和知识条目发送给该服务商。联网搜索、网页读取和连接器也会访问相应的外部服务。处理敏感数据前，请检查模型、扩展和文件夹设置。[接口安全](docs/api-security.md) · [备份](docs/workspace-backups.md)

## 开发

RiA 基于 Electron、Next.js、Vercel AI SDK、Prisma 和 SQLite。Windows x64 工作流使用 Node.js **24.9.0** 和 npm **11.19.1**。

```powershell
npx --yes npm@11.19.1 ci
npm run db:generate
node node_modules/electron/install.js
npm run desktop:dev
```

Electron 负责管理本地 Next.js 服务，密钥在桌面端设置里配置。`npm run dev` 可以在浏览器中调试共用界面。两种开发模式默认共用 `.desktop-data/dev/app.db`。修改依赖后请运行 `npx --yes npm@11.19.1 audit --audit-level=low`。另见[项目结构](docs/project-structure.md)、[本地接口](docs/local-api.md)和[模型目录维护](docs/model-catalog.md)。

### 构建安装包

```powershell
npm run desktop:make
npm run desktop:setup
```

第一条命令按需准备指定版本的 WiX 并生成 MSI。第二条命令用 Windows 的 .NET Framework 编译器把已校验的 MSI 封装成离线安装程序。发布前需要更改版本号时，运行 `npm run desktop:version`，并同步两份 README 中的项目版本。

| 命令 | 产物 |
| --- | --- |
| `npm run desktop:build` | 经过校验的独立运行时，位于 `.desktop-runtime/` |
| `npm run desktop:package` | 解包后的应用目录位于 `out/RiA-win32-x64/` |
| `npm run desktop:make` | MSI 和校验信息，位于 `out/make/wix/x64/` |
| `npm run desktop:setup` | RiA Setup EXE 及 SHA-256，位于相同目录 |

安装时可以选择程序目录。工作区数据默认在 `%APPDATA%\RiA\data`，与程序目录分开。手动触发的发布流程会生成带签名更新清单的 GitHub 草稿版本，已安装的 RiA 可以在设置里查看并安装已发布的版本。目前没有配置 Windows 代码签名。另见[桌面开发与发布](docs/desktop.md)和 [Windows 发布验收](docs/windows-release-acceptance.md)。

关闭自动检查只影响普通更新。安装版仍会在启动时和每 6 小时检查[最低支持版本](docs/desktop.md#in-app-updates)。如果休眠期间错过了检查，唤醒后会补查。低于该版本时，只能选择**立即更新**或**退出应用**。断网时仍执行本机已保存且验签通过的更新要求。

### 验证

首次运行浏览器测试前，先安装 Chromium。`npm test` 包含类型检查、Lint、数据库结构漂移检查、服务端和桌面模块测试、诊断及 Chromium 端到端测试。

```powershell
npx playwright install chromium
npm test
```

单独验证本地数据库和真实 Electron 窗口时，按以下顺序运行。

```powershell
npm run test:db
npm run desktop:build
npm run test:desktop:smoke
npm run test:desktop:window:e2e
```

默认回归使用隔离数据和模拟服务。真实模型评测需要单独启用，可能产生费用。安装、升级和回滚还需在 Windows 上单独验收。详见[测试](docs/testing.md)和 [CI 验证](docs/ci-validation.md)。

### 升级旧工作区

迁移旧版按账户存储的数据前，先用 `npm run workspace:status` 和 `npm run workspace:inventory` 查看迁移计划和文件清单。如果涉及多个账户，需要明确选择保留哪一个。创建快照和恢复数据的步骤见[工作区升级与恢复](docs/workspace-upgrade.md)。

### 项目结构

从[架构导航](docs/README.md#architecture)可以追踪一条消息如何从桌面窗口写入数据库。[Agent 架构](docs/agent-architecture.md)说明普通聊天、定时执行的提示词和子代理任务共用哪些执行逻辑。

| 路径 | 职责 |
| --- | --- |
| `electron/` | 主进程、预加载桥接、设置、迁移和桌面安全 |
| `src/app/` | 页面和本地接口路由 |
| `src/features/` | 按功能划分的界面 |
| `src/lib/chat/` | 请求、上下文、压缩、流式输出和持久化 |
| `src/lib/agent/` | 共享的步骤策略、执行检查、工具调度与运行记录 |
| `src/lib/agents/` | 内部模型任务、子代理委派、上下文交接与报告 |
| `src/lib/ai/`、`src/lib/models/` | AI SDK 客户端、服务商适配、模型选择与用量统计 |
| `src/lib/scheduler/` | 定时调度、提示词任务执行、备份与提醒 |
| `src/lib/documents/` | 文档提取、分块、索引和混合检索 |
| `src/lib/knowledge/` | 知识条目及其检索 |
| `src/lib/memory/` | 长期记忆（MEMORY.md）及其主题 |
| `src/tools/` | 工具定义、发现、审批和执行 |
| `src/lib/plugins/`、`src/lib/extensions/` | 插件包、Skill、MCP/HTTP 连接和 Registry 发现 |
| `src/db/` | Prisma 结构和 SQLite 迁移 |
| `scripts/` | 开发、迁移、打包和验证脚本 |
| `tests/` | 服务端、浏览器和桌面端回归测试 |

## 许可证

RiA 采用 [GNU 通用公共许可证第 3 版](LICENSE)，仅限此版本（`GPL-3.0-only`）。在项目有权授权的范围内，所有旧版本的源码也按同一许可证提供。此前按 MIT 授予的权利继续有效。授权范围和第三方许可说明见 [NOTICE.txt](NOTICE.txt)。

使用按 GPL-3.0-only 分发的 Windows 官方安装包时，可在 [Releases](https://github.com/SorryM4ker446/RiA/releases) 中找到对应版本，点击源码链接下载源码和构建脚本。安装后，许可证正文 `LICENSE` 和授权声明 `NOTICE.txt` 位于安装目录的 `app-<version>/resources/` 子目录中。
