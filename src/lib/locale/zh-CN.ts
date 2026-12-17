/**
 * Simplified Chinese interface copy — the single place Chinese lives for
 * anything the user reads.
 *
 * Keys are flat and dotted so they stay greppable, and a missing key becomes a
 * type error instead of an undefined render. English will live beside this file
 * as `en-US.ts` with an identical key set; nothing else changes to switch.
 */
import { apiMessages } from "./parts/api";
import { chatMessages } from "./parts/chat";
import { toolActivityMessages } from "./parts/tool-activity";
import { clientMessages } from "./parts/client";
import { libraryMessages } from "./parts/library";
import { pageMessages } from "./parts/pages";
import { toolsMessages } from "./parts/tools";
import { serverMessages } from "./parts/server";

import { interfaceMessages } from "./parts/interface";

import { errorMessages } from "./parts/errors";
import { locationMessages } from "./parts/locations";

const base = {
  // --- shell -------------------------------------------------------------
  "brand.name": "RiA",
  "nav.home": "首页",
  "nav.chat": "聊天",
  "nav.conversations": "管理会话",
  "nav.knowledge": "知识库",
  "nav.media": "媒体资源库",
  "nav.settings": "设置",
  "nav.label": "工作区导航",
  "nav.environment": "Local",
  "nav.expandSidebar": "展开侧边栏",
  "nav.pinSidebar": "固定侧边栏",
  "nav.foldSidebar": "收起侧边栏",
  "nav.resizeSidebar": "调整侧边栏宽度",

  "window.minimize": "最小化",
  "window.maximize": "最大化",
  "window.restore": "向下还原",
  "window.close": "关闭",

  // --- common ------------------------------------------------------------
  "common.chooseFile": "选择文件",
  "common.noFileChosen": "未选择文件",

  // --- home --------------------------------------------------------------
  "home.secondaryAction": "AI SDK 文档",
  "home.today.greeting.morning": "早上好",
  "home.today.greeting.noon": "中午好",
  "home.today.greeting.afternoon": "下午好",
  "home.today.greeting.evening": "晚上好",
  "home.today.askLabel": "快速提问",
  "home.today.askPlaceholder": "问点什么…",
  "home.today.send": "发送",
  "home.today.noModel": "先添加一个模型，才能开始对话。",
  "home.today.addModel": "添加模型",
  "home.today.allConversations": "全部会话",
  "home.today.needsCount": "{count} 件事等你处理",
  "home.today.tasksLeft": "今天还有 {count} 个任务",
  "home.today.tasksDone": "今天的任务都跑完了",
  "home.today.recent": "最近的会话",
  "home.today.more": "还有 {count} 个",
  "home.today.today": "今天",
  "home.today.needsYou": "需要你处理",
  "home.today.approval": "等你批准",
  "home.today.taskFailed": "任务运行失败",
  "home.today.ran.done": "已完成",
  "home.today.ran.failed": "失败",
  "home.today.ran.running": "运行中",
  "home.today.ran.waiting_approval": "等你批准",
  "home.today.ran.skipped": "已跳过",
  "home.today.ran.missed": "已错过",
  "home.today.ran.interrupted": "已中断",
  "home.feature.chat.title": "流式对话",
  "home.feature.chat.body": "兼容 `useChat`，支持多轮上下文，会话自动持久化。",
  "home.feature.memory.title": "记忆就绪",
  "home.feature.memory.body": "短期上下文 + 长期记忆检索，在生成前注入。",
  "home.feature.tools.title": "工具调用",
  "home.feature.tools.body": "已注册工具带类型化 schema，执行状态在界面中可见。",
} as const;

/**
 * Every user-facing string in the app. The per-area files are spread in so each
 * one stays owned by a single area; spreading duplicates silently, so the parts
 * must keep disjoint key prefixes.
 */
export const zhCN = { ...base, ...errorMessages, ...interfaceMessages, ...pageMessages, ...chatMessages, ...toolActivityMessages, ...libraryMessages, ...serverMessages, ...apiMessages, ...clientMessages, ...toolsMessages, ...locationMessages };

export type MessageKey = keyof typeof zhCN;
