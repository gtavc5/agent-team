import { createTranslator, type MessageCatalog } from "./core";

export const panelMessages = {
  downloadFile: { en: "Download", "zh-CN": "下载" },
  scopeSummary: { en: "{name} — {count}, {state}", "zh-CN": "{name}：{count}，{state}" },
  listSeparator: { en: ", ", "zh-CN": "，" },
  fastModeTitle: { en: "Fast mode", "zh-CN": "快速模式" },
  // Rail
  panelsNavLabel: {
    en: "Panels",
    "zh-CN": "面板",
  },

  // SidePanel
  panelResizeTitle: {
    en: "Drag to resize; double-click for the automatic width",
    "zh-CN": "拖动调整宽度，双击恢复自动宽度",
  },
  panelRestoreTitle: {
    en: "Back beside the chat",
    "zh-CN": "还原到聊天侧边",
  },
  panelMaximizeTitle: {
    en: "Maximise over the chat",
    "zh-CN": "在聊天区域最大化",
  },
  panelPinTitle: {
    en: "Pin beside the chat",
    "zh-CN": "固定在聊天侧边",
  },
  panelPinTooNarrowTitle: {
    en: "Too narrow to pin beside the chat",
    "zh-CN": "窗口过窄，无法固定在聊天侧边",
  },
  panelUnpinTitle: {
    en: "Unpin and float over the chat",
    "zh-CN": "取消固定，浮于聊天之上",
  },
  panelCloseLabel: {
    en: "Close {title}",
    "zh-CN": "关闭 {title}",
  },

  // Scope & states
  stateWorking: {
    en: "working",
    "zh-CN": "工作中",
  },
  stateWaiting: {
    en: "waiting",
    "zh-CN": "等待中",
  },
  stateWaitingFull: {
    en: "waiting on background work",
    "zh-CN": "等待后台任务",
  },
  stateSleeping: {
    en: "sleeping",
    "zh-CN": "休眠中",
  },
  stateIdle: {
    en: "idle",
    "zh-CN": "空闲",
  },
  stateArchived: {
    en: "archived",
    "zh-CN": "已归档",
  },
  stateOnline: {
    en: "online",
    "zh-CN": "在线",
  },
  stateOffline: {
    en: "offline",
    "zh-CN": "离线",
  },
  stateCountWorking: {
    en: "{count} working",
    "zh-CN": "{count} 工作中",
  },
  stateCountWaiting: {
    en: "{count} waiting",
    "zh-CN": "{count} 等待中",
  },
  stateCountSleeping: {
    en: "{count} sleeping",
    "zh-CN": "{count} 休眠中",
  },
  scopeWorkspaceArchived: { en: "{name} (archived)", "zh-CN": "{name}（已归档）" },
  scopeAgentCountOne: {
    en: "{count} agent",
    "zh-CN": "{count} 个代理",
  },
  scopeAgentCountMany: {
    en: "{count} agents",
    "zh-CN": "{count} 个代理",
  },
  scopeSessionCountOne: {
    en: "{count} session",
    "zh-CN": "{count} 个会话",
  },
  scopeSessionCountMany: {
    en: "{count} sessions",
    "zh-CN": "{count} 个会话",
  },

  // AgentsPanel
  archivedCount: { en: "Archived ({count})", "zh-CN": "已归档（{count}）" },
  stop: {
    en: "Stop",
    "zh-CN": "停止",
  },
  foldSessionLabel: {
    en: "Fold {name}",
    "zh-CN": "折叠 {name}",
  },
  unfoldSessionLabel: {
    en: "Unfold {name}",
    "zh-CN": "展开 {name}",
  },
  openThisSessionTitle: {
    en: "Open this session",
    "zh-CN": "打开此会话",
  },
  waitingForReplyTitle: {
    en: "Waiting for your reply",
    "zh-CN": "等待你的回复",
  },
  yourTurnWithPrompt: {
    en: "Your turn: {prompt}",
    "zh-CN": "轮到你：{prompt}",
  },
  yourTurnTag: {
    en: "your turn",
    "zh-CN": "待回复",
  },
  decisionTag: {
    en: "decision",
    "zh-CN": "待决策",
  },
  reviewTag: {
    en: "Your review",
    "zh-CN": "待复核",
  },
  leadReviewTag: {
    en: "Lead review",
    "zh-CN": "待 Lead 审阅",
  },
  highlightText: { en: "Highlight text", "zh-CN": "高亮文本" },
  boxSelect: { en: "Box select", "zh-CN": "框选区域" },
  highlightOrSelectTitle: {
    en: "Highlight text or select a region",
    "zh-CN": "高亮文本或框选区域",
  },
  selectRegionTitle: {
    en: "Select a region to attach to chat",
    "zh-CN": "框选区域并附加到对话",
  },
  verifyTitle: { en: "Verify", "zh-CN": "验证" },
  verifyPreviewTab: { en: "Preview", "zh-CN": "预览" },
  verifyWebShellTab: { en: "WebShell", "zh-CN": "终端" },
  verifyRestoreForShell: {
    en: "Restore this workspace to open a shell.",
    "zh-CN": "请先恢复此工作区以打开终端。",
  },
  verifyPreviewAddress: { en: "Preview address", "zh-CN": "预览地址" },
  verifyLoadPreview: { en: "Load preview", "zh-CN": "加载预览" },
  verifyOpenInNewTab: { en: "Open in new tab", "zh-CN": "在新标签页打开" },
  verifyReplacePrompt: {
    en: "Replace {origin} across this browser? Only one service can be previewed at a time.",
    "zh-CN": "在当前浏览器中替换 {origin}？同一时间只能预览一个服务。",
  },
  verifyReplace: { en: "Replace", "zh-CN": "替换" },
  verifyEnterHint: {
    en: "Enter a local, LAN or Tailscale address reachable from the YAAT host.",
    "zh-CN": "输入 YAAT 主机可访问的本机、局域网或 Tailscale 地址。",
  },
  verifyLivePreview: { en: "Live preview", "zh-CN": "实时预览" },
  verifySwitchedOtherTab: {
    en: "Preview switched to {origin} in another tab.",
    "zh-CN": "另一标签页已将预览切换为 {origin}。",
  },
  verifyClearedOtherTab: {
    en: "Preview cleared in another tab.",
    "zh-CN": "另一标签页已清除预览。",
  },
  verifyInvalidAddress: {
    en: "Enter a local HTTP or HTTPS address without credentials.",
    "zh-CN": "请输入不含凭据的本地 HTTP 或 HTTPS 地址。",
  },
  verifyAllowPopups: {
    en: "Allow pop-ups to open a new tab.",
    "zh-CN": "请允许弹出窗口以在新标签页打开。",
  },
  verifyUnavailable: { en: "Preview unavailable", "zh-CN": "预览不可用" },
  verifySeparateOrigin: {
    en: "A separate preview origin is required.",
    "zh-CN": "需要独立的预览源地址。",
  },
  verifyMixedContent: {
    en: "Cannot embed HTTP preview inside an HTTPS page. Configure [preview].preview_origin with an HTTPS origin, or open it in a new tab.",
    "zh-CN":
      "无法在 HTTPS 页面内嵌 HTTP 预览。请在 [preview].preview_origin 中配置 HTTPS 源，或在新标签页打开。",
  },
  verifyCrossSite: {
    en: "Preview origin is on another site and cannot embed inline.",
    "zh-CN": "预览源位于跨站域名，无法内嵌显示。",
  },
  gitDirtyCount: {
    en: "{count} changed",
    "zh-CN": "{count} 处更改",
  },
  noAgents: {
    en: "No agents.",
    "zh-CN": "暂无代理。",
  },
  sealedReadOnly: { en: "Sealed (read-only)", "zh-CN": "已封存（只读）" },
  archivedBadge: { en: "Archived", "zh-CN": "已归档" },
  addAgent: {
    en: "+ Agent",
    "zh-CN": "+ 代理",
  },
  stopEverythingTitle: {
    en: "Stop the turn and every background task of this session",
    "zh-CN": "停止此会话的当前轮次和所有后台任务",
  },
  stopEverything: {
    en: "Stop everything",
    "zh-CN": "全部停止",
  },
  restore: {
    en: "Restore",
    "zh-CN": "恢复",
  },
  archive: {
    en: "Archive",
    "zh-CN": "归档",
  },
  inBackgroundCount: {
    en: "{count} in background",
    "zh-CN": "{count} 个后台任务",
  },
  wakeIn: {
    en: "wake in {time}",
    "zh-CN": "{time}后唤醒",
  },
  agentModelLabel: {
    en: "{name}'s model",
    "zh-CN": "{name} 的模型",
  },
  switchModelTitle: {
    en: "Switch model; the conversation carries over",
    "zh-CN": "切换模型；对话上下文会保留",
  },
  codexNotSignedIn: {
    en: "Codex (not signed in)",
    "zh-CN": "Codex（未登录）",
  },
  agentReasoningEffortLabel: {
    en: "{name}'s reasoning effort",
    "zh-CN": "{name} 的推理强度",
  },
  clearContext: {
    en: "Clear context",
    "zh-CN": "清空上下文",
  },
  clearAgentContextLabel: {
    en: "Clear {name}'s context",
    "zh-CN": "清空 {name} 的上下文",
  },
  remove: {
    en: "Remove",
    "zh-CN": "移除",
  },
  removeAgentLabel: {
    en: "Remove {name}",
    "zh-CN": "移除 {name}",
  },
  contextUnknown: { en: "ctx unknown", "zh-CN": "上下文占用未知" },
  contextEstimateTitle: {
    en: "Estimate: {used} of {total} tokens",
    "zh-CN": "估算：已使用 {used} / {total} tokens",
  },
  contextTokensTitle: {
    en: "{used} of {total} tokens",
    "zh-CN": "已使用 {used} / {total} tokens",
  },
  outputSpeed: { en: "{tps} tok/s", "zh-CN": "{tps} tok/s" },
  outputSpeedBasisDecode: { en: "output / decode", "zh-CN": "输出 / 解码耗时" },
  outputSpeedBasisModel: { en: "output / model", "zh-CN": "输出 / 模型耗时" },
  outputSpeedTitle: {
    en: "Output speed: {tps} tok/s ({tokens} output tokens, {duration}, {basis})",
    "zh-CN": "输出速度：{tps} tok/s（输出 {tokens} tokens，耗时 {duration}，{basis}）",
  },
  outputSpeedTitleWithTtft: {
    en: "Output speed: {tps} tok/s ({tokens} output tokens, {duration}, TTFT {ttft}, {basis})",
    "zh-CN": "输出速度：{tps} tok/s（输出 {tokens} tokens，耗时 {duration}，首字 {ttft}，{basis}）",
  },
  clearAgentContextTitle: {
    en: "Clear {name}'s context?",
    "zh-CN": "清空 {name} 的上下文？",
  },
  removeAgentTitle: {
    en: "Remove {name}?",
    "zh-CN": "移除 {name}？",
  },
  clearAgentContextBody: {
    en: "The agent will start with a fresh context.",
    "zh-CN": "该代理将使用全新的上下文继续对话。",
  },
  removeAgentBody: {
    en: "This agent will be removed from the session.",
    "zh-CN": "该代理将从此会话中移除。",
  },
  removeAgent: {
    en: "Remove agent",
    "zh-CN": "移除代理",
  },
  addAgentTitle: { en: "Add agent", "zh-CN": "添加代理" },
  addAgentShort: { en: "Agent", "zh-CN": "代理" },
  copyBranch: { en: "Copy branch", "zh-CN": "复制分支" },
  agentGoalLabel: { en: "Agent goal", "zh-CN": "代理目标" },
  effortDefault: { en: "default", "zh-CN": "默认" },
  effortDefaultFallback: { en: "default ({level})", "zh-CN": "默认（{level}）" },
  agentContextLabel: {
    en: "{name}'s context",
    "zh-CN": "{name} 的上下文",
  },
  agentActionsLabel: {
    en: "Actions for {name}",
    "zh-CN": "{name} 的操作",
  },
  stopSessionTitle: {
    en: "Stop the current turn in {name}",
    "zh-CN": "停止 {name} 的当前轮次",
  },
  archiveSessionTitle: {
    en: "Archive {name}",
    "zh-CN": "归档 {name}",
  },
  handoffSeedTitle: {
    en: "Seeded from aside hand-off",
    "zh-CN": "来自侧栏交接的种子会话",
  },
  handoffSeed: {
    en: "Aside seed · {count} turn",
    "zh-CN": "侧栏种子 · {count} 轮",
  },
  handoffSeedMany: {
    en: "Aside seed · {count} turns",
    "zh-CN": "侧栏种子 · {count} 轮",
  },

  // SessionTasks
  taskTypeShell: {
    en: "shell",
    "zh-CN": "终端",
  },
  taskTypeAgent: {
    en: "agent",
    "zh-CN": "代理",
  },
  taskTypeMonitor: {
    en: "monitor",
    "zh-CN": "监控",
  },
  taskQueued: { en: "Queued", "zh-CN": "已排队" },
  taskStopLabel: {
    en: "Cancel task: {target}",
    "zh-CN": "停止 {target}",
  },
  taskTypeWakeUp: {
    en: "wake-up",
    "zh-CN": "唤醒",
  },
  taskScheduledWakeUp: {
    en: "scheduled wake-up",
    "zh-CN": "定时唤醒",
  },
  taskWakeIn: {
    en: "in {time}",
    "zh-CN": "{time}后",
  },
  taskWakeDue: {
    en: "due",
    "zh-CN": "已到期",
  },
  taskCancelWakeTitle: {
    en: "A wake-up lives in the session's CLI process: cancelling closes it, and the session resumes on the next message",
    "zh-CN": "定时唤醒保存在会话的 CLI 进程中：取消后会关闭该进程，下次发送消息时会恢复会话",
  },
  cancel: {
    en: "Cancel",
    "zh-CN": "取消",
  },
  durationSeconds: {
    en: "{secs}s",
    "zh-CN": "{secs}秒",
  },
  durationMinutes: {
    en: "{mins}m",
    "zh-CN": "{mins}分钟",
  },
  durationHoursMinutes: {
    en: "{hours}h {mins}m",
    "zh-CN": "{hours}小时{mins}分钟",
  },

  // ChangesView
  binary: {
    en: "binary",
    "zh-CN": "二进制",
  },
  changeStatusAdded: {
    en: "added",
    "zh-CN": "已新增",
  },
  changeStatusModified: {
    en: "modified",
    "zh-CN": "已修改",
  },
  changeStatusDeleted: {
    en: "deleted",
    "zh-CN": "已删除",
  },
  changeStatusRenamed: {
    en: "renamed",
    "zh-CN": "已重命名",
  },
  changeStatusUntracked: {
    en: "untracked",
    "zh-CN": "未跟踪",
  },
  changesAgainstPrefix: {
    en: "against ",
    "zh-CN": "对比 ",
  },
  changesNotCommitted: {
    en: "not committed",
    "zh-CN": "未提交",
  },
  fileCountOne: {
    en: "{count} file",
    "zh-CN": "{count} 个文件",
  },
  fileCountMany: {
    en: "{count} files",
    "zh-CN": "{count} 个文件",
  },
  noChanges: {
    en: "No changes",
    "zh-CN": "无更改",
  },
  changesTruncated: {
    en: "Only the first files are listed.",
    "zh-CN": "仅列出前一部分文件。",
  },
  binaryFileChanged: {
    en: "Binary file changed",
    "zh-CN": "二进制文件已更改",
  },
  noTextChanges: {
    en: "No changes in its text",
    "zh-CN": "文本内容无更改",
  },
  diffTruncated: {
    en: "Only the first part of the diff is shown.",
    "zh-CN": "仅显示差异的前一部分。",
  },

  // FilesPanel
  loadingChanges: { en: "Loading changes", "zh-CN": "正在加载更改…" },
  loadingFile: { en: "Loading file", "zh-CN": "正在加载文件…" },
  compareChanges: { en: "Compare changes", "zh-CN": "对比更改" },
  scopeBranch: { en: "Branch", "zh-CN": "分支" },
  scopeLocal: { en: "Local", "zh-CN": "本地" },
  scopeStaged: { en: "Staged", "zh-CN": "已暂存" },
  scopeUnstaged: { en: "Unstaged", "zh-CN": "未暂存" },
  scopeUntracked: { en: "Untracked", "zh-CN": "未跟踪" },
  noLocalChanges: { en: "No local changes", "zh-CN": "没有本地更改" },
  emptyFolder: {
    en: "Empty folder",
    "zh-CN": "空文件夹",
  },
  dirTruncated: {
    en: "Only the first entries are listed.",
    "zh-CN": "仅列出前一部分条目。",
  },
  askLinesTitle: {
    en: "Ask about these lines in the chat",
    "zh-CN": "在聊天中询问这些代码行",
  },
  askLinesSingle: {
    en: "Ask about L{from}",
    "zh-CN": "询问 L{from}",
  },
  askLinesRange: {
    en: "Ask about L{from}–{to}",
    "zh-CN": "询问 L{from}–{to}",
  },
  allChangesTitle: {
    en: "All changes",
    "zh-CN": "全部更改",
  },
  filesTitle: {
    en: "Files",
    "zh-CN": "文件",
  },
  changesTitle: {
    en: "Changes",
    "zh-CN": "更改",
  },
  openFileTitle: {
    en: "Open the file",
    "zh-CN": "打开文件",
  },
  open: {
    en: "Open",
    "zh-CN": "打开",
  },
  backToFilesTitle: {
    en: "Back to the files",
    "zh-CN": "返回文件列表",
  },
  loading: {
    en: "Loading…",
    "zh-CN": "加载中…",
  },
  parentFolderTitle: {
    en: "Parent folder",
    "zh-CN": "上级文件夹",
  },
  folderSelectLabel: {
    en: "Folder",
    "zh-CN": "文件夹",
  },
  folderElsewhere: {
    en: "Elsewhere",
    "zh-CN": "其他位置",
  },
  docBack: { en: "Back", "zh-CN": "后退" },
  docForward: { en: "Forward", "zh-CN": "前进" },
  docOutline: { en: "Outline", "zh-CN": "大纲" },
  docRefresh: { en: "Refresh", "zh-CN": "刷新" },
  documentMode: { en: "Document mode", "zh-CN": "文档模式" },
  renderedPreview: { en: "Rendered preview", "zh-CN": "渲染预览" },
  rawSource: { en: "Raw source", "zh-CN": "原始源码" },
  markdownPreview: {
    en: "Preview",
    "zh-CN": "预览",
  },
  markdownSource: {
    en: "Source",
    "zh-CN": "源码",
  },
  copyPathTitle: {
    en: "Copy path",
    "zh-CN": "复制路径",
  },
  copyImage: {
    en: "Copy image",
    "zh-CN": "复制图片",
  },
  copyImageFailed: {
    en: "Copy failed",
    "zh-CN": "复制失败",
  },
  loadingImage: {
    en: "Loading image",
    "zh-CN": "正在加载图片",
  },
  imageLoadFailed: {
    en: "Could not load image: {error}",
    "zh-CN": "无法加载图片：{error}",
  },
  imageResponseInvalid: {
    en: "Error: The response is not an image.",
    "zh-CN": "错误：响应内容不是图片。",
  },
  imageReadFailed: {
    en: "Error: Image read failed",
    "zh-CN": "错误：读取图片失败",
  },
  copied: {
    en: "Copied",
    "zh-CN": "已复制",
  },
  copy: {
    en: "Copy",
    "zh-CN": "复制",
  },
  rawFile: {
    en: "Raw",
    "zh-CN": "原始文件",
  },
  rawFileTitle: {
    en: "Open raw file in a new tab",
    "zh-CN": "在新标签页打开原始文件",
  },
  changesAgainstBaseTitle: {
    en: "Changes against the base branch",
    "zh-CN": "查看相对基准分支的更改",
  },
  fileTruncated: {
    en: "Showing the first {shown} of {total}.",
    "zh-CN": "仅显示前 {shown}（共 {total}）。",
  },
  binaryFilePrefix: { en: "Binary file ({size}). ", "zh-CN": "二进制文件（{size}）。" },
  openRawLink: {
    en: "open raw",
    "zh-CN": "查看原始文件",
  },
  openRawLocalTitle: {
    en: "Reveal this file in the system file manager",
    "zh-CN": "在系统文件管理器中定位并选中此文件",
  },
  retry: { en: "Retry", "zh-CN": "重试" },

  // SessionContext panel
  ctxWorkspaceAgent: { en: "Workspace agent", "zh-CN": "工作区代理" },
  ctxEpochLabel: { en: "Context epoch", "zh-CN": "上下文纪元" },
  ctxSelectEpochTitle: {
    en: "Select current or retired context",
    "zh-CN": "选择当前或历史上下文",
  },
  ctxClearsCappedTitle: {
    en: "{clearCount} context clears; only the {limit} most recent retired epochs are retained.",
    "zh-CN": "已清空上下文 {clearCount} 次；仅保留最近 {limit} 个历史纪元。",
  },
  ctxClearsUncappedTitle: {
    en: "{clearCount} context clears; counts below belong only to the selected epoch.",
    "zh-CN": "已清空上下文 {clearCount} 次；下方统计仅属于所选纪元。",
  },
  ctxClearedCount: { en: "Cleared {count}×", "zh-CN": "已清空 {count}×" },
  ctxClearedRecent: { en: " · recent {limit}", "zh-CN": " · 最近 {limit} 个" },
  ctxStatusPartial: { en: "Partial", "zh-CN": "部分数据" },
  ctxStatusFallback: { en: "Fallback", "zh-CN": "回退" },
  ctxLoadingStep: { en: "Loading step…", "zh-CN": "正在加载步骤…" },
  ctxRefresh: { en: "Refresh", "zh-CN": "刷新" },
  ctxLoadOlderError: {
    en: "Could not load older steps: {error}",
    "zh-CN": "无法加载更早的步骤：{error}",
  },
  ctxLoadSnapshotError: {
    en: "Could not load session context: {error}",
    "zh-CN": "无法加载会话上下文：{error}",
  },
  ctxUnavailableDefault: {
    en: "Session context is unavailable for this agent.",
    "zh-CN": "此代理暂不支持会话上下文。",
  },
  ctxFallbackDefault: {
    en: "Ledger fallback: per-item transcript breakdown unavailable.",
    "zh-CN": "台账回退：逐项对话明细不可用。",
  },
  ctxLoading: { en: "Loading session context…", "zh-CN": "正在加载会话上下文…" },

  // SettingsPanel
  settingsTabProviders: { en: "Channels", "zh-CN": "模型渠道" },
  settingsTabPresets: { en: "Presets & Defaults", "zh-CN": "预设与默认" },
  settingsTabRuntime: { en: "Network & Runtime", "zh-CN": "网络与运行" },
  settingsSave: { en: "Save & Apply", "zh-CN": "保存并生效" },
  settingsSaving: { en: "Saving…", "zh-CN": "保存中…" },
  settingsSaved: {
    en: "Configuration saved and applied.",
    "zh-CN": "配置已保存并立即生效。",
  },
  settingsReload: { en: "Reload", "zh-CN": "重新加载" },
  settingsUnsavedBadge: { en: "Unsaved changes", "zh-CN": "有未保存更改" },
  settingsProvidersHint: {
    en: "Manage custom model channels in ~/.pi/agent/models.json. Saved models become immediately selectable in YAAT.",
    "zh-CN": "管理 ~/.pi/agent/models.json 中的模型渠道。保存后模型立即可在 YAAT 中选用。",
  },
  settingsAddProvider: { en: "+ Add Channel", "zh-CN": "+ 新增渠道" },
  settingsDeleteProvider: { en: "Delete Channel", "zh-CN": "删除渠道" },
  settingsProviderId: { en: "Channel ID", "zh-CN": "渠道标识 (ID)" },
  settingsProviderName: { en: "Display Name", "zh-CN": "显示名称" },
  settingsProviderApi: { en: "API Protocol", "zh-CN": "接口协议" },
  settingsProviderBaseUrl: { en: "Base URL", "zh-CN": "接口地址 (Base URL)" },
  settingsProviderApiKey: { en: "API Key", "zh-CN": "API 密钥 (API Key)" },
  settingsProviderApiKeyKeep: {
    en: "Configured ({masked}) — leave blank to keep",
    "zh-CN": "已配置（{masked}）— 留空则保持不变",
  },
  settingsProviderApiKeyEmpty: {
    en: "Enter API key",
    "zh-CN": "输入 API Key",
  },
  settingsProviderAuthHeader: {
    en: "Send Authorization Bearer header",
    "zh-CN": "发送 Authorization Bearer 头",
  },
  settingsFetchModels: { en: "Fetch /models", "zh-CN": "自动拉取 /models" },
  settingsFetchingModels: { en: "Fetching…", "zh-CN": "正在拉取…" },
  settingsFetchSuccess: {
    en: "Fetched {count} models ({added} new added).",
    "zh-CN": "成功获取 {count} 个模型（新增 {added} 个）。",
  },
  settingsFetchEmpty: {
    en: "Upstream /models returned 0 models. Add model IDs manually below.",
    "zh-CN": "上游 /models 返回空列表，请在下方手动添加模型 ID。",
  },
  settingsModelsTitle: { en: "Models ({count})", "zh-CN": "模型列表（{count}）" },
  settingsAddModel: { en: "+ Add Model", "zh-CN": "+ 添加模型" },
  settingsDeleteModel: { en: "Delete model", "zh-CN": "删除模型" },
  settingsClearModels: { en: "Clear all", "zh-CN": "清空模型" },
  settingsCollapseChannel: { en: "Collapse channel", "zh-CN": "折叠渠道" },
  settingsExpandChannel: { en: "Expand channel", "zh-CN": "展开渠道" },
  settingsCollapseAll: { en: "Collapse all", "zh-CN": "全部折叠" },
  settingsExpandAll: { en: "Expand all", "zh-CN": "全部展开" },
  settingsModelId: { en: "Model ID", "zh-CN": "模型 ID" },
  settingsModelName: { en: "Display Name", "zh-CN": "显示名称" },
  settingsModelContext: { en: "Context Window", "zh-CN": "上下文窗口" },
  settingsModelMaxTokens: { en: "Max Output", "zh-CN": "最大输出" },
  settingsModelReasoning: { en: "Reasoning", "zh-CN": "思考/推理" },
  settingsModelVision: { en: "Vision", "zh-CN": "视觉/图片" },
  settingsNoProviders: {
    en: "No model channels configured yet. Click “+ Add Channel” to add one.",
    "zh-CN": "暂未配置模型渠道，点击“+ 新增渠道”添加。",
  },
  settingsNoModels: {
    en: "No models in this channel. Click “Fetch /models” or “+ Add Model”.",
    "zh-CN": "此渠道暂无模型，可点击“自动拉取 /models”或“+ 添加模型”。",
  },
  settingsDefaultsSection: {
    en: "Project Lead & Worker Defaults ([projects])",
    "zh-CN": "项目主控与子代理默认模型 ([projects])",
  },
  settingsDefaultModel: { en: "Default Model", "zh-CN": "默认模型" },
  settingsDefaultEffort: { en: "Default Reasoning Effort", "zh-CN": "默认推理强度" },
  settingsAutoSelect: { en: "Automatic", "zh-CN": "自动选择" },
  settingsPresetsSection: {
    en: "Agent Presets ([[agent_presets]])",
    "zh-CN": "代理角色预设 ([[agent_presets]])",
  },
  settingsAddPreset: { en: "+ Add Preset", "zh-CN": "+ 新增预设" },
  settingsPresetName: { en: "Name", "zh-CN": "名称" },
  settingsPresetModel: { en: "Model", "zh-CN": "绑定模型" },
  settingsPresetEffort: { en: "Effort", "zh-CN": "推理强度" },
  settingsPresetColor: { en: "Accent Color", "zh-CN": "主题色" },
  settingsPresetAvatar: { en: "Avatar", "zh-CN": "头像路径" },
  settingsPresetWhenToUse: { en: "When to use / Description", "zh-CN": "适用场景说明" },
  settingsProxySection: {
    en: "Outbound Network Proxy ([server.proxy])",
    "zh-CN": "出站网络代理 ([server.proxy])",
  },
  settingsHttpProxy: { en: "HTTP Proxy", "zh-CN": "HTTP 代理 (http_proxy)" },
  settingsHttpsProxy: { en: "HTTPS Proxy", "zh-CN": "HTTPS 代理 (https_proxy)" },
  settingsNoProxy: { en: "No Proxy Bypass", "zh-CN": "直连白名单 (no_proxy)" },
  settingsRuntimeSection: {
    en: "Pi Runtime ([pi])",
    "zh-CN": "Pi 运行时选项 ([pi])",
  },
  settingsPiOffline: {
    en: "Offline mode (skip startup npm/network checks)",
    "zh-CN": "离线启动模式（跳过启动时联网检查，加速启动）",
  },
} as const satisfies MessageCatalog;

export type PanelMessageKey = keyof typeof panelMessages;

export const { t: tPanel, useT: usePanelT } = createTranslator(panelMessages);
