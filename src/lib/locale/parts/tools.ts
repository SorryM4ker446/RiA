/**
 * Tool catalogue interface copy.
 *
 * Everything a person reads from a tool — the picker's labels, the field
 * placeholders, and the result summary shown in the collapsed tool panel —
 * lives here. The English model instructions (`modelDescription`) belong to
 * the tool specifications in `src/tools/specs.ts` and `src/tools/workspace-specs.ts`.
 *
 * Punctuation is part of the copy, not decoration: these strings are rendered
 * directly and several are asserted verbatim by the E2E suite, so the full-width
 * marks are deliberate. Punctuation bound to a runtime value stays outside the
 * key (see `tools.*.joinSeparator` style keys below) so a translator can
 * reorder the surrounding words.
 */
export const toolsMessages = {
  "tools.listProjectDirectory.displayName": "浏览项目目录",
  "tools.listProjectDirectory.description": "分页列出已授权工作区中的一层目录。",
  "tools.navigateProjectCode.displayName": "TypeScript 代码导航",
  "tools.navigateProjectCode.description": "在工作区查找 TypeScript 符号的定义、引用或查看文件诊断。",
  "tools.searchProjectFiles.displayName": "搜索项目文件",
  "tools.searchProjectFiles.description": "按路径、文件名、类型、文本或正则表达式搜索工作区。",
  "tools.readProjectDiff.displayName": "审阅工作区差异",
  "tools.readProjectDiff.description": "查看工作区 Git 状态或本次执行已记录的文件写入。",
  "tools.editProjectFiles.displayName": "编辑多个项目文件",
  "tools.editProjectFiles.description": "一起审阅相关文件的差异，并按文件记录执行结果。",
  "tools.organizeExternalProjectFile.displayName": "整理本地文件",
  "tools.organizeExternalProjectFile.description": "按会话命令审批规则新建、复制、改名、移动或可恢复删除一个本地文件。",
  "tools.organizeProjectFile.displayName": "整理项目文件",
  "tools.organizeProjectFile.description": "按会话审批规则批量整理工作区文件和目录，支持复制、移动、改名、删除和显式覆盖文件。",
  "tools.findExternalProjectFiles.description": "按用户描述的名称在常用本机目录中定位文件。",
  "tools.readExternalProjectFile.description": "读取指定的本地文本、图片或文档，内容将发送给当前模型。",
  "tools.editExternalProjectFile.description": "按会话编辑规则修改指定的本地文本文件。",
  // --- shared ------------------------------------------------------------
  "tools.toolCalling.displayName": "工具调用",
  "tools.toolCalling.description": "模型自己判断该用哪个工具，用完带着结果继续回答。",
  "tools.searchKnowledge.hint": "想查什么？",
  "tools.createTask.hint": "要做什么，什么时候？",
  "tools.webSearch.hint": "想搜索什么？",
  "tools.saveKnowledgeEntry.hint": "写下要保存的内容",
  "tools.readDocument.hint": "想了解什么？",
  "tools.convertDocument.hint": "附加文件或选择文档，发送即可转换",
  "tools.extension.hint": "说说想让它做什么",
  "lib.chat.invocation.toolNotCallable": "这个工具不能直接调用。",
  "lib.chat.invocation.toolNotInTemplate": "当前助理模板不允许使用这个工具。",
  "lib.chat.invocation.modelCannotCallTools": "当前模型不支持调用工具，请换一个模型。",
  "lib.chat.invocation.toolUnavailable": "这个工具现在不可用，请先完成配置。",
  "lib.chat.invocation.skillUnavailable": "这个技能已停用或卸载，请重新选择。",

  // --- searchKnowledge ----------------------------------------------------
  "tools.searchKnowledge.displayName": "知识检索",
  "tools.searchKnowledge.description": "在你的文档和知识条目里找答案，并附上出处。",
  "tools.searchKnowledge.hitOne": "查询「{query}」命中 1 条：{title}（{source}）",
  "tools.searchKnowledge.hitMany": "查询「{query}」命中 {total} 条，首条为 {title}（{source}）",

  // --- createTask --------------------------------------------------------
  "tools.compactContext.displayName": "压缩上下文",
  "tools.compactContext.description": "对话太长时整理前面的内容，腾出空间继续。",
  "tools.compactContext.hint": "可以写上要重点保留的内容，发送后开始",
  "tools.extractMemory.displayName": "整理长期记忆",
  "tools.extractMemory.description": "模型判断值得记住时，把你说过的内容整理进 MEMORY.md。",
  "tools.findExtensionTools.displayName": "按需加载工具",
  "tools.findExtensionTools.description": "按名称或用途查找内置工具和扩展工具，需要时加载完整参数。",
  "tools.readConversationHistory.displayName": "查看对话原文",
  "tools.readConversationHistory.description": "查找这段对话里被摘要或缩短的原始内容。",
  "tools.createTask.displayName": "创建任务",
  "tools.runSubagent.displayName": "交给子代理",
  "tools.runSubagent.description": "子代理在独立上下文中工作，默认只读，可限制工具或指定只读子目录。显式继承权限时仍遵守对话的审批规则，需要你批准的操作会交回主助手处理。支持后台运行。",
  "tools.generateImage.displayName": "生成图片",
  "tools.generateImage.description": "按对话内容写好完整的画面描述，用默认的生图模型画出来，图片显示在对话里，可以接着修改。每次生成都会产生费用：你在这一轮里明确要它画时直接生成，否则先问你；完全访问下不再询问。",
  "tools.checkSubagents.displayName": "查看子代理",
  "tools.analyzeReport.displayName": "核对报告",
  "tools.analyzeReport.description": "按条件筛选、统计已完成的子代理报告，并对照原文核对候选答案。",
  "tools.checkSubagents.description": "列出这个对话的子代理和各自正在做什么，也能再次读取报告。",
  "tools.createTask.description": "安排一件让 RiA 到点自己去做的事，可以只做一次，也可以重复。",

  // --- webSearch ---------------------------------------------------------
  "tools.webSearch.displayName": "联网搜索",
  "tools.webSearch.description": "上网查最新的信息和资料。",
  "tools.askUser.displayName": "向你提问",
  "tools.askUser.description": "需要你做决定时，给出几个选项请你选。",
  "tools.updatePlan.displayName": "任务清单",
  "tools.updatePlan.description": "把多步任务列成清单，边做边勾选。",
  "tools.readWebPage.displayName": "读取网页",
  "tools.readWebPage.description": "读出网页正文，长页面分段读。",
  "tools.readWebPage.fakeIpDisabled": "{host} 的 DNS 只返回了代理虚拟地址（fake-IP）。可在「设置 → API 密钥 → 连接与站点选项」启用「代理虚拟地址回查」，或在代理中让该域名返回真实 IP。",
  "tools.readWebPage.fakeIpUnverified": "{host} 的 DNS 返回了代理虚拟地址（fake-IP），Cloudflare 安全 DNS 回查未能确认公网地址。请检查代理连接或让该域名返回真实 IP。",
  "tools.readWebPage.hint": "想读哪个网址？",
  "tools.webSearch.resultCountLabel": "结果数（可空）",
  // --- saveKnowledgeEntry ---------------------------------------------------------
  "tools.saveKnowledgeEntry.displayName": "保存知识条目",
  "tools.saveKnowledgeEntry.description": "把信息存进知识库，之后可以检索和引用。",

  // --- local files ----------------------------------------------------------
  "tools.listLocalFiles.displayName": "列出资料目录",
  "tools.listLocalFiles.description": "列出你授权的目录里有什么，可按层级展开。",
  "tools.listLocalFiles.result": "{folder} 中有 {count} 项：",
  "tools.readLocalFile.displayName": "读取资料文件",
  "tools.readLocalFile.description": "读取授权目录中的一个文本、Markdown、PDF 或 Word 文件。",
  "tools.readLocalFile.result": "已读取 {path}：",
  "tools.writeLocalFile.displayName": "新建资料文件",
  "tools.writeLocalFile.description": "在授权目录中新建一个 Markdown 或纯文本文件；同名文件一律不覆盖。",
  "tools.writeLocalFile.result": "已新建 {path}（{size} 字节）。",
  "tools.localFiles.manualLabel": "手动：资料目录",
  "tools.localFiles.placeholder": "输入相对路径...（Enter 手动触发）",
  "tools.localFiles.pathPlaceholder": "相对授权目录的路径...",
  "tools.localFiles.pathLabel": "相对路径",
  "tools.localFiles.grantLabel": "授权目录 ID",
  "tools.localFiles.contentLabel": "文件内容",
  "tools.localFiles.emptyFolder": "（空）",
  "tools.localFiles.truncated": "（内容过长，已截断）",
  "tools.localFiles.noGrant": "你还没有授权任何资料目录。",
} as const;
