import { createTranslator, type MessageCatalog } from "./core";

export const workspaceMessages = {
  unreadResultOne: { en: "{count} unread result", "zh-CN": "{count} 条未读结果" },
  unreadResults: { en: "{count} unread results", "zh-CN": "{count} 条未读结果" },
  displayLanguage: { en: "Display language", "zh-CN": "显示语言" },
  serverLanguage: { en: "Use configured language", "zh-CN": "跟随配置语言" },
  missedSchedule: { en: "Missed schedule", "zh-CN": "已错过定时消息" },
  missedCount: { en: "{count} with missed schedules", "zh-CN": "{count} 个会话错过了定时消息" },
  agentPresets: { en: "Agent presets", "zh-CN": "代理预设" },
  chatWidthName: { en: "Chat width", "zh-CN": "聊天宽度" },
  chatWidthResize: {
    en: "Drag to resize · Double-click to reset",
    "zh-CN": "拖动调整宽度 · 双击重置",
  },
  chatWidthDefault: { en: "Default", "zh-CN": "默认" },
  chatWidthFull: { en: "Full width", "zh-CN": "全宽" },
  chatWidthPixels: { en: "{count}px", "zh-CN": "{count} 像素" },
  clearSearch: { en: "Clear search", "zh-CN": "清除搜索" },
  otherResponse: { en: "Other response", "zh-CN": "其他回答" },
  otherChoice: { en: "Other", "zh-CN": "其他" },
  questions: { en: "Questions", "zh-CN": "待答问题" },
  stopTurn: { en: "Stop turn", "zh-CN": "停止本轮" },
  quotaStaleUpdatedAt: { en: "Stale, updated {time}", "zh-CN": "已过期，更新于{time}" },
  // Common actions & buttons
  cancel: {
    en: "Cancel",
    "zh-CN": "取消",
  },
  confirm: {
    en: "Confirm",
    "zh-CN": "确认",
  },
  close: {
    en: "Close",
    "zh-CN": "关闭",
  },
  submit: {
    en: "Submit",
    "zh-CN": "提交",
  },
  add: {
    en: "Add",
    "zh-CN": "添加",
  },
  copy: {
    en: "Copy",
    "zh-CN": "复制",
  },
  copied: {
    en: "Copied",
    "zh-CN": "已复制",
  },
  copyFailed: {
    en: "Copy failed",
    "zh-CN": "复制失败",
  },
  clear: {
    en: "Clear",
    "zh-CN": "清空",
  },
  archive: {
    en: "Archive",
    "zh-CN": "归档",
  },
  restore: {
    en: "Restore",
    "zh-CN": "恢复",
  },
  refresh: {
    en: "Refresh",
    "zh-CN": "刷新",
  },
  refreshing: {
    en: "Refreshing…",
    "zh-CN": "刷新中…",
  },

  // Sidebar & workspace groups
  workspaces: {
    en: "Workspaces",
    "zh-CN": "工作区",
  },
  offline: {
    en: "offline",
    "zh-CN": "离线",
  },
  darkTheme: { en: "Dark theme", "zh-CN": "深色主题" },
  openUsage: { en: "Usage", "zh-CN": "用量统计" },
  newChatHint: { en: "New chat (⌘N)", "zh-CN": "新建聊天（⌘N）" },
  newProject: {
    en: "New project",
    "zh-CN": "新建项目",
  },
  replayDemoTitle: {
    en: "Replay demo",
    "zh-CN": "回放演示",
  },
  saveDebugSnapshotTitle: {
    en: "Capture debug snapshot",
    "zh-CN": "捕获调试快照",
  },
  searchMessagesPlaceholder: {
    en: "Search messages…",
    "zh-CN": "搜索消息…",
  },
  searching: {
    en: "Searching…",
    "zh-CN": "搜索中…",
  },
  noResults: {
    en: "No results",
    "zh-CN": "无结果",
  },
  noWorkspacesYet: {
    en: "No workspaces yet",
    "zh-CN": "暂无工作区",
  },
  noPath: {
    en: "(no path)",
    "zh-CN": "（无路径）",
  },
  noRepository: {
    en: "No repository",
    "zh-CN": "无仓库",
  },
  openProjectLead: {
    en: "Open the lead of {name}",
    "zh-CN": "打开 {name} 的 Lead 会话",
  },
  foldGroup: {
    en: "Fold {name}",
    "zh-CN": "折叠 {name}",
  },
  unfoldGroup: {
    en: "Unfold {name}",
    "zh-CN": "展开 {name}",
  },
  projectNameLabel: {
    en: "Project name",
    "zh-CN": "项目名称",
  },
  doubleClickRename: {
    en: "Double-click to rename",
    "zh-CN": "双击重命名",
  },
  sealed: {
    en: "Sealed",
    "zh-CN": "已封存",
  },
  newSessionIn: {
    en: "New session in {name}",
    "zh-CN": "在 {name} 中新建会话",
  },
  newWorkspaceIn: {
    en: "New workspace in {path}",
    "zh-CN": "在 {path} 中新建工作区",
  },
  archiveProjectWithSessions: {
    en: "Archive {name} with its sessions",
    "zh-CN": "归档 {name} 及其会话",
  },
  restoreProjectTooltip: {
    en: "Bring {name} back among the projects",
    "zh-CN": "将 {name} 恢复到项目列表",
  },
  deleteProject: {
    en: "Delete project",
    "zh-CN": "删除项目",
  },
  deleteSession: {
    en: "Delete session",
    "zh-CN": "删除会话",
  },
  deleteSessionTitle: {
    en: "Delete {name}?",
    "zh-CN": "删除 {name}？",
  },
  deleteSessionBody: {
    en: "This session and its message history will be deleted.",
    "zh-CN": "此会话及其消息历史将被删除。",
  },
  yourTurnStatus: { en: "Your turn", "zh-CN": "轮到你" },
  yourTurnWithPrompt: { en: "Your turn: {prompt}", "zh-CN": "轮到你：{prompt}" },
  failedSession: { en: "Failed", "zh-CN": "失败" },
  unreadResult: { en: "Unread result", "zh-CN": "未读结果" },
  needYouCount: { en: "{count} need you", "zh-CN": "{count} 个等待你回复" },
  failedCount: { en: "{count} failed", "zh-CN": "{count} 个失败" },
  unreadCount: { en: "{count} unread", "zh-CN": "{count} 个未读" },
  archiveSession: { en: "Archive session", "zh-CN": "归档会话" },
  idleSessions: { en: "... ({count})", "zh-CN": "空闲（{count}）" },
  foldIdleTitle: { en: "Fold {count} idle session", "zh-CN": "折叠 {count} 个空闲会话" },
  foldIdlePluralTitle: { en: "Fold {count} idle sessions", "zh-CN": "折叠 {count} 个空闲会话" },
  foldMoreIdle: { en: "Fold (+{count})", "zh-CN": "折叠（+{count}）" },
  foldIdle: { en: "Fold ({count})", "zh-CN": "折叠空闲会话（{count}）" },
  showFoldedSession: {
    en: "Show {count} folded session",
    "zh-CN": "显示 {count} 个已折叠会话",
  },
  showFoldedSessions: {
    en: "Show {count} folded sessions",
    "zh-CN": "显示 {count} 个已折叠会话",
  },
  hideFoldedSession: {
    en: "Hide {count} folded session",
    "zh-CN": "隐藏 {count} 个已折叠会话",
  },
  hideFoldedSessions: {
    en: "Hide {count} folded sessions",
    "zh-CN": "隐藏 {count} 个已折叠会话",
  },
  notifications: { en: "Notifications", "zh-CN": "通知" },
  sendTestPush: { en: "Send test push", "zh-CN": "发送测试推送" },
  pushHttps: { en: "Use HTTPS to enable notifications", "zh-CN": "请使用 HTTPS 以启用通知" },
  pushHomeScreen: {
    en: "Add YAAT to your Home Screen to enable notifications",
    "zh-CN": "请将 YAAT 添加到主屏幕以启用通知",
  },
  pushUnsupported: {
    en: "Notifications are not supported in this browser",
    "zh-CN": "当前浏览器不支持通知",
  },
  pushBlocked: {
    en: "Notifications are blocked in browser settings",
    "zh-CN": "通知已在浏览器设置中被阻止",
  },
  pushSignIn: { en: "Sign in to manage notifications", "zh-CN": "请登录以管理通知" },
  pushServiceUnavailable: { en: "Push service unavailable", "zh-CN": "推送服务不可用" },
  pushKeyChanged: {
    en: "Notification key changed. Enable notifications again.",
    "zh-CN": "通知密钥已变更，请重新启用通知。",
  },
  pushUnavailableRetry: {
    en: "Notifications unavailable. Click to retry.",
    "zh-CN": "通知不可用，点击重试。",
  },
  pushOffline: { en: "Push service offline", "zh-CN": "推送服务已离线" },
  pushPreparing: { en: "Preparing notifications…", "zh-CN": "正在准备通知…" },
  pushTurningOff: { en: "Turning notifications off…", "zh-CN": "正在关闭通知…" },
  pushTurningOn: { en: "Turning notifications on…", "zh-CN": "正在开启通知…" },
  pushOff: { en: "Notifications off", "zh-CN": "通知已关闭" },
  pushOn: { en: "Notifications on", "zh-CN": "通知已开启" },
  pushPermissionNotGranted: { en: "Permission not granted", "zh-CN": "未授予权限" },
  pushUpdateFailed: {
    en: "Notification update failed. Try again.",
    "zh-CN": "通知更新失败，请重试。",
  },
  pushSendingTest: { en: "Sending test push…", "zh-CN": "正在发送测试推送…" },
  pushCountFailed: { en: "{count} failed", "zh-CN": "{count} 失败" },
  pushCountExpired: { en: "{count} expired", "zh-CN": "{count} 已过期" },
  pushCountAccepted: { en: "{count} accepted", "zh-CN": "{count} 已接受" },
  pushSentRelay: {
    en: "Sent to push relay ({count})",
    "zh-CN": "已发送到推送中继（{count}）",
  },
  pushNoReceipt: {
    en: "{relay}. No receipt here yet. Check the network or other devices.",
    "zh-CN": "{relay}。尚未收到回执，请检查网络或其他设备。",
  },
  pushNoDevices: { en: "No subscribed devices", "zh-CN": "没有已订阅的设备" },
  pushEnableFirst: { en: "Enable notifications first", "zh-CN": "请先启用通知" },
  pushTestFailed: { en: "Test push failed", "zh-CN": "测试推送失败" },
  pushTurnOff: { en: "Turn notifications off", "zh-CN": "关闭通知" },
  pushTurnOn: { en: "Turn notifications on", "zh-CN": "开启通知" },
  queuedSession: { en: "Queued", "zh-CN": "已排队" },
  quietSession: { en: "Quiet", "zh-CN": "暂无动静" },
  quietSessionDetail: { en: "Quiet: {detail}", "zh-CN": "暂无动静：{detail}" },
  retryingSession: { en: "Retrying", "zh-CN": "正在重试" },
  retryingSessionAttempt: {
    en: "Retrying (attempt {attempt})",
    "zh-CN": "正在重试（第 {attempt} 次）",
  },
  archived: {
    en: "Archived",
    "zh-CN": "已归档",
  },
  deleteArchivedProjectSessions: {
    en: "Delete the archived sessions of {name}",
    "zh-CN": "删除 {name} 的已归档会话",
  },
  archivedProjects: {
    en: "Archived projects",
    "zh-CN": "已归档项目",
  },
  archivedProjectsTitle: {
    en: "Projects filed away. Their leads and history are still there.",
    "zh-CN": "已归档的项目。它们的 Lead 会话和历史记录仍保留。",
  },
  archivedWorkspacesTitle: {
    en: "Idle workspaces. History stays on disk; sending a message restores one.",
    "zh-CN": "空闲工作区。历史记录保留在磁盘上，发送消息即可恢复。",
  },
  deleteLooseArchivedTitle: {
    en: "Delete the archived workspaces that belong to no project",
    "zh-CN": "删除不属于任何项目的已归档工作区",
  },
  debugTools: { en: "Debug tools", "zh-CN": "调试工具" },
  unhealthy: { en: "unhealthy", "zh-CN": "异常" },
  debugToolsStatus: {
    en: "Debug tools (service diagnostics {state})",
    "zh-CN": "调试工具（服务诊断：{state}）",
  },
  diagnosticsStatus: { en: "Service diagnostics ({state})", "zh-CN": "服务诊断（{state}）" },
  savingSnapshot: { en: "Saving snapshot…", "zh-CN": "正在保存快照…" },
  savedSnapshot: { en: "Snapshot saved", "zh-CN": "快照已保存" },
  failedSnapshot: { en: "Snapshot failed", "zh-CN": "快照保存失败" },
  openWorkspaceMenu: {
    en: "Open workspace menu: {attention}",
    "zh-CN": "打开工作区菜单：{attention}",
  },
  closeWorkspaceMenu: {
    en: "Close workspace menu: {attention}",
    "zh-CN": "关闭工作区菜单：{attention}",
  },
  serviceDiagnostics: {
    en: "Service diagnostics",
    "zh-CN": "服务诊断",
  },
  cpuLabel: {
    en: "CPU",
    "zh-CN": "CPU",
  },
  memLabel: {
    en: "Mem",
    "zh-CN": "内存",
  },

  // Git & PR summary
  gitDirtyFile: {
    en: "{count} changed file",
    "zh-CN": "{count} 个已更改文件",
  },
  gitDirtyFiles: {
    en: "{count} changed files",
    "zh-CN": "{count} 个已更改文件",
  },
  gitAhead: {
    en: "{count} ahead",
    "zh-CN": "领先 {count} 个提交",
  },
  gitBehind: {
    en: "{count} behind",
    "zh-CN": "落后 {count} 个提交",
  },
  gitAheadUpstream: {
    en: "{count} ahead of upstream",
    "zh-CN": "领先上游 {count} 个提交",
  },
  gitBehindUpstream: {
    en: "{count} behind upstream",
    "zh-CN": "落后上游 {count} 个提交",
  },
  gitClean: {
    en: "clean",
    "zh-CN": "工作区干净",
  },
  gitListSep: {
    en: ", ",
    "zh-CN": "，",
  },
  prMerged: {
    en: "merged",
    "zh-CN": "已合并",
  },
  prClosed: {
    en: "closed",
    "zh-CN": "已关闭",
  },
  prDraft: {
    en: "draft",
    "zh-CN": "草稿",
  },
  prOpen: {
    en: "open",
    "zh-CN": "开启",
  },
  prCheckSuccess: {
    en: "success",
    "zh-CN": "通过",
  },
  prCheckFailure: {
    en: "failure",
    "zh-CN": "失败",
  },
  prCheckPending: {
    en: "pending",
    "zh-CN": "进行中",
  },
  prChecksDetail: {
    en: ", checks {checks}",
    "zh-CN": "，检查{checks}",
  },
  prTitleTooltip: {
    en: "{title} ({state}{checks})",
    "zh-CN": "{title}（{state}{checks}）",
  },

  // Quota panel
  noQuotaData: { en: "No quota data", "zh-CN": "暂无配额数据" },
  quotaLabel: { en: "Quota", "zh-CN": "配额" },
  quotaLeftPct: { en: "{pct}% left", "zh-CN": "剩余 {pct}%" },
  quotaAwaitingRefresh: { en: "Awaiting refresh", "zh-CN": "等待刷新" },
  quotaWaitingProviderSetup: {
    en: "Waiting for provider setup",
    "zh-CN": "等待提供商配置",
  },
  quotaNoUsageReported: { en: "No usage reported", "zh-CN": "未报告用量" },
  quotaRemainingTableLabel: {
    en: "Remaining quota and reset times",
    "zh-CN": "剩余配额与重置时间",
  },
  quotaProviderHeader: { en: "Provider", "zh-CN": "提供商" },
  quotaUsed: {
    en: "Quota used",
    "zh-CN": "配额使用",
  },
  refreshQuota: {
    en: "Refresh quota",
    "zh-CN": "刷新配额",
  },
  quotaNativeLabel: { en: "{base} (native)", "zh-CN": "{base}（原生）" },
  quotaShortWeekly: {
    en: "wk",
    "zh-CN": "周",
  },
  quotaShortDaily: {
    en: "1d",
    "zh-CN": "日",
  },
  quotaShortMonthly: {
    en: "mo",
    "zh-CN": "月",
  },
  quotaShortCode: {
    en: "code",
    "zh-CN": "代码",
  },
  quotaShortPrimary: {
    en: "1st",
    "zh-CN": "主",
  },
  quotaShortSecondary: {
    en: "2nd",
    "zh-CN": "次",
  },
  quotaDetailWeekly: {
    en: "Weekly",
    "zh-CN": "每周",
  },
  quotaDetailDaily: {
    en: "Daily",
    "zh-CN": "每日",
  },
  quotaDetailMonthly: {
    en: "Monthly",
    "zh-CN": "每月",
  },
  quotaDetailMonthlyTotal: {
    en: "Monthly total",
    "zh-CN": "月度总额",
  },
  quotaDetailMonthlyCode: {
    en: "Monthly code",
    "zh-CN": "月度代码",
  },
  quotaDetailPrimary: {
    en: "Primary",
    "zh-CN": "主配额",
  },
  quotaDetailSecondary: {
    en: "Secondary",
    "zh-CN": "次配额",
  },
  quotaDetailHours: {
    en: "{n}h",
    "zh-CN": "{n}小时",
  },
  quotaDetailDays: {
    en: "{n}d",
    "zh-CN": "{n}天",
  },
  quotaDetailMinutes: {
    en: "{n}m",
    "zh-CN": "{n}分钟",
  },
  quotaNotConfigured: {
    en: "not configured",
    "zh-CN": "未配置",
  },
  quotaWaitingSetup: {
    en: "waiting for setup",
    "zh-CN": "等待配置",
  },
  quotaWarmingUp: {
    en: "warming up",
    "zh-CN": "正在获取",
  },
  quotaWaitingExplicitAcpSetup: {
    en: "Waiting for explicit ACP setup",
    "zh-CN": "等待显式完成 ACP 配置",
  },
  quotaReasonWaitingAcpSetup: {
    en: "waiting for ACP setup",
    "zh-CN": "等待 ACP 配置",
  },
  quotaReasonWaitingPiSession: {
    en: "waiting for Pi session",
    "zh-CN": "等待 Pi 会话",
  },
  quotaReasonCheckingUsage: {
    en: "checking usage",
    "zh-CN": "正在查询用量",
  },
  quotaReasonUsageUnavailable: {
    en: "usage unavailable",
    "zh-CN": "用量不可用",
  },
  quotaReasonNoQuotaAdapter: {
    en: "no quota adapter",
    "zh-CN": "无配额适配器",
  },
  quotaAvailabilityAvailable: {
    en: "available",
    "zh-CN": "可用",
  },
  quotaAvailabilityUnavailable: {
    en: "unavailable",
    "zh-CN": "不可用",
  },
  quotaAvailabilityUnsupported: {
    en: "unsupported",
    "zh-CN": "不支持",
  },
  quotaStale: {
    en: "Stale",
    "zh-CN": "已过期",
  },
  quotaPctUsed: {
    en: "{pct}% used",
    "zh-CN": "已用 {pct}%",
  },
  quotaResetsAt: {
    en: "Resets {time}",
    "zh-CN": "重置于 {time}",
  },
  quotaUpdatedAt: {
    en: "Updated {time}",
    "zh-CN": "更新于 {time}",
  },
  quotaNotYetObserved: {
    en: "Not yet observed",
    "zh-CN": "尚未获取",
  },
  quotaNotAvailable: {
    en: "Not available",
    "zh-CN": "不可用",
  },
  quotaReady: {
    en: "Ready",
    "zh-CN": "就绪",
  },
  quotaNoUsagePct: {
    en: "No usage percentages reported.",
    "zh-CN": "未报告用量百分比。",
  },

  // Appearance popover
  appearance: { en: "Appearance", "zh-CN": "外观" },
  savedInBrowser: { en: "Saved only in this browser", "zh-CN": "仅保存在当前浏览器" },
  closeAppearance: { en: "Close appearance", "zh-CN": "关闭外观设置" },
  themeLabel: { en: "Theme", "zh-CN": "主题" },
  themeLight: { en: "Light", "zh-CN": "浅色" },
  themeDark: { en: "Dark", "zh-CN": "深色" },
  localWallpaper: { en: "Local wallpaper", "zh-CN": "本地壁纸" },
  chooseOrDropImage: { en: "Choose or drop an image", "zh-CN": "选择或拖入图片" },
  chooseOrDropWallpaper: { en: "Choose or drop wallpaper", "zh-CN": "选择或拖入壁纸" },
  loadingWallpaper: { en: "Loading…", "zh-CN": "加载中…" },
  noWallpaper: { en: "No wallpaper", "zh-CN": "无壁纸" },
  clearWallpaper: { en: "Clear wallpaper", "zh-CN": "清除壁纸" },
  wallpaperStorageUnavailable: {
    en: "Wallpaper storage unavailable.",
    "zh-CN": "壁纸存储不可用。",
  },
  wallpaperReadError: {
    en: "Could not read image. Choose another file.",
    "zh-CN": "无法读取图片，请选择其他文件。",
  },
  wallpaperSaveError: {
    en: "Could not save wallpaper in this browser.",
    "zh-CN": "无法在当前浏览器保存壁纸。",
  },
  wallpaperClearError: {
    en: "Could not clear saved wallpaper.",
    "zh-CN": "无法清除已保存的壁纸。",
  },
  glassTranslucency: { en: "Glass translucency", "zh-CN": "毛玻璃透明度" },
  glassPresets: { en: "Glass presets", "zh-CN": "毛玻璃预设" },
  glassAiry: { en: "Airy", "zh-CN": "通透" },
  glassStandard: { en: "Standard", "zh-CN": "标准" },
  glassFocused: { en: "Focused", "zh-CN": "专注" },
  glassLabel: { en: "Glass", "zh-CN": "毛玻璃" },
  glassSidebar: { en: "Sidebar", "zh-CN": "左侧栏" },
  glassChat: { en: "Chat", "zh-CN": "对话区" },
  glassPanel: { en: "Panel", "zh-CN": "右侧面板" },
  glassSidebarSlider: { en: "Sidebar glass translucency", "zh-CN": "左侧栏毛玻璃透明度" },
  glassChatSlider: { en: "Chat glass translucency", "zh-CN": "对话区毛玻璃透明度" },
  glassPanelSlider: { en: "Panel glass translucency", "zh-CN": "右侧面板毛玻璃透明度" },
  glassCustom: { en: "Custom", "zh-CN": "自定义" },
  glassReset: { en: "Reset", "zh-CN": "重置" },
  replaceWallpaper: { en: "Replace", "zh-CN": "更换" },

  // Workspace dialogs
  addAgentTitle: {
    en: "Add Agent",
    "zh-CN": "添加代理",
  },
  nameOrUsePreset: {
    en: "Name (or use preset)",
    "zh-CN": "名称（或使用预设）",
  },
  modelLabel: {
    en: "Model",
    "zh-CN": "模型",
  },
  noModelsAvailable: {
    en: "No models available",
    "zh-CN": "暂无可用模型",
  },
  codexNotSignedIn: {
    en: "Codex (not signed in)",
    "zh-CN": "Codex（未登录）",
  },
  signInToCodexEllipsis: {
    en: "Sign in to Codex…",
    "zh-CN": "登录 Codex…",
  },
  effortLabel: {
    en: "Effort",
    "zh-CN": "推理强度",
  },
  reasoningEffort: {
    en: "Reasoning effort",
    "zh-CN": "推理强度",
  },
  signInToCodex: {
    en: "Sign in to Codex",
    "zh-CN": "登录 Codex",
  },
  codexSetupBody: {
    en: "Run this command in your terminal to sign in with your Codex account, then re-check to unlock Codex models and quota:",
    "zh-CN": "请在终端运行以下命令登录你的 Codex 账号，完成后重新检查即可解锁 Codex 模型与配额：",
  },
  recheck: {
    en: "Re-check",
    "zh-CN": "重新检查",
  },
  checking: {
    en: "Checking…",
    "zh-CN": "检查中…",
  },
  codexSignedIn: {
    en: "Codex is signed in.",
    "zh-CN": "Codex 已登录。",
  },
  checkFailed: {
    en: "Check failed: {error}",
    "zh-CN": "检查失败：{error}",
  },
  codexCliUnavailable: {
    en: "Codex CLI binary is unavailable on the server.",
    "zh-CN": "服务器上未找到 Codex CLI 可执行文件。",
  },
  codexCheckingSignIn: { en: "Checking Codex sign-in…", "zh-CN": "正在检查 Codex 登录状态…" },
  codexCheckFailedRetry: {
    en: "Check failed. Try Re-check again.",
    "zh-CN": "检查失败，请重新点击「重新检查」。",
  },
  codexWaitingStatus: {
    en: "Waiting for the Codex sign-in status…",
    "zh-CN": "等待 Codex 登录状态…",
  },
  codexStillNotSignedIn: {
    en: "Still not signed in. Finish running the command above, then click Re-check.",
    "zh-CN": "仍未登录。请先在终端运行上方命令，然后点击“重新检查”。",
  },
  newProjectTitle: {
    en: "New Project",
    "zh-CN": "新建项目",
  },
  nameLabel: {
    en: "Name",
    "zh-CN": "名称",
  },
  projectNamePlaceholder: {
    en: "Project name…",
    "zh-CN": "项目名称…",
  },
  repositoryPath: {
    en: "Repository path",
    "zh-CN": "仓库路径",
  },
  createWithoutGit: {
    en: "Create without a Git repository",
    "zh-CN": "不使用 Git 仓库创建",
  },
  createWithoutGitHelp: {
    en: "A project without Git still has objectives, issues, notes and a lead session.",
    "zh-CN": "不使用 Git 的项目仍然拥有目标、问题、笔记和 Lead 会话。",
  },
  createProject: {
    en: "Create project",
    "zh-CN": "创建项目",
  },
  newSessionTitle: {
    en: "New Session",
    "zh-CN": "新建会话",
  },
  directoryPath: {
    en: "Directory path",
    "zh-CN": "目录路径",
  },
  sessionNamePlaceholder: {
    en: "Session name…",
    "zh-CN": "会话名称…",
  },
  projectLabel: {
    en: "Project",
    "zh-CN": "项目",
  },
  hostLabel: {
    en: "Host",
    "zh-CN": "主机",
  },
  createSession: {
    en: "Create session",
    "zh-CN": "创建会话",
  },

  // Effort select
  effortDefaultFallback: {
    en: "default ({level})",
    "zh-CN": "默认（{level}）",
  },
  effortDefault: {
    en: "default",
    "zh-CN": "默认",
  },
  effortOff: {
    en: "off",
    "zh-CN": "关闭",
  },
  effortMinimal: {
    en: "minimal",
    "zh-CN": "极低",
  },
  effortLow: {
    en: "low",
    "zh-CN": "低",
  },
  effortMedium: {
    en: "medium",
    "zh-CN": "中",
  },
  effortHigh: {
    en: "high",
    "zh-CN": "高",
  },
  effortXhigh: {
    en: "xhigh",
    "zh-CN": "超高",
  },
  effortMax: {
    en: "max",
    "zh-CN": "最高",
  },

  // Workspace controls & extension UI
  agentExtensionUi: {
    en: "{name} extension UI",
    "zh-CN": "{name} 扩展界面",
  },
  dismissNotification: {
    en: "Dismiss notification",
    "zh-CN": "关闭通知",
  },
  reportsToLead: {
    en: "Reports to lead",
    "zh-CN": "向 Lead 汇报",
  },
  notReporting: {
    en: "Not reporting",
    "zh-CN": "未汇报",
  },
  reportsToLeadTitle: {
    en: "Reports to the project's lead, which may send it work. Click to stop: it keeps reading the board and history",
    "zh-CN": "向项目的 Lead 汇报，Lead 可能会向其指派工作。点击停止汇报（仍可读取看板和历史记录）",
  },
  notReportingTitle: {
    en: "Your own session: the lead neither hears from it nor sends it work. Click to report to the lead",
    "zh-CN": "你的独立会话：Lead 不会接收其汇报，也不会向其指派工作。点击开始向 Lead 汇报",
  },
  roleLead: {
    en: "lead",
    "zh-CN": "Lead",
  },
  roleIsolatedTitle: {
    en: "Isolated — sees only its own task: none of the board, notes, issues or other sessions",
    "zh-CN": "隔离会话，仅可见自身任务，无法访问看板、笔记、问题或其他会话",
  },
  roleUnreportedTitle: { en: "Not reporting to lead", "zh-CN": "不向 Lead 汇报" },
  roleIsolatedUnreportedTitle: {
    en: "Isolated and not reporting to lead — sees only its own task",
    "zh-CN": "隔离会话，不向 Lead 汇报，仅可见自身任务",
  },
  reviewRound: { en: "Review {round}/{max}", "zh-CN": "审阅 {round}/{max}" },
  reviewLabel: { en: "Review", "zh-CN": "审阅" },
  leadReview: { en: "Lead review", "zh-CN": "Lead 审阅" },
  timeRemainingLabel: {
    en: "Time remaining",
    "zh-CN": "剩余时间",
  },
  secondsRemaining: {
    en: "{seconds}s remaining",
    "zh-CN": "剩余 {seconds} 秒",
  },
  expired: {
    en: "expired",
    "zh-CN": "已超时",
  },
  choicesLabel: {
    en: "Choices",
    "zh-CN": "选项",
  },
  responseLabel: {
    en: "Response",
    "zh-CN": "回复",
  },
  answerSentWaiting: {
    en: "Answer sent; waiting for the session…",
    "zh-CN": "回复已发送，正在等待会话处理…",
  },
  prChecksUnavailable: { en: "Checks unavailable", "zh-CN": "检查不可用" },
  prNoChecks: { en: "no checks", "zh-CN": "无检查" },
  prChecksLabel: { en: "checks {checks}", "zh-CN": "检查{checks}" },
  prBadgeTooltip: { en: "{title} ({state}, {checks})", "zh-CN": "{title}（{state}，{checks}）" },
  decisionTag: { en: "decision", "zh-CN": "待决策" },
  openSession: { en: "Open session", "zh-CN": "打开会话" },
  openAndAnswer: { en: "Open & answer", "zh-CN": "打开并作答" },
  copyDraft: { en: "Copy draft", "zh-CN": "复制草稿" },
  dismiss: { en: "Dismiss", "zh-CN": "关闭" },
  sessionFallback: { en: "Session", "zh-CN": "会话" },
  requestClosed: { en: "Request closed", "zh-CN": "请求已关闭" },
  sessionNeedsYouOne: { en: "1 session needs you", "zh-CN": "1 个会话需要你处理" },
  sessionsNeedYouMany: { en: "{count} sessions need you", "zh-CN": "{count} 个会话需要你处理" },
  requestExpired: { en: "This request has expired.", "zh-CN": "该请求已过期。" },
  expiredTitle: { en: "Expired", "zh-CN": "已过期" },
  secondsLeft: { en: "{seconds}s left", "zh-CN": "剩余 {seconds} 秒" },
  newChatTitle: { en: "New chat", "zh-CN": "新建聊天" },
  chatTitleLabel: { en: "Chat title", "zh-CN": "聊天标题" },
  agentNameLabel: { en: "Agent name", "zh-CN": "代理名称" },
  createChat: { en: "Create chat", "zh-CN": "创建聊天" },
  agentsInLabel: { en: "Agents in {label}", "zh-CN": "{label} 中的代理" },
  stackAsideBadge: { en: "Aside", "zh-CN": "旁路" },
  stackWorking: { en: "Working", "zh-CN": "工作中" },
  stackWaiting: { en: "Waiting", "zh-CN": "等待中" },
  stackIdle: { en: "Idle", "zh-CN": "空闲" },
  stackFailed: { en: "Failed", "zh-CN": "已失败" },
  stackUnread: { en: "Unread", "zh-CN": "未读" },
  stackNewCount: { en: "{count} new", "zh-CN": "{count} 条新消息" },
  stackLoading: { en: "Loading…", "zh-CN": "加载中…" },
  stackLead: { en: "Lead", "zh-CN": "主代理" },
  stackLeadSession: { en: "Lead session", "zh-CN": "主会话" },
  needReview: { en: "Waiting for your review", "zh-CN": "等待你的审阅" },
  needAsk: { en: "Waiting for an answer", "zh-CN": "等待回复" },
  needConfirm: { en: "Waiting for confirmation", "zh-CN": "等待确认" },
  needSelect: { en: "Choose an option", "zh-CN": "等待选择" },
  needInput: { en: "Enter a response", "zh-CN": "等待输入" },
  needMissed: { en: "Missed schedule", "zh-CN": "错过定时消息" },
  needFailed: { en: "Run failed", "zh-CN": "运行失败" },
  chatsGroup: { en: "Chats", "zh-CN": "聊天" },
  stackWaitingNetwork: { en: "Waiting for network", "zh-CN": "等待网络恢复" },
  stackCompacting: { en: "Compacting…", "zh-CN": "正在压缩上下文…" },
  stackReplying: { en: "Replying…", "zh-CN": "正在回复…" },
  stackThinking: { en: "Thinking…", "zh-CN": "正在思考…" },
  stackWorkingEllipsis: { en: "Working…", "zh-CN": "正在工作…" },
  stackToolOne: { en: "{count} tool", "zh-CN": "{count} 次工具" },
  stackToolMany: { en: "{count} tools", "zh-CN": "{count} 次工具" },
  stackSubagentOne: { en: "1 subagent", "zh-CN": "1 个子代理" },
  stackSubagentOneLabel: { en: "subagent ({label})", "zh-CN": "子代理（{label}）" },
  stackSubagentMany: { en: "{count} subagents", "zh-CN": "{count} 个子代理" },
  stackSubagentManyLabel: {
    en: "{count} subagents ({label})",
    "zh-CN": "{count} 个子代理（{label}）",
  },
  stackBgOne: { en: "1 background task", "zh-CN": "1 个后台任务" },
  stackBgOneLabel: { en: "shell ({label})", "zh-CN": "终端（{label}）" },
  stackBgMany: { en: "{count} background tasks", "zh-CN": "{count} 个后台任务" },
  stackBgManyLabel: {
    en: "{count} background tasks ({label})",
    "zh-CN": "{count} 个后台任务（{label}）",
  },
} as const satisfies MessageCatalog;

export type WorkspaceMessageKey = keyof typeof workspaceMessages;

export const { t: tWorkspace, useT: useWorkspaceT } = createTranslator(workspaceMessages);
