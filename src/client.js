/**
 * Browser half of `dsh-workspace-magic` — composition A.
 *
 * Adds **nested group levels to sessions without replacing the shipped
 * Workspace browser**. The shipped tree draws Workspace → Sessions and offers
 * no seat between them, so this plugin works through the seams the shipped
 * browser already declares:
 *
 * - **Context menus** (`ctx.contextMenus`): the Session menu's "Remove from
 *   group" and "New group and move in…" rows and the
 *   Workspace menu's "New group" row all belong to the topic-grouping view
 *   alone and resolve to nothing in the shipped grouping modes, so the
 *   shipped right-click menus stay exactly as shipped. Menus are data-driven
 *   contributions, so they render inside the shipped popup.
 * - **`shell.overlay`**: the shared dialog surface hosts the group create
 *   dialog, the notice toast, the topic-list host, and the terminal launcher
 *   (pinned beside the Workspace search button).
 * - **`shell.bottom`**: the terminal dock — the application-wide, full-width
 *   bottom panel below all three columns, whose tabs each address one Host
 *   terminal (xterm is a lazy package chunk). Root-scoped and global: it
 *   needs no Session, survives Session switches, and everything above it
 *   stays usable while it is open.
 * - **Topic workspace row**: inside the topic view the Workspace header row
 *   is rebuilt on the shipped row affordances — the folder-to-triangle hover
 *   swap, a hover-revealed New Session button with its shortcut hint, the
 *   shared ellipsis menu button plus right-click on the shipped Workspace
 *   menu target, and the shipped hover card (name, path, creation time,
 *   copy).
 * - **Execution marker**: a Workspace or group row that owns executions
 *   carries the shared play glyph in its hover strip, between the ellipsis
 *   and New Session (strip order …, ▶, +); it is revealed on hover (always
 *   shown on touch devices) like the rest of the strip, and a single click
 *   opens exactly that row's executions submenu
 *   ("Manage executions" and "Run ▸ name", each named run listed as a plain
 *   label with no per-row icon) through the dedicated
 *   `workspace-magic.executions` menu target — never the row's other
 *   right-click actions, which stay on the right-click menu.
 * - **View options menu**: the shipped grouping rows cannot gain a fourth
 *   mode, so the shared `Menu` primitive is wrapped while active and the
 *   group-by section gains "Magic groups". The shipped section header, search
 *   and add-workspace controls stay mounted and untouched; in topic mode this
 *   plugin portals its Workspace → Groups → Subgroups → Sessions tree into the
 *   shipped list seat and hides only that seat's native body; sessions no
 *   group claims are listed directly at the workspace's outer level. The
 *   Workspaces themselves nest by folder the way the shipped "Workspace tree"
 *   grouping nests them (nearest registered ancestor wins, 12px per level).
 *   Picking any shipped grouping row restores the native body with no reload.
 *
 * Groups nest: each record may name a parent, so a Workspace holds a forest of
 * group trees, at most eight levels deep. Starting a Session from a group
 * keeps **every** level's starter prompt — ancestors first, then the group
 * itself, in root-to-group order — injected as hidden context for the model
 * (never shown in the composer or transcript), and the Session joins only the
 * leaf group.
 *
 * Storage and Host transport are unchanged: groups live in
 * `$DSH_HOME/workspace-magic/groups.json` — or, for a project-backed
 * Workspace, in `.dsh/dsh-workspace-magic/` as one file per record — behind
 * the owner-only `/api/workspace-magic` Fetch route. Unloading the plugin
 * withdraws the menu rows, dialogs, and the topic host; the shipped browser
 * returns.
 */

window.__ModuleLoader__.load({
  id: 'dsh-workspace-magic',
  factory: (require) => {
    const React = require('react')
    const {
      useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore,
    } = React
    const h = React.createElement
    const primitives = require('@deepseek-ai/dsh-client-ui-primitives')
    // react-dom lives in the host's shared module map (the same place
    // dsh-remote reaches it); without it the topic view cannot replace the
    // list area, so the host falls back to the shipped "By workspace" view.
    const ReactDOM = (() => { try { return require('react-dom') } catch { return null } })()
    const {
      Button,
      HoverCard,
      IconChevronDownOutlineRegular,
      IconChevronRightOutlineRegular,
      IconCloseOutlineRegular,
      IconDeliverDocRegular,
      IconEditOutlineRegular,
      IconEllipsisOutlineRegular, IconFolderOpenRegular,
      IconLayersOutlineRegular,
      IconNewChatOutlineRegular,
      IconPinFillRegular, IconPinOutlineRegular,
      IconPlayOutlineRegular, IconSettingsOutlineRegular,
      IconPlusOutlineRegular, IconTriangleRightFillRegular,
      IconTerminalOutlineRegular,
      IconTrashOutlineRegular,
      Modal, StateDot, Toast, Tooltip, relativeTime,
    } = primitives

    /** Dictionary namespace owned by this plugin. */
    const NS = 'workspaceMagic'
    /** Host route serving group operations. */
    const ROUTE = 'api/workspace-magic'
    /**
     * The DSH release this build was adapted against. The Host reports the
     * running release on every group response; while it differs, the plugin
     * still loads (the version gate is an open `>=` range) but its mounted
     * surfaces may have moved, so one notice announces compatibility mode.
     * Update this constant as part of every adaptation pass.
     */
    const ADAPTED_DSH_VERSION = '0.3.0-rc.2'
    /**
     * Browser-local flag remembering an explicit grouping choice across reloads.
     * An absent flag means the topic grouping view: it is the default after
     * installing the plugin, and only an explicit switch to a shipped grouping
     * mode stores `workspace`.
     */
    const VIEW_MODE_KEY = 'workspaceMagic.viewMode'
    /**
     * Browser-local flag for the topic view's session ordering. An absent
     * flag means "activity first": the default after installing the plugin.
     */
    const ORDER_MODE_KEY = 'workspaceMagic.orderBy'
    /** Drag data type for a Session row dragged between groups inside the topic view. */
    const SESSION_GROUP_DRAG_TYPE = 'application/x-dsh-workspace-magic-session'
    /** Drag data type for a group row dragged to reorder or re-nest inside the topic view. */
    const GROUP_DRAG_TYPE = 'application/x-dsh-workspace-magic-group'
    /** Drag data type for a Workspace row dragged to reorder siblings inside the topic view. */
    const WORKSPACE_DRAG_TYPE = 'application/x-dsh-workspace-magic-workspace'
    /** Action id of the Workspace menu's project-persistence row. */
    const PERSIST_ROW_ID = 'persist-project'
    /** How many times a 404 is retried before it means "no group endpoint". */
    const ROUTE_RETRIES = 4
    /** Backoff between those retries, in milliseconds. */
    const ROUTE_RETRY_DELAYS = [150, 400, 900, 1800]
    /** Session rows visible per group before any row raises its watermark. */
    const TOPIC_SESSION_WATERMARK_BASE = 5
    /** Extra Session rows each "Show more" reveals. */
    const TOPIC_SESSION_WATERMARK_STEP = 5
    /** Minimum real Session rows every list (each group, and each Workspace's ungrouped rows) keeps outside inactive folding. */
    const TOPIC_SESSION_FOLD_KEEP = 2
    /** A Session updated this recently stays visible through the inactive-row fold. */
    const ACTIVITY_WINDOW_MS = 5 * 60_000
    /** How often the view re-checks that activity window and auto-folds inactive rows. */
    const AUTO_FOLD_SCAN_MS = 20_000
    /** How often the view asks the Host for the latest committed event time of each Session. */
    const SESSION_ACTIVITY_POLL_MS = 5_000
    /**
     * How often the view asks the Host which Workspaces and group directories
     * root a Git repository. The Host answers from its own TTL cache, so this
     * poll stats only unknown or stale directories; a slower cadence than
     * the activity poll is plenty for a fact that changes only when a `.git`
     * entry appears or disappears.
     */
    const GIT_PROBE_POLL_MS = 30_000
    /** After a Workspace row is clicked, keep the Session order fixed for this long. */
    const WORKSPACE_CLICK_SORT_HOLD_MS = 30_000

    const zh = {
      'error.load': '读取分组失败',
      'error.routeMissing': '宿主没有注册分组接口，分组暂不可用',
      'newGroup': '新增分组',
      'removeSession': '移出分组',
      'newGroupForSession': '新增分组并移入…',
      'groupMenu.newSubgroup': '新增分组',
      'groupMenu.edit': '修改',
      'groupMenu.delete': '删除分组',
      'execMenu.new': '新增执行',
      'execMenu.manage': '管理执行',
      'execMenu.run': '执行',
      'execMenu.empty': '还没有执行',
      'execMenu.groupHeader': '分组「{name}」的执行',
      'execMenu.workspaceHeader': '工作区「{name}」的执行',
      'exec.name': '名称',
      'exec.command': '指令',
      'exec.command.hint': '为了保障跨平台兼容性，一定要用相对路径',
      'exec.command.placeholder': '填写 shell 指令（Windows 可填 bat 指令），例如：npm run build',
      'exec.cwd': '运行目录',
      'exec.cwd.placeholder': '留空等于工程根目录；也可输入或点击浏览选择',
      'exec.cwd.workspace': '工程路径',
      'exec.browse': '浏览',
      'exec.insertFile': '插入文件',
      'exec.insertFile.title': '选择文件或文件夹',
      'exec.insertFile.confirm': '确定',
      'exec.insertFile.hint': '点击文件选择它，或进入文件夹后点「确定」插入该文件夹路径。',
      'exec.insertFile.selected': '已选择：{path}',
      'exec.insertFile.selectedPrefix': '已选择：',
      'exec.insertFile.showHidden': '显示隐藏文件',
      'exec.insertFile.empty': '这个文件夹里没有可插入的文件',
      'exec.insertFile.pathEditTitle': '点击编辑完整路径',
      'exec.insertFile.pathInputAria': '完整路径',
      'exec.insertFile.pathGo': '前往',
      'exec.mode': '运行方式',
      'exec.mode.terminal': '前台运行',
      'exec.mode.background': '后台运行',
      'exec.mode.silent': '静默运行',
      'exec.mode.backgroundHint': '后台运行同样会在页面底部的终端面板里新开一个分页执行指令，但不展开面板；结束时会弹出一条悬浮通知。',
      'exec.mode.foregroundHint': '前台运行会在页面底部的终端面板里新开一个分页执行指令，并展开该面板。',
      'exec.mode.silentHint': '静默运行直接执行指令，不打开终端面板、不显示任何输出；点运行时弹一条「已运行」的悬浮通知，之后无论成败都不再有提示。',
      'exec.create.title': '新增执行',
      'exec.edit.title': '修改执行',
      'exec.manage.title': '管理执行',
      'exec.delete.title': '删除执行',
      'exec.delete.description': '只删除这条执行配置，正在运行的任务不受影响。',
      'exec.add': '新增执行',
      'exec.save': '保存',
      'exec.delete': '删除',
      'exec.edit': '修改',
      'exec.run': '执行',
      'exec.empty': '还没有执行，点击「新增执行」创建一条。',
      'exec.created': '已新增执行「{name}」',
      'exec.edited': '已保存执行「{name}」',
      'exec.deleted': '已删除执行「{name}」',
      'exec.started': '已在前台运行「{name}」',
      'exec.startedBackground': '已在后台运行「{name}」，分页在终端面板里',
      'exec.startedSilent': '已运行「{name}」',
      'exec.degraded.notice': '检测到版本错位：磁盘上有 {n} 条执行记录是更新版本插件写入的，本版本无法识别，执行功能已暂时禁用；请升级插件到 {version} 或更高版本后重启。',
      'exec.degraded.marker': '执行（版本错位，已禁用；请升级插件）',
      'exec.degraded.hint': '版本错位：请升级插件到 {version} 或更高版本',
      'exec.done.ok': '后台执行「{name}」已完成',
      'exec.done.failedCode': '后台执行「{name}」失败（退出码 {code}）',
      'exec.done.failedSignal': '后台执行「{name}」失败（信号 {signal}）',
      'exec.done.cancelled': '后台执行「{name}」已随分页关闭而终止',
      'exec.done.failed': '后台执行「{name}」失败{detail}',
      'exec.error': '执行失败',
      'exec.error.browse': '选择目录失败',
      'exec.error.noTerminal': '当前环境没有可用的终端',
      'exec.browse.title': '选择运行目录',
      'exec.browse.up': '上一级',
      'exec.browse.pick': '选择当前目录',
      'exec.browse.loading': '正在读取目录…',
      'exec.browse.empty': '这个目录下没有子目录',
      'exec.browse.error': '读取目录失败：{message}',
      'terminal.open': '打开终端面板',
      'terminal.openCount': '打开终端面板（{count} 个分页有未读更新）',
      'terminal.title': '终端',
      'terminal.defaultTitle': '终端',
      'terminal.new': '新建终端',
      'terminal.newTab': '新建分页',
      'terminal.minimize': '隐藏',
      'terminal.resize': '调整终端面板高度',
      'terminal.resizeHint': '拖动调整高度；聚焦后可用 ↑ ↓ 调整，Home / End 到最小 / 最大',
      'terminal.resizeValue': '高度 {height} 像素',
      'terminal.closeTab': '关闭分页',
      'terminal.closeTabNamed': '关闭分页：{name}',
      'terminal.closeOtherTabs': '关闭其他',
      'terminal.closeAllTabs': '关闭所有',
      'terminal.tabs': '终端分页',
      'terminal.empty': '还没有终端',
      'terminal.emptyHint': '点击下面的按钮新建一个终端。',
      'terminal.loading': '正在加载终端…',
      'terminal.loadingError': '终端组件加载失败',
      'terminal.retry': '重试',
      'terminal.starting': '正在启动…',
      'terminal.exited': '已结束（退出码 {code}）',
      'terminal.exitedSignal': '已结束（信号 {signal}）',
      'terminal.failed': '启动失败',
      'terminal.unavailable': '当前环境没有可用的终端',
      'terminal.openError': '打开终端失败',
      'terminal.limit': '最多只能同时打开 24 个终端',
      'terminal.closeError': '关闭终端失败',
      'terminal.writeError': '向终端写入失败',
      'terminal.tabNotFound': '终端已不存在',
      'terminal.tabRunning': '',
      'terminal.tabExited': '已结束',
      'terminal.tabFailed': '启动失败',
      'terminal.reconnecting': '连接中断，正在重试…',
      'terminal.truncated': '更早的输出已被截断',
      'terminal.minimizeShortcut': '隐藏（Ctrl/⌘+Shift+M）',
      'terminal.tabStateRunning': '运行中',
      'terminal.tabStateExited': '已结束',
      'terminal.tabStateFailed': '启动失败',
      'name.label': '分组名称',
      'create.title': '新增分组',
      'create.subgroup.title': '新增分组',
      'create.prompt': '分组提示词',
      'create.prompt.placeholder': '例如：请聚焦在XX模块开展工作。',
      'prompt.projectPrefix': '本工程内的：',
      'directory.label': '分组目录',
      'directory.placeholder': '输入目录路径，或点击右侧「浏览」选择',
      'directory.browse': '浏览',
      'directory.hint': '如果分组刚好能匹配目录，请进行设置，有助于AI对工作内容的理解',
      'directory.browse.title': '选择分组目录',
      'prompt.view': '前置提示词',
      'prompt.view.tooltip': '查看本会话已生效的分组提示词（只读）',
      'prompt.viewHint': '以下是当前分组及其上级分组的前置提示词，按外层分组到当前分组的顺序排列；分组目录只显示最近一个设置过的分组。',
      'prompt.groupLabel': '分组「{name}」',
      'cancel': '取消',
      'create': '新增',
      'close': '关闭',
      'error.save': '保存失败',
      'error.create': '新建会话失败',
      'error.group': '会话已创建，但加入分组失败',
      'error.topicCrashed': '神奇分组视图出错，已切换到「按工作区」视图',
      'notice.topicRail': '侧栏当前处于折叠状态，展开侧栏后才能显示神奇分组',
      'notice.topicNoSeat': '没有找到可替换的会话列表区域，已切换到「按工作区」视图',
      'notice.topicFallback': '神奇分组视图无法显示，已切换到「按工作区」视图',
      'error.duplicate': '同一层级里已有同名分组',
      'error.tooDeep': '分组最多嵌套 8 层',
      'error.invalidParent': '上级分组无效（不能是自身或自己的子分组）',
      'error.name': '名称不能为空',
      'notice.created': '已新增分组「{name}」',
      'notice.moved': '已把会话移入「{name}」',
      'notice.removed': '已把会话移出「{name}」',
      'notice.ungrouped': '已把会话移出分组',
      'notice.forkedIn': '分叉的会话已加入「{name}」',
      'notice.edited': '已保存「{name}」的修改',
      'notice.deleted': '已删除分组「{name}」',
      'notice.undone': '已撤销',
      'notice.undoFailed': '撤销失败',
      'edit.title': '修改分组',
      'move.title': '移动分组',
      'move.confirm': '移动',
      'move.into': '确定把分组「{name}」移动到「{target}」的位置吗？',
      'move.toTop': '确定把分组「{name}」移动到工作区分组的顶层吗？',
      'prompt.label': '分组提示词',
      'delete.title': '删除分组',
      'delete.description': '只删除这个分组，组里的会话变成未分组，子分组上移一层；会话本身和工作区目录都不会被删除。',
      'delete.confirm': '删除',
      'save': '保存',
      'notice.compatMode': 'DeepSeek Harness 已更新到 {version}，本插件以兼容模式运行，功能可能不完整；请通知开发者尽快适配。',
      'view.topic': '神奇分组',
      'order.active': '活动置顶',
      'topic.groupNew': '在「{name}」里新建会话',
      'topic.groupHasExecutions': '已配置执行',
      'topic.groupUnread': '已折叠，内有未读新事件',
      'topic.groupFailed': '已折叠，内有报错',
      'topic.groupCritical': '已折叠，内有严重异常',
      'topic.groupRunning': '已折叠，内有运行中的会话',
      'topic.groupPending': '已折叠，内有等待确认的会话',
      'topic.workspaceGit': '此工作区是 Git 仓库',
      'topic.workspaceGitDirty': '此工作区是 Git 仓库，有未提交的改动',
      'topic.workspaceGitUnpushed': '此工作区是 Git 仓库，有未推送的提交',
      'topic.workspaceGitDirtyUnpushed': '此工作区是 Git 仓库，有未提交的改动和未推送的提交',
      'topic.groupGit': '此分组目录是 Git 仓库',
      'topic.groupGitDirty': '此分组目录是 Git 仓库，有未提交的改动',
      'topic.groupGitUnpushed': '此分组目录是 Git 仓库，有未推送的提交',
      'topic.groupGitDirtyUnpushed': '此分组目录是 Git 仓库，有未提交的改动和未推送的提交',
      'topic.status.running': '运行中',
      'topic.status.unread': '未读',
      'topic.status.failed': '报错',
      'topic.status.critical': '严重异常',
      'topic.status.pending': '等待确认',
      'topic.row.interrupted': '异常终止',
      'topic.row.interruptedHint': '这个会话的上一个回合被异常关闭打断，工具调用的结果可能未知；打开会话即可继续。',
      'interrupted.dismiss': '取消异常终止标签',
      'interrupted.dismissed': '已取消异常终止标签',
      'interrupted.failed': '取消异常终止标签失败',
      'topic.row.archived': '已归档',
      'topic.row.pinned': '已置顶',
      'topic.archivedHint': '已归档会话暂时无法打开，取消归档后才能查看',
      'topic.draft': '未命名',
      'topic.newSession': '新会话',
      'topic.newSessionAria': '在「{name}」中新建会话',
      'topic.menuAria': '工作区「{name}」的操作',
      'topic.sessionMenuAria': '会话「{name}」的操作',
      'topic.copy': '复制',
      'topic.copied': '已复制',
      'topic.executions': '执行',
      'topic.executionsAria': '{name}的执行',
      'topic.executionsWorkspace': '工作区「{name}」的执行',
      'topic.sessions.expand': '展开其余 {n} 个会话',
      'topic.sessions.collapse': '收起',
      'hover.created': '创建于 {time}',
      'date.ymd': '{y}年{m}月{d}日',
      'time.now': '刚刚',
      'time.minutes': '{n}分钟',
      'time.hours': '{n}小时',
      'time.days': '{n}天',
      'time.months': '{n}个月',
      'time.years': '{n}年',
      'persist.project': '分组功能工程持久化',
      'persist.on': '已开启',
      'persist.off': '未开启',
      'persist.enabled': '已把分组和执行配置转移到工程目录 {directory}',
      'persist.disabled': '已把分组和执行配置移回本机，工程目录里的配置已删除',
      'persist.failed': '切换工程持久化失败',
      'persist.retry': '；请重启 DSH 重试，如果仍然不行，请告知开发者修复 bug',
    }

    const en = {
      'error.load': 'Could not read groups',
      'error.routeMissing': 'The Host did not register the group endpoint, so groups are unavailable',
      'newGroup': 'New group',
      'removeSession': 'Remove from group',
      'newGroupForSession': 'New group and move in…',
      'groupMenu.newSubgroup': 'New subgroup',
      'groupMenu.edit': 'Edit',
      'groupMenu.delete': 'Delete group',
      'execMenu.new': 'New execution',
      'execMenu.manage': 'Manage executions',
      'execMenu.run': 'Run',
      'execMenu.empty': 'No executions yet',
      'execMenu.groupHeader': 'Executions in group "{name}"',
      'execMenu.workspaceHeader': 'Executions in workspace "{name}"',
      'exec.name': 'Name',
      'exec.command': 'Command',
      'exec.command.hint': 'Use relative paths for cross-platform compatibility',
      'exec.command.placeholder': 'A shell command (or a bat command on Windows), for example: npm run build',
      'exec.cwd': 'Working directory',
      'exec.cwd.placeholder': 'Leave empty to use the project root; type or browse to choose one',
      'exec.cwd.workspace': 'Project path',
      'exec.browse': 'Browse',
      'exec.insertFile': 'Insert file',
      'exec.insertFile.title': 'Choose a file or folder',
      'exec.insertFile.confirm': 'Insert',
      'exec.insertFile.hint': 'Click a file to select it, or open a folder and confirm to insert the folder path.',
      'exec.insertFile.selected': 'Selected: {path}',
      'exec.insertFile.selectedPrefix': 'Selected:',
      'exec.insertFile.showHidden': 'Show hidden files',
      'exec.insertFile.empty': 'No files or folders to insert here',
      'exec.insertFile.pathEditTitle': 'Click to edit the full path',
      'exec.insertFile.pathInputAria': 'Full path',
      'exec.insertFile.pathGo': 'Go',
      'exec.mode': 'Run mode',
      'exec.mode.terminal': 'In the foreground',
      'exec.mode.background': 'In the background',
      'exec.mode.silent': 'Silent',
      'exec.mode.backgroundHint': 'Background runs also open a tab in the terminal panel at the bottom of the window without expanding it; a toast notifies you when the run finishes.',
      'exec.mode.foregroundHint': 'Foreground runs open a new tab in the terminal panel at the bottom of the window and show it.',
      'exec.mode.silentHint': 'A silent run executes the command right away without any terminal panel or output; clicking run shows one "started" toast and nothing else, whatever the outcome.',
      'exec.create.title': 'New execution',
      'exec.edit.title': 'Edit execution',
      'exec.manage.title': 'Manage executions',
      'exec.delete.title': 'Delete execution',
      'exec.delete.description': 'Only this execution configuration is removed; a running task is not affected.',
      'exec.add': 'New execution',
      'exec.save': 'Save',
      'exec.delete': 'Delete',
      'exec.edit': 'Edit',
      'exec.run': 'Run',
      'exec.empty': 'No executions yet. Click "New execution" to create one.',
      'exec.created': 'Execution "{name}" created',
      'exec.edited': 'Execution "{name}" saved',
      'exec.deleted': 'Execution "{name}" deleted',
      'exec.started': 'Running "{name}" in the foreground',
      'exec.startedBackground': 'Running "{name}" in the background — its tab is in the terminal panel',
      'exec.startedSilent': 'Ran "{name}"',
      'exec.degraded.notice': 'Version mismatch: {n} execution record(s) on disk were written by a newer plugin release and cannot be read by this build, so executions are disabled. Upgrade the plugin to {version} or later and restart.',
      'exec.degraded.marker': 'Executions (version mismatch, disabled; please upgrade)',
      'exec.degraded.hint': 'Version mismatch: upgrade the plugin to {version} or later',
      'exec.done.ok': 'Background execution "{name}" finished',
      'exec.done.failedCode': 'Background execution "{name}" failed (exit code {code})',
      'exec.done.failedSignal': 'Background execution "{name}" failed (signal {signal})',
      'exec.done.cancelled': 'Background execution "{name}" ended with its tab',
      'exec.done.failed': 'Background execution "{name}" failed{detail}',
      'exec.error': 'Execution failed',
      'exec.error.browse': 'Could not choose a directory',
      'exec.error.noTerminal': 'The terminal is unavailable in this environment',
      'exec.browse.title': 'Choose working directory',
      'exec.browse.up': 'Up one level',
      'exec.browse.pick': 'Use this directory',
      'exec.browse.loading': 'Reading directory…',
      'exec.browse.empty': 'No subdirectories here',
      'exec.browse.error': 'Could not read the directory: {message}',
      'terminal.open': 'Open the terminal panel',
      'terminal.openCount': 'Open the terminal panel ({count} tabs with unread updates)',
      'terminal.title': 'Terminal',
      'terminal.defaultTitle': 'Terminal',
      'terminal.new': 'New terminal',
      'terminal.newTab': 'New tab',
      'terminal.minimize': 'Hide',
      'terminal.resize': 'Resize the terminal panel',
      'terminal.resizeHint': 'Drag to resize; with the handle focused use ↑ ↓, Home / End for smallest / tallest',
      'terminal.resizeValue': '{height} pixels high',
      'terminal.closeTab': 'Close tab',
      'terminal.closeTabNamed': 'Close tab: {name}',
      'terminal.closeOtherTabs': 'Close others',
      'terminal.closeAllTabs': 'Close all',
      'terminal.tabs': 'Terminal tabs',
      'terminal.empty': 'No terminal open',
      'terminal.emptyHint': 'Click the button below to start a terminal.',
      'terminal.loading': 'Loading the terminal…',
      'terminal.loadingError': 'Could not load the terminal',
      'terminal.retry': 'Retry',
      'terminal.starting': 'Starting…',
      'terminal.exited': 'Exited (exit code {code})',
      'terminal.exitedSignal': 'Exited (signal {signal})',
      'terminal.failed': 'Could not start',
      'terminal.unavailable': 'The terminal is unavailable in this environment',
      'terminal.openError': 'Could not open the terminal',
      'terminal.limit': 'At most 24 terminals can be open at once',
      'terminal.closeError': 'Could not close the terminal',
      'terminal.writeError': 'Could not write to the terminal',
      'terminal.tabNotFound': 'This terminal no longer exists',
      'terminal.tabRunning': '',
      'terminal.tabExited': 'Exited',
      'terminal.tabFailed': 'Failed to start',
      'terminal.reconnecting': 'Connection lost, retrying…',
      'terminal.truncated': 'Earlier output was truncated',
      'terminal.minimizeShortcut': 'Hide (Ctrl/⌘+Shift+M)',
      'terminal.tabStateRunning': 'Running',
      'terminal.tabStateExited': 'Exited',
      'terminal.tabStateFailed': 'Failed to start',
      'name.label': 'Group name',
      'create.title': 'New group',
      'create.subgroup.title': 'New subgroup',
      'create.prompt': 'Group prompt',
      'create.prompt.placeholder': 'For example: focus your work on the XX module.',
      'prompt.projectPrefix': 'Within this project: ',
      'directory.label': 'Group directory',
      'directory.placeholder': 'Enter a directory path, or click Browse to choose one',
      'directory.browse': 'Browse',
      'directory.hint': 'If this group corresponds to a directory, set it here to help the AI understand your work context.',
      'directory.browse.title': 'Choose group directory',
      'prompt.view': 'Starter prompts',
      'prompt.view.tooltip': 'View the group starter prompts in effect for this Session (read-only)',
      'prompt.viewHint': 'These are the starter prompts of the current group and its ancestors, ordered from the outermost group to the current group; for group directories only the nearest one is shown.',
      'prompt.groupLabel': 'Group "{name}"',
      'cancel': 'Cancel',
      'create': 'Create',
      'close': 'Close',
      'error.save': 'Could not save',
      'error.create': 'Could not start the session',
      'error.group': 'The session started, but adding it to the group failed',
      'error.topicCrashed': 'The Magic groups view hit an error and switched to the WorkSpace view',
      'notice.topicRail': 'The sidebar is collapsed; widen it to see Magic groups',
      'notice.topicNoSeat': 'No session list area was found to replace; switched to the WorkSpace view',
      'notice.topicFallback': 'The Magic groups view could not be shown; switched to the WorkSpace view',
      'error.duplicate': 'A group with that name already exists at this level',
      'error.tooDeep': 'Groups nest at most 8 levels deep',
      'error.invalidParent': 'Invalid parent group (it cannot be the group itself or one of its descendants)',
      'error.name': 'A name is required',
      'notice.created': 'Group "{name}" added',
      'notice.moved': 'Session moved into "{name}"',
      'notice.removed': 'Session removed from "{name}"',
      'notice.ungrouped': 'Session removed from its group',
      'notice.forkedIn': 'Forked session joined "{name}"',
      'notice.edited': 'Changes saved for "{name}"',
      'notice.deleted': 'Group "{name}" deleted',
      'notice.undone': 'Undone',
      'notice.undoFailed': 'Could not undo',
      'edit.title': 'Edit group',
      'move.title': 'Move group',
      'move.confirm': 'Move',
      'move.into': 'Move group "{name}" to "{target}"?',
      'move.toTop': 'Move group "{name}" to the top level of its workspace?',
      'prompt.label': 'Group prompt',
      'delete.title': 'Delete group',
      'delete.description': 'Only the group is removed; its sessions become ungrouped and its subgroups move up one level. The sessions themselves and the Workspace directory stay as they are.',
      'delete.confirm': 'Delete',
      'save': 'Save',
      'notice.compatMode': 'DeepSeek Harness has updated to {version}; this plugin runs in compatibility mode and may be incomplete. Please ask the developer to adapt it.',
      'view.topic': 'Magic groups',
      'order.active': 'Activity first',
      'topic.groupNew': 'New session in "{name}"',
      'topic.groupHasExecutions': 'Executions configured',
      'topic.groupUnread': 'Folded with unread new events inside',
      'topic.groupFailed': 'Folded with an error inside',
      'topic.groupCritical': 'Folded with a critical error inside',
      'topic.groupRunning': 'Folded with a running Session inside',
      'topic.groupPending': 'Folded with a Session awaiting your confirmation inside',
      'topic.workspaceGit': 'This workspace is a Git repository',
      'topic.workspaceGitDirty': 'This workspace is a Git repository with uncommitted changes',
      'topic.workspaceGitUnpushed': 'This workspace is a Git repository with unpushed commits',
      'topic.workspaceGitDirtyUnpushed': 'This workspace is a Git repository with uncommitted changes and unpushed commits',
      'topic.groupGit': 'This group directory is a Git repository',
      'topic.groupGitDirty': 'This group directory is a Git repository with uncommitted changes',
      'topic.groupGitUnpushed': 'This group directory is a Git repository with unpushed commits',
      'topic.groupGitDirtyUnpushed': 'This group directory is a Git repository with uncommitted changes and unpushed commits',
      'topic.status.running': 'Running',
      'topic.status.unread': 'Unread',
      'topic.status.failed': 'Error',
      'topic.status.critical': 'Critical error',
      'topic.status.pending': 'Waiting for you',
      'topic.row.interrupted': 'Abnormally terminated',
      'topic.row.interruptedHint': 'The last turn of this session was cut off by an abnormal shutdown, so tool results may be unknown; open the session to continue.',
      'interrupted.dismiss': 'Dismiss abnormal-termination mark',
      'interrupted.dismissed': 'Abnormal-termination mark dismissed',
      'interrupted.failed': 'Could not dismiss the abnormal-termination mark',
      'topic.row.archived': 'Archived',
      'topic.row.pinned': 'Pinned',
      'topic.archivedHint': 'Archived sessions cannot be opened. Unarchive it to view.',
      'topic.draft': 'Untitled',
      'topic.newSession': 'New session',
      'topic.newSessionAria': 'New session in {name}',
      'topic.menuAria': 'Workspace actions for {name}',
      'topic.sessionMenuAria': 'Session actions for {name}',
      'topic.copy': 'Copy',
      'topic.copied': 'Copied',
      'topic.executions': 'Executions',
      'topic.executionsAria': 'Executions of {name}',
      'topic.executionsWorkspace': 'Executions in workspace "{name}"',
      'topic.sessions.expand': 'Show {n} more sessions',
      'topic.sessions.collapse': 'Show less',
      'hover.created': 'Created {time}',
      'date.ymd': '{y}-{m}-{d}',
      'time.now': 'now',
      'time.minutes': '{n}min',
      'time.hours': '{n}h',
      'time.days': '{n}d',
      'time.months': '{n}mo',
      'time.years': '{n}y',
      'persist.project': 'Keep groups in this project',
      'persist.on': 'On',
      'persist.off': 'Off',
      'persist.enabled': 'Groups and executions now live in {directory}',
      'persist.disabled': 'Groups and executions moved back to this machine and the project copy was deleted',
      'persist.failed': 'Could not switch project persistence',
      'persist.retry': '; restart DSH and try again; if it still fails, please report the bug to the developer',
    }

    /**
     * Plugin stylesheet. Only the dialogs and the topic view need rules;
     * colors come from the `--dsw-alias-*` theme tokens, except the
     * terminal screens, which keep a fixed black-based palette on purpose
     * (the dock chrome around them still follows the theme).
     */
    const STYLES = `
/* The shared dialog card is 380px wide and clips its body, so widen it and
   let the body scroll on a short viewport. */
.wsm-dialog.wsm-dialog{width:min(520px,100%);max-height:100%}
.wsm-dialogContent{min-height:0;overflow-y:auto;overscroll-behavior:contain;scrollbar-gutter:stable}
.wsm-form{display:flex;flex-direction:column;gap:12px;width:100%;min-width:0}
.wsm-field{display:flex;flex-direction:column;gap:6px;min-width:0}
.wsm-fieldLabel{font-size:13px;line-height:20px;font-weight:500;color:var(--dsw-alias-label-primary)}
.wsm-fieldHint{font-size:11px;line-height:16px;color:var(--dsw-alias-label-tertiary);font-weight:400}
.wsm-hint{font-size:12px;line-height:18px;color:var(--dsw-alias-label-tertiary)}
.wsm-persistLabel{display:flex;align-items:center;gap:6px;min-width:0}
.wsm-persistName{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.wsm-persistState{flex:none;margin-left:auto;font-size:11px;line-height:16px;color:var(--dsw-alias-label-tertiary)}
.wsm-persistLabel[data-on='true'] .wsm-persistState{color:var(--dsw-alias-state-success-primary)}
.wsm-fieldError{font-size:12px;line-height:18px;color:var(--dsw-alias-state-error-primary)}
.wsm-dangerButton:not(:disabled){color:var(--dsw-alias-state-error-primary)}
.wsm-input,.wsm-textarea{box-sizing:border-box;width:100%;min-width:0;border:0.5px solid var(--dsw-alias-border-l4);border-radius:var(--dsw-radius-lg);outline:none;background:transparent;color:var(--dsw-alias-label-primary);font:inherit;font-size:14px;line-height:22px}
.wsm-input{height:44px;padding:7px 14px}
.wsm-textarea{min-height:104px;padding:9px 14px;resize:vertical}
.wsm-input::placeholder,.wsm-textarea::placeholder{color:var(--dsw-alias-label-tertiary)}
.wsm-input:focus,.wsm-textarea:focus{border-color:var(--dsw-alias-state-business-primary);box-shadow:inset 0 0 0 0.5px var(--dsw-alias-state-business-primary)}
.wsm-input[aria-invalid='true'],.wsm-textarea[aria-invalid='true']{border-color:var(--dsw-alias-state-error-primary);box-shadow:none}
@media (pointer:coarse){.wsm-input,.wsm-textarea{font-size:16px}}
.wsm-mono{font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:13px}
.wsm-select{box-sizing:border-box;width:100%;height:40px;padding:0 10px;border:0.5px solid var(--dsw-alias-border-l4);border-radius:var(--dsw-radius-lg);outline:none;background:transparent;color:var(--dsw-alias-label-primary);font:inherit;font-size:14px;cursor:pointer}
.wsm-select:focus{border-color:var(--dsw-alias-state-business-primary);box-shadow:inset 0 0 0 0.5px var(--dsw-alias-state-business-primary)}
.wsm-cwdRow{display:flex;align-items:center;gap:8px;min-width:0}
.wsm-cwdRow .wsm-input{flex:1 1 auto;min-width:0}
/* The input's width:100% basis makes the row overfull; without flex:none the
   shared Button shrinks narrower than its label and the text wraps and clips. */
.wsm-cwdBrowse{flex:none;white-space:nowrap}
.wsm-fieldHead{display:flex;align-items:center;justify-content:space-between;gap:8px}
.wsm-fieldHead .wsm-fieldLabel{flex:1 1 auto;min-width:0}
.wsm-insertFile{flex:none;white-space:nowrap}
.wsm-pathRow{display:flex;align-items:center;gap:8px;min-width:0}
.wsm-pathInput{flex:1 1 auto;min-width:0;height:36px}
.wsm-pathButton{flex:1 1 auto;min-width:0;padding:0;border:0;border-radius:var(--dsw-radius-sm);background:transparent;text-align:right;font:inherit;font-size:12px;line-height:18px;cursor:text}
.wsm-pathButton:hover{text-decoration:underline}
.wsm-pathButton:focus-visible{outline:1px solid var(--dsw-alias-state-business-primary);outline-offset:2px}
/* Every displayed path keeps its logical left-to-right reading order inside
   its own bidi isolate; the RTL wrapper only moves the ellipsis to the left
   so an overlong path keeps its tail (the item being looked at) visible. */
.wsm-pathText{display:block;min-width:0;overflow:hidden;white-space:nowrap;text-overflow:ellipsis;direction:rtl;text-align:right}
.wsm-pathText>bdi{direction:ltr;unicode-bidi:isolate}
/* Path inputs keep the native caret behavior and LTR reading order. Short
   values start at the left like ordinary text; only an overflowing value is
   right aligned so its tail stays visible when the field is not being edited. */
.wsm-pathField{direction:ltr;text-align:left}
.wsm-pathField[data-overflow='true']:not(:focus){text-align:right}
.wsm-pathField:placeholder-shown{text-align:left}
.wsm-selectedPath{display:flex;align-items:center;gap:4px;min-width:0}
.wsm-selectedPath>.wsm-selectedLabel{flex:none;white-space:nowrap}
.wsm-selectedPath>.wsm-pathText{flex:1 1 auto;min-width:0}
.wsm-pickIcon{flex:none;display:inline-flex;align-items:center;justify-content:center;color:var(--dsw-alias-label-tertiary)}
.wsm-pickRow[data-selected='true']{background:var(--dsw-alias-interactive-bg-hover);box-shadow:inset 0 0 0 1px var(--dsw-alias-state-business-primary)}
.wsm-checkRow{display:flex;align-items:center;gap:6px;font-size:12px;line-height:18px;color:var(--dsw-alias-label-tertiary);cursor:pointer}
.wsm-break{overflow-wrap:anywhere;word-break:break-all}
.wsm-manageDialog.wsm-manageDialog{width:min(640px,100%)}
.wsm-execRow{display:flex;align-items:flex-start;justify-content:space-between;gap:12px;padding:10px;border-bottom:0.5px solid var(--dsw-alias-border-l3)}
.wsm-execRow:last-child{border-bottom:0}
.wsm-execMain{display:flex;flex-direction:column;gap:3px;min-width:0;flex:1 1 auto}
.wsm-execName{font-size:14px;line-height:20px;color:var(--dsw-alias-label-primary);font-weight:500;overflow-wrap:anywhere}
.wsm-execMeta{display:flex;align-items:center;gap:6px;min-width:0;font-size:12px;line-height:16px;color:var(--dsw-alias-label-tertiary)}
.wsm-execBadge{flex:none;padding:0 6px;border-radius:999px;background:var(--dsw-alias-interactive-bg-hover);font-size:11px;line-height:18px;color:var(--dsw-alias-label-secondary)}
/* The working directory closes the meta row at the far right; auto margins
   absorb the slack so it hugs the edge even after a short badge set. The
   shared path rule trims the head, keeping the tail readable. */
.wsm-execCwd{flex:0 1 auto;min-width:0;margin-left:auto}
.wsm-execCommand{font-size:12px;line-height:16px;color:var(--dsw-alias-label-secondary);font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.wsm-execActions{flex:none;display:flex;align-items:center;gap:2px}
.wsm-execDisabled{opacity:.4;cursor:not-allowed}
.wsm-dirList{max-height:240px;overflow-y:auto}
.wsm-confirmName{font-size:14px;line-height:22px;color:var(--dsw-alias-label-primary);overflow-wrap:anywhere}
/* The working-directory field keeps its label on the input's row, pushed to
   the right like the other right-aligned info in the execution dialogs. */
.wsm-cwdField{flex-direction:row;align-items:center;gap:8px}
.wsm-cwdField .wsm-fieldLabel{flex:none;white-space:nowrap;margin-left:auto}
.wsm-cwdField .wsm-cwdRow{flex:1 1 auto;min-width:0}
.wsm-pickRow{display:flex;align-items:center;gap:8px;min-height:32px;padding:0 8px;border:0;border-radius:var(--dsw-radius-sm);background:transparent;color:var(--dsw-alias-label-primary);text-align:left;font:inherit;font-size:13px;line-height:20px;cursor:pointer}
@media (hover:hover){.wsm-pickRow:hover{background:var(--dsw-alias-interactive-bg-hover)}}
.wsm-pickTitle{flex:1 1 auto;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.wsm-pickList{display:flex;flex-direction:column;gap:2px;border:0.5px solid var(--dsw-alias-border-l2);border-radius:var(--dsw-radius-md);padding:4px}
.wsm-promptButton{flex:none;white-space:nowrap}
.wsm-promptDialog.wsm-promptDialog{width:min(600px,100%)}
.wsm-promptList{display:flex;flex-direction:column;gap:16px;width:100%;min-width:0}
.wsm-promptItem{display:flex;flex-direction:column;gap:7px;min-width:0}
.wsm-promptName{margin:0;font-size:13px;line-height:20px;font-weight:500;color:var(--dsw-alias-label-secondary);overflow-wrap:anywhere}
.wsm-promptText{box-sizing:border-box;width:100%;margin:0;padding:12px 14px;border:0.5px solid var(--dsw-alias-border-l3);border-radius:var(--dsw-radius-md);background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-primary);font:inherit;font-size:13px;line-height:21px;white-space:pre-wrap;overflow-wrap:anywhere;user-select:text}
@media (hover:none){.wsm-promptButton{min-height:36px}}
/* Per-level indents in the nested tree. */
/* Topic grouping replaces only the shipped list body. The section header,
   search control, view-options menu and add-workspace button stay mounted and
   untouched; while the native search box is expanded its own results body
   keeps the list seat so search remains usable. Row metrics follow the
   shipped sidebar rows so the two views feel like one surface. */
[data-wsm-topic-root='true']:has(> [data-sidebar-list-area] > .wsm-topicHost):not(:has([data-sidebar-workspace-header] input[tabindex='0'])) > [data-sidebar-list-area] > :not(.wsm-topicHost){display:none!important}
[data-wsm-topic-root='true']:has([data-sidebar-workspace-header] input[tabindex='0']) > [data-sidebar-list-area] > .wsm-topicHost{display:none!important}
.wsm-topicHost{display:block;padding:0 5px 16px}
.wsm-topicRoot{display:block;color:var(--dsw-alias-label-primary);font-size:13px}
/* Workspace nesting, like the shipped "Workspace tree": each section sets
   --dsh-workspace-indent to depth × 12px and every row inside it adds that
   to its leading padding, so a child Workspace's whole block sits one step
   right of its parent's own content, exactly the shipped metric.
   One step is 12px everywhere: a Workspace's nested content (child
   Workspaces and top-level groups) sits one step right of the Workspace
   row, a group's own Sessions sit one step right of the group row, and
   sibling child Workspaces and groups therefore share one left edge. */
.wsm-topicWorkspace{margin-top:10px}
.wsm-topicWorkspace:first-child{margin-top:2px}
/* Nested child Workspaces sit between their parent's header and the parent's
   own groups, with the shipped tree's compact sibling spacing. */
.wsm-topicWorkspace .wsm-topicWorkspace{margin-top:4px}
.wsm-topicWorkspace .wsm-topicWorkspace:first-child{margin-top:2px}
.wsm-topicWorkspaceRow{display:flex;align-items:center;gap:6px;height:32px;padding:0 6px 0 calc(6px + var(--dsh-workspace-indent, 0px));border-radius:var(--dsw-radius-sm);cursor:pointer;color:var(--dsw-alias-label-primary);user-select:none}
@media (hover:hover){.wsm-topicWorkspaceRow:hover{background:var(--dsw-alias-interactive-bg-hover)}}
.wsm-topicWorkspaceRow.wsm-menuOpen{background:var(--dsw-alias-interactive-bg-hover)}
.wsm-topicWorkspaceRow[data-drop-active='true']{background:var(--dsw-alias-interactive-bg-hover);box-shadow:inset 0 0 0 1px var(--dsw-alias-state-business-primary)}
.wsm-topicWorkspaceRow[data-drop-position='before']{box-shadow:inset 0 2px 0 0 var(--dsw-alias-state-business-primary)}
.wsm-topicWorkspaceRow[data-drop-position='after']{box-shadow:inset 0 -2px 0 0 var(--dsw-alias-state-business-primary)}
.wsm-topicWorkspaceRow[data-dragging='true']{opacity:.45}
/* Workspace row: like the shipped rows the folder glyph swaps to the expand
   triangle on hover, the action strip (ellipsis menu, New Session) appears on
   hover, and an open row menu pins both. The triangle turns with the shipped
   150ms ease. The arrow shares the folder's leading cell but stays hidden
   until hover, so the row shows one icon at a time exactly like the shipped
   workspace row. The row selector outranks the shared .wsm-topicSlot rule so
   the arrow stays hidden until hover. */
.wsm-topicChevron{flex:none;display:inline-flex;align-items:center;justify-content:center;width:16px;color:var(--dsw-alias-label-caption)}
.wsm-topicFolder{position:relative;color:var(--dsw-alias-label-tertiary)}
/* Git mark: a Workspace whose folder roots a Git repository carries a
   standard 16px branch logo at the row's far right. It is a normal flex
   item in the trailing slot, not a corner satellite: it sits after the
   action strip and is the last thing in the row. Yellow while anything is
   uncommitted or unpushed (the data-git-warn attribute) always—the warning
   color never dims. A clean repository draws blue only while its Workspace
   row is the current one ('data-current', the same activation the folder
   glyph follows); when the row is out of focus (not the current Workspace)
   the blue logo turns gray, matching the folder logo's resting color. On
   hover the action strip takes over the trailing space and the logo hides;
   leaving the row brings it back. Pointer events stay off so the badge
   never intercepts a click aimed at the row. */
.wsm-topicGitBadge{flex:none;width:14px;height:14px;display:inline-flex;align-items:center;justify-content:center;pointer-events:none}
.wsm-topicGitBadge svg{width:14px;height:14px;color:var(--dsw-alias-label-tertiary)}
.wsm-topicWorkspaceRow[data-current='true'] .wsm-topicGitBadge svg{color:var(--dsw-alias-state-business-primary)}
.wsm-topicGroupRow[data-current='true'] .wsm-topicGitBadge svg{color:var(--dsw-alias-state-business-primary)}
.wsm-topicGitBadge[data-git-warn='true'] svg,
.wsm-topicWorkspaceRow[data-current='true'] .wsm-topicGitBadge[data-git-warn='true'] svg,
.wsm-topicGroupRow[data-current='true'] .wsm-topicGitBadge[data-git-warn='true'] svg{color:var(--dsw-alias-state-warn-primary)}
.wsm-topicArrow{transition:transform 150ms var(--ds-ease-in-out)}
.wsm-topicArrowOpen{transform:rotate(90deg)}
.wsm-topicWorkspaceRow .wsm-topicChevron{display:none}
.wsm-topicWorkspaceRow[data-current='true'] .wsm-topicFolder{color:var(--dsw-alias-state-business-primary)}
/* Hover action strip: every button in it shares the shipped row-button
   footprint (24px target on a -4px margin, see the strip rule below) and the
   gap is 4px, so the ellipsis, New Session and the execution marker sit as a
   tight, evenly spaced cluster. */
.wsm-topicRowActions{flex:none;display:none;align-items:center;gap:4px;margin-left:1px}
@media (hover:hover){
  .wsm-topicWorkspaceRow:hover .wsm-topicChevron{display:inline-flex}
  .wsm-topicWorkspaceRow:hover .wsm-topicFolder{display:none}
  /* The logo yields the trailing slot to the action strip on hover and
     returns when the pointer leaves. */
  .wsm-topicWorkspaceRow:hover .wsm-topicGitBadge{display:none}
  .wsm-topicWorkspaceRow:hover .wsm-topicRowActions,.wsm-topicWorkspaceRow.wsm-menuOpen .wsm-topicRowActions{display:inline-flex}
}
@media (hover:none){
  .wsm-topicWorkspaceRow .wsm-topicRowActions{display:inline-flex}
}
/* The row ellipsis: the shipped context-menu row-button geometry (24px
   target, -4px margins center the 14px glyph on a 16px footprint). */
.wsm-menuBtn.wsm-menuBtn{margin:-4px}
.wsm-menuBtn:focus-visible{outline-offset:-2px}
.wsm-topicWorkspaceName{flex:1 1 auto;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-weight:500}
/* Group row: the same geometry as the Workspace row above it (6px leading
   padding, 16px icon slot, 6px gap, 32px tall) plus one 12px step, so a
   top-level group lines up exactly with a sibling child Workspace — both
   are the Workspace's nested content — and a subgroup lines up with its
   parent's Session rows. */
.wsm-topicGroupRow{display:flex;align-items:center;gap:6px;height:32px;padding:0 6px 0 calc(18px + var(--dsh-workspace-indent, 0px));border-radius:var(--dsw-radius-sm);cursor:pointer;color:var(--dsw-alias-label-secondary);user-select:none}
/* Each nesting level below a group shifts its subtree one more 12px step.
   The tree guide is an absolutely positioned hairline so it never adds a
   sub-pixel to the step (a real border-left would offset every deeper row
   by 0.5px and break the alignment by a pixel). */
.wsm-topicSubgroupList{position:relative;margin-left:12px}
.wsm-topicSubgroupList::before{content:'';position:absolute;top:0;bottom:0;left:0;width:0.5px;background:var(--dsw-alias-border-l3);pointer-events:none}
@media (hover:hover){.wsm-topicGroupRow:hover{background:var(--dsw-alias-interactive-bg-hover)}}
.wsm-topicGroupRow.wsm-menuOpen{background:var(--dsw-alias-interactive-bg-hover)}
.wsm-topicGroupRow[data-drop-active='true']{background:var(--dsw-alias-interactive-bg-hover);box-shadow:inset 0 0 0 1px var(--dsw-alias-state-business-primary)}
.wsm-topicGroupRow[data-drop-position='before']{box-shadow:inset 0 2px 0 0 var(--dsw-alias-state-business-primary)}
.wsm-topicGroupRow[data-drop-position='after']{box-shadow:inset 0 -2px 0 0 var(--dsw-alias-state-business-primary)}
.wsm-topicGroupRow[data-drop-position='inside']{background:var(--dsw-alias-interactive-bg-hover);box-shadow:inset 0 0 0 1px var(--dsw-alias-state-business-primary)}
.wsm-topicGroupRow[data-dragging='true']{opacity:.45}
.wsm-topicGroupRow[data-current='true'] .wsm-topicGroupIcon{color:var(--dsw-alias-state-business-primary)}
/* Group logo badge: a folded group summarizes the unread Sessions hidden in
   its subtree. Critical (red) outranks error (yellow), which outranks unread
   (green). An expanded group shows its rows and carries no badge. The icon
   slot is the badge's containing block, so the badge follows the logo's hover
   swap and never moves onto the expand triangle. */
.wsm-topicGroupIcon{position:relative}
.wsm-topicGroupBadge{position:absolute;top:-3px;right:-3px;width:8px;height:8px;border-radius:50%;box-shadow:0 0 0 1.5px var(--dsw-alias-bg-base);pointer-events:none}
.wsm-topicGroupBadge[data-state='unread']{background:var(--dsw-alias-state-success-primary)}
.wsm-topicGroupBadge[data-state='failed']{background:var(--dsw-alias-state-warn-primary)}
.wsm-topicGroupBadge[data-state='pending']{background:var(--dsw-alias-state-warn-primary)}
.wsm-topicGroupBadge[data-state='critical']{background:var(--dsw-alias-state-error-primary)}
/* A running folded group has a single quiet arc, without the filled badge's
   pale halo or a second, stationary track competing with its motion. The
   whole ring rotates around its own centre; it must not borrow the Session
   loader's breathing inner arc and fixed outer track at this small size. */
.wsm-topicGroupBadge.wsm-topicGroupSpinner{position:absolute;top:-4px;right:-4px;box-sizing:border-box;width:10px;height:10px;border:1px solid transparent;border-top-color:var(--dsw-alias-label-tertiary);border-right-color:var(--dsw-alias-label-tertiary);border-radius:50%;box-shadow:none;animation:wsm-topic-group-spin 1.2s linear infinite}
@keyframes wsm-topic-group-spin{to{transform:rotate(360deg)}}
@media (prefers-reduced-motion:reduce){.wsm-topicGroupBadge.wsm-topicGroupSpinner{animation:none}}
/* Group row: like the workspace row, the group logo swaps to the expand
   triangle on hover — only one icon cell shows at a time. */
.wsm-topicGroupRow .wsm-topicChevron{display:none}
@media (hover:hover){
  .wsm-topicGroupRow:hover .wsm-topicChevron{display:inline-flex}
  .wsm-topicGroupRow:hover .wsm-topicGroupIcon{display:none}
  .wsm-topicGroupRow:hover .wsm-topicGitBadge{display:none}
}
.wsm-topicGroupName{flex:1 1 auto;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.wsm-topicSpacer{flex:none;width:14px}
/* Same tight cluster as the Workspace row's strip. */
.wsm-topicGroupActions{flex:none;display:none;align-items:center;gap:4px}
@media (hover:hover){.wsm-topicGroupRow:hover .wsm-topicGroupActions{display:inline-flex}}
@media (hover:hover){.wsm-topicGroupRow.wsm-menuOpen .wsm-topicGroupActions{display:inline-flex}}
@media (hover:none){.wsm-topicGroupRow .wsm-topicGroupActions{display:inline-flex}}
.wsm-topicIconBtn{border:none;border-radius:var(--dsw-radius-xs);background:transparent;color:var(--dsw-alias-label-tertiary);width:24px;height:24px;padding:0;display:inline-flex;align-items:center;justify-content:center;cursor:pointer}
@media (hover:hover){.wsm-topicIconBtn:hover{color:var(--dsw-alias-label-primary);background:var(--dsw-alias-interactive-bg-hover)}}
/* Inside the Workspace and group strips EVERY button takes the shipped
   row-button geometry the ellipsis already has (24px hover target on a 16px
   footprint), so New Session and the execution marker sit as close to their
   neighbours as the ellipsis does. */
.wsm-topicRowActions .wsm-topicIconBtn,.wsm-topicGroupActions .wsm-topicIconBtn{margin:-4px}
/* Execution marker: a row that owns at least one execution carries the
   shared play glyph in its hover action strip, between the ellipsis and
   New Session (strip order …, ▶, +), so the button that starts a Session
   always trails; it is a plain strip button with the shared footprint
   above. The strip's own rules keep it hidden until the row is hovered,
   pinned while its menu is open, and always shown on touch devices, so the
   marker inherits that reveal for free. A single click opens the row's
   executions submenu through the shared context menu, so the marker shares
   the row's opener id and its open menu pins the row exactly like the
   ellipsis does. */
.wsm-topicExecMarker{color:var(--dsw-alias-label-tertiary)}
.wsm-topicExecMarker[aria-expanded='true']{color:var(--dsw-alias-label-primary)}
/* Version-mismatch degradation: the native disabled style already mutes the
   marker's glyph and blocks its click; this only keeps the hover recolor from
   pretending a disabled button is pressable. */
.wsm-topicExecMarker:disabled{color:var(--dsw-alias-label-secondary);cursor:not-allowed}
.wsm-topicExecMarker:disabled:hover{color:var(--dsw-alias-label-secondary);background:transparent}
/* Banner inside the manager dialog while records the running build cannot
   read exist on disk. */
.wsm-degradedBanner{margin-bottom:8px;padding:8px 10px;border-radius:var(--dsw-radius-sm);background:var(--dsw-alias-state-warn-primary);color:var(--dsw-alias-bg-base);font-size:12px;line-height:1.5;opacity:.9}
.wsm-topicSessionRow{position:relative;display:flex;align-items:center;gap:6px;height:32px;padding:0 6px 0 calc(18px + var(--dsh-workspace-indent, 0px));border-radius:var(--dsw-radius-sm);cursor:pointer;color:var(--dsw-alias-label-primary);user-select:none}
/* A Session and a group at the same level share both leading edges: the
   status slot lines up with the group logo, and the title lines up with the
   group name. Ungrouped Sessions at the Workspace's outer level use this
   same geometry. A group's direct Sessions and its subgroups are children of
   that group: both take the subgroup list's extra 12px step, keeping their
   icons and names aligned with each other without flattening the hierarchy. */
.wsm-topicGroupBody>.wsm-topicSessionRow{padding-left:calc(30px + var(--dsh-workspace-indent, 0px))}
.wsm-topicGroupBody>.wsm-topicOverflowActions{padding-left:calc(54px + var(--dsh-workspace-indent, 0px))}
@media (hover:hover){.wsm-topicSessionRow:hover{background:var(--dsw-alias-interactive-bg-hover)}}
/* Like the shipped Session row: the hover/focus actions strip (the shared
   ellipsis menu button) appears on hover, focus-within and while its menu is
   open; an open menu also pins the hover fill. The resting time label makes
   room for the strip, exactly like the shipped row's resting cell. */
.wsm-topicSessionRow.wsm-menuOpen{background:var(--dsw-alias-interactive-bg-hover)}
.wsm-topicSessionActions{flex:none;display:none;align-items:center;gap:12px;margin-left:1px}
@media (hover:hover){
  .wsm-topicSessionRow:hover .wsm-topicSessionActions,
  .wsm-topicSessionRow.wsm-menuOpen .wsm-topicSessionActions,
  html[data-input-modality='keyboard'] .wsm-topicSessionRow:focus-within .wsm-topicSessionActions{display:inline-flex}
  .wsm-topicSessionRow:hover .wsm-topicTime,
  .wsm-topicSessionRow.wsm-menuOpen .wsm-topicTime,
  html[data-input-modality='keyboard'] .wsm-topicSessionRow:focus-within .wsm-topicTime{display:none}
}
@media (hover:none){.wsm-topicSessionActions{display:inline-flex}}
.wsm-topicSessionRow[data-dragging='true']{opacity:.45}
.wsm-topicSessionRow[data-drop-active='true']{background:var(--dsw-alias-interactive-bg-hover);box-shadow:inset 0 0 0 1px var(--dsw-alias-state-business-primary)}
/* Match the shipped Session row's selected fill: the theme has no dedicated
   selected-surface token, and the shipped browser uses the hover fill. */
.wsm-topicSessionRow[data-selected='true']{background:var(--dsw-alias-interactive-bg-hover)}
.wsm-topicSessionRow[data-archived='true']{color:var(--dsw-alias-label-tertiary)}
.wsm-topicSlot{flex:none;width:16px;display:inline-flex;align-items:center;justify-content:center}
/* Pinned Session glyph, mirroring the shipped pinIndicator box so the row
   rhythm matches the native list; the caption color keeps it quiet. */
.wsm-topicPin{flex:none;width:16px;height:20px;margin-left:6px;display:inline-flex;align-items:center;justify-content:center;color:var(--dsw-alias-label-caption)}
/* Abnormal-termination logo: its own fixed cell between the title and the
   time, so it never shares the 16px status slot and never shifts the title.
   The glyph is drawn in the shared error token, so it reads as red in every
   theme. */
.wsm-topicInterrupted{flex:none;width:16px;height:16px;display:inline-flex;align-items:center;justify-content:center;color:var(--dsw-alias-state-error-primary)}
.wsm-visuallyHidden{position:absolute;width:1px;height:1px;margin:-1px;padding:0;overflow:hidden;clip:rect(0 0 0 0);white-space:nowrap;border:0}
.wsm-topicTitle{flex:1 1 auto;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.wsm-topicTime{flex:none;font-size:12px;line-height:16px;color:var(--dsw-alias-label-tertiary)}
.wsm-topicPin{flex:none;color:var(--dsw-alias-label-tertiary);display:inline-flex}
.wsm-topicBadge{flex:none;display:inline-flex;align-items:center;gap:3px;max-width:96px;color:var(--dsw-alias-label-tertiary)}
.wsm-topicBadgeName{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:11px;line-height:16px}
.wsm-topicOverflowActions{display:flex;align-items:center;gap:4px;min-width:0;padding-left:calc(30px + var(--dsh-workspace-indent, 0px))}
.wsm-topicOverflowButton{flex:0 1 auto;min-width:0;overflow:hidden;text-overflow:ellipsis;height:28px;border:none;border-radius:var(--dsw-radius-sm);padding:0 6px;background:transparent;cursor:pointer;text-align:left;font:inherit;font-size:12px;color:var(--dsw-alias-label-tertiary);white-space:nowrap}
@media (hover:hover){.wsm-topicOverflowButton:hover{color:var(--dsw-alias-label-secondary)}}
.wsm-topicHover{display:flex;flex-direction:column;gap:8px}
.wsm-topicHoverTitle{font-size:14px;line-height:20px;color:var(--dsw-alias-hovercard-label-primary);overflow-wrap:anywhere}
.wsm-topicHoverPath{font-size:12px;line-height:16px;color:var(--dsw-alias-hovercard-label-secondary)}
.wsm-topicHoverTime{font-size:12px;line-height:16px;color:var(--dsw-alias-hovercard-label-secondary)}
/* The terminal dock: the application-wide bottom panel, in the frame's
   shell.bottom seat below the three columns, so the transcript, the sidebar,
   and the rest of the page stay visible and usable above it and merely get
   a shorter column while it is open. That seat spans under the sidebar
   column too, so two rules below re-shape the frame's own grid, keyed only
   on the shell's stable marks: the bottom row starts at the centre column
   and the sidebar column spans both grid rows, so the sidebar keeps showing
   its own content down to the window floor beside the panel instead of a
   strip being painted under it. The dock is root-scoped: it never unmounts
   on a Session switch or main-panel navigation. Dragging its top edge, or ↑/↓
   on the focused handle, changes the height, which is remembered across
   reloads. Minimizing only hides the panel (the frame's bottom row then
   reserves no space); the panes (and their xterm instances) stay mounted, so
   the processes and their scrollback survive. The launcher is a
   body-portaled fixed button pinned to the left of the shipped Workspace
   search button, so the native header keeps its own layout, clipping, and
   search animation. It never unmounts: with the dock open it stays in place
   as a pressed toggle (data-open), so waking the dock is a state change on
   the button rather than the button appearing. */
.wsm-terminalLauncher{position:fixed;z-index:890;display:inline-flex;align-items:center;justify-content:center;width:28px;height:28px;padding:0;border:none;border-radius:var(--dsw-radius-sm);background:transparent;color:var(--dsw-alias-label-tertiary);cursor:pointer}
@media (hover:hover){.wsm-terminalLauncher:hover{background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary)}}
@media (hover:none){.wsm-terminalLauncher{background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary)}}
@media (pointer:coarse){.wsm-terminalLauncher::after{content:'';position:absolute;inset:-6px}}
.wsm-terminalLauncher[data-touch='true']{width:40px;height:40px;border-radius:var(--dsw-radius-lg);background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary);box-shadow:0 0 0 0.5px var(--dsw-alias-border-l3)}
.wsm-terminalLauncher[data-open='true']{background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary)}
.wsm-terminalLauncher[data-state='running']{color:var(--dsw-alias-state-success-primary)}
.wsm-terminalLauncher[data-state='failed']{color:var(--dsw-alias-state-error-primary)}
.wsm-terminalLauncherCount{position:absolute;top:-4px;right:-4px;box-sizing:border-box;min-width:14px;height:14px;padding:0 3px;border:0.5px solid var(--dsw-alias-state-success-primary);border-radius:7px;background:var(--dsw-alias-bg-base);color:var(--dsw-alias-state-success-primary);font-size:9px;line-height:13px;text-align:center;font-variant-numeric:tabular-nums;pointer-events:none}
.wsm-terminalLauncher:focus-visible{outline:var(--dsw-focus-ring-width,1px) solid var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary));outline-offset:-2px}
/* Beside the sidebar, never under it. The frame is a CSS grid:
   grid-template-columns: <sidebar> <centre> <right>;
   grid-template-rows: minmax(0, 1fr) auto.
   The bottom row (data-shell-bottom) must start at column 2 so the terminal
   sits under the centre column, and the sidebar column must span both rows
   so it keeps running down to the window floor. The frame's sidebar column
   is the div that wraps the sidebar slot outlet (data-slot='sidebar'). */
div:has(> [data-shell-bottom]) > [data-shell-bottom]{grid-column:2 / -1 !important}
div:has(> [data-shell-bottom]) > div:has(> [data-slot='sidebar']){grid-row:1 / span 2 !important}
.wsm-terminalDock{position:relative;box-sizing:border-box;display:flex;flex-direction:column;min-width:0;min-height:0;width:100%;border-top:0.5px solid var(--dsw-alias-border-l3);background:var(--dsw-alias-bg-base);color:var(--dsw-alias-label-primary);font-size:13px;line-height:20px}
.wsm-terminalDock[data-open='false']{display:none}
.wsm-terminalResizer{flex:none;position:relative;width:100%;height:8px;padding:0;border:0;background:transparent;color:var(--dsw-alias-label-tertiary);cursor:row-resize;touch-action:none;user-select:none}
@media (pointer:coarse){.wsm-terminalResizer{height:16px}}
.wsm-terminalResizer::before{content:'';position:absolute;top:3px;left:50%;width:36px;height:2px;border-radius:1px;background:currentColor;transform:translateX(-50%);opacity:0.6}
@media (hover:hover){.wsm-terminalResizer:hover::before{opacity:1;background:var(--dsw-alias-state-business-primary)}}
.wsm-terminalResizer[data-dragging='true']::before{opacity:1;background:var(--dsw-alias-state-business-primary)}
.wsm-terminalResizer:focus-visible{outline:var(--dsw-focus-ring-width,1px) solid var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary));outline-offset:-2px}
.wsm-terminalHeader{flex:none;display:flex;align-items:center;gap:8px;min-width:0;height:36px;padding:0 8px 0 12px;border-bottom:0.5px solid var(--dsw-alias-border-l3);background:var(--dsw-alias-bg-base)}
@media (pointer:coarse){.wsm-terminalHeader{height:42px;gap:6px;padding:0 6px 0 8px}.wsm-terminalIconBtn,.wsm-terminalNew{width:34px;height:34px}.wsm-terminalTab{height:32px;padding:0 2px 0 8px}.wsm-terminalTabLabel{max-width:120px}.wsm-terminalMinimize{height:32px}.wsm-terminalTabs{scrollbar-width:none}}
.wsm-terminalBrand{flex:none;display:inline-flex;align-items:center;gap:6px;font-weight:500;color:var(--dsw-alias-label-primary);white-space:nowrap}
.wsm-terminalTabs{flex:1 1 auto;display:flex;align-items:center;gap:4px;min-width:0;overflow-x:auto;scrollbar-width:thin}
.wsm-terminalTabs::-webkit-scrollbar{height:6px}
.wsm-terminalTabs::-webkit-scrollbar-thumb{background:var(--dsw-alias-scrollbar-bg-l2);border-radius:3px}
.wsm-terminalTab{flex:none;display:inline-flex;align-items:center;gap:4px;height:28px;max-width:220px;padding:0 4px 0 10px;border:0.5px solid transparent;border-radius:var(--dsw-radius-sm);background:transparent;color:var(--dsw-alias-label-secondary);font:inherit}
.wsm-terminalTab:hover{background:var(--dsw-alias-interactive-bg-hover)}
.wsm-terminalTab[data-active='true']{background:var(--dsw-alias-interactive-bg-hover);border-color:var(--dsw-alias-border-l3);color:var(--dsw-alias-label-primary)}
.wsm-terminalTabLabel{flex:0 1 auto;min-width:0;max-width:160px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;border:none;background:transparent;padding:0;font:inherit;color:inherit;cursor:pointer}
.wsm-terminalTabState{flex:none;width:6px;height:6px;border-radius:50%;background:var(--dsw-alias-label-tertiary)}
.wsm-terminalTabState[data-state='running']{background:var(--dsw-alias-state-success-primary)}
.wsm-terminalTabState[data-state='failed']{background:var(--dsw-alias-state-error-primary)}
.wsm-terminalIconBtn{flex:none;display:inline-flex;align-items:center;justify-content:center;width:28px;height:28px;padding:0;border:none;border-radius:var(--dsw-radius-xs);background:transparent;color:var(--dsw-alias-label-tertiary);cursor:pointer}
@media (hover:hover){.wsm-terminalIconBtn:hover{background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary)}}
.wsm-terminalIconBtn:focus-visible,.wsm-terminalTabLabel:focus-visible,.wsm-terminalMinimize:focus-visible,.wsm-terminalNew:focus-visible{outline:var(--dsw-focus-ring-width,1px) solid var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary));outline-offset:-2px}
.wsm-terminalNew{flex:none;display:inline-flex;align-items:center;justify-content:center;width:28px;height:28px;padding:0;border:none;border-radius:var(--dsw-radius-sm);background:transparent;color:var(--dsw-alias-label-secondary);cursor:pointer}
@media (hover:hover){.wsm-terminalNew:hover{background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary)}}
.wsm-terminalNew:disabled{opacity:0.5;cursor:default}
.wsm-terminalStatus{flex:none;max-width:40%;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:var(--dsw-alias-label-tertiary);font-size:12px;line-height:18px}
.wsm-terminalStatus[data-state='failed']{color:var(--dsw-alias-state-error-primary)}
.wsm-terminalMinimize{flex:none;display:inline-flex;align-items:center;gap:4px;height:26px;padding:0 8px;border:0.5px solid var(--dsw-alias-border-l3);border-radius:var(--dsw-radius-sm);background:transparent;color:var(--dsw-alias-label-secondary);font:inherit;font-size:12px;cursor:pointer}
@media (hover:hover){.wsm-terminalMinimize:hover{background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary)}}
.wsm-terminalBody{position:relative;flex:none;height:var(--wsm-terminal-height,320px);min-height:0;min-width:0;overflow:hidden;background:#101014}
.wsm-terminalPane{position:absolute;inset:0;box-sizing:border-box;padding:8px;background:#101014}
.wsm-terminalPane[data-active='false']{display:none}
.wsm-terminalScreen{width:100%;height:100%}
.wsm-terminalNotice{position:absolute;top:12px;left:50%;transform:translateX(-50%);z-index:2;padding:2px 8px;border:0.5px solid #2a2a33;border-radius:var(--dsw-radius-sm);background:#101014;color:#8a8a96;font-size:11px;line-height:16px;pointer-events:none}
.wsm-terminalPane .xterm{height:100%}
.wsm-terminalPane .xterm{touch-action:none}
@media (pointer:coarse){.wsm-terminalPane .xterm-helper-textarea{font-size:16px}}
.wsm-terminalPane .xterm-viewport{background:#101014!important;scrollbar-color:#3a3a46 transparent}
.wsm-terminalEmpty,.wsm-terminalLoading{position:absolute;inset:0;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:8px;color:#8a8a96;text-align:center;padding:24px}
.wsm-terminalEmptyTitle{font-size:14px;line-height:20px;color:#b9b9c2}
`

    /** Minimal observable store; the browser bundle cannot import the Client store package. */
    function createStore(initial) {
      let value = initial
      const listeners = new Set()
      return {
        getSnapshot: () => value,
        subscribe(listener) {
          listeners.add(listener)
          return () => { listeners.delete(listener) }
        },
        set(next) {
          value = next
          for (const listener of [...listeners]) listener()
        },
      }
    }

    /**
     * Advance one terminal's reading reminder from the Host cursor it has
     * reached. Output is an event even when the bounded Host cursor does not
     * change; a completion likewise counts with or without a final chunk.
     * Only the selected tab of an open dock is viewed, and each tab carries
     * one reminder no matter how many chunks arrived.
     */
    function updateTerminalReadState(record, viewing, hasEvent, settled = false) {
      const wasUnread = record.unread
      if (viewing) {
        record.readCursor = record.cursor
        record.unread = false
      } else if (settled || (hasEvent && record.cursor >= record.readCursor)) {
        record.unread = true
      }
      return record.unread !== wasUnread
    }

    /* ------------------------------------------------------ terminal dock */

    /** Font stack the terminal falls back to after the theme's terminal font. */
    const TERMINAL_FONT_STACK = 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace'
    /** Default terminal size when the Theme snapshot carries no terminal role. */
    const TERMINAL_FONT_SIZE = 13
    /** Per-terminal xterm scrollback; the Host keeps the authoritative tail. */
    const TERMINAL_SCROLLBACK = 2_000
    /** On touch devices the dock takes most of a phone screen; a shorter xterm history keeps a full replay affordable. */
    const TERMINAL_SCROLLBACK_TOUCH = 800
    /** Largest slice handed to xterm in one `write()` on a phone; the parser is synchronous for a single call. */
    const TERMINAL_REPLAY_SLICE = 8 * 1024
    /** Most UTF-16 code units one `terminal.write` operation accepts. */
    const TERMINAL_WRITE_LIMIT = 64 * 1024
    /** Launcher geometry, matching the shipped search button's 28px row. */
    const TERMINAL_LAUNCHER_SIZE = 28
    const TERMINAL_LAUNCHER_GAP = 4
    /** Frames to keep following a moving sidebar (drawer slide, width drag). */
    const TERMINAL_LAUNCHER_FOLLOW_FRAMES = 40
    /**
     * Frames the launcher keeps watching after DSH's shell reports an
     * animation (`data-animating`) starts or ends. The drawer slide is 300ms
     * (about 18 frames), and the shell marks only its own grid transition;
     * the sliding sidebar sits on a transform, so a 40-frame follow that
     * starts when the attribute first appears is not enough on slow phones.
     */
    const TERMINAL_LAUNCHER_ANIMATION_FRAMES = 48
    /** Width of the native sidebar workspace header's search button. */
    const TERMINAL_HEADER_BUTTON = 'button[aria-expanded]'
    /**
     * Time after the shell's last animation signal during which a phone's
     * drawer is still expected to be sliding. Used only to gate the
     * touch-device fallback, never the desktop measurement.
     */
    const TERMINAL_LAUNCHER_TOUCH_SETTLE_MS = 700
    /** Touch-target size of the phone fallback launcher (below the header). */
    const TERMINAL_LAUNCHER_TOUCH_SIZE = 40
    /**
     * Assigned by `apply`: closes an open phone sidebar drawer through the
     * shell's own layout service. Kept as a shared closure because the
     * launcher is defined before the context exists.
     */
    let closeSidebarDrawer = () => {}

    /** Whether this browser is a touch-first phone or tablet (DSH's own LMS rule). */
    function terminalLauncherTouchDevice() {
      if (typeof window === 'undefined') return false
      try {
        if (typeof window.matchMedia === 'function') {
          if (window.matchMedia('(hover: none)').matches) return true
          if (window.matchMedia('(pointer: coarse)').matches) return true
        }
      } catch {
        // A minimal test DOM has no media queries; fall through to the UA rule.
      }
      if (typeof navigator !== 'object' || navigator === null) return false
      return /Android|iPhone|iPad|iPod/i.test(navigator.userAgent ?? '')
        || (navigator.platform === 'MacIntel' && (navigator.maxTouchPoints ?? 0) > 1)
    }

    /**
     * Where the phone fallback launcher sits: at the top-right of the centre
     * column, just below the frame's chrome row. It is only rendered when the
     * touch device has no measurable header search button, because a phone's
     * sidebar is a closed drawer there — the header (and the launcher pinned
     * beside its search button) is off screen, so the dock would otherwise be
     * unreachable without a hardware keyboard. The offset reads the same
     * header-height marks the shell uses; with none it starts at 44px.
     */
    function terminalLauncherTouchAnchor() {
      const fallback = { left: 48, top: 44 }
      const header = document.querySelector('[data-sidebar-workspace-header]')
      const sideline = document.querySelector('[data-sidebar-opener]')
      const row = sideline?.getBoundingClientRect?.()
      if (header !== null) {
        const rect = header.getBoundingClientRect()
        if (rect.width > 0 && rect.height > 0 && rect.right > 0 && rect.left < (window.innerWidth ?? 390)) {
          return {
            left: Math.max(8, Math.round((window.innerWidth ?? 390) - TERMINAL_LAUNCHER_TOUCH_SIZE - 8)),
            top: Math.max(8, Math.round(rect.top + (rect.height - TERMINAL_LAUNCHER_TOUCH_SIZE) / 2)),
          }
        }
      }
      const innerWidth = Number.isFinite(window.innerWidth) ? window.innerWidth : 390
      const innerHeight = Number.isFinite(window.innerHeight) ? window.innerHeight : 844
      // Sit just left of the conversation header's right-panel control when
      // one is on screen in the top chrome: that row is outside the closed
      // drawer, and its button is the nearest stable neighbour. The geometry
      // matches the right-panel opener instead of guessing a corner.
      const corner = document.querySelector('[data-sidebar-right-expand], [data-sidebar-right-toggle]')
      let cornerRect = null
      if (corner !== null) {
        const rect = corner.getBoundingClientRect?.()
        if (rect !== undefined && rect !== null && rect.width > 0 && rect.height > 0
          && rect.left >= 0 && rect.right <= innerWidth
          && rect.top >= 0 && rect.bottom <= innerHeight) cornerRect = rect
      }
      if (cornerRect !== null) {
        return {
          left: Math.max(8, Math.round(cornerRect.left - TERMINAL_LAUNCHER_TOUCH_SIZE - 8)),
          top: Math.round(cornerRect.top + (cornerRect.height - TERMINAL_LAUNCHER_TOUCH_SIZE) / 2),
        }
      }
      const left = Math.max(8, innerWidth - TERMINAL_LAUNCHER_TOUCH_SIZE - 8)
      const openerBottom = row !== undefined && row !== null && row.width > 0 && row.height > 0
        ? row.bottom
        : null
      // Below the native top chrome: the closed drawer still has the opener
      // button there, and the fallback must not sit on top of it or of the
      // right-panel opener on the opposite corner.
      const top = openerBottom !== null
        ? Math.max(fallback.top, Math.round(openerBottom + 8))
        : Math.min(fallback.top, Math.max(8, innerHeight - TERMINAL_LAUNCHER_TOUCH_SIZE - 8))
      return { left, top }
    }

    /** Resolve the terminal font family the same way the shipped terminal does. */
    function terminalFontFamily(list) {
      return list === '' || typeof list !== 'string'
        ? TERMINAL_FONT_STACK
        : `${list}, ${TERMINAL_FONT_STACK}`
    }

    /**
     * Hand one output tail to xterm in short slices. xterm parses a single
     * `write()` call synchronously and only yields between calls, so feeding
     * it a whole retained tail (up to 512 KB) in one call blocks the main
     * thread for that whole parse on a phone. Slices never split a surrogate
     * pair, and xterm's own write queue applies its 12ms frame budget between
     * them.
     */
    function writeTerminalOutput(term, output) {
      let offset = 0
      while (offset < output.length) {
        let end = Math.min(output.length, offset + TERMINAL_REPLAY_SLICE)
        if (end < output.length) {
          const last = output.charCodeAt(end - 1)
          if (last >= 0xd800 && last <= 0xdbff) end -= 1
        }
        term.write(output.slice(offset, end))
        offset = end
      }
    }

    /**
     * The terminal screens keep a fixed dark palette regardless of the
     * DSH theme: the panel is black-based on purpose, so colors never
     * follow the app's light or dark mode.
     */
    const TERMINAL_PALETTE = Object.freeze({
      background: '#101014',
      foreground: '#e6e6e6',
      cursor: '#e6e6e6',
      cursorAccent: '#101014',
      selectionBackground: '#3a3a46',
      selectionForeground: '#ffffff',
      selectionInactiveBackground: '#2a2a33',
    })

    /**
     * Directory a manual terminal starts in: the Workspace of the Session in
     * the main view. A subagent or side Session resolves to its nearest
     * ordinary ancestor, matching the sidebar's selected-row rule. The live
     * Session list already knows this relationship, so opening a terminal
     * needs neither a Session-specific route nor a Conversation DOM lookup.
     * With no current Session the Host retains its home-directory fallback.
     * @param {object} ctx - plugin client context.
     * @returns {string|undefined} absolute Workspace path, when one is known.
     */
    function currentSessionWorkspacePath(ctx) {
      const sessions = ctx.get('sessions')?.list?.getSnapshot?.()
      const byId = sessions?.byId ?? {}
      let session = Object.values(byId).find(row => (row.retainedBy?.mainView ?? 0) > 0)
      const seen = new Set()
      while (session !== undefined && !seen.has(session.id)) {
        if (session.origin !== 'subagent' && session.origin !== 'side') break
        seen.add(session.id)
        session = byId[session.parentId]
      }
      if (session?.id === undefined) return undefined
      const items = ctx.get('workspaces')?.list?.getSnapshot?.()?.items ?? []
      return items.find(workspace => workspace.sessionIds?.includes(session.id))?.path
    }

    /** Insert the vendored xterm stylesheet once; the plugin unload removes it. */
    function installTerminalStyle(css) {
      const id = 'workspace-magic-terminal-css'
      let element = document.getElementById(id)
      if (element === null) {
        element = document.createElement('style')
        element.id = id
        element.dataset.pluginCss = 'workspace-magic-terminal'
        document.head.appendChild(element)
      }
      if (element.textContent !== css) element.textContent = css
    }

    /**
     * Client side of the Host's application-wide terminals: the dock's open
     * state, the tab list, and one output pump per subscribed tab. The Host owns
     * the PTYs and their output buffers; this only addresses them by id and
     * mirrors their state into a store the dock subscribes to.
     */
    function createTerminalSource({ onAutoMinimize } = {}) {
      // The launcher renders from this value before the first publish, so it
      // has to carry every field a published snapshot has: a missing
      // `unreadCount` is `undefined`, which the badge would paint as text.
      const store = createStore({
        open: false,
        activeId: null,
        tabs: [],
        unreadCount: 0,
        syncing: false,
        starting: 0,
        error: null,
        reconnecting: [],
      })
      /** @type {Map<string, object>} */
      const records = new Map()
      /** Tab ids in Host insertion order. */
      const order = []
      /**
       * Exit watchers registered by background executions: an execution whose
       * tab vanishes (closed by hand or lost with the page) must still raise
       * its completion notice, since nothing else watches that tab.
       * @type {Map<string, (reason: string, detail?: object) => void>}
       */
      const exitWatchers = new Map()
      let opened = false
      let activeId = null
      let error = null
      let disposed = false
      let syncing = null
      let starting = 0
      let online = false

      const snapshot = () => ({
        open: opened,
        activeId,
        tabs: order.map(id => records.get(id).info),
        unreadCount: order.reduce((count, id) => count + (records.get(id).unread ? 1 : 0), 0),
        syncing: syncing !== null,
        starting,
        error,
        reconnecting: order.filter(id => records.get(id).failures > 0),
      })

      const publish = () => {
        if (disposed) return
        store.set(snapshot())
      }

      /** Which Host facts the dock and the status line care about. */
      const INFO_FIELDS = ['title', 'state', 'closed', 'exitCode', 'signal', 'error', 'cols', 'rows', 'pid', 'endedAt', 'cwd']

      const sameInfo = (left, right) => INFO_FIELDS.every(key => left[key] === right[key])

      const newRecord = (info) => ({
        id: info.id,
        info: { ...info },
        cursor: 0,
        readCursor: 0,
        seeded: false,
        done: false,
        unread: false,
        subscribers: new Set(),
        epoch: 0,
        timer: null,
        pumping: false,
        again: false,
        failures: 0,
        lastCols: info.cols,
        lastRows: info.rows,
        writeChain: Promise.resolve(),
      })

      /** Merge one Host info object into a record; report whether anything visible changed. */
      const applyInfo = (record, info) => {
        if (info === null || typeof info !== 'object') return false
        const next = { ...record.info, ...info }
        if (sameInfo(record.info, next)) return false
        record.info = next
        return true
      }

      /** Add a Host terminal to the tab order or update its existing record. */
      const addInfo = (info, fresh = false) => {
        if (info === null || typeof info !== 'object' || typeof info.id !== 'string') return undefined
        let record = records.get(info.id)
        let changed = false
        if (record === undefined) {
          record = newRecord(info)
          records.set(info.id, record)
          order.push(info.id)
          changed = true
          // A new Host tab is a new event while another tab (or a minimized
          // dock) owns the view. The open + immediately selected tab is the
          // one exception: its retained tail is already on screen.
          if (fresh && !opened) record.unread = true
        } else if (applyInfo(record, info)) {
          changed = true
        }
        return { record, changed }
      }

      /** Polling delay: the active tab faster, other tabs slower. */
      const delayFor = (record) => {
        if (record.failures > 0) {
          return Math.min(2_000, 250 * (2 ** Math.min(record.failures, 4)))
        }
        return record.id === activeId ? 100 : 400
      }

      const schedule = (record) => {
        // While the dock is minimized nothing is visible, so no polls run.
        // The Host keeps the tail; opening resumes from the saved cursor.
        if (disposed || !opened || record.timer !== null || record.pumping || record.done || record.subscribers.size === 0) return
        record.timer = setTimeout(() => {
          record.timer = null
          void pump(record)
        }, delayFor(record))
      }

      /** Poll now, or as soon as the in-flight poll settles. */
      const kick = (record) => {
        if (disposed || !opened || record.done || record.subscribers.size === 0) return
        if (record.pumping) {
          record.again = true
          return
        }
        if (record.timer !== null) {
          clearTimeout(record.timer)
          record.timer = null
        }
        void pump(record)
      }

      /** One read from the Host, then deliver only the unseen tail. */
      const pump = async (record) => {
        if (record.pumping || disposed || record.subscribers.size === 0) return
        record.pumping = true
        record.again = false
        const epoch = record.epoch
        // The reading state is evaluated against the view when the answer
        // arrives; activate/open acknowledge the previous tab immediately.
        const viewing = opened && record.id === activeId
        // Only a visible request advances this tab's read cursor. An answer
        // for another tab must retain its own unread event.
        if (viewing) record.unread = false
        try {
          const result = await call('terminal.read', { id: record.id, cursor: record.cursor })
          if (disposed || record.epoch !== epoch || records.get(record.id) !== record) return
          if (result === null || typeof result !== 'object') throw new Error('terminal read failed')
          const hadFailures = record.failures > 0
          record.failures = 0
          record.cursor = typeof result.cursor === 'number' ? result.cursor : record.cursor
          const changed = applyInfo(record, result.terminal)
          if (changed || hadFailures) publish()
          if (error !== null) {
            error = null
            publish()
          }
          const output = typeof result.output === 'string' ? result.output : ''
          const truncated = result.truncated === true
          const reset = record.seeded === false || truncated
          record.seeded = true
          if (updateTerminalReadState(record, viewing, output !== '', record.info.closed === true)) publish()
          if (reset || output !== '') {
            for (const subscriber of [...record.subscribers]) {
              try {
                subscriber({ output, reset, truncated, terminal: record.info })
              } catch (subscriberError) {
                console.error('[wsm] 终端输出处理失败：', subscriberError)
              }
            }
          }
          if (record.info.closed === true) {
            // Output has ended (the process is gone and its stream drained),
            // so the Host buffer can never grow again.
            record.done = true
          }
        } catch (caught) {
          if (disposed || record.epoch !== epoch || records.get(record.id) !== record) return
          const code = typeof caught?.code === 'string' ? caught.code : ''
          const message = caught instanceof Error ? caught.message : String(caught)
          if (code === 'terminal/not-found') {
            // The Host no longer tracks this id: the terminal was closed
            // elsewhere (another page, a close still in flight when the
            // pane's poll raced it, or a Host restart). The tab is gone, not
            // failed — prune it so the tab bar reflects the Host instead of
            // leaving a phantom "failed" tab behind. removeRecord publishes.
            removeRecord(record.id)
          } else if (code === 'terminal-unavailable' || code === 'terminal/unavailable') {
            record.done = true
            if (applyInfo(record, { ...record.info, state: 'failed', closed: true, error: message })) publish()
          } else {
            record.failures = Math.min(record.failures + 1, 8)
            publish()
          }
        } finally {
          record.pumping = false
          if (disposed || records.get(record.id) !== record) return
          if (record.subscribers.size === 0) return
          if (record.again) {
            record.again = false
            kick(record)
          } else if (!record.done) {
            schedule(record)
          }
        }
      }

      /** Read the Host's terminal list and merge it into the tab order. */
      const sync = () => {
        if (syncing !== null) return syncing
        // Only tabs that already existed when this list request began may be
        // pruned: a create that lands while the list is in flight is newer
        // than the list's answer and must survive it.
        const knownAtStart = new Set(order)
        const promise = (async () => {
          try {
            const list = await call('terminal.list')
            if (disposed) return
            let changed = false
            const listed = new Set()
            for (const info of Array.isArray(list) ? list : []) {
              if (typeof info?.id === 'string') listed.add(info.id)
              const merged = addInfo(info)
              if (merged?.changed === true) changed = true
            }
            if (Array.isArray(list)) {
              // A successful list is authoritative: terminals closed by
              // another page (or gone with a Host restart) leave the order.
              // A create response is recorded only after the Host has added
              // the terminal; knownAtStart keeps such a fresh tab alive when
              // an older list response arrives after it.
              for (const id of [...order]) {
                if (listed.has(id) || !knownAtStart.has(id)) continue
                removeRecord(id)
                changed = true
              }
              if (activeId === null && order.length > 0) {
                // Restored terminals are listed oldest first; the newest one
                // is the closest to what the person was last looking at.
                activeId = order[order.length - 1]
                const selected = records.get(activeId)
                if (opened && selected !== undefined) {
                  selected.unread = false
                  selected.readCursor = selected.cursor
                }
                changed = true
              } else if (activeId !== null && !records.has(activeId)) {
                // The active tab disappeared on the Host while this page was
                // away; fall back to the newest surviving tab.
                activeId = order[order.length - 1] ?? null
                const selected = records.get(activeId)
                if (opened && selected !== undefined) {
                  selected.unread = false
                  selected.readCursor = selected.cursor
                }
                changed = true
              }
            }
            if (error !== null) {
              error = null
              changed = true
            }
            online = true
            if (changed) publish()
          } catch (caught) {
            if (!disposed) {
              error = {
                code: typeof caught?.code === 'string' ? caught.code : undefined,
                message: caught instanceof Error ? caught.message : String(caught),
              }
              publish()
            }
            throw caught
          } finally {
            if (!disposed && syncing === promise) {
              syncing = null
              publish()
            }
          }
        })()
        syncing = promise
        publish()
        return promise
      }

      /**
       * Start one output subscription. The pane resets its xterm on the first
       * event and whenever the Host reports a truncated read.
       */
      const subscribe = (id, callback) => {
        const record = records.get(id)
        if (record === undefined || typeof callback !== 'function') return () => {}
        const first = record.subscribers.size === 0
        record.subscribers.add(callback)
        if (first) {
          // Re-read the retained tail so a remounted pane rebuilds its screen.
          record.cursor = 0
          record.seeded = false
          record.done = false
          record.failures = 0
          record.epoch += 1
          kick(record)
        }
        return () => {
          if (!record.subscribers.delete(callback)) return
          if (record.subscribers.size > 0) return
          record.epoch += 1
          if (record.timer !== null) {
            clearTimeout(record.timer)
            record.timer = null
          }
        }
      }

      /**
       * Ask a mounted subscription to replay the Host's retained tail from the
       * start again. A phone keeps hidden tabs unrendered and pauses their
       * xterm parsers; when one becomes visible its screen is rebuilt from the
       * authoritative tail instead of replaying every byte ever produced.
       */
      const replay = (id) => {
        const record = records.get(id)
        if (record === undefined || disposed || !opened || record.subscribers.size === 0) return
        record.cursor = 0
        record.seeded = false
        record.done = false
        record.failures = 0
        record.epoch += 1
        if (record.timer !== null) {
          clearTimeout(record.timer)
          record.timer = null
        }
        kick(record)
      }

      /** Show the dock, restoring Host terminals that predate this page. */
      const open = () => {
        if (opened && syncing !== null) return
        opened = true
        error = null
        if (activeId !== null) {
          const record = records.get(activeId)
          if (record !== undefined) {
            record.unread = false
            record.readCursor = record.cursor
          }
        }
        publish()
        for (const record of records.values()) kick(record)
        void sync().catch(() => {})
      }

      /** Hide the dock; panes, pumps, and Host processes stay alive. */
      const minimize = () => {
        if (!opened) return
        opened = false
        // No poll runs while nothing is on screen; opening resumes every
        // subscribed tab from the cursor it already reached.
        for (const record of records.values()) {
          if (record.timer !== null) {
            clearTimeout(record.timer)
            record.timer = null
          }
        }
        publish()
      }

      const activate = (id) => {
        const record = records.get(id)
        if (record === undefined) return
        activeId = id
        opened = true
        record.unread = false
        record.readCursor = record.cursor
        publish()
        kick(record)
      }

      /** Create one new Host terminal and make its tab the active one. */
      const create = async (payload = {}) => {
        const nextPayload = payload !== null && typeof payload === 'object' ? { ...payload } : {}
        const foreground = nextPayload.background !== true
        starting += 1
        // Opening is a local view transition, not a Host operation. Show the
        // panel and start loading xterm before shell resolution / PTY creation
        // can block a new execution. A background execution stays minimized.
        if (foreground && !opened) open()
        else publish()
        try {
          // The first list establishes Host order and existing names. Once it
          // has succeeded, later executions must not queue behind another list
          // request: open() above already refreshes a dock that was minimized,
          // and a racing response preserves records created after it began.
          if (!online) {
            try { await sync() } catch { /* creation still gets its own attempt */ }
          }
          if (typeof nextPayload.title === 'string' && nextPayload.title.trim() !== '') {
            nextPayload.title = terminalTabTitle(
              order.map(id => records.get(id).info),
              nextPayload.title.trim(),
            )
          }
          let info
          try {
            info = await call('terminal.create', nextPayload)
          } catch (caught) {
            if (!disposed && (caught?.code === 'terminal/unavailable'
              || caught?.code === 'terminal-unavailable' || caught?.code === 'route-missing')) {
              error = {
                code: caught.code,
                message: caught instanceof Error ? caught.message : String(caught),
              }
              publish()
            }
            throw caught
          }
          if (disposed) return info
          addInfo(info, true)
          // A background run lands in the dock without expanding it: the panel
          // stays minimized and whatever the page was looking at keeps its place.
          if (foreground) {
            activeId = info.id
            opened = true
            const record = records.get(info.id)
            record.unread = false
            record.readCursor = record.cursor
          } else {
            if (activeId === null && order.length > 0) activeId = order[order.length - 1]
            records.get(info.id).unread = true
            watchSettled(info.id, (detail) => {
              if (detail === null) return
              const record = records.get(info.id)
              if (record === undefined) return
              if (updateTerminalReadState(record, opened && activeId === info.id, false, true)) publish()
            })
          }
          error = null
          publish()
          for (const record of records.values()) kick(record)
          return records.get(info.id).info
        } finally {
          starting = Math.max(0, starting - 1)
          publish()
        }
      }

      /**
       * Watch one tab until it leaves the dock, then report how it ended. The
       * watcher fires once, on dispose, or when the run settles through its
       * own path (the execution runner unregisters it first).
       */
      const watchExit = (id, callback) => {
        if (typeof id !== 'string' || typeof callback !== 'function') return () => {}
        exitWatchers.set(id, callback)
        return () => { if (exitWatchers.get(id) === callback) exitWatchers.delete(id) }
      }

      /**
       * Settled-fact watchers for background runs. A minimized dock runs no
       * output pumps, so nothing else notices a background process finishing;
       * one polling loop per watched tab asks the Host's cheap list (which
       * answers for every terminal at once) until the tab settles.
       * @type {Map<string, Array<{stop: () => void}>>}
       */
      const settleWatchers = new Map()

      /**
       * Poll one background tab until its process settles, then resolve with
       * the settled facts. `null` means the tab left the dock — its own exit
       * watcher has already reported how. The page going away just stops the
       * timers; the tab and its output stay in the Host.
       */
      const watchSettled = (id, callback) => {
        if (typeof id !== 'string' || typeof callback !== 'function') return () => {}
        let timer = null
        let stopped = false
        const entry = {
          stop: () => {
            if (stopped) return
            stopped = true
            if (timer !== null) clearTimeout(timer)
            const watchers = (settleWatchers.get(id) ?? []).filter(other => other !== entry)
            if (watchers.length === 0) settleWatchers.delete(id)
            else settleWatchers.set(id, watchers)
          },
        }
        const watchers = settleWatchers.get(id) ?? []
        watchers.push(entry)
        settleWatchers.set(id, watchers)
        const step = async () => {
          if (stopped) return
          try {
            const list = await call('terminal.list')
            if (stopped) return
            const latest = Array.isArray(list) ? list.find(item => item?.id === id) : undefined
            if (latest === undefined || latest.state !== 'running') {
              entry.stop()
              callback(latest === undefined ? null : { ...latest })
              return
            }
            const record = records.get(id)
            if (record !== undefined && applyInfo(record, latest)) publish()
          } catch {
            // One failed list is not a failed run; the next tick retries.
          }
          if (!stopped) timer = setTimeout(() => { void step() }, 1_000)
        }
        void step()
        return entry.stop
      }

      const removeRecord = (id) => {
        const record = records.get(id)
        if (record === undefined) return
        const watcher = exitWatchers.get(id)
        if (watcher !== undefined) {
          exitWatchers.delete(id)
          // A vanished tab is never a completed run: closing it terminates the
          // process, and a lost tab means nobody can see its output any more.
          watcher(record.info.state === 'failed' ? 'failed' : 'closed', record.info)
        }
        // Its settle poller has nothing left to ask about.
        for (const entry of settleWatchers.get(id) ?? []) entry.stop()
        settleWatchers.delete(id)
        const index = order.indexOf(id)
        if (index >= 0) order.splice(index, 1)
        records.delete(id)
        record.epoch += 1
        record.done = true
        record.subscribers.clear()
        if (record.timer !== null) {
          clearTimeout(record.timer)
          record.timer = null
        }
        if (activeId === id) {
          const nextIndex = Math.min(index, order.length - 1)
          activeId = nextIndex >= 0 ? order[nextIndex] : null
          const next = records.get(activeId)
          if (next !== undefined) {
            next.unread = false
            next.readCursor = next.cursor
          }
        }
        // An empty dock is only useful when explicitly opened. Once its last
        // tab goes away — here, on another page, or through a racing read —
        // give the space back instead of leaving an empty panel on screen. If
        // that hidden panel owned focus, return it to the launcher just like
        // an explicit minimize; the view performs the actual DOM hand-off.
        if (order.length === 0 && opened) {
          opened = false
          onAutoMinimize?.()
        }
        publish()
      }

      /** Close one Host terminal and drop its tab. */
      const close = async (id) => {
        let value
        try {
          value = await call('terminal.close', { id })
        } catch (caught) {
          if (caught?.code !== 'terminal/not-found') throw caught
          value = { closed: true }
        }
        removeRecord(id)
        return value
      }

      /** Send terminal input, serialized per tab and split to the Host's write cap. */
      const write = (id, data) => {
        const record = records.get(id)
        if (record === undefined || typeof data !== 'string' || data === '') return Promise.resolve(false)
        const send = async () => {
          let offset = 0
          while (offset < data.length) {
            let end = Math.min(data.length, offset + TERMINAL_WRITE_LIMIT)
            if (end < data.length) {
              const last = data.charCodeAt(end - 1)
              if (last >= 0xd800 && last <= 0xdbff) end -= 1
            }
            try {
              await call('terminal.write', { id, data: data.slice(offset, end) })
            } catch (caught) {
              if (caught?.code === 'terminal/not-running') return false
              throw caught
            }
            offset = end
          }
          return true
        }
        const next = record.writeChain.catch(() => {}).then(send)
        record.writeChain = next
        return next
      }

      /** Tell the Host the pane's new size; unchanged sizes are not sent. */
      const resize = async (id, cols, rows) => {
        const record = records.get(id)
        if (record === undefined) return
        if (!Number.isFinite(cols) || !Number.isFinite(rows)) return
        const nextCols = Math.min(500, Math.max(2, Math.round(cols)))
        const nextRows = Math.min(200, Math.max(1, Math.round(rows)))
        if (record.lastCols === nextCols && record.lastRows === nextRows) return
        record.lastCols = nextCols
        record.lastRows = nextRows
        try {
          const value = await call('terminal.resize', { id, cols: nextCols, rows: nextRows })
          if (value?.terminal !== undefined && applyInfo(record, value.terminal)) publish()
        } catch (caught) {
          if (caught?.code === 'terminal/not-running' || caught?.code === 'terminal/not-found') return
          // Let the next fit retry instead of staying stuck on a failed size.
          record.lastCols = undefined
          record.lastRows = undefined
        }
      }

      /** Forget the client state. Host terminals belong to the Host and stay alive. */
      const dispose = () => {
        if (disposed) return
        disposed = true
        for (const [id, watcher] of [...exitWatchers]) {
          exitWatchers.delete(id)
          watcher('closed')
        }
        for (const entries of settleWatchers.values()) for (const entry of entries) entry.stop()
        settleWatchers.clear()
        for (const record of records.values()) {
          record.epoch += 1
          record.done = true
          record.subscribers.clear()
          if (record.timer !== null) clearTimeout(record.timer)
          record.timer = null
        }
        records.clear()
        order.length = 0
      }

      return { store, open, minimize, activate, create, close, write, resize, subscribe, replay, watchExit, watchSettled, dispose, hasSynced: () => online }
    }

    /**
     * Track the shipped Workspace search button and position the launcher just
     * left of it. The native header is never modified; a session switch, a
     * sidebar resize, or a drawer slide re-measures on the next frame.
     */
    function useTerminalLauncherAnchor(active) {
      const [anchor, setAnchor] = useState(null)
      useEffect(() => {
        if (!active) {
          setAnchor(null)
          return undefined
        }
        let frame = 0
        let follow = 0
        let lastName = null
        let headerNode = null
        let buttonNode = null
        let cornerNode = null
        // Phones open the sidebar as a 300ms slide whose own column is
        // transform-animated; the shell's grid animation attribute is not a
        // reliable signal for it. Remember when the sidebar's own marks
        // changed so a touch device keeps sampling while it settles, without
        // polling forever.
        let lastLayoutChangeAt = 0
        const touchDevice = terminalLauncherTouchDevice()
        const resizeObserver = new ResizeObserver(() => { schedule() })
        const tick = () => {
          frame = 0
          measure()
        }
        const schedule = () => {
          if (frame === 0) frame = window.requestAnimationFrame(tick)
        }
        const headerObserver = new MutationObserver(schedule)
        const measure = () => {
          const header = document.querySelector('[data-sidebar-workspace-header]')
          if (header !== headerNode) {
            if (headerNode !== null) resizeObserver.unobserve(headerNode)
            headerNode = header
            if (headerNode !== null) resizeObserver.observe(headerNode)
            headerObserver.disconnect()
            if (headerNode !== null) {
              // Only the header's own subtree can change the search button's
              // position or expanded state; watching the whole document here
              // would re-measure for every streaming chat token.
              headerObserver.observe(headerNode, {
                childList: true,
                subtree: true,
                attributes: true,
                attributeFilter: ['aria-expanded', 'tabindex'],
              })
            }
          }
          let button = null
          let next = null
          if (header !== null) {
            const input = header.querySelector('input[type="text"]')
            // Target the search button itself: the input's own search box
            // holds the only button with `aria-expanded` here, while other
            // header buttons may carry the same attribute in a future build.
            button = input?.parentElement?.querySelector(TERMINAL_HEADER_BUTTON) ?? null
            if (button !== buttonNode) {
              if (buttonNode !== null) resizeObserver.unobserve(buttonNode)
              buttonNode = button
              if (buttonNode !== null) resizeObserver.observe(buttonNode)
            }
            if (input !== null && button !== null) {
              const expanded = button.getAttribute('aria-expanded') === 'true' || input.tabIndex === 0
              if (!expanded) {
                const rect = button.getBoundingClientRect()
                const headerRect = header.getBoundingClientRect()
                const size = touchDevice ? TERMINAL_LAUNCHER_TOUCH_SIZE : TERMINAL_LAUNCHER_SIZE
                const left = rect.left - TERMINAL_LAUNCHER_SIZE - TERMINAL_LAUNCHER_GAP
                  - (size - TERMINAL_LAUNCHER_SIZE)
                const top = rect.top + (rect.height - size) / 2
                // The section label ("Workspaces"/"Sessions") is the header's
                // first span; a long localized label must not sit under the
                // launcher, so the free gap between them has to be wide enough.
                const label = header.querySelector(':scope > span')
                const labelRect = label === null ? null : label.getBoundingClientRect()
                const clearOfLabel = labelRect === null || labelRect.width === 0
                  || left >= labelRect.right + 2
                const fullyVisible = rect.width > 0 && rect.height > 0
                  && rect.top >= 0 && rect.bottom <= window.innerHeight
                  && rect.left >= 0 && rect.right <= window.innerWidth
                if (fullyVisible
                  && clearOfLabel
                  && left >= headerRect.left - 1
                  && left + size <= headerRect.right + 1) {
                  next = touchDevice ? { left, top, touch: true } : { left, top }
                }
              }
            }
          }
          // On a phone the sidebar is a closed drawer: its header (and the
          // search button) sits off screen, so the measured anchor is null.
          // Give the touch device its own floating entry instead of leaving
          // the dock unreachable. While the drawer is open the header slides
          // into view (and this fallback would flash in and out), so wait for
          // the measured position there. An expanded search field or a
          // crowded label keeps its own measured "no launcher".
          if (next === null && touchDevice
            && document.querySelector('[data-sidebar-drawer]:not([data-sidebar-collapsed])') === null) {
            const headerRect = header === null ? null : header.getBoundingClientRect()
            const headerOffscreen = headerRect === null
              || headerRect.width <= 0 || headerRect.height <= 0
              || headerRect.right <= 0 || headerRect.left >= window.innerWidth
            if (headerOffscreen) next = { ...terminalLauncherTouchAnchor(), touch: true }
          }
          const name = next === null ? 'none'
            : `${next.left}:${next.top}${next.touch === true ? ':touch' : ''}`
          const corner = document.querySelector('[data-sidebar-right-expand], [data-sidebar-right-toggle]')
          if (corner !== cornerNode) {
            if (cornerNode !== null) resizeObserver.unobserve(cornerNode)
            cornerNode = corner
            if (cornerNode !== null) resizeObserver.observe(cornerNode)
          }
          if (name !== lastName) {
            const changed = lastName !== null
            lastName = name
            setAnchor(next)
            if (changed) follow = TERMINAL_LAUNCHER_FOLLOW_FRAMES
          } else if (follow > 0) {
            follow -= 1
          }
          if (follow > 0
            || (touchDevice && lastLayoutChangeAt > 0
              && Date.now() - lastLayoutChangeAt < TERMINAL_LAUNCHER_TOUCH_SETTLE_MS)) schedule()
        }
        // The header (or the conversation's right-panel control the touch
        // fallback sits beside) can be replaced when views remount; only a
        // mutation that adds or removes one of those anchors matters.
        const treeObserver = new MutationObserver((records) => {
          const affectsHeader = records.some(record => [...record.addedNodes, ...record.removedNodes]
            .some(node => node instanceof Element
              && (node.matches('[data-sidebar-workspace-header]')
                || node.matches('[data-sidebar-right-expand], [data-sidebar-right-toggle]')
                || node.querySelector('[data-sidebar-workspace-header]') !== null
                || node.querySelector('[data-sidebar-right-expand], [data-sidebar-right-toggle]') !== null)))
          if (affectsHeader) schedule()
        })
        treeObserver.observe(document.body, { childList: true, subtree: true })
        const layoutObserver = new MutationObserver((records) => {
          if (records.some(record => record.attributeName === 'data-animating'
            || record.attributeName === 'data-sidebar-drawer'
            || record.attributeName === 'data-sidebar-collapsed')) {
            lastLayoutChangeAt = Date.now()
            if (touchDevice) follow = Math.max(follow, TERMINAL_LAUNCHER_ANIMATION_FRAMES)
          }
          schedule()
        })
        layoutObserver.observe(document.body, {
          subtree: true,
          attributes: true,
          attributeFilter: [
            'data-sidebar-collapsed',
            'data-sidebar-drawer',
            'data-sidebar-instant',
            'data-animating',
            'data-dragging',
          ],
        })
        window.addEventListener('resize', schedule)
        window.addEventListener('scroll', schedule, true)
        const visual = window.visualViewport
        visual?.addEventListener('resize', schedule)
        visual?.addEventListener('scroll', schedule)
        measure()
        return () => {
          treeObserver.disconnect()
          layoutObserver.disconnect()
          headerObserver.disconnect()
          resizeObserver.disconnect()
          window.removeEventListener('resize', schedule)
          window.removeEventListener('scroll', schedule, true)
          visual?.removeEventListener('resize', schedule)
          visual?.removeEventListener('scroll', schedule)
          if (frame !== 0) window.cancelAnimationFrame(frame)
        }
      }, [active])
      return anchor
    }

    /** "Terminal", "Terminal 2", … among the current tabs. */
    function terminalTabTitle(tabs, base) {
      const titles = new Set(tabs.map(tab => tab.title))
      if (!titles.has(base)) return base
      let index = 2
      while (titles.has(`${base} ${index}`)) index += 1
      return `${base} ${index}`
    }

    /**
     * One mounted xterm instance; it stays mounted while the dock is hidden.
     * `autoFocus` lets a pane that mounts while visible (the chunk just
     * loaded, a tab just created) take focus; a pane that mounts because the
     * whole dock remounted — a Session switch — leaves focus where it is.
     */
    function TerminalPane({
      chunk, tab, active, visible, autoFocus = false, theme, terminal, notify, t, panelId, labelId,
    }) {
      const hostRef = useRef(null)
      const termRef = useRef(null)
      const fitRef = useRef(null)
      const lastWriteErrorRef = useRef(0)
      const [truncated, setTruncated] = useState(false)
      // A pane creates its xterm only the first time its tab is shown. A dock
      // full of restored terminals would otherwise open every renderer and
      // parse every retained tail before the phone can paint a frame; the
      // pane element itself stays mounted, so tab links and layout survive.
      const [ready, setReady] = useState(visible)
      const staleRef = useRef(false)
      const latestRef = useRef({ visible, active })
      latestRef.current = { visible, active }
      // Initialized to the first values so a mount is never a transition.
      const wasActiveRef = useRef(active)
      const wasVisibleRef = useRef(visible)

      useEffect(() => {
        if (visible && !ready) setReady(true)
      }, [visible, ready])

      const fitNow = () => {
        const term = termRef.current
        const addon = fitRef.current
        const host = hostRef.current
        if (term === null || addon === null || host === null) return
        if (!latestRef.current.visible || host.clientWidth === 0 || host.clientHeight === 0) return
        let dimensions
        try {
          dimensions = addon.proposeDimensions()
        } catch {
          return
        }
        if (dimensions === undefined || dimensions === null
          || !Number.isFinite(dimensions.cols) || !Number.isFinite(dimensions.rows)) return
        const cols = Math.max(2, Math.min(500, dimensions.cols))
        const rows = Math.max(1, Math.min(200, dimensions.rows))
        if (term.cols !== cols || term.rows !== rows) term.resize(cols, rows)
        void terminal.resize(tab.id, cols, rows)
      }

      /**
       * xterm's own touch recognizer only listens for document-level taps and
       * drags when a target registers with it; no addon here registers the
       * screen, so a finger drag selects text or scrolls the page instead of
       * moving the terminal buffer. Give the terminal a touch scroll surface:
       * a vertical swipe scrolls the buffer by lines, with a short momentum
       * run; touching the screen still focuses the hidden textarea through
       * xterm's mouse path.
       */
      const attachTouchScroll = (term, host) => {
        let start = null
        let momentum = 0
        let raf = 0
        const stopMomentum = () => {
          momentum = 0
          if (raf !== 0) {
            cancelAnimationFrame(raf)
            raf = 0
          }
        }
        const runMomentum = () => {
          raf = 0
          if (momentum === 0) return
          const lines = momentum
          momentum *= 0.92
          if (Math.abs(momentum) < 0.2) momentum = 0
          term.scrollLines(Math.round(lines))
          if (momentum !== 0) raf = requestAnimationFrame(runMomentum)
        }
        const onTouchStart = (event) => {
          if (event.touches.length !== 1) {
            start = null
            stopMomentum()
            return
          }
          const touch = event.touches[0]
          start = { x: touch.clientX, y: touch.clientY, time: Date.now(), lastY: touch.clientY, moved: false }
          stopMomentum()
        }
        const onTouchMove = (event) => {
          if (start === null || event.touches.length !== 1) return
          const touch = event.touches[0]
          const dy = start.lastY - touch.clientY
          const dx = Math.abs(touch.clientX - start.x)
          if (Math.abs(dy) < 4 && !start.moved) return
          if (dx > Math.abs(touch.clientY - start.y) && !start.moved) {
            start = null
            return
          }
          start.moved = true
          start.lastY = touch.clientY
          const cell = Math.max(1, term.options.fontSize * 1.25)
          const lines = Math.round(dy / cell)
          if (lines !== 0) {
            term.scrollLines(lines)
            const elapsed = Math.max(1, Date.now() - start.time)
            momentum = (lines * cell) / elapsed * 16
            start.time = Date.now()
          }
          if (event.cancelable) event.preventDefault()
        }
        const onTouchEnd = () => {
          if (start === null) return
          const moved = start.moved
          start = null
          if (moved && Math.abs(momentum) > 0.4) raf = requestAnimationFrame(runMomentum)
        }
        const onTouchCancel = () => {
          start = null
          stopMomentum()
        }
        host.addEventListener('touchstart', onTouchStart, { passive: true })
        host.addEventListener('touchmove', onTouchMove, { passive: false })
        host.addEventListener('touchend', onTouchEnd, { passive: true })
        host.addEventListener('touchcancel', onTouchCancel, { passive: true })
        return () => {
          stopMomentum()
          host.removeEventListener('touchstart', onTouchStart)
          host.removeEventListener('touchmove', onTouchMove)
          host.removeEventListener('touchend', onTouchEnd)
          host.removeEventListener('touchcancel', onTouchCancel)
        }
      }

      useLayoutEffect(() => {
        if (!ready) return undefined
        const host = hostRef.current
        if (host === null) return undefined
        const size = theme?.fontSizes?.terminal ?? TERMINAL_FONT_SIZE
        const family = terminalFontFamily(theme?.fontFamilies?.terminal ?? '')
        const touch = terminalLauncherTouchDevice()
        const term = new chunk.Terminal({
          minimumContrastRatio: 4.5,
          cursorBlink: !touch,
          fontSize: size,
          fontFamily: family,
          scrollback: touch ? TERMINAL_SCROLLBACK_TOUCH : TERMINAL_SCROLLBACK,
        })
        const addon = new chunk.FitAddon()
        term.loadAddon(addon)
        term.open(host)
        term.options.theme = { ...TERMINAL_PALETTE }
        term.textarea?.setAttribute('aria-label', tab.title)
        termRef.current = term
        fitRef.current = addon
        const input = term.onData(data => {
          if (data === '') return
          void terminal.write(tab.id, data).catch(caught => {
            if (caught?.code === 'terminal/not-running') return
            const now = Date.now()
            if (now - lastWriteErrorRef.current < 2_000) return
            lastWriteErrorRef.current = now
            notify(t('terminal.writeError'))
          })
        })
        const detachTouchScroll = attachTouchScroll(term, host)
        const observer = new ResizeObserver(() => { fitNow() })
        observer.observe(host)
        return () => {
          input?.dispose?.()
          detachTouchScroll()
          observer.disconnect()
          termRef.current = null
          fitRef.current = null
          term.dispose()
        }
        // The chunk and terminal id are the instance's identity; theme and
        // title changes are applied by the effects below without re-creating it.
        // eslint-disable-next-line react-hooks/exhaustive-deps
      }, [chunk, tab.id, terminal, ready])

      useLayoutEffect(() => {
        const term = termRef.current
        const host = hostRef.current
        if (term === null || host === null) return
        term.options.theme = { ...TERMINAL_PALETTE }
        const family = terminalFontFamily(theme?.fontFamilies?.terminal ?? '')
        const size = theme?.fontSizes?.terminal ?? TERMINAL_FONT_SIZE
        if (term.options.fontFamily !== family) term.options.fontFamily = family
        if (term.options.fontSize !== size) term.options.fontSize = size
        fitNow()
      }, [theme])

      useLayoutEffect(() => {
        const term = termRef.current
        if (term === null) return
        term.options.disableStdin = tab.state !== 'running'
        if (visible) fitNow()
      }, [visible, tab.state, ready])

      // Hidden panes keep their subscription (so unread output is still
      // noticed) but skip writing into xterm while off screen: nothing can see
      // that parse work, and background output would only burn the phone's
      // main thread. The next time the tab is shown, rebuild the screen from
      // the Host's retained tail.
      useEffect(() => {
        if (!visible || !ready || !staleRef.current) return
        staleRef.current = false
        terminal.replay(tab.id)
      }, [visible, ready, tab.id, terminal])

      useEffect(() => {
        if (chunk === null) return undefined
        return terminal.subscribe(tab.id, event => {
          const term = termRef.current
          if (term === null || !latestRef.current.visible) {
            staleRef.current = true
            if (event.reset) setTruncated(event.truncated === true)
            return
          }
          if (event.reset) {
            term.reset()
            setTruncated(event.truncated === true)
          }
          if (event.output !== '') writeTerminalOutput(term, event.output)
        })
      }, [chunk, tab.id, terminal])

      useEffect(() => {
        const term = termRef.current
        if (term === null) return
        const activated = active && !wasActiveRef.current
        const shown = visible && !wasVisibleRef.current
        wasActiveRef.current = active
        wasVisibleRef.current = visible
        if (visible && active && tab.state === 'running' && (autoFocus || activated || shown)) term.focus()
        // Phones focus the helper textarea to open the virtual keyboard. On
        // touch screens that keyboard would cover the very output the user
        // just opened, and the viewport resize fights the panes' fit while
        // they mount; leave focus to an explicit tap instead.
        if (visible && (autoFocus || activated || shown) && terminalLauncherTouchDevice()) term.blur()
      }, [visible, active, tab.state, chunk, autoFocus, ready])

      useEffect(() => {
        termRef.current?.textarea?.setAttribute('aria-label', tab.title)
      }, [tab.title, chunk])

      return h('div', {
        id: panelId,
        className: 'wsm-terminalPane',
        'data-active': active ? 'true' : 'false',
        'data-terminal-id': tab.id,
        role: 'tabpanel',
        'aria-labelledby': labelId,
        'aria-hidden': active ? undefined : 'true',
      }, [
        truncated
          ? h('div', { key: 'notice', className: 'wsm-terminalNotice', role: 'status' }, t('terminal.truncated'))
          : null,
        h('div', { key: 'screen', className: 'wsm-terminalScreen', ref: hostRef }),
      ])
    }

    /** Height the dock body opens with, and the smallest it can be dragged to. */
    const TERMINAL_DOCK_HEIGHT = 320
    const TERMINAL_DOCK_MIN_HEIGHT = 120
    /**
     * Share of the window the columns keep when the dock is dragged to its
     * tallest, and the least such room in pixels: the panel never squeezes the
     * conversation out of the window.
     */
    const TERMINAL_DOCK_COLUMNS_SHARE = 0.25
    const TERMINAL_DOCK_COLUMNS_MIN_ROOM = 240
    /** Height change per ↑/↓ on the focused resize handle. */
    const TERMINAL_DOCK_KEY_STEP = 24
    /** Browser-local memory of the dock body height across reloads. */
    const TERMINAL_HEIGHT_KEY = 'workspaceMagic.terminal.height'

    /** The remembered dock height, or the default when storage has nothing usable. */
    function readTerminalHeight() {
      try {
        const stored = Number(localStorage.getItem(TERMINAL_HEIGHT_KEY))
        if (Number.isFinite(stored) && stored >= TERMINAL_DOCK_MIN_HEIGHT) return Math.round(stored)
      } catch {
        // Storage can be unavailable (private mode); the default height applies.
      }
      return TERMINAL_DOCK_HEIGHT
    }

    /** Keep the dock height for the next page load; a failure keeps this page's value. */
    function rememberTerminalHeight(height) {
      try {
        localStorage.setItem(TERMINAL_HEIGHT_KEY, String(height))
      } catch {
        // Storage can be unavailable; the height still applies for this page load.
      }
    }

    /** Clamp a requested dock height between the minimum and what the page can show. */
    function terminalDockHeight(wanted, max) {
      const floor = TERMINAL_DOCK_MIN_HEIGHT
      const ceiling = Math.max(floor, Math.round(max))
      // Infinity asks for the ceiling; anything non-numeric falls to the floor.
      const asked = Number.isNaN(wanted) ? floor : Math.round(wanted)
      return Math.min(ceiling, Math.max(floor, asked))
    }

    /**
     * The tallest the dock body may be: the window height minus the room the
     * columns keep (a quarter of the window, at least 240px). The panel's
     * height comes straight off the columns, so this is what keeps the
     * conversation usable while the panel is open.
     */
    function terminalDockMaxHeight() {
      // On a phone the on-screen keyboard shrinks only the visual viewport
      // while `innerHeight` keeps the layout size, which would let the panel
      // (and the terminal rows inside it) sit under the keyboard.
      const visual = window.visualViewport
      const visualHeight = visual && Number.isFinite(visual.height) ? visual.height : 0
      const viewport = visualHeight > 0
        ? Math.min(window.innerHeight, visualHeight)
        : window.innerHeight
      if (!Number.isFinite(viewport) || viewport <= 0) return TERMINAL_DOCK_HEIGHT
      const room = Math.max(TERMINAL_DOCK_COLUMNS_MIN_ROOM, Math.round(viewport * TERMINAL_DOCK_COLUMNS_SHARE))
      return Math.max(TERMINAL_DOCK_MIN_HEIGHT, viewport - room)
    }

    /**
     * Dock body height: the remembered preference, kept within what the
     * window can show. The preference survives a smaller window (the panel is
     * merely clamped), so a later larger window restores it. Returns the
     * applied height, the current ceiling, and a clamping setter.
     */
    function useTerminalDockHeight(open) {
      const [preferred, setPreferred] = useState(readTerminalHeight)
      const [max, setMax] = useState(Number.POSITIVE_INFINITY)
      useLayoutEffect(() => {
        if (!open) return undefined
        const measure = () => {
          const next = terminalDockMaxHeight()
          setMax(current => (current === next ? current : next))
        }
        measure()
        window.addEventListener('resize', measure)
        const visual = window.visualViewport
        visual?.addEventListener('resize', measure)
        visual?.addEventListener('scroll', measure)
        return () => {
          window.removeEventListener('resize', measure)
          visual?.removeEventListener('resize', measure)
          visual?.removeEventListener('scroll', measure)
        }
      }, [open])
      const resize = useCallback((wanted) => {
        const applied = terminalDockHeight(wanted, terminalDockMaxHeight())
        setPreferred(applied)
        return applied
      }, [])
      return { height: terminalDockHeight(preferred, max), max, resize }
    }

   /**
    * The launcher button beside the shipped Workspace search button, plus the
    * Ctrl/⌘+Shift+M chord. Both live at the root so the chord works whether
    * or not a Conversation is showing the dock. The button never unmounts:
    * a minimized dock shows it as a plain opener, an open dock keeps it in
    * place as a pressed toggle (clicking it minimizes again), so waking the
    * dock is a state change on the button rather than the button appearing.
     * It counts tabs with unread new output or a new completion and takes
     * the error colour when a tab has failed. After a minimize that hid the focused dock, `launcherFocus`
    * asks this component to hand focus to the button once it has been
    * re-measured.
    */
    function TerminalLauncher(props) {
      const { useTerminal, terminal, launcherFocus, t } = props
      const state = useTerminal(value => value)
      const open = state.open === true
      const getPortal = typeof props.useDocumentPortal === 'function' ? props.useDocumentPortal : () => null
      const Portal = getPortal()
      // Measured in both dock states: the button stays mounted while the
      // dock is open, so it keeps its place beside the search button too.
      const anchor = useTerminalLauncherAnchor(true)
      const launcherRef = useRef(null)

      // Ctrl/⌘+Shift+M toggles the dock from anywhere, in the capture phase
      // and before xterm or the page can turn it into input. A native modal
      // dialog stacked above everything keeps its own keys.
      useEffect(() => {
        const onKeyDown = (event) => {
          if (event.defaultPrevented || event.repeat || event.isComposing) return
          const chord = event.code === 'KeyM' && event.shiftKey
            && (event.metaKey || event.ctrlKey) && !event.altKey
            && !(event.metaKey && event.ctrlKey)
          if (!chord) return
          const target = event.target
          if (target instanceof Element && target.closest('[role="dialog"][aria-modal="true"]') !== null) return
          event.preventDefault()
          event.stopPropagation()
          if (!open) {
            terminal.open()
            return
          }
          // Minimizing hides whatever in the dock had focus; the launcher takes it back.
          if (target instanceof Element && target.closest('.wsm-terminalDock') !== null) {
            launcherFocus.pending = true
          }
          terminal.minimize()
        }
        window.addEventListener('keydown', onKeyDown, true)
        return () => { window.removeEventListener('keydown', onKeyDown, true) }
      }, [open, terminal, launcherFocus])

      // Minimizing hid the focused element; hand focus to the launcher once
      // it has been re-measured beside the search box.
      useEffect(() => {
        if (open) {
          launcherFocus.pending = false
          return
        }
        if (anchor === null || !launcherFocus.pending) return
        launcherFocus.pending = false
        launcherRef.current?.focus({ preventScroll: true })
      }, [open, anchor, launcherFocus])

      // The open dock turns the button into a pressed toggle. The count is
      // unread tabs, never the total tab count; read tabs stay out of it.
      const unreadCount = state.unreadCount
      const launcherState = state.tabs.some(tab => tab.state === 'failed') ? 'failed'
        : state.tabs.some(tab => tab.state === 'running') ? 'running' : null
      const launcherLabel = open
        ? t('terminal.minimize')
        : unreadCount === 0
          ? t('terminal.open')
          : t('terminal.openCount', { count: unreadCount })
      if (anchor === null) return null
      const launcher = h('button', {
        key: 'launcher',
        type: 'button',
        className: 'wsm-terminalLauncher',
        ref: launcherRef,
        'data-state': launcherState ?? undefined,
        'data-open': open ? 'true' : 'false',
        'data-touch': anchor.touch === true ? 'true' : undefined,
        'aria-label': launcherLabel,
        title: launcherLabel,
        'aria-keyshortcuts': 'Control+Shift+M Meta+Shift+M',
        style: { left: `${anchor.left}px`, top: `${anchor.top}px` },
        onClick: () => {
          if (!open) {
            terminal.open()
            return
          }
          // Minimizing from the pressed toggle hands focus straight back to
          // it, the same hand-off the chord and the dock's own button use.
          launcherFocus.pending = true
          terminal.minimize()
        },
      }, [
        h(IconTerminalOutlineRegular, { key: 'icon', size: 14, 'aria-hidden': 'true' }),
        unreadCount === 0 ? null : h('span', {
          key: 'count',
          className: 'wsm-terminalLauncherCount',
          'aria-hidden': 'true',
        }, unreadCount > 99 ? '99+' : String(unreadCount)),
      ])
      return Portal === null ? launcher : h(Portal, null, launcher)
    }

    /**
     * The terminal dock: the application-wide bottom panel in the frame's
     * shell.bottom seat, shown while open and hidden by CSS when minimized so
     * xterm instances and their scrollback survive (the frame's bottom row
     * then reserves no space). It is root-scoped, so it never remounts on a
     * Session switch, and everything above it stays usable while it is open.
     * Its xterm renderer is a lazy package chunk, loaded on first open.
     */
    function TerminalDock(props) {
      const {
        useTerminal, terminal, loadTerminalChunk, closeTab, notify, launcherFocus, t,
      } = props
      const state = useTerminal(value => value)
      const open = state.open === true
      const getTheme = typeof props.useTheme === 'function' ? props.useTheme : () => null
      const theme = getTheme(value => value)
      const dockRef = useRef(null)
      const { height, max, resize } = useTerminalDockHeight(open)
      // The phone sidebar is a modal drawer: while it is open, the dock's
      // seat is `inert`, so a terminal opened from it would be unusable until
      // the drawer closes. Close the drawer through the shell's own layout
      // action as soon as the dock opens, whichever surface opened it.
      useEffect(() => {
        if (open) closeSidebarDrawer()
      }, [open])
      const heightRef = useRef(height)
      heightRef.current = height
      const [dragging, setDragging] = useState(false)
      const [chunk, setChunk] = useState(null)
      const [chunkState, setChunkState] = useState('idle')
      const [attempt, setAttempt] = useState(0)
      const [creating, setCreating] = useState(false)
      const wasOpenRef = useRef(open)
      const autoFocusRef = useRef(false)
      const creatingRef = useRef(false)
      const tabBaseId = useId()
      const titleId = useId()
      const bodyId = useId()
      const reconnecting = state.reconnecting ?? []
      const contextMenu = props.useContextMenu()
      const getTriggerProps = contextMenu?.getTriggerProps ?? (() => ({}))

      useEffect(() => {
        if (!open || chunk !== null) return undefined
        let cancelled = false
        setChunkState('loading')
        Promise.resolve().then(() => loadTerminalChunk()).then(value => {
          if (cancelled) return
          installTerminalStyle(value.css)
          setChunk(value)
          setChunkState('ready')
        }, () => {
          if (!cancelled) setChunkState('error')
        })
        return () => { cancelled = true }
      }, [open, chunk, attempt, loadTerminalChunk])

      // Opening moves focus into the dock: a running pane's xterm takes focus
      // once it is mounted, but an empty or exited tab would otherwise leave
      // focus nowhere (the launcher that was clicked is gone). Only a real
      // closed→open transition counts, never the mount itself.
      useLayoutEffect(() => {
        const wasOpen = wasOpenRef.current
        wasOpenRef.current = open
        if (!open || wasOpen) return undefined
        autoFocusRef.current = true
        const frame = window.requestAnimationFrame(() => {
          const dock = dockRef.current
          if (dock === null || dock.contains(document.activeElement)) return
          const target = dock.querySelector('[role="tab"][aria-selected="true"]')
            ?? dock.querySelector('.wsm-terminalNew:not([disabled])')
            ?? dock
          target?.focus({ preventScroll: true })
        })
        return () => { window.cancelAnimationFrame(frame) }
      }, [open])

      // Escape minimizes while focus is on the dock's own controls. Inside the
      // xterm screen Escape belongs to the shell (vim, less…). Captured before
      // xterm or the page can turn it into input.
      useEffect(() => {
        if (!open) return undefined
        const onKeyDown = (event) => {
          if (event.defaultPrevented || event.repeat || event.isComposing) return
          if (event.key !== 'Escape') return
          if (event.shiftKey || event.ctrlKey || event.altKey || event.metaKey) return
          const target = event.target
          const dock = dockRef.current
          if (!(target instanceof Element) || dock === null || !dock.contains(target)) return
          if (target.closest('.xterm') !== null) return
          event.preventDefault()
          event.stopPropagation()
          launcherFocus.pending = true
          terminal.minimize()
        }
        window.addEventListener('keydown', onKeyDown, true)
        return () => { window.removeEventListener('keydown', onKeyDown, true) }
      }, [open, terminal, launcherFocus])

      /** Hide the dock; when it held focus, the launcher takes it back. */
      const minimizeFromDock = () => {
        const dock = dockRef.current
        if (dock !== null && dock.contains(document.activeElement)) launcherFocus.pending = true
        terminal.minimize()
      }

      // Dragging the top edge resizes the body. Window listeners keep the drag
      // alive when the pointer leaves the handle; the height is remembered
      // only when the drag ends.
      const onResizerPointerDown = (event) => {
        if (event.button !== 0) return
        event.preventDefault()
        event.currentTarget.focus?.({ preventScroll: true })
        const startY = event.clientY
        const startHeight = heightRef.current
        let applied = startHeight
        // The pointer soon leaves the 8px handle; keep the resize cursor and
        // stop the transcript selecting text under it.
        const { cursor, userSelect } = document.body.style
        document.body.style.cursor = 'row-resize'
        document.body.style.userSelect = 'none'
        setDragging(true)
        const move = (moved) => { applied = resize(startHeight + (startY - moved.clientY)) }
        const finish = () => {
          window.removeEventListener('pointermove', move)
          window.removeEventListener('pointerup', finish)
          window.removeEventListener('pointercancel', finish)
          document.body.style.cursor = cursor
          document.body.style.userSelect = userSelect
          setDragging(false)
          rememberTerminalHeight(applied)
        }
        window.addEventListener('pointermove', move)
        window.addEventListener('pointerup', finish)
        window.addEventListener('pointercancel', finish)
      }

      // The handle is a focusable separator: ↑/↓ step, Home/End take it to
      // the smallest and tallest the conversation allows.
      const onResizerKeyDown = (event) => {
        let next
        if (event.key === 'ArrowUp') next = height + TERMINAL_DOCK_KEY_STEP
        else if (event.key === 'ArrowDown') next = height - TERMINAL_DOCK_KEY_STEP
        else if (event.key === 'Home') next = TERMINAL_DOCK_MIN_HEIGHT
        else if (event.key === 'End') next = Number.POSITIVE_INFINITY
        else return
        event.preventDefault()
        event.stopPropagation()
        rememberTerminalHeight(resize(next))
      }

      const createTab = async () => {
        if (creatingRef.current) return
        creatingRef.current = true
        setCreating(true)
        // The new pane mounts while visible; it takes focus like a tab the
        // person just opened.
        autoFocusRef.current = true
        try {
          await terminal.create({
            title: terminalTabTitle(state.tabs, t('terminal.defaultTitle')),
            // Resolve on click: switching Sessions while this root-scoped dock
            // stays mounted must change the next terminal's initial directory.
            cwd: props.currentWorkspacePath(),
          })
        } catch (caught) {
          if (caught?.code === 'terminal/unavailable'
            || caught?.code === 'terminal-unavailable' || caught?.code === 'route-missing') {
            notify(t('terminal.unavailable'))
            return
          }
          if (caught?.code === 'terminal/limit') {
            notify(t('terminal.limit'))
            return
          }
          const message = caught instanceof Error ? caught.message : String(caught)
          notify(`${t('terminal.openError')} — ${message}`)
        } finally {
          creatingRef.current = false
          setCreating(false)
        }
      }

      /** Double-click only the unused tab-strip space to open a terminal. */
      const onTabStripDoubleClick = (event) => {
        if (event.target !== event.currentTarget || chunk === null || creatingRef.current) return
        event.preventDefault()
        event.stopPropagation()
        void createTab()
      }

      const onTabKeyDown = (event, index) => {
        if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight'
          && event.key !== 'Home' && event.key !== 'End') return
        if (state.tabs.length === 0) return
        event.preventDefault()
        let next = index
        if (event.key === 'ArrowLeft') next = (index - 1 + state.tabs.length) % state.tabs.length
        else if (event.key === 'ArrowRight') next = (index + 1) % state.tabs.length
        else if (event.key === 'Home') next = 0
        else next = state.tabs.length - 1
        const id = state.tabs[next].id
        terminal.activate(id)
        const list = event.currentTarget.closest('[role="tablist"]')
        const labels = list === null ? [] : [...list.querySelectorAll('[role="tab"]')]
        labels[next]?.focus()
      }

      const activeTab = state.tabs.find(tab => tab.id === state.activeId) ?? null
      const errorText = state.error === null ? ''
        : (state.error.code === 'terminal-unavailable' || state.error.code === 'terminal/unavailable'
          ? t('terminal.unavailable')
          : `${t('terminal.openError')} — ${state.error.message}`)

      let status = ''
      if (state.starting > 0) status = t('terminal.starting')
      else if (activeTab !== null) {
        if (activeTab.state === 'running' && reconnecting.includes(activeTab.id)) status = t('terminal.reconnecting')
        else if (activeTab.state === 'running') status = t('terminal.tabRunning')
        else if (activeTab.state === 'failed') {
          status = activeTab.error ? `${t('terminal.tabFailed')} — ${activeTab.error}` : t('terminal.tabFailed')
        } else if (activeTab.signal !== null && activeTab.signal !== undefined) {
          status = t('terminal.exitedSignal', { signal: activeTab.signal })
        } else if (typeof activeTab.exitCode === 'number') {
          status = t('terminal.exited', { code: activeTab.exitCode })
        } else {
          status = t('terminal.tabExited')
        }
      }

      let bodyContent
      if (chunkState === 'error') {
        bodyContent = h('div', { className: 'wsm-terminalLoading', role: 'alert' }, [
          h('div', { key: 'text' }, t('terminal.loadingError')),
          h(Button, {
            key: 'retry',
            variant: 'outline',
            onClick: () => {
              autoFocusRef.current = true
              setAttempt(value => value + 1)
            },
          }, t('terminal.retry')),
        ])
      } else if (chunk === null) {
        bodyContent = h('div', { className: 'wsm-terminalLoading', role: 'status' }, t('terminal.loading'))
      } else if (state.tabs.length === 0) {
        if (state.starting > 0) {
          bodyContent = h('div', { className: 'wsm-terminalLoading', role: 'status' }, t('terminal.starting'))
        } else if (state.syncing) {
          bodyContent = h('div', { className: 'wsm-terminalLoading', role: 'status' }, t('terminal.loading'))
        } else if (state.error !== null) {
          bodyContent = h('div', { className: 'wsm-terminalLoading', role: 'alert' }, [
            h('div', { key: 'text' }, errorText),
            h(Button, {
              key: 'retry',
              variant: 'outline',
              onClick: () => { terminal.open() },
            }, t('terminal.retry')),
          ])
        } else {
          bodyContent = h('div', { className: 'wsm-terminalEmpty' }, [
            h('div', { key: 'title', className: 'wsm-terminalEmptyTitle' }, t('terminal.empty')),
            h('div', { key: 'hint' }, t('terminal.emptyHint')),
            h(Button, {
              key: 'new',
              variant: 'outline',
              disabled: creating,
              onClick: () => { void createTab() },
            }, t('terminal.new')),
          ])
        }
      } else {
        bodyContent = state.tabs.map(tab => h(TerminalPane, {
          key: tab.id,
          chunk,
          tab,
          active: tab.id === state.activeId,
          visible: open && tab.id === state.activeId,
          autoFocus: autoFocusRef.current,
          theme,
          terminal,
          notify,
          t,
          panelId: `${tabBaseId}-panel-${tab.id}`,
          labelId: `${tabBaseId}-tab-${tab.id}`,
        }))
      }

      const header = h('header', { className: 'wsm-terminalHeader' }, [
        h('div', { key: 'brand', className: 'wsm-terminalBrand' }, [
          h(IconTerminalOutlineRegular, { key: 'icon', size: 14, 'aria-hidden': 'true' }),
          h('span', { key: 'title', id: titleId, className: 'wsm-visuallyHidden' }, t('terminal.title')),
        ]),
        h('div', {
          key: 'tabs',
          className: 'wsm-terminalTabs',
          role: 'tablist',
          'aria-labelledby': titleId,
          onDoubleClick: onTabStripDoubleClick,
        }, state.tabs.map((tab, index) => {
          const active = tab.id === state.activeId
          const tabLabel = `${tab.title} — ${tab.state === 'running'
            ? t('terminal.tabStateRunning')
            : tab.state === 'failed' ? t('terminal.tabStateFailed') : t('terminal.tabStateExited')}`
          return h('div', {
            key: tab.id,
            className: 'wsm-terminalTab',
            role: 'presentation',
            'data-active': active ? 'true' : 'false',
            ...getTriggerProps(() => ({
              kind: 'workspace-magic.terminal-tab',
              value: { id: tab.id, ids: terminal.store.getSnapshot().tabs.map(entry => entry.id) },
            }), { tabIndex: -1 }),
          }, [
            h('span', {
              key: 'state',
              className: 'wsm-terminalTabState',
              'data-state': tab.state,
              'aria-hidden': 'true',
            }),
            h('button', {
              key: 'label',
              type: 'button',
              role: 'tab',
              id: `${tabBaseId}-tab-${tab.id}`,
              className: 'wsm-terminalTabLabel',
              'aria-selected': active ? 'true' : 'false',
              'aria-controls': `${tabBaseId}-panel-${tab.id}`,
              'aria-label': tabLabel,
              tabIndex: active ? 0 : -1,
              onClick: () => { terminal.activate(tab.id) },
              ...getTriggerProps(() => ({
                kind: 'workspace-magic.terminal-tab',
                value: { id: tab.id, ids: terminal.store.getSnapshot().tabs.map(entry => entry.id) },
              }), {
                tabIndex: active ? 0 : -1,
                onKeyDown: event => { onTabKeyDown(event, index) },
              }),
            }, tab.title),
            h('button', {
              key: 'close',
              type: 'button',
              className: 'wsm-terminalIconBtn',
              'aria-label': t('terminal.closeTabNamed', { name: tab.title }),
              title: t('terminal.closeTabNamed', { name: tab.title }),
              onClick: () => { void closeTab(tab.id) },
              onKeyDown: event => { onTabKeyDown(event, index) },
            }, h(IconCloseOutlineRegular, { size: 12, 'aria-hidden': 'true' })),
          ])
        })),
        h('button', {
          key: 'new',
          type: 'button',
          className: 'wsm-terminalNew',
          'aria-label': t('terminal.newTab'),
          title: t('terminal.newTab'),
          disabled: chunk === null || creating,
          onClick: () => { void createTab() },
        }, h(IconPlusOutlineRegular, { size: 14, 'aria-hidden': 'true' })),
        h('div', {
          key: 'status',
          className: 'wsm-terminalStatus',
          'data-state': activeTab?.state ?? 'none',
          role: 'status',
          'aria-live': 'polite',
        }, status),
        h('button', {
          key: 'minimize',
          type: 'button',
          className: 'wsm-terminalMinimize',
          title: t('terminal.minimizeShortcut'),
          'aria-keyshortcuts': 'Control+Shift+M Meta+Shift+M',
          onClick: minimizeFromDock,
        }, [
          h(IconChevronDownOutlineRegular, { key: 'icon', size: 14, 'aria-hidden': 'true' }),
          h('span', { key: 'label' }, t('terminal.minimize')),
        ]),
      ])

      // The shell.bottom seat itself is re-shaped by the stylesheet (its row
      // starts at the centre column and the sidebar column runs to the
      // window floor), so the panel simply fills the seat.
      return h('section', {
        className: 'wsm-terminalDock',
        'data-open': open ? 'true' : 'false',
        'data-dragging': dragging ? 'true' : 'false',
        ref: dockRef,
        tabIndex: -1,
        role: 'region',
        'aria-labelledby': titleId,
        style: { '--wsm-terminal-height': `${height}px` },
      }, [
        // The top edge is the height handle: a focusable separator, so
        // ↑/↓ resize from the keyboard as well.
        h('div', {
          key: 'resizer',
          className: 'wsm-terminalResizer',
          role: 'separator',
          'aria-orientation': 'horizontal',
          'aria-label': t('terminal.resize'),
          'aria-controls': bodyId,
          'aria-valuemin': TERMINAL_DOCK_MIN_HEIGHT,
          'aria-valuemax': Number.isFinite(max) ? max : undefined,
          'aria-valuenow': height,
          'aria-valuetext': t('terminal.resizeValue', { height }),
          title: t('terminal.resizeHint'),
          'data-dragging': dragging ? 'true' : 'false',
          tabIndex: 0,
          onPointerDown: onResizerPointerDown,
          onKeyDown: onResizerKeyDown,
        }),
        header,
        h('div', { key: 'body', className: 'wsm-terminalBody', id: bodyId }, bodyContent),
      ])
    }

    /**
     * Executions a row's own menu lists. A Workspace row owns the
     * executions attached to the Workspace itself (never those of its
     * groups, which belong to their own rows); a group row owns the ones
     * attached to that group alone (never those of nested subgroups). This
     * is the exact scope the right-click menus already resolve, so the row
     * marker, its click submenu and the right-click menu always agree on
     * what "this row's executions" means.
     * @param {{executions?: object[]}} state - the group document state.
     * @param {string} workspaceId - Workspace owning the row.
     * @param {string|undefined} groupId - the group row, or undefined for a Workspace row.
     * @returns {object[]} the executions in document order.
     */
    function executionsOf(state, workspaceId, groupId) {
      const executions = state?.executions ?? []
      return executions.filter(entry => entry.workspaceId === workspaceId
        && (groupId === undefined ? entry.groupId === undefined : entry.groupId === groupId))
    }

    /**
     * Whether a row has at least one execution of its own, and so owes the
     * hover-revealed execution marker.
     * @param {{executions?: object[]}} state - the group document state.
     * @param {string} workspaceId - Workspace owning the row.
     * @param {string|undefined} groupId - the group row, or undefined for a Workspace row.
     * @returns {boolean} whether the marker should render.
     */
    function hasExecutions(state, workspaceId, groupId) {
     return executionsOf(state, workspaceId, groupId).length > 0
   }

    /**
     * Icon key of the Workspace menu's project-persistence row. The row
     * carries a green status light while this Workspace's records live in
     * the project and a gray one otherwise, so the current setting reads at
     * a glance in every grouping mode.
     * @param {boolean} projectBacked - whether the records live in the project.
     * @returns {string} the `contextMenu.icon` slot key to render.
     */
    function persistenceIconKey(projectBacked) {
      return projectBacked ? 'workspace-magic.persist-on' : 'workspace-magic.persist-off'
    }

    /**
     * Child rows of the "Run ▸" submenu: one row per execution, named after
     * it. The rows carry no icon on purpose — the parent "Run ▸" row already
     * shows the play glyph, and repeating it on every child made a column of
     * identical logos. With no icon on any child the shipped submenu panel
     * drops its icon column altogether, so the names start flush left.
     * @param {object[]} executions - the executions one menu lists.
     * @param {object} actions - the plugin's shared actions (runExecution).
     * @returns {object[]} the child menu actions.
     */
    function executionRunRows(executions, actions) {
      return executions.map(execution => ({
        id: `run-${encodeURIComponent(execution.id)}`,
        label: execution.name,
        run: () => { actions.runExecution(execution) },
      }))
    }

    /** POST one Host operation and return its value, or throw the Host's coded failure. */
    async function call(op, payload) {
      const carrier = globalThis.__DSH_TRANSPORT__?.fetch
      const send = carrier ?? ((input, init) => fetch(input, init))
      const url = new URL(ROUTE, document.baseURI)
      const init = {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ op, ...payload }),
      }
      // The page can be interactive before the Host has finished activating its
      // rows, and an exact route registered a moment later still answers 404 to
      // the first read. Retrying a 404 a few times separates "the Host is still
      // starting" from "this Host has no group endpoint at all".
      let response = await send(url, init)
      for (let attempt = 0; attempt < ROUTE_RETRIES && response.status === 404; attempt += 1) {
        await new Promise(resolve => setTimeout(resolve, ROUTE_RETRY_DELAYS[attempt]))
        response = await send(url, init)
      }
      if (response.status === 404) {
        const missing = new Error('HTTP 404')
        missing.code = 'route-missing'
        throw missing
      }
      let body
      try {
        body = await response.json()
      } catch {
        throw new Error(`HTTP ${response.status}`)
      }
      if (body?.ok !== true) {
        const failure = new Error(String(body?.message ?? body?.code ?? 'failed'))
        failure.code = typeof body?.code === 'string' ? body.code : undefined
        throw failure
      }
      return body.value
    }

    /** The group document plus its load. Load failures surface once through `onError`. */
    function createGroupsSource() {
      const store = createStore({
        status: 'loading', groups: [], executions: [], persistence: {}, message: '',
        executionsDropped: 0, minReadVersion: undefined,
      })
      let inFlight
      let onError
      let onReady
      /** Publish one Host response as the current document. */
      const publish = (value) => {
        // The Host answers with an array of project-backed Workspace ids
        // (`store.projectWorkspaces()`); the menu reads the snapshot as a
        // `workspaceId → true` table, so normalise the payload here. Accept
        // both shapes so a stale Host keeps working during hot reloads.
        const raw = value.persistence
        const persistence = Array.isArray(raw)
          ? Object.fromEntries(raw.map(id => [id, true]))
          : (raw ?? {})
        store.set({
          status: 'ready',
          groups: value.groups ?? [],
          executions: value.executions ?? [],
          // Records the running validators refused — a store written by a
          // newer plugin release. Zero after every healthy read.
          executionsDropped: Number.isSafeInteger(value.executionsDropped) ? value.executionsDropped : 0,
          minReadVersion: typeof value.minReadVersion === 'string' ? value.minReadVersion : undefined,
          // Workspace id → project-persistence flag. Absent means off.
          persistence,
          projectDirectory: value.projectDirectory ?? '.dsh/dsh-workspace-magic/',
          platform: typeof value.platform === 'string' ? value.platform : undefined,
          message: '',
        })
      }
      const load = () => {
        inFlight ??= call('state')
          .then((value) => {
            publish(value)
            onReady?.(value)
          })
          .catch((error) => {
            const message = error?.code === 'route-missing'
              ? null
              : error instanceof Error ? error.message : String(error)
            store.set({
              status: 'error',
              groups: [],
              executions: [],
              executionsDropped: 0,
              persistence: {},
              message: message ?? '',
              routeMissing: error?.code === 'route-missing',
            })
            onError?.(error)
          })
          .finally(() => { inFlight = undefined })
        return inFlight
      }
      return {
        store,
        load,
        publish,
        /** Install the failure reporter before the first `load()`. */
        setOnError: (report) => { onError = report },
        /** Install the first-success reporter before the first `load()`. */
        setReady: (report) => { onReady = report },
      }
    }

    /* --------------------------------------------------------------- dialogs */

    /**
     * Current group prompts, root first. These are the exact records already
     * returned by the original `state` operation and used when a new Session
     * starts from a group; no second endpoint or cached snapshot is involved.
     */
    function promptEntries(groups, sessionId) {
      const byId = new Map(groups.map(group => [group.id, group]))
      const leaf = groups.find(group => group.sessionIds.includes(sessionId))
      const chain = []
      const seen = new Set()
      for (let cursor = leaf; cursor !== undefined && !seen.has(cursor.id);) {
        seen.add(cursor.id)
        chain.unshift(cursor)
        cursor = cursor.parentId === undefined ? undefined : byId.get(cursor.parentId)
      }
      let nearestDirectory
      for (let index = chain.length - 1; index >= 0; index -= 1) {
        const group = chain[index]
        if (typeof group.directory === 'string' && group.directory.trim() !== '') {
          nearestDirectory = group
          break
        }
      }
      // The fixed directory prompt leads the list, exactly as it leads the
      // assembled prompt handed to the Host.
      const directoryEntries = nearestDirectory === undefined
        ? []
        : [{
          name: nearestDirectory.name,
          text: `请在 ${nearestDirectory.directory.trim()} 路径下开展工作`,
        }]
      const entries = chain.flatMap(group => (typeof group.prompt === 'string' && group.prompt.trim() !== ''
        ? [{ name: group.name, text: group.prompt }]
        : []))
      return [...directoryEntries, ...entries]
    }

    /**
     * A displayed path whose tail stays visible when it is too long for its
     * box. The path keeps normal LTR reading order inside a <bdi>; the wrapper
     * is RTL only so CSS puts the ellipsis on the left edge and the right end
     * of the path (the file or directory being looked at) stays on screen.
     */
    function PathText({ as = 'span', className, text, title, ...props }) {
      const value = text ?? ''
      return h(as, {
        ...props,
        className: className === undefined ? 'wsm-pathText' : `${className} wsm-pathText`,
        title: title ?? value,
      }, h('bdi', { dir: 'ltr' }, value))
    }

    /**
     * A single-line path input. LTR preserves the path's order. Values that
     * fit use ordinary left alignment; only overflow is right aligned and,
     * when the input is not focused, scrolled to show the path's tail.
     */
    function PathInput({ className, value, onBlur, ...props }) {
      const ref = useRef(null)
      const blurTimerRef = useRef(undefined)
      const fitPath = useCallback(() => {
        const node = ref.current
        if (node === null || node.isConnected === false || node.clientWidth === 0
          || document.activeElement === node) return
        const overflow = node.scrollWidth > node.clientWidth
        const alignment = String(overflow)
        if (node.dataset.overflow !== alignment) node.dataset.overflow = alignment
        node.scrollLeft = overflow ? node.scrollWidth : 0
      }, [])
      useLayoutEffect(() => {
        const node = ref.current
        const observer = node !== null && typeof ResizeObserver !== 'undefined'
          ? new ResizeObserver(fitPath)
          : undefined
        observer?.observe(node)
        return () => {
          observer?.disconnect()
          clearTimeout(blurTimerRef.current)
          blurTimerRef.current = undefined
        }
      }, [fitPath])
      useLayoutEffect(() => { fitPath() }, [value, fitPath])
      const fitAfterBlur = () => {
        // The browser resets the scroll position after the blur event itself,
        // so fit it once the field has really lost focus.
        clearTimeout(blurTimerRef.current)
        blurTimerRef.current = setTimeout(() => {
          blurTimerRef.current = undefined
          fitPath()
        }, 0)
      }
      return h('input', {
        ...props,
        ref,
        className: className === undefined ? 'wsm-pathField' : `${className} wsm-pathField`,
        type: 'text',
        value,
        onBlur: (event) => {
          onBlur?.(event)
          fitAfterBlur()
        },
      })
    }

    /**
     * The directory field shared by the create and edit group dialogs: a
     * free-text input with a Browse button that opens the same directory
     * browser the execution editor uses. `workspaceId` lets the Host open
     * the browser at a directory the group stored relative to its Workspace.
     */
    function GroupDirectoryField({ id, value, onChange, t, browse, renderFactorySlot, workspaceId }) {
      const [browserOpen, setBrowserOpen] = useState(false)
      const [listing, setListing] = useState(null)
      const [loading, setLoading] = useState(false)
      const [error, setError] = useState('')
      const startRef = useRef(undefined)
      const loadListing = async (path) => {
        if (typeof browse?.directoryList !== 'function') {
          setError(t('exec.error.browse'))
          return
        }
        setLoading(true)
        setError('')
        try {
          setListing(await browse.directoryList(path, workspaceId))
        } catch (cause) {
          setError(cause instanceof Error ? cause.message : String(cause))
        } finally {
          setLoading(false)
        }
      }
      const parentCrumb = listing !== null && Array.isArray(listing.crumbs) && listing.crumbs.length > 1
        ? listing.crumbs[listing.crumbs.length - 2]
        : undefined
      const listDirectoryForDialog = useCallback((path) => browse.directoryList(
        path === undefined ? startRef.current : path, workspaceId,
      ), [browse, workspaceId])
      const createDirectoryForDialog = useCallback((path, name) => browse.directoryCreate(path, name), [browse])
      const openDirectoryBrowser = () => {
        if (typeof browse?.directoryList !== 'function') {
          setError(t('exec.error.browse'))
          return
        }
        const current = value.trim()
        startRef.current = current === '' ? undefined : current
        setError('')
        setBrowserOpen(true)
        setListing(null)
        void loadListing(startRef.current)
      }
      const closeDirectoryBrowser = () => {
        setBrowserOpen(false)
        setError('')
      }
      /** Accept the picked directory, preferring its Workspace-relative form. */
      const acceptDirectory = (path) => {
        onChange(listing !== null && path === listing.path && typeof listing.relativePath === 'string'
          ? listing.relativePath
          : path)
        setBrowserOpen(false)
      }
      const fallbackDirectoryBrowser = browserOpen
        ? h(Modal, {
          key: 'browser',
          open: true,
          title: t('directory.browse.title'),
          closeLabel: t('close'),
          onClose: closeDirectoryBrowser,
          className: 'wsm-dialog',
          contentClassName: 'wsm-dialogContent',
          footer: [
            h(Button, { key: 'cancel', variant: 'outline', onClick: closeDirectoryBrowser }, t('cancel')),
            h(Button, {
              key: 'pick',
              variant: 'primary',
              disabled: listing === null,
              onClick: () => { if (listing !== null) acceptDirectory(listing.path) },
            }, t('exec.browse.pick')),
          ],
        }, h('div', { className: 'wsm-form' }, [
          h(PathText, { key: 'path', as: 'div', className: 'wsm-hint', text: listing?.path ?? value }),
          error === ''
            ? null
            : h('div', { key: 'error', className: 'wsm-fieldError', role: 'alert' },
              t('exec.browse.error', { message: error })),
          loading
            ? h('div', { key: 'loading', className: 'wsm-hint' }, t('exec.browse.loading'))
            : h('div', { key: 'list', className: 'wsm-pickList wsm-dirList' }, [
              parentCrumb === undefined
                ? null
                : h('button', {
                  key: 'up',
                  type: 'button',
                  className: 'wsm-pickRow',
                  onClick: () => { void loadListing(parentCrumb.path) },
                }, t('exec.browse.up')),
              ...((listing?.entries ?? []).map(entry => h('button', {
                key: entry.path,
                type: 'button',
                className: 'wsm-pickRow',
                title: entry.path,
                onClick: () => { void loadListing(entry.path) },
              }, h('span', { className: 'wsm-pickTitle' }, entry.name)))),
              listing !== null && (listing.entries ?? []).length === 0
                ? h('div', { key: 'empty', className: 'wsm-hint' }, t('exec.browse.empty'))
                : null,
            ]),
        ]))
        : null
      const directoryBrowser = typeof renderFactorySlot === 'function'
        ? renderFactorySlot('directory.browser.dialog', {
          open: browserOpen,
          busy: false,
          listDirectory: listDirectoryForDialog,
          createDirectory: createDirectoryForDialog,
          onOpen: acceptDirectory,
          onClose: closeDirectoryBrowser,
        }, { fallback: fallbackDirectoryBrowser })
        : fallbackDirectoryBrowser
      return h('div', { className: 'wsm-field' }, [
        h('label', { key: 'label', className: 'wsm-fieldLabel', htmlFor: id }, t('directory.label')),
        h('div', { key: 'row', className: 'wsm-cwdRow' }, [
          h(PathInput, {
            key: 'input',
            id,
            className: 'wsm-input',
            value,
            spellCheck: false,
            autoComplete: 'off',
            placeholder: t('directory.placeholder'),
            onChange: (event) => { onChange(event.target.value) },
          }),
          h(Button, {
            key: 'browse',
            variant: 'outline',
            size: 'md',
            className: 'wsm-cwdBrowse',
            onClick: openDirectoryBrowser,
          }, t('directory.browse')),
        ]),
        h('div', { key: 'hint', className: 'wsm-hint' }, t('directory.hint')),
        directoryBrowser,
      ])
    }

    /** Read-only list of every effective prompt, preserving its original text. */
    function PromptViewerDialog({ request, useGroups, actions, t }) {
      const groupsState = useGroups(state => state)
      const entries = promptEntries(groupsState.groups, request.sessionId)
      return h(Modal, {
        open: true,
        title: t('prompt.view'),
        description: t('prompt.viewHint'),
        closeLabel: t('close'),
        onClose: actions.closeDialog,
        className: 'wsm-dialog wsm-promptDialog',
        contentClassName: 'wsm-dialogContent',
        footer: h(Button, {
          variant: 'outline',
          'data-modal-autofocus': '',
          onClick: actions.closeDialog,
        }, t('close')),
      }, h('div', { className: 'wsm-form' }, [
        h('div', { key: 'list', className: 'wsm-promptList' }, entries.map((entry, index) =>
          h('section', { key: `${entry.name}-${index}`, className: 'wsm-promptItem' }, [
            h('h3', { key: 'name', className: 'wsm-promptName' },
              t('prompt.groupLabel', { name: entry.name })),
            h('pre', {
              key: 'text', className: 'wsm-promptText', tabIndex: 0,
            }, entry.text),
          ]))),
      ].filter(Boolean)))
    }

    /** The blank-session Hero's right-aligned, conditionally visible action. */
    function PromptViewButton({ sessionId, useGroups, actions, t }) {
      const groupsState = useGroups(state => state)
      const entries = promptEntries(groupsState.groups, sessionId)
      useEffect(() => () => { actions.closePromptDialog(sessionId) }, [sessionId])
      if (groupsState.status !== 'ready' || entries.length === 0) return null
      return h(Button, {
        variant: 'ghost',
        size: 'sm',
        className: 'wsm-promptButton',
        icon: h(IconDeliverDocRegular, { size: 14, 'aria-hidden': 'true' }),
        title: t('prompt.view.tooltip'),
        onClick: () => {
          actions.openDialog({ kind: 'prompt.view', sessionId })
        },
      }, t('prompt.view'))
    }

    /**
     * The group dialog surface. Creation stays at the workspace's top level
     * (or under a parent when opened from a group row's "New subgroup"), and
     * the group row's context menu opens the edit and delete dialog here as
     * well. Edit changes the name and the starter prompt together.
     */
    function GroupDialogs({ useRequest, useGroups, actions, t, browse, renderFactorySlot }) {
      const request = useRequest(value => value)
      const groupsState = useGroups(state => state)
      const [name, setName] = useState('')
      const [prompt, setPrompt] = useState('')
      const [directory, setDirectory] = useState('')
      const nonce = request?.nonce

      const targetGroup = request?.groupId === undefined
        ? undefined
        : groupsState.groups.find(entry => entry.id === request.groupId)
      useEffect(() => {
        if (request === null || request === undefined) return
        // A new request resets all fields; later edits are the user's.
        // eslint-disable-next-line react-hooks/exhaustive-deps
        if (request.kind === 'edit') {
          setName(targetGroup?.name ?? '')
          setPrompt(targetGroup?.prompt ?? '')
          setDirectory(targetGroup?.directory ?? '')
        } else {
          setName(request.suggestion === undefined ? '' : request.suggestion.trim())
          setPrompt('')
          setDirectory('')
        }
      }, [nonce])

      if (request === null || request === undefined) return null
      /** Shared dialog footer: a cancel button and the action's own button. */
      const footer = (label, onClick, disabled = false, extraClass, focusCancel = false, variant = 'primary') => [
        h(Button, {
          key: 'cancel',
          variant: 'outline',
          ...(focusCancel ? { 'data-modal-autofocus': '' } : {}),
          onClick: actions.closeDialog,
        }, t('cancel')),
        h(Button, {
          key: 'ok',
          variant,
          className: extraClass,
          disabled,
          onClick,
        }, label),
      ]
      if (request.kind === 'prompt.view') {
        return h(PromptViewerDialog, { request, useGroups, actions, t })
      }
      if (request.kind === 'execution.manage') {
        return h(ExecutionManagerDialog, { request, useGroups, actions, t, browse })
      }
      if (request.kind === 'execution.create' || request.kind === 'execution.edit'
        || request.kind === 'execution.delete') {
        return h(ExecutionEditorDialog, { request, useGroups, actions, t, browse, renderFactorySlot })
      }
      if (request.kind === 'move') {
        const dragged = groupsState.groups.find(entry => entry.id === request.groupId)
        if (dragged === undefined) return null
        const target = request.targetGroupId === undefined
          ? undefined
          : groupsState.groups.find(entry => entry.id === request.targetGroupId)
        const confirm = () => {
          void actions.moveGroup(dragged.id, request.placement)
          actions.closeDialog()
        }
        return h(Modal, {
          open: true,
          title: t('move.title'),
          closeLabel: t('close'),
          onClose: actions.closeDialog,
          className: 'wsm-dialog',
          contentClassName: 'wsm-dialogContent',
          footer: footer(t('move.confirm'), confirm, false, undefined, true),
        }, h('div', { className: 'wsm-form' }, [
          h('div', { key: 'text', className: 'wsm-confirmName' },
            target === undefined
              ? t('move.toTop', { name: dragged.name })
              : t('move.into', { name: dragged.name, target: target.name })),
        ]))
      }
      if (request.kind !== 'create' && request.kind !== 'edit'
        && request.kind !== 'delete') return null
      if (request.kind !== 'create' && targetGroup === undefined) return null

      const nameField = ({ autoFocus, invalid, onSubmit, label, id }) => [
        h('label', { key: 'label', className: 'wsm-fieldLabel', htmlFor: id }, label ?? t('name.label')),
        h('input', {
          key: 'input',
          id,
          className: 'wsm-input',
          type: 'text',
          value: name,
          spellCheck: false,
          autoComplete: 'off',
          'aria-required': 'true',
          'aria-invalid': invalid ? 'true' : undefined,
          ...(autoFocus ? { 'data-modal-autofocus': '' } : {}),
          onFocus: (event) => { event.target.select() },
          onChange: (event) => { setName(event.target.value) },
          onKeyDown: (event) => {
            const composing = event.nativeEvent?.isComposing === true || event.keyCode === 229
            if (event.key !== 'Enter' || composing) return
            event.preventDefault()
            onSubmit()
          },
        }),
        invalid
          ? h('div', { key: 'invalid', className: 'wsm-fieldError', role: 'alert' }, t('error.duplicate'))
          : null,
      ].filter(Boolean)

      if (request.kind === 'delete') {
        return h(Modal, {
          open: true,
          tone: 'warning',
          title: t('delete.title'),
          description: t('delete.description'),
          closeLabel: t('close'),
          onClose: actions.closeDialog,
          className: 'wsm-dialog',
          contentClassName: 'wsm-dialogContent',
          footer: footer(t('delete.confirm'), () => {
            void actions.deleteGroup(targetGroup.id, targetGroup.name)
          }, false, 'wsm-dangerButton', true, 'outline'),
        }, h('div', { className: 'wsm-form' },
          h('div', { className: 'wsm-confirmName' }, targetGroup.name)))
      }

      if (request.kind === 'edit') {
        const blank = name.trim() === ''
        const duplicate = !blank && groupsState.groups.some(entry => entry.id !== targetGroup.id
          && entry.workspaceId === targetGroup.workspaceId
          && (entry.parentId ?? undefined) === (targetGroup.parentId ?? undefined)
          && entry.name.toLocaleLowerCase() === name.trim().toLocaleLowerCase())
        const submit = () => {
          if (blank || duplicate) return
          void actions.editGroup(targetGroup.id, name.trim(), prompt, directory.trim())
        }
        return h(Modal, {
          open: true,
          title: t('edit.title'),
          closeLabel: t('close'),
          onClose: actions.closeDialog,
          className: 'wsm-dialog',
          contentClassName: 'wsm-dialogContent',
          footer: footer(t('save'), submit, blank || duplicate),
        }, h('div', { className: 'wsm-form' }, [
          h('div', { key: 'name', className: 'wsm-field' }, [
            ...nameField({ autoFocus: true, invalid: duplicate, onSubmit: submit, id: 'wsm-edit-name-field' }),
          ]),
          h(GroupDirectoryField, {
            key: 'directory',
            id: 'wsm-edit-directory-field',
            value: directory,
            onChange: setDirectory,
            t,
            browse,
            renderFactorySlot,
            workspaceId: targetGroup.workspaceId,
          }),
          h('div', { key: 'prompt', className: 'wsm-field' }, [
            h('label', { key: 'label', className: 'wsm-fieldLabel', htmlFor: 'wsm-prompt-field' }, t('prompt.label')),
            h('textarea', {
              key: 'input',
              id: 'wsm-prompt-field',
              className: 'wsm-textarea',
              value: prompt,
              rows: 4,
              placeholder: t('create.prompt.placeholder'),
              spellCheck: false,
              onChange: (event) => { setPrompt(event.target.value) },
            }),
          ]),
        ]))
      }

      const parentId = request.parentId
      const blank = name.trim() === ''
      // Blocked instead of auto-suffixed: a silently renamed group is harder
      // to find again than one the user renames while the dialog is open.
      const duplicate = !blank && groupsState.groups.some(entry => entry.workspaceId === request.workspaceId
        && (entry.parentId ?? undefined) === parentId
        && entry.name.toLocaleLowerCase() === name.trim().toLocaleLowerCase())
      const submit = () => {
        if (blank || duplicate) return
        void actions.createGroup(request.workspaceId, name.trim(), prompt, request.sessionId, parentId, directory.trim())
      }
      return h(Modal, {
        open: true,
        title: parentId === undefined ? t('create.title') : t('create.subgroup.title'),
        closeLabel: t('close'),
        onClose: actions.closeDialog,
        className: 'wsm-dialog',
        contentClassName: 'wsm-dialogContent',
        footer: footer(t('create'), submit, blank || duplicate),
      }, h('div', { className: 'wsm-form' }, [
        h('div', { key: 'name', className: 'wsm-field' }, [
          ...nameField({ autoFocus: true, invalid: duplicate, onSubmit: submit, id: 'wsm-name-field' }),
        ]),
        h(GroupDirectoryField, {
          key: 'directory',
          id: 'wsm-create-directory-field',
          value: directory,
          onChange: setDirectory,
          t,
          browse,
          renderFactorySlot,
          workspaceId: request.workspaceId,
        }),
        h('div', { key: 'prompt', className: 'wsm-field' }, [
          h('label', { key: 'label', className: 'wsm-fieldLabel', htmlFor: 'wsm-create-prompt' }, t('create.prompt')),
          h('textarea', {
            key: 'input',
            id: 'wsm-create-prompt',
            className: 'wsm-textarea',
            value: prompt,
            rows: 4,
            placeholder: t('create.prompt.placeholder'),
            spellCheck: false,
            onChange: (event) => { setPrompt(event.target.value) },
          }),
        ]),
      ]))
    }


    /* ---------------------------------------------------------- executions */

    /** Run modes offered by the execution editor, in display order. */
    const EXEC_MODES = ['terminal', 'background', 'silent']

    /** Label key for one run mode; every stored mode has a string. */
    const execModeLabel = (mode) => `exec.mode.${mode === 'background' || mode === 'silent' ? mode : 'terminal'}`

    /** Hint key for one run mode, as shown under the editor's select. */
    const execModeHint = (mode) => `exec.mode.${mode === 'background' || mode === 'silent' ? mode : 'foreground'}Hint`

    /**
     * True when a stored cwd uses the Workspace-relative spelling the group
     * directories save (`./docs`, `.`, never `~`, never an absolute path).
     * Purely literal: no filesystem is consulted, and Windows drive letters
     * compare case-insensitively like the Host's own rule.
     */
    function isRelativeCwd(cwd) {
      if (typeof cwd !== 'string') return false
      const trimmed = cwd.trim()
      if (trimmed === '' || trimmed.startsWith('~')) return false
      if (trimmed.startsWith('/') || trimmed.startsWith('\\')) return false
      // Windows drive (`C:\…`, `C:/…`) or UNC (`\\srv\share`) means absolute.
      return !/^[a-zA-Z]:[\\/]/.test(trimmed)
    }

    /**
     * Join a Workspace root with the stored relative spelling, keeping the
     * root's own separators so Windows gets backslashes and POSIX slashes.
     */
    function composeWorkspacePath(root, relative) {
      const trimmed = relative.trim()
      const stem = trimmed === '.' ? '' : trimmed.startsWith('./')
        ? trimmed.slice(2)
        : (trimmed.startsWith('.\\') ? trimmed.slice(2) : trimmed)
      const parts = stem.split(/[\\/]/).filter(part => part !== '' && part !== '.')
      if (parts.length === 0) return root
      const separator = root.includes('\\') ? '\\' : '/'
      return root.endsWith('/') || root.endsWith('\\')
        ? root + parts.join(separator)
        : `${root}${separator}${parts.join(separator)}`
    }


    /** The editor fields of one execution, or blanks for a new one. */
    function executionDraft(execution) {
      return {
        name: execution?.name ?? '',
        command: execution?.command ?? '',
        cwd: execution?.cwd ?? '',
        mode: execution?.mode === 'background' || execution?.mode === 'silent' ? execution.mode : 'terminal',
      }
    }

    /**
     * Fields shared by every execution dialog: name, command, working
     * directory (typed or picked), and run mode. The Browse button uses the
     * Host's directory picker when the deployment offers one and falls back to
     * an in-app directory listing otherwise.
     */
    function ExecutionFields({ value, onChange, t, browse, submitRef, renderFactorySlot, workspaceId }) {
      const idBase = useId()
      const [browserOpen, setBrowserOpen] = useState(false)
      const [listing, setListing] = useState(null)
      const [browseLoading, setBrowseLoading] = useState(false)
      const [browseError, setBrowseError] = useState('')
      const browseBusy = false
      const [filePickerOpen, setFilePickerOpen] = useState(false)
      const [fileListing, setFileListing] = useState(null)
      const [fileLoading, setFileLoading] = useState(false)
      const [fileError, setFileError] = useState('')
      const [fileSelected, setFileSelected] = useState(null)
      const [fileShowHidden, setFileShowHidden] = useState(false)
      const [editingFilePath, setEditingFilePath] = useState(false)
      const [filePathDraft, setFilePathDraft] = useState('')
      const [filePathBusy, setFilePathBusy] = useState(false)
      const [filePathError, setFilePathError] = useState('')
      const [pendingCaret, setPendingCaret] = useState(null)
      const commandRef = useRef(null)
      const commandSelectionRef = useRef(null)
      const fileRequestRef = useRef(0)
      const browseStartRef = useRef(undefined)
      const fieldId = name => `${idBase}-${name}`
      const enterSubmits = (event) => {
        if (event.key !== 'Enter' || event.nativeEvent?.isComposing === true || event.keyCode === 229) return
        event.preventDefault()
        submitRef?.current?.()
      }
      /** Remember the command textarea's selection so the picker can insert at its caret. */
      const rememberCommandSelection = (event) => {
        const target = event.currentTarget
        if (typeof target.selectionStart !== 'number') return
        commandSelectionRef.current = { start: target.selectionStart, end: target.selectionEnd }
      }
      /** Put the caret back into the command textarea after an insertion. */
      useEffect(() => {
        if (pendingCaret === null) return
        const input = commandRef.current
        if (input !== null) {
          input.focus()
          input.setSelectionRange(pendingCaret, pendingCaret)
          commandSelectionRef.current = { start: pendingCaret, end: pendingCaret }
        }
        setPendingCaret(null)
      }, [pendingCaret])
      /** Replace the remembered selection with the picked path, or append at the caret. */
      /**
       * Replace the remembered selection with the picked path, or append at the
       * caret. A Workspace-relative spelling wins over an absolute one when the
       * Host supplied one, so the inserted path survives a project clone.
       */
      const insertCommandPath = (path, relativePath) => {
        const inserted = typeof relativePath === 'string' && relativePath !== '' ? relativePath : path
        const current = value.command
        const selection = commandSelectionRef.current ?? {
          start: current.length,
          end: current.length,
        }
        const start = Math.max(0, Math.min(selection.start, current.length))
        const end = Math.max(start, Math.min(selection.end, current.length))
        onChange({ ...value, command: current.slice(0, start) + inserted + current.slice(end) })
        setPendingCaret(start + inserted.length)
      }
      /** List one directory level with both files and folders for the insert-file picker. */
      const loadFileEntries = async (path) => {
        if (typeof browse?.listEntries !== 'function') {
          setFileError(t('exec.error.browse'))
          return t('exec.error.browse')
        }
        const request = ++fileRequestRef.current
        setFileLoading(true)
        setFileError('')
        try {
          const result = await browse.listEntries(path, workspaceId)
          if (request !== fileRequestRef.current) return null
          setFileListing(result)
          setFileSelected(typeof result.selected === 'string' && result.selected !== '' ? result.selected : null)
          return null
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error)
          if (request !== fileRequestRef.current) return null
          setFileListing(null)
          setFileSelected(null)
          setFileError(message)
          return message
        } finally {
          if (request === fileRequestRef.current) setFileLoading(false)
        }
      }
      /** Clicking the path toggles an inline editor seeded with the current path. */
      const startEditingFilePath = () => {
        setFilePathDraft(fileListing?.path ?? value.cwd)
        setFilePathError('')
        setEditingFilePath(true)
      }
      /** Leave the path editor without changing the listed directory. */
      const cancelEditingFilePath = () => {
        setEditingFilePath(false)
        setFilePathDraft('')
        setFilePathError('')
      }
      /** Navigate the picker to a directly typed full path (folder or file). */
      const applyFilePath = async () => {
        const next = filePathDraft.trim()
        if (next === '' || filePathBusy) return
        setFilePathBusy(true)
        setFilePathError('')
        try {
          const failure = await loadFileEntries(next)
          if (failure === null) {
            setEditingFilePath(false)
            setFilePathDraft('')
          } else {
            // Keep the input open with the host's reason beside it.
            setFilePathError(failure)
          }
        } finally {
          setFilePathBusy(false)
        }
      }
      const openFilePicker = async () => {
        const input = commandRef.current
        if (input !== null && (document.activeElement === input || commandSelectionRef.current !== null)) {
          commandSelectionRef.current = { start: input.selectionStart, end: input.selectionEnd }
        }
        setFilePickerOpen(true)
        setFileListing(null)
        setFileSelected(null)
        setFileError('')
        setEditingFilePath(false)
        setFilePathDraft('')
        setFilePathError('')
        const startPath = value.cwd.trim() === '' ? undefined : value.cwd.trim()
        await loadFileEntries(startPath)
      }
      const closeFilePicker = () => {
        fileRequestRef.current += 1
        setFilePickerOpen(false)
        setFileLoading(false)
        setFileError('')
        setEditingFilePath(false)
        setFilePathDraft('')
        setFilePathError('')
        setFilePathBusy(false)
      }
      const confirmFilePicker = () => {
        const pickedEntry = fileSelected !== null
          ? (fileListing?.entries ?? []).find(entry => entry.path === fileSelected)
          : undefined
        const picked = fileSelected ?? fileListing?.path
        if (typeof picked !== 'string' || picked === '') return
        insertCommandPath(picked, pickedEntry?.relativePath ?? fileListing?.relativePath)
        closeFilePicker()
      }
      const loadListing = async (path) => {
        if (typeof browse?.directoryList !== 'function') {
          setBrowseError(t('exec.error.browse'))
          return
        }
        setBrowseLoading(true)
        setBrowseError('')
        try {
          setListing(await browse.directoryList(path, workspaceId))
        } catch (error) {
          setBrowseError(error instanceof Error ? error.message : String(error))
        } finally {
          setBrowseLoading(false)
        }
      }
      const parentCrumb = listing !== null && Array.isArray(listing.crumbs) && listing.crumbs.length > 1
        ? listing.crumbs[listing.crumbs.length - 2]
        : undefined
      const fileParentCrumb = fileListing !== null && Array.isArray(fileListing.crumbs) && fileListing.crumbs.length > 1
        ? fileListing.crumbs[fileListing.crumbs.length - 2]
        : undefined
      /** Stable listing call for the shipped in-app directory dialog. */
      const listDirectoryForDialog = useCallback((path) => browse.directoryList(
        path === undefined ? browseStartRef.current : path, workspaceId,
      ), [browse, workspaceId])
      /** Stable creation call for the shipped in-app directory dialog. */
      const createDirectoryForDialog = useCallback((path, name) => browse.directoryCreate(path, name), [browse])
      /** Open the in-app directory browser (the shipped dialog, never an OS chooser). */
      const openDirectoryBrowser = () => {
        if (browseBusy) return
        const cwd = value.cwd.trim()
        browseStartRef.current = cwd === '' ? undefined : cwd
        setBrowseError('')
        setBrowserOpen(true)
        // The shipped factory loads its own first level; priming here keeps
        // the local fallback (when the factory is not registered) usable too.
        setListing(null)
        void loadListing(browseStartRef.current)
      }
      const closeDirectoryBrowser = () => {
        setBrowserOpen(false)
        setBrowseError('')
      }
      /** Accept the picked directory, preferring its Workspace-relative form. */
      const acceptDirectory = (path) => {
        onChange({
          ...value,
          cwd: listing !== null && path === listing.path && typeof listing.relativePath === 'string'
            ? listing.relativePath
            : path,
        })
        setBrowserOpen(false)
      }
      const fallbackDirectoryBrowser = browserOpen
        ? h(Modal, {
          key: 'browser',
          open: true,
          title: t('exec.browse.title'),
          closeLabel: t('close'),
          onClose: closeDirectoryBrowser,
          className: 'wsm-dialog',
          contentClassName: 'wsm-dialogContent',
          footer: [
            h(Button, {
              key: 'cancel',
              variant: 'outline',
              onClick: closeDirectoryBrowser,
            }, t('cancel')),
            h(Button, {
              key: 'pick',
              variant: 'primary',
              disabled: listing === null,
              onClick: () => { if (listing !== null) acceptDirectory(listing.path) },
            }, t('exec.browse.pick')),
          ],
        }, h('div', { className: 'wsm-form' }, [
          h(PathText, { key: 'path', as: 'div', className: 'wsm-hint', text: listing?.path ?? value.cwd }),
          browseError === ''
            ? null
            : h('div', { key: 'error', className: 'wsm-fieldError', role: 'alert' }, t('exec.browse.error', { message: browseError })),
          browseLoading
            ? h('div', { key: 'loading', className: 'wsm-hint' }, t('exec.browse.loading'))
            : h('div', { key: 'list', className: 'wsm-pickList wsm-dirList' }, [
              parentCrumb === undefined
                ? null
                : h('button', {
                  key: 'up',
                  type: 'button',
                  className: 'wsm-pickRow',
                  onClick: () => { void loadListing(parentCrumb.path) },
                }, t('exec.browse.up')),
              ...((listing?.entries ?? []).map(entry => h('button', {
                key: entry.path,
                type: 'button',
                className: 'wsm-pickRow',
                title: entry.path,
                onClick: () => { void loadListing(entry.path) },
              }, h('span', { className: 'wsm-pickTitle' }, entry.name)))),
              listing !== null && (listing.entries ?? []).length === 0
                ? h('div', { key: 'empty', className: 'wsm-hint' }, t('exec.browse.empty'))
                : null,
            ]),
        ]))
        : null
      const directoryBrowser = typeof renderFactorySlot === 'function'
        ? renderFactorySlot('directory.browser.dialog', {
          open: browserOpen,
          busy: browseBusy,
          listDirectory: listDirectoryForDialog,
          createDirectory: createDirectoryForDialog,
          onOpen: acceptDirectory,
          onClose: closeDirectoryBrowser,
        }, { fallback: fallbackDirectoryBrowser })
        : fallbackDirectoryBrowser
      return [
        h('div', { key: 'name', className: 'wsm-field' }, [
          h('label', { key: 'label', className: 'wsm-fieldLabel', htmlFor: fieldId('name') }, t('exec.name')),
          h('input', {
            key: 'input',
            id: fieldId('name'),
            className: 'wsm-input',
            type: 'text',
            value: value.name,
            spellCheck: false,
            autoComplete: 'off',
            'aria-required': 'true',
            'data-modal-autofocus': '',
            onChange: (event) => { onChange({ ...value, name: event.target.value }) },
            onKeyDown: enterSubmits,
          }),
        ]),
        h('div', { key: 'command', className: 'wsm-field' }, [
          h('div', { key: 'head', className: 'wsm-fieldHead' }, [
            h('label', { key: 'label', className: 'wsm-fieldLabel', htmlFor: fieldId('command') }, t('exec.command')),
            h('span', { key: 'hint', className: 'wsm-fieldHint' }, t('exec.command.hint')),
            h(Button, {
              key: 'insert',
              variant: 'outline',
              size: 'sm',
              className: 'wsm-insertFile',
              icon: h(IconDeliverDocRegular, { size: 14 }),
              // Keep the textarea focused (and its caret intact) while the
              // picker opens; the click still fires.
              onMouseDown: (event) => { event.preventDefault() },
              onClick: () => { void openFilePicker() },
            }, t('exec.insertFile')),
          ]),
          h('textarea', {
            key: 'input',
            ref: commandRef,
            id: fieldId('command'),
            className: 'wsm-textarea wsm-mono',
            value: value.command,
            rows: 3,
            placeholder: t('exec.command.placeholder'),
            spellCheck: false,
            'aria-required': 'true',
            onSelect: rememberCommandSelection,
            onChange: (event) => { onChange({ ...value, command: event.target.value }) },
          }),
        ]),
        h('div', { key: 'cwd', className: 'wsm-field wsm-cwdField' }, [
          h('label', { key: 'label', className: 'wsm-fieldLabel', htmlFor: fieldId('cwd') }, t('exec.cwd')),
          h('div', { key: 'row', className: 'wsm-cwdRow' }, [
            h(PathInput, {
              key: 'input',
              id: fieldId('cwd'),
              className: 'wsm-input',
              value: value.cwd,
              spellCheck: false,
              autoComplete: 'off',
              placeholder: t('exec.cwd.placeholder'),
              onChange: (event) => { onChange({ ...value, cwd: event.target.value }) },
              onKeyDown: enterSubmits,
            }),
            h(Button, {
              key: 'browse',
              variant: 'outline',
              size: 'md',
              className: 'wsm-cwdBrowse',
              disabled: browseBusy,
              onClick: openDirectoryBrowser,
            }, t('exec.browse')),
          ]),
        ]),
        h('div', { key: 'mode', className: 'wsm-field' }, [
          h('label', { key: 'label', className: 'wsm-fieldLabel', htmlFor: fieldId('mode') }, t('exec.mode')),
          h('select', {
            key: 'select',
            id: fieldId('mode'),
            className: 'wsm-select',
            value: value.mode,
            onChange: (event) => { onChange({ ...value, mode: event.target.value }) },
          }, EXEC_MODES.map(mode => h('option', {
            key: mode,
            value: mode,
          }, t(execModeLabel(mode))))),
          h('div', { key: 'hint', className: 'wsm-hint' },
            t(execModeHint(value.mode))),
        ]),
        directoryBrowser,
        filePickerOpen
          ? h(Modal, {
            key: 'filePicker',
            open: true,
            title: t('exec.insertFile.title'),
            closeLabel: t('close'),
            onClose: closeFilePicker,
            className: 'wsm-dialog',
            contentClassName: 'wsm-dialogContent',
            footer: [
              h(Button, {
                key: 'cancel',
                variant: 'outline',
                onClick: closeFilePicker,
              }, t('cancel')),
              h(Button, {
                key: 'pick',
                variant: 'primary',
                disabled: fileLoading || (fileSelected === null && fileListing === null),
                onClick: confirmFilePicker,
              }, t('exec.insertFile.confirm')),
            ],
          }, h('div', { className: 'wsm-form' }, [
            editingFilePath
              ? h('div', { key: 'pathEdit', className: 'wsm-pathRow' }, [
                h(PathInput, {
                  key: 'input',
                  className: 'wsm-input wsm-mono wsm-pathInput',
                  value: filePathDraft,
                  spellCheck: false,
                  autoComplete: 'off',
                  'aria-label': t('exec.insertFile.pathInputAria'),
                  'data-modal-autofocus': '',
                  disabled: filePathBusy,
                  onChange: (event) => { setFilePathDraft(event.target.value) },
                  onKeyDown: (event) => {
                    if (event.nativeEvent?.isComposing === true || event.keyCode === 229) return
                    if (event.key === 'Enter') {
                      event.preventDefault()
                      void applyFilePath()
                    } else if (event.key === 'Escape') {
                      event.preventDefault()
                      event.stopPropagation()
                      cancelEditingFilePath()
                    }
                  },
                }),
                h(Button, {
                  key: 'go',
                  variant: 'primary',
                  size: 'md',
                  className: 'wsm-cwdBrowse',
                  disabled: filePathBusy || filePathDraft.trim() === '',
                  onClick: () => { void applyFilePath() },
                }, t('exec.insertFile.pathGo')),
              ])
              : h(PathText, {
                key: 'path',
                as: 'button',
                type: 'button',
                className: 'wsm-pathButton wsm-hint',
                text: fileListing?.path ?? value.cwd,
                title: t('exec.insertFile.pathEditTitle'),
                'aria-label': t('exec.insertFile.pathEditTitle'),
                onClick: startEditingFilePath,
              }),
            filePathError === ''
              ? null
              : h('div', { key: 'pathError', className: 'wsm-fieldError', role: 'alert' }, filePathError),
            h('div', { key: 'hint', className: 'wsm-hint' }, t('exec.insertFile.hint')),
            fileError === ''
              ? null
              : h('div', { key: 'error', className: 'wsm-fieldError', role: 'alert' }, t('exec.browse.error', { message: fileError })),
            fileLoading
              ? h('div', { key: 'loading', className: 'wsm-hint' }, t('exec.browse.loading'))
              : h('div', { key: 'list', className: 'wsm-pickList wsm-dirList' }, [
                fileParentCrumb === undefined
                  ? null
                  : h('button', {
                    key: 'up',
                    type: 'button',
                    className: 'wsm-pickRow',
                    onClick: () => { void loadFileEntries(fileParentCrumb.path) },
                  }, t('exec.browse.up')),
                ...((fileListing?.entries ?? [])
                  .filter(entry => fileShowHidden || !entry.hidden)
                  .map(entry => h('button', {
                    key: entry.path,
                    type: 'button',
                    className: 'wsm-pickRow',
                    title: entry.path,
                    'data-selected': entry.kind === 'file' && fileSelected === entry.path ? 'true' : undefined,
                    onClick: () => {
                      if (entry.kind === 'directory') {
                        void loadFileEntries(entry.path)
                        return
                      }
                      setFileSelected(entry.path)
                    },
                    onDoubleClick: () => {
                      if (entry.kind === 'file') {
                        insertCommandPath(entry.path, entry.relativePath)
                        closeFilePicker()
                      }
                    },
                  }, [
                    h('span', { key: 'icon', className: 'wsm-pickIcon' },
                      entry.kind === 'directory'
                        ? h(IconFolderOpenRegular, { size: 14 })
                        : h(IconDeliverDocRegular, { size: 14 })),
                    h('span', { key: 'name', className: 'wsm-pickTitle' }, entry.name),
                  ]))),
                fileListing !== null && (fileListing.entries ?? []).every(entry => fileShowHidden || !entry.hidden)
                  ? h('div', { key: 'empty', className: 'wsm-hint' }, t('exec.insertFile.empty'))
                  : null,
              ]),
            h('label', { key: 'hidden', className: 'wsm-checkRow' }, [
              h('input', {
                key: 'checkbox',
                type: 'checkbox',
                checked: fileShowHidden,
                onChange: (event) => { setFileShowHidden(event.target.checked) },
              }),
              h('span', { key: 'text' }, t('exec.insertFile.showHidden')),
            ]),
            fileSelected === null
              ? null
              : h('div', { key: 'selected', className: 'wsm-selectedPath wsm-hint' }, [
                h('span', { key: 'label', className: 'wsm-selectedLabel' }, t('exec.insertFile.selectedPrefix')),
                h(PathText, { key: 'path', text: fileSelected }),
              ]),
          ]))
          : null,
      ]
    }

    /** Create, edit, or delete one execution configuration. */
    function ExecutionEditorDialog({ request, useGroups, actions, t, browse, renderFactorySlot }) {
      const state = useGroups(current => current)
      const target = request.executionId === undefined
        ? undefined
        : (state.executions ?? []).find(entry => entry.id === request.executionId)
      const [draft, setDraft] = useState(() => ({
        ...executionDraft(request.kind === 'execution.edit' ? target : undefined),
        cwd: request.kind === 'execution.create' ? (request.cwd ?? '') : (target?.cwd ?? ''),
      }))
      const nonce = request?.nonce
      useEffect(() => {
        if (request === null || request === undefined) return
        setDraft({
          ...executionDraft(request.kind === 'execution.edit' ? target : undefined),
          cwd: request.kind === 'execution.create' ? (request.cwd ?? '') : (target?.cwd ?? ''),
        })
        // A new request resets all fields; later edits are the user's.
        // eslint-disable-next-line react-hooks/exhaustive-deps
      }, [nonce])
      if (target === undefined && request.kind !== 'execution.create') return null
      if (request.kind === 'execution.delete') {
        return h(Modal, {
          open: true,
          tone: 'warning',
          title: t('exec.delete.title'),
          description: t('exec.delete.description'),
          closeLabel: t('close'),
          onClose: actions.closeDialog,
          className: 'wsm-dialog',
          contentClassName: 'wsm-dialogContent',
          footer: [
            h(Button, { key: 'cancel', variant: 'outline', 'data-modal-autofocus': '', onClick: actions.closeDialog }, t('cancel')),
            h(Button, {
              key: 'ok',
              variant: 'outline',
              className: 'wsm-dangerButton',
              onClick: () => {
                void actions.deleteExecution({
                  ...target,
                  ...(request.returnToManage === true && request.manage !== undefined
                    ? { returnToManage: true, manage: request.manage }
                    : {}),
                })
              },
            }, t('exec.delete')),
          ],
        }, h('div', { className: 'wsm-form' }, h('div', { className: 'wsm-confirmName' }, target.name)))
      }
      const ready = draft.name.trim() !== '' && draft.command.trim() !== ''
      const submit = () => {
        if (!ready) return
        const payload = {
          name: draft.name.trim(),
          command: draft.command.trim(),
          cwd: draft.cwd.trim(),
          mode: draft.mode,
        }
        if (request.kind === 'execution.create') {
          void actions.createExecution({
            workspaceId: request.workspaceId,
            groupId: request.groupId,
            ...payload,
            ...(request.returnToManage === true
              ? { returnToManage: true, workspaceTitle: request.workspaceTitle, manage: request.manage }
              : {}),
          })
        } else {
          void actions.editExecution(target.id, {
            ...payload,
            ...(request.returnToManage === true && request.manage !== undefined
              ? { returnToManage: true, manage: request.manage }
              : {}),
          })
        }
      }
      const submitRef = { current: submit }
      return h(Modal, {
        open: true,
        title: request.kind === 'execution.create' ? t('exec.create.title') : t('exec.edit.title'),
        closeLabel: t('close'),
        onClose: actions.closeDialog,
        className: 'wsm-dialog',
        contentClassName: 'wsm-dialogContent',
        footer: [
          h(Button, { key: 'cancel', variant: 'outline', onClick: actions.closeDialog }, t('cancel')),
          h(Button, {
            key: 'ok',
            variant: 'primary',
            disabled: !ready,
            onClick: submit,
          }, request.kind === 'execution.create' ? t('create') : t('save')),
        ],
      }, h('div', { className: 'wsm-form' }, h(ExecutionFields, {
        value: draft,
        onChange: setDraft,
        t,
        browse,
        submitRef,
        renderFactorySlot,
        workspaceId: request.workspaceId,
      })))
    }

    /** Manage a Workspace's own executions, or those of one group. */
    function ExecutionManagerDialog({ request, useGroups, actions, t }) {
      const state = useGroups(current => current)
      const executions = (state.executions ?? []).filter(entry => entry.workspaceId === request.workspaceId
        && (request.groupId === undefined ? entry.groupId === undefined : entry.groupId === request.groupId))
      // A version mismatch makes every stored execution inert until upgrade:
      // the rows stay visible so the user sees what exists, under a banner.
      const degraded = (state.executionsDropped ?? 0) > 0
      /** Full path of one group, for labels in the Workspace-wide manager. */
      const groupPathOf = (groupId) => {
        if (groupId === undefined) return ''
        const byId = new Map((state.groups ?? []).map(group => [group.id, group]))
        const parts = []
        const seen = new Set()
        let cursor = byId.get(groupId)
        while (cursor !== undefined && !seen.has(cursor.id)) {
          seen.add(cursor.id)
          parts.unshift(cursor.name)
          cursor = cursor.parentId === undefined ? undefined : byId.get(cursor.parentId)
        }
        return parts.join(' / ')
      }
      const scopeTitle = request.groupId === undefined
        ? (request.workspaceTitle ?? '')
        : groupPathOf(request.groupId)
      const create = () => {
        actions.openDialog({
          kind: 'execution.create',
          workspaceId: request.workspaceId,
          groupId: request.groupId,
          cwd: request.cwd,
          returnToManage: true,
          workspaceTitle: request.workspaceTitle,
        })
      }
      return h(Modal, {
        open: true,
        title: t('exec.manage.title'),
        description: request.groupId === undefined
          ? t('execMenu.workspaceHeader', { name: scopeTitle })
          : t('execMenu.groupHeader', { name: scopeTitle }),
        closeLabel: t('close'),
        onClose: actions.closeDialog,
        className: 'wsm-dialog',
        contentClassName: 'wsm-dialogContent',
        footer: [
          h(Button, { key: 'new', variant: 'primary', onClick: create }, t('exec.add')),
          h(Button, { key: 'close', variant: 'outline', onClick: actions.closeDialog }, t('close')),
        ],
      }, h('div', { className: 'wsm-form' },
        degraded ? h('div', { className: 'wsm-degradedBanner' }, t('exec.degraded.notice', {
          n: state.executionsDropped,
          version: state.minReadVersion ?? '',
        })) : null,
        executions.length === 0
          ? h('div', { className: 'wsm-hint' }, t('exec.empty'))
          : h('div', { className: 'wsm-pickList' }, executions.map(execution => h('div', {
            key: execution.id,
            className: 'wsm-execRow',
          }, [
            h('div', { key: 'main', className: 'wsm-execMain' }, [
              h('div', { key: 'name', className: 'wsm-execName' }, execution.name),
              h('div', { key: 'meta', className: 'wsm-execMeta' }, [
                h('span', { key: 'mode', className: 'wsm-execBadge' },
                  t(execModeLabel(execution.mode))),
                execution.groupId === undefined
                  ? null
                  : h('span', { key: 'group', className: 'wsm-execBadge' }, groupPathOf(execution.groupId)),
                h(PathText, {
                  key: 'cwd',
                  className: 'wsm-execCwd',
                  text: execution.cwd.trim() === '' ? t('exec.cwd.workspace') : execution.cwd,
                  'data-align': 'right',
                }),
              ]),
              h('div', { key: 'command', className: 'wsm-execCommand', title: execution.command }, execution.command),
            ]),
            h('div', { key: 'actions', className: 'wsm-execActions' }, [
              h(Button, {
                key: 'run',
                variant: 'ghost',
                size: 'sm',
                // Unreadable records must not run: the list is incomplete
                // and a command's shape may be newer than this build reads.
                disabled: degraded,
                onClick: () => { actions.runExecution(execution) },
              }, t('exec.run')),
              h(Button, {
                key: 'edit',
                variant: 'ghost',
                size: 'sm',
                onClick: () => {
                  actions.openDialog({
                    kind: 'execution.edit',
                    executionId: execution.id,
                    returnToManage: true,
                    manage: {
                      workspaceId: request.workspaceId,
                      groupId: request.groupId,
                      workspaceTitle: request.workspaceTitle,
                      cwd: request.cwd,
                    },
                  })
                },
              }, t('exec.edit')),
              h(Button, {
                key: 'delete',
                variant: 'ghost',
                size: 'sm',
                className: 'wsm-dangerButton',
                onClick: () => {
                  actions.openDialog({
                    kind: 'execution.delete',
                    executionId: execution.id,
                    returnToManage: true,
                    manage: {
                      workspaceId: request.workspaceId,
                      groupId: request.groupId,
                      workspaceTitle: request.workspaceTitle,
                      cwd: request.cwd,
                    },
                  })
                },
              }, t('exec.delete')),
            ]),
          ]))))
      )
    }

    /** The frame-wide transient notice. */
    function Notice({ useNotice, dismiss }) {
      const notice = useNotice(value => value)
      if (notice === null || notice === undefined) return null
      return h(Toast, { key: notice.seq, text: notice.text, onDone: dismiss })
    }

    /**
     * Crash containment for the topic host, including the portal itself: the
     * slot runner would retire a crashed entry for the rest of the page and
     * leave the native body hidden behind an empty seat. Catching here lets
     * the host switch back to the shipped "WorkSpace" view, keep the entry
     * alive, and still leave the exact stack in the page console.
     */
    class TopicGuard extends React.Component {
      constructor(props) {
        super(props)
        this.state = { failed: false }
      }

      static getDerivedStateFromError() {
        return { failed: true }
      }

      componentDidCatch(error, info) {
        // Distinct prefix: findable in a busy console with Cmd-F "wsm".
        console.error('[wsm] 神奇分组渲染崩溃：', error, info?.componentStack ?? '')
        this.props.onCrash?.(error instanceof Error ? error.message : String(error))
      }

      render() {
        if (this.state.failed) return null
        return this.props.children
      }
    }

    /**
     * The portal step, kept in its own component inside the guard so a failure
     * to render into the shipped list seat is caught like any other topic-view
     * crash instead of taking down the host entry.
     */
    function TopicPortal({ target, children }) {
      return ReactDOM.createPortal(children, target)
    }

    /* ------------------------------------------------------ topic view */

    /**
     * Relative timestamp like the shipped rows' time label. The shared
     * `relativeTime` returns `{ unit, n }`, not text, so it is mapped through
     * this dictionary's `time.*` keys here (the shipped sidebar does the same
     * with its own dictionary; the plugin's namespace has no `time.*` rows to
     * inherit). Rendering the object itself is React error #31.
     */
    function relativeLabel(at, now, t) {
      if (!Number.isFinite(at)) return undefined
      const { unit, n } = relativeTime(at, now)
      return unit === 'now' ? t('time.now') : t(`time.${unit}`, { n })
    }

    /** Merge timestamps without moving a row backwards. */
    function mergeSessionEventTimes(previous, times) {
      if (times === null || typeof times !== 'object') return previous
      let changed = false
      const next = { ...previous }
      for (const [sessionId, time] of Object.entries(times)) {
        if (!Number.isFinite(time)) continue
        if (Number.isFinite(next[sessionId]) && next[sessionId] >= time) continue
        next[sessionId] = time
        changed = true
      }
      return changed ? next : previous
    }

    /**
     * Merge one Host answer over the known abnormal-termination marks.
     *
     * The answer is authoritative for the Sessions it was asked about: a
     * Session the Host no longer reports as cut off — because a new turn
     * superseded the interruption, or because the user dismissed it — leaves
     * the table, so a mark can never outlive the fact it stands for. Sessions
     * this answer did not cover keep their mark, so a single-Session refresh
     * cannot drop the rest of the sidebar's marks. An acknowledgement this
     * browser already knows wins over an answer that was still in flight when
     * the user dismissed the mark, so a dismissed logo does not flicker back
     * for one poll; a later interruption carries a higher seq and shows again.
     * @param {Record<string, number>} previous - marks currently shown.
     * @param {readonly string[]} sessionIds - Sessions the answer covers.
     * @param {unknown} marks - the Host's `interrupted` table, id → boundary seq.
     * @param {Record<string, number>} dismissed - id → highest acknowledged seq.
     * @returns {Record<string, number>} the next table, or `previous` when nothing changed.
     */
    function mergeInterruptedMarks(previous, sessionIds, marks, dismissed) {
      const known = typeof previous === 'object' && previous !== null ? previous : {}
      // A non-table answer is no answer at all: an older Host or a garbled
      // response must never clear every mark.
      if (typeof marks !== 'object' || marks === null) return previous
      const answer = marks
      const floors = typeof dismissed === 'object' && dismissed !== null ? dismissed : {}
      const next = { ...known }
      let changed = false
      for (const sessionId of sessionIds) {
        const seq = answer[sessionId]
        const marked = typeof seq === 'number' && Number.isSafeInteger(seq) && seq >= 0
          && (floors[sessionId] ?? -1) < seq
        if (marked) {
          if (next[sessionId] === seq) continue
          next[sessionId] = seq
          changed = true
        } else if (sessionId in next) {
          delete next[sessionId]
          changed = true
        }
      }
      return changed ? next : previous
    }

    /**
     * The abnormal-termination marks the Host reports, plus the user's
     * acknowledgements. The marks are derived from each Session's log, so this
     * source stores nothing but the dismissal floors; the Host writes the
     * acknowledgement itself before `dismiss` resolves.
     */
    function createInterruptedSource() {
      const store = createStore({})
      /** sessionId → highest acknowledged boundary seq. */
      let acknowledged = {}
      return {
        store,
        /** Apply one Host answer about the given Sessions. */
        apply(sessionIds, marks) {
          const previous = store.getSnapshot()
          const next = mergeInterruptedMarks(previous, sessionIds, marks, acknowledged)
          if (next !== previous) store.set(next)
        },
        /** Whether one Session is currently marked. */
        isMarked(sessionId) { return store.getSnapshot()[sessionId] !== undefined },
        /** The boundary seq the Host reported for one marked Session. */
        seqOf(sessionId) { return store.getSnapshot()[sessionId] },
        /**
         * Dismiss one mark. The Host persists the acknowledgement first, so a
         * failed write leaves the mark exactly where it was.
         */
        async dismiss(sessionId, seq) {
          await call('dismissInterrupted', { sessionId, seq })
          acknowledged = { ...acknowledged, [sessionId]: Math.max(acknowledged[sessionId] ?? -1, seq) }
          const current = store.getSnapshot()
          const marked = current[sessionId]
          if (marked === undefined || marked > seq) return
          const next = { ...current }
          delete next[sessionId]
          store.set(next)
        },
      }
    }

    function TopicTime({ at, now, t }) {
      const label = relativeLabel(at, now, t)
      if (label === undefined) return null
      return h('span', { className: 'wsm-topicTime', 'aria-hidden': 'true' }, label)
    }

    /**
     * The abnormal-termination logo: a filled disc with an exclamation mark cut
     * out of it, drawn in one path with `evenodd` so the whole glyph carries
     * the single error color and needs no second (background) color to stay
     * legible in either theme.
     * @param {object} props - `size` in px, the accessible `label`, and the hover `hint`.
     * @returns the glyph element.
     */
    function InterruptedLogo({ size = 14, label, hint }) {
      return h('span', {
        className: 'wsm-topicInterrupted',
        role: 'img',
        'aria-label': label,
        title: hint ?? label,
      }, h('svg', {
        width: size,
        height: size,
        viewBox: '0 0 16 16',
        fill: 'currentColor',
        fillRule: 'evenodd',
        'aria-hidden': 'true',
      }, h('path', {
        d: 'M8 1a7 7 0 1 0 0 14A7 7 0 0 0 8 1ZM7.2 4.4h1.6v4.4a.8.8 0 0 1-1.6 0ZM8 10.6a.95.95 0 1 0 0 1.9.95.95 0 0 0 0-1.9Z',
      })))
    }

    const TOPIC_INDICATOR_PRIORITY = { running: 1, unread: 2, failed: 3, pending: 4, critical: 5 }

    /**
     * A Session's sole status light. Attention states win: a critical
     * migration-required format is red; a Session awaiting the user's
     * decision and an unread execution error are yellow, with the decision
     * outranking every other attention state except critical. An unread
     * completion is green. A running Session with no attention state shows
     * the spinning "ongoing" glyph so the user can see at a glance which rows
     * are still working. Read, idle Sessions show nothing.
     * @returns {'critical'|'failed'|'pending'|'unread'|'running'|null}
     */
    function topicSessionIndicator(row) {
      if (row.critical) return 'critical'
      if (row.pending) return 'pending'
      if (row.unread && row.failed) return 'failed'
      if (row.unread) return 'unread'
      if (row.running) return 'running'
      return null
    }

    /** Highest-priority light hidden inside a folded group's subtree. */
    function strongestTopicIndicator(indicators) {
      let strongest = null
      for (const indicator of indicators) {
        if ((TOPIC_INDICATOR_PRIORITY[indicator] ?? 0) > (TOPIC_INDICATOR_PRIORITY[strongest] ?? 0)) {
          strongest = indicator
        }
      }
      return strongest
    }

    /** StateDot color and localized accessible label for one Session light. */
    function topicSessionStatus(indicator, t) {
      if (indicator === 'critical') return { state: 'error', label: t('topic.status.critical') }
      if (indicator === 'failed') return { state: 'warning', label: t('topic.status.failed') }
      if (indicator === 'pending') return { state: 'warning', label: t('topic.status.pending') }
      if (indicator === 'unread') return { state: 'done', label: t('topic.status.unread') }
      if (indicator === 'running') return { state: 'ongoing', label: t('topic.status.running') }
      return null
    }

    /**
     * Show the blank rows plus the first `watermark` non-blank rows, in list
     * order — the shipped browser's folding rule.
     */
    function topicWatermarkRows(sessionIds, watermark, isBlank) {
      const rows = []
      const hidden = []
      let count = 0
      for (const sessionId of sessionIds) {
        if (isBlank(sessionId)) {
          rows.push(sessionId)
          continue
        }
        count += 1
        if (count <= watermark) rows.push(sessionId)
        else hidden.push(sessionId)
      }
      return { rows, hidden }
    }

    /**
     * Smallest watermark that covers every attention-bearing Session: running,
     * awaiting the user, or carrying an unread (not yet acknowledged)
     * completion. What is running or awaiting acceptance can never fold away.
     */
    function requiredTopicWatermark(sessionIds, attentionIds, isBlank) {
      let index = 0
      let required = 0
      for (const sessionId of sessionIds) {
        if (isBlank(sessionId)) continue
        index += 1
        if (attentionIds.has(sessionId)) required = index
      }
      return required
    }

    /**
     * Rows a folded list keeps, in list order. The keep is per list: every
     * group's Sessions and every Workspace's ungrouped Sessions own their own
     * TOPIC_SESSION_FOLD_KEEP budget, so no list can spend another list's
     * rows. The first two real Session rows of the list count whether active
     * or inactive; active rows beyond those positions also survive. Blank
     * drafts neither fold nor consume the budget.
     */
    function keptFoldedRows(sessionIds, foldsAway, isBlank) {
      const kept = new Set()
      let remaining = TOPIC_SESSION_FOLD_KEEP
      for (const sessionId of sessionIds) {
        if (isBlank(sessionId)) continue
        if (remaining > 0 || !foldsAway(sessionId)) kept.add(sessionId)
        if (remaining > 0) remaining -= 1
      }
      return kept
    }

    /**
     * Latest update time for a Session row. The native list `updatedAt` only
     * advances with the user's own prompts, so it misses assistant replies,
     * tool calls and other AI-driven activity; `eventUpdatedAt` is the time of
     * the newest committed Session event. The later of the two wins, so an old
     * prompt never hides a fresh AI update. Missing values are ignored.
     */
    function latestSessionUpdate(summaryUpdatedAt, eventUpdatedAt) {
      const values = [summaryUpdatedAt, eventUpdatedAt].filter(Number.isFinite)
      return values.length === 0 ? undefined : Math.max(...values)
    }

    /**
     * Recent Session updates are a hard guard for the inactive-row fold (the
     * per-list "Show less" and its automatic scan), not merely an active sort
     * hint: such a Session row stays visible when its list folds. The guard is
     * row-level only — folding a whole group or Workspace is a container
     * toggle and is never refused because of a recent Session inside it.
     * Exactly ACTIVITY_WINDOW_MS after the latest update the guard expires.
     * Missing timestamps do not invent a recent update.
     */
    function recentlyUpdated(updatedAt, now) {
      return Number.isFinite(updatedAt) && now - updatedAt < ACTIVITY_WINDOW_MS
    }

    /**
     * Where a group row drop lands, from the pointer's vertical offset inside
     * the row: the top and bottom quarters reorder the group before or after
     * the row, while the middle nests it inside the row's group.
     * @param {number} offsetY - pointer offset from the row's top edge.
     * @param {number} height - row height.
     * @returns {'before'|'inside'|'after'} the drop spot.
     */
    function groupDropPosition(offsetY, height) {
      if (!(height > 0)) return 'after'
      const ratio = offsetY / height
      if (ratio < 0.25) return 'before'
      if (ratio > 0.75) return 'after'
      return 'inside'
    }

    /**
     * Where a Workspace row drop lands, from the pointer's vertical offset
     * inside the row: the top half inserts before the row, the bottom half
     * after it.
     * @param {number} offsetY - pointer offset from the row's top edge.
     * @param {number} height - row height.
     * @returns {'before'|'after'} the drop spot.
     */
    function workspaceDropPosition(offsetY, height) {
      if (!(height > 0)) return 'after'
      return offsetY < height / 2 ? 'before' : 'after'
    }

    /**
     * Resolve the Host `insertBefore` anchor for a dragged Workspace among
     * its siblings. `before` inserts before the target; `after` inserts
     * before the target's next sibling (or appends when there is none).
     * Returns null when the gesture would leave the order unchanged.
     * @param {string[]} siblingIds - sibling Workspace ids in display order.
     * @param {string} draggedId - Workspace being dragged.
     * @param {string} targetId - Workspace row under the pointer.
     * @param {'before'|'after'} position - pointer band on the target row.
     * @returns {{anchor: string|undefined}|null} the insertion anchor.
     */
    function workspaceReorderAnchor(siblingIds, draggedId, targetId, position) {
      if (draggedId === targetId) return null
      const sourceIndex = siblingIds.indexOf(draggedId)
      const targetIndex = siblingIds.indexOf(targetId)
      if (sourceIndex === -1 || targetIndex === -1) return null
      const anchor = position === 'before' ? targetId : siblingIds[targetIndex + 1]
      if (anchor === draggedId) return null
      const anchorIndex = anchor === undefined ? siblingIds.length : siblingIds.indexOf(anchor)
      if (anchorIndex === sourceIndex || anchorIndex === sourceIndex + 1) return null
      return { anchor }
    }

    /**
     * Whether one keyboard event is the platform's undo chord: ⌘Z on macOS and
     * Ctrl+Z elsewhere. Nothing else (Shift/Alt, a second modifier, repeats or
     * an event someone already handled) counts, so the handler can sit in the
     * capture phase without stealing unrelated shortcuts.
     * @param {object} event - keydown event.
     * @param {string|undefined} platform - Host `process.platform`, or a browser platform string.
     * @returns {boolean} true for the undo chord only.
     */
    function isUndoShortcut(event, platform) {
      if (event === null || typeof event !== 'object') return false
      if (event.defaultPrevented || event.isComposing || event.repeat) return false
      if (event.altKey || event.shiftKey) return false
      if (event.metaKey === event.ctrlKey) return false
      const mac = platform === 'darwin' || /Mac|iPhone|iPad|iPod/i.test(platform ?? '')
      if (mac ? !event.metaKey : !event.ctrlKey) return false
      const key = typeof event.key === 'string' ? event.key.toLowerCase() : ''
      return key === 'z' || event.code === 'KeyZ'
    }

    /**
     * Whether an event target belongs to a text field or a native modal that
     * owns its own undo: inputs, textareas, contenteditable regions, the
     * terminal screen and dialogs. The global drag undo must leave those
     * alone so typing and terminal programs keep their own ⌘Z / Ctrl+Z.
     * @param {object|undefined} target - keydown event target.
     * @returns {boolean} true when the target handles undo itself.
     */
    function isUndoOwnedByTarget(target) {
      if (target === null || target === undefined || typeof target !== 'object') return false
      const tag = typeof target.tagName === 'string' ? target.tagName.toUpperCase() : ''
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return true
      if (target.isContentEditable === true) return true
      if (typeof target.closest === 'function') {
        if (target.closest('.xterm') !== null) return true
        if (target.closest('[role="dialog"][aria-modal="true"]') !== null) return true
        if (target.closest('[contenteditable="true"]') !== null) return true
      }
      return false
    }

    /**
     * Absolute creation time through the dictionary's date template, the same
     * message-clock pattern the shipped workspace hover card uses (a plain
     * toLocaleString would follow the browser language, not the app locale).
     */
    function createdLabel(iso, t) {
      const at = typeof iso === 'string' ? new Date(iso).getTime() : Number.NaN
      if (!Number.isFinite(at)) return undefined
      const d = new Date(at)
      const pad2 = (v) => String(v).padStart(2, '0')
      const date = t('date.ymd', { y: d.getFullYear(), m: d.getMonth() + 1, d: d.getDate() })
      return t('hover.created', { time: `${date} ${pad2(d.getHours())}:${pad2(d.getMinutes())}` })
    }

    /** POSIX home abbreviation for hover paths, matching the shipped rows' display rule. */
    function abbreviateHomePath(path, home) {
      if (home === undefined || home === '' || path === undefined || path === '') return path
      if (/^[A-Za-z]:[\\/]/.test(path) || /^[A-Za-z]:[\\/]/.test(home)) return path
      const root = home.replace(/\/+$/, '')
      if (root === '' || root === '/') return path
      if (path.replace(/\/+$/, '') === root) return '~'
      if (path.startsWith(`${root}/`)) return `~${path.slice(root.length)}`
      return path
    }

    /** Normalize separators for comparison without interpreting POSIX backslashes as separators. */
    function folderPath(path) {
      const windows = /^[A-Za-z]:[/\\]/.test(path) || path.startsWith('\\\\')
      return (windows ? path.replaceAll('\\', '/') : path).replace(/\/+$/, '')
    }

    /**
     * The nearest registered ancestor folder of one Workspace, excluding the
     * Workspace directory itself — the shipped browser's own rule for its
     * "Workspace tree" grouping. Paths use Host spelling; matching is
     * case-sensitive, like Workspace identity.
     * @param {string} path - Workspace directory.
     * @param {string[]} parents - registered Workspace directory paths.
     * @returns {string|undefined} the owning parent path, or undefined when
     *   no parent contains the Workspace.
     */
    function owningParentFolder(path, parents) {
      const child = folderPath(path)
      let owner
      let length = -1
      for (const parent of parents) {
        const root = folderPath(parent)
        if (root.length > length && child !== root && child.startsWith(`${root}/`)) {
          owner = parent
          length = root.length
        }
      }
      return owner
    }

    /**
     * The accessible label of a Workspace row's Git badge: names the reason
     * the badge is yellow, or simply says the folder is a repository while it
     * is clean. Keeping the selector pure lets the color and the words stay
     * driven by the same flags.
     * @param {{dirty: boolean, unpushed: boolean}} state - Host-reported git state.
     * @param {(key: string) => string} t - dictionary lookup.
     * @returns {string} the badge label.
     */
    /**
     * The Git repository mark: a branch shaped like the familiar fork glyph —
     * a left stem ending in a lower node, with an arc sweeping right and up to
     * an upper node. Drawn inline so the badge does not depend on a UI-primitive
     * icon and keeps the two-node silhouette at 9px.
     * @param {object} props - `size` in px.
     * @returns the glyph element.
     */
    function GitRepoLogo({ size = 14 } = {}) {
      return h('svg', {
        width: size,
        height: size,
        viewBox: '0 0 16 16',
        fill: 'none',
        stroke: 'currentColor',
        strokeWidth: 1.6,
        strokeLinecap: 'round',
        strokeLinejoin: 'round',
        'aria-hidden': 'true',
      }, [
        h('path', { key: 'stem', d: 'M4.4 2.2V10' }),
        h('circle', { key: 'lower', cx: 4.4, cy: 11.6, r: 1.7 }),
        h('path', { key: 'arc', d: 'M6.1 11.6C8.9 11.6 11.6 9.6 11.6 5.8' }),
        h('circle', { key: 'upper', cx: 11.6, cy: 4.1, r: 1.7 }),
      ])
    }

    function gitBadgeLabel(state, t, subject = 'workspace') {
      if (state.dirty && state.unpushed) return t(`topic.${subject}GitDirtyUnpushed`)
      if (state.dirty) return t(`topic.${subject}GitDirty`)
      if (state.unpushed) return t(`topic.${subject}GitUnpushed`)
      return t(`topic.${subject}Git`)
    }

    /**
     * Nest Workspaces the way the shipped "Workspace tree" grouping does: a
     * Workspace whose directory lies inside another registered Workspace's
     * directory becomes that Workspace's child (nearest ancestor wins), so a
     * monorepo root with `apps/web` and `apps/cli` registered shows one tree.
     * A cycle in the stored paths (which `owningParentFolder` cannot form on
     * its own, but a duplicate path can) is broken at the first repeat.
     * @param {Array<{workspaceId: string, path: string}>} workspaces - registered Workspaces in list order.
     * @returns {{ parentOf: (id: string) => string|undefined, childrenOf: (id: string|undefined) => string[], depthOf: (id: string) => number, ancestorsOf: (id: string) => Set<string> }}
     */
    function workspaceTree(workspaces) {
      const idOfPath = new Map()
      for (const workspace of workspaces) {
        // A Workspace without a path has no place in a folder tree; it stays
        // a root rather than taking the view down with it.
        if (typeof workspace.path !== 'string') continue
        // The first registered Workspace owns a duplicated path, exactly like
        // the shipped `keysByPath` map.
        if (!idOfPath.has(workspace.path)) idOfPath.set(workspace.path, workspace.workspaceId)
      }
      const paths = [...idOfPath.keys()]
      const parent = new Map()
      for (const workspace of workspaces) {
        if (typeof workspace.path !== 'string') {
          parent.set(workspace.workspaceId, undefined)
          continue
        }
        const ownerPath = owningParentFolder(workspace.path, paths)
        parent.set(workspace.workspaceId, ownerPath === undefined ? undefined : idOfPath.get(ownerPath))
      }
      // Break cycles a duplicated path could produce (A inside B, B inside A
      // through a shared spelling): walk up from each node and cut at the
      // first repeat by detaching the node that closes the loop.
      for (const [id, firstParent] of parent) {
        if (firstParent === undefined) continue
        const seen = new Set([id])
        let cursor = firstParent
        while (cursor !== undefined && !seen.has(cursor)) {
          seen.add(cursor)
          cursor = parent.get(cursor)
        }
        if (cursor !== undefined) parent.set(id, undefined)
      }
      const children = new Map()
      for (const workspace of workspaces) {
        const key = parent.get(workspace.workspaceId)
        const bucket = children.get(key)
        if (bucket === undefined) children.set(key, [workspace.workspaceId])
        else bucket.push(workspace.workspaceId)
      }
      const depthOf = (id) => {
        let depth = 0
        const seen = new Set()
        for (let cursor = parent.get(id); cursor !== undefined && !seen.has(cursor); cursor = parent.get(cursor)) {
          seen.add(cursor)
          depth += 1
        }
        return depth
      }
      const ancestorsOf = (id) => {
        const ids = new Set()
        for (let cursor = parent.get(id); cursor !== undefined && !ids.has(cursor); cursor = parent.get(cursor)) {
          ids.add(cursor)
        }
        return ids
      }
      return {
        parentOf: (id) => parent.get(id),
        childrenOf: (id) => children.get(id) ?? [],
        depthOf,
        ancestorsOf,
      }
    }

    /**
     * One Workspace header row inside the topic view, built on the same
     * affordances as the shipped rows: the folder-to-triangle hover swap, a
     * hover-revealed action strip (the shared ellipsis menu button, New
     * Session, and — when the Workspace owns executions — a right-aligned
     * execution marker whose single click opens the executions submenu),
     * right-click on the shared workspace menu target, and the shipped
     * hover card. Like the shipped tree's project row, a Workspace whose
     * descendant (a nested child Workspace) holds the viewed Session keeps
     * its active tint even while folded. The row's gesture and its menu
     * button share one opener id, so both mark the same open menu; the
     * execution marker has its own, and either open menu pins the row.
     *
     * A Workspace whose directory roots a Git repository (`gitState`, answered
     * by the Host from the folder's `.git` entry plus Git's own status) carries
     * a tiny branch badge on the folder's top-right corner — the folder stays
     * the folder, a small satellite distinguishes it from plain directories.
     * The badge is blue while the repository is clean and yellow while it has
     * uncommitted work or unpushed commits; its accessible label names the
     * reason so the light is never color-only information.
     */
    function TopicWorkspaceRow({
      workspace, collapsed, containsCurrent, containsCurrentDescendant, onToggle, onCreate,
      newShortcut, home, getTriggerProps, toggleMenu, useOpener, useWorkspaceAccess,
      dropActive, onDragOverTarget, onDragLeave, onDropSession,
      onDragOverGroup, onDropGroup,
      dragging, dropPosition, onDragStart, onDragEnd, onDragOverWorkspace, onDropWorkspace,
      executions, executionsDegraded, executionsMenuOpener, onRunExecutions, gitState, t,
    }) {
      const menuOpener = useId()
      const menuOpen = typeof useOpener === 'function'
        ? useOpener(opener => opener === menuOpener)
        : undefined
      // The executions submenu is a separate popup with its own opener id,
      // so the marker's expanded state and the row's pin stay exact.
      const execMenuOpen = typeof useOpener === 'function' && executionsMenuOpener !== undefined
        ? useOpener(opener => opener === executionsMenuOpener)
        : undefined
      const pinned = menuOpen === true || execMenuOpen === true
      const canCreate = typeof useWorkspaceAccess === 'function'
        ? useWorkspaceAccess(workspace.workspaceId, 'session/create')
        : false
      const canReorder = typeof useWorkspaceAccess === 'function'
        ? useWorkspaceAccess(workspace.workspaceId, 'workspace/insertBefore')
        : false
      const menuTarget = {
        kind: 'workspace',
        value: {
          workspaceId: workspace.workspaceId,
          path: workspace.path,
          displayTitle: workspace.title,
        },
      }
      // Same rule as the shipped project row: the folder turns active when
      // the viewed Session sits in this Workspace's own (expanded) body or
      // anywhere below it through nested child Workspaces.
      const active = containsCurrentDescendant === true || (!collapsed && containsCurrent === true)
      const ownRow = h('div', {
        className: `wsm-topicWorkspaceRow${pinned ? ' wsm-menuOpen' : ''}`,
        'data-current': active ? 'true' : undefined,
        'data-drop-active': dropActive ? 'true' : undefined,
        'data-drop-position': dropPosition,
        'data-dragging': dragging ? 'true' : undefined,
        role: 'treeitem',
        'aria-expanded': !collapsed,
        draggable: canReorder,
        onDragStart: canReorder
          ? (event) => {
            event.stopPropagation()
            event.dataTransfer.effectAllowed = 'move'
            event.dataTransfer.setData(WORKSPACE_DRAG_TYPE, workspace.workspaceId)
            event.dataTransfer.setData('text/plain', workspace.workspaceId)
            onDragStart?.(workspace.workspaceId)
          }
          : undefined,
        onDragEnd: canReorder ? () => { onDragEnd?.() } : undefined,
        onClick: onToggle,
        onDragOver: (event) => {
          if (event.dataTransfer?.types?.includes(SESSION_GROUP_DRAG_TYPE)) {
            event.preventDefault()
            event.dataTransfer.dropEffect = 'move'
            onDragOverTarget?.()
          } else if (event.dataTransfer?.types?.includes(GROUP_DRAG_TYPE)) {
            event.preventDefault()
            event.dataTransfer.dropEffect = 'move'
            onDragOverGroup?.()
          } else if (event.dataTransfer?.types?.includes(WORKSPACE_DRAG_TYPE)) {
            event.preventDefault()
            event.stopPropagation()
            event.dataTransfer.dropEffect = 'move'
            const rect = event.currentTarget.getBoundingClientRect()
            onDragOverWorkspace?.(workspaceDropPosition(event.clientY - rect.top, rect.height))
          }
        },
        onDragLeave: (event) => {
          if (event.currentTarget.contains(event.relatedTarget)) return
          onDragLeave?.()
        },
        onDrop: (event) => {
          if (event.dataTransfer?.types?.includes(SESSION_GROUP_DRAG_TYPE)) {
            event.preventDefault()
            event.stopPropagation()
            onDropSession(event.dataTransfer.getData(SESSION_GROUP_DRAG_TYPE))
          } else if (event.dataTransfer?.types?.includes(GROUP_DRAG_TYPE)) {
            event.preventDefault()
            event.stopPropagation()
            onDropGroup?.(event.dataTransfer.getData(GROUP_DRAG_TYPE))
          } else if (event.dataTransfer?.types?.includes(WORKSPACE_DRAG_TYPE)) {
            event.preventDefault()
            event.stopPropagation()
            const rect = event.currentTarget.getBoundingClientRect()
            onDropWorkspace?.(
              event.dataTransfer.getData(WORKSPACE_DRAG_TYPE),
              workspaceDropPosition(event.clientY - rect.top, rect.height),
            )
          }
        },
        ...getTriggerProps(menuTarget, undefined, menuOpener),
      }, [
        h('span', { key: 'folder', className: 'wsm-topicSlot wsm-topicFolder' }, [
          h(IconFolderOpenRegular, { key: 'glyph', size: 14 }),
        ]),
        h('span', { key: 'chevron', className: 'wsm-topicSlot wsm-topicChevron' },
          h(IconTriangleRightFillRegular, {
            size: 14,
            className: collapsed ? 'wsm-topicArrow' : 'wsm-topicArrow wsm-topicArrowOpen',
          })),
        h('span', { key: 'name', className: 'wsm-topicWorkspaceName' }, workspace.title),
        h('span', {
          key: 'actions',
          className: 'wsm-topicRowActions',
          onClick: (event) => { event.stopPropagation() },
        }, [
          typeof toggleMenu === 'function'
            ? h('button', {
              key: 'menu',
              type: 'button',
              className: 'wsm-topicIconBtn wsm-menuBtn',
              'data-context-menu-trigger': '',
              'aria-label': t('topic.menuAria', { name: workspace.title }),
              'aria-haspopup': 'menu',
              'aria-expanded': menuOpen === true,
              onPointerDown: (event) => { event.stopPropagation() },
              onClick: (event) => {
                event.stopPropagation()
                event.currentTarget.focus({ preventScroll: true })
                const rect = event.currentTarget.getBoundingClientRect()
                toggleMenu(menuOpener, menuTarget, { x: rect.left, y: rect.bottom })
              },
            }, h(IconEllipsisOutlineRegular, { size: 14 }))
            : null,
          // Strip order is …, ▶, +: the execution marker sits between the
          // ellipsis and New Session, so the button that starts a Session
          // always trails. Only a Workspace that owns executions carries the
          // marker; one click opens the executions submenu (never the whole
          // Workspace menu), anchored under the button like the ellipsis. It
          // toggles: a second click on the same marker closes its submenu.
          executions !== undefined && executions.length > 0 && typeof onRunExecutions === 'function'
            ? h(Tooltip, {
                key: 'executions',
                label: executionsDegraded === true
                  ? t('exec.degraded.marker')
                  : t('topic.executionsWorkspace', { name: workspace.title }),
                side: 'bottom', align: 'end', delayMs: 500, portal: true,
              }, h('button', {
                type: 'button',
                className: 'wsm-topicIconBtn wsm-topicExecMarker',
                'data-context-menu-trigger': '',
                'aria-label': executionsDegraded === true
                  ? t('exec.degraded.marker')
                  : t('topic.executionsWorkspace', { name: workspace.title }),
                'aria-haspopup': 'menu',
                'aria-expanded': execMenuOpen === true,
                // A version mismatch makes the control inert: the records
                // behind this list are unreadable until the plugin upgrades.
                disabled: executionsDegraded === true,
                onPointerDown: (event) => { event.stopPropagation() },
                onClick: (event) => {
                  event.stopPropagation()
                  event.currentTarget.focus({ preventScroll: true })
                  const rect = event.currentTarget.getBoundingClientRect()
                  onRunExecutions({ x: rect.left, y: rect.bottom })
                },
              }, h(IconPlayOutlineRegular, { size: 14 })))
            : null,
          canCreate
            ? h(Tooltip, {
                key: 'create',
                label: t('topic.newSession'),
                shortcutKeys: newShortcut?.keys,
                side: 'bottom', align: 'end', delayMs: 500, portal: true,
            }, h('button', {
              type: 'button',
              className: 'wsm-topicIconBtn',
              'aria-keyshortcuts': newShortcut?.aria,
              'aria-label': t('topic.newSessionAria', { name: workspace.title }),
              onClick: (event) => { event.stopPropagation(); onCreate() },
            }, h(IconNewChatOutlineRegular, { size: 14 })))
            : null,
        ]),
        gitState === undefined
          ? null
          : h('span', {
              key: 'git',
              className: 'wsm-topicGitBadge',
              'data-git-warn': gitState.clean ? undefined : 'true',
              role: 'img',
              'aria-label': gitState.label,
              title: gitState.label,
              'data-git-dirty': gitState.dirty ? 'true' : undefined,
              'data-git-unpushed': gitState.unpushed ? 'true' : undefined,
            }, h(GitRepoLogo, { size: 14 })),
      ])
      const created = createdLabel(workspace.createdAt, t)
      return h(HoverCard, {
        anchor: ownRow,
        content: h('div', { className: 'wsm-topicHover' }, [
          h('div', { key: 'title', className: 'wsm-topicHoverTitle' }, workspace.title),
          h(PathText, { key: 'path', as: 'div', className: 'wsm-topicHoverPath', text: abbreviateHomePath(workspace.path, home) }),
          created === undefined ? null : h('div', { key: 'time', className: 'wsm-topicHoverTime' }, created),
        ]),
        openDelayMs: 800,
        grouped: true,
        disabled: pinned,
        copyText: workspace.path,
        copyLabel: t('topic.copy'),
        copiedLabel: t('topic.copied'),
      })
    }

    /**
     * One Session row inside the topic view. The row uses the shared context
     * menu (`getTriggerProps` with a session target), so right-click still
     * offers this plugin's group rows and the shipped session actions.
     */
    function TopicSessionRow({
      row, selected, dragging, onOpen, onDragStart, onDragEnd,
      getTriggerProps, toggleMenu, useOpener, now, t,
    }) {
      const status = topicSessionStatus(topicSessionIndicator(row), t)
      const draggable = row.blank !== true
      // The row's gesture and its menu button share one opener id, exactly
      // like the shipped Session row, so both mark the same open menu.
      const menuOpener = useId()
      const menuOpen = typeof useOpener === 'function'
        ? useOpener(opener => opener === menuOpener)
        : undefined
      const menuTarget = row.blank
        ? undefined
        : { kind: 'session', value: { sessionId: row.id, displayTitle: row.title } }
      return h('div', {
        className: `wsm-topicSessionRow${menuOpen ? ' wsm-menuOpen' : ''}`,
        'data-selected': selected ? 'true' : undefined,
        'data-archived': row.archived ? 'true' : undefined,
        'data-dragging': dragging ? 'true' : undefined,
        role: 'treeitem',
        'aria-selected': selected,
        'aria-description': row.archived ? t('topic.archivedHint') : undefined,
        tabIndex: 0,
        draggable,
     onDragStart: draggable
          ? (event) => {
            event.stopPropagation()
            event.dataTransfer.effectAllowed = 'move'
            event.dataTransfer.setData(SESSION_GROUP_DRAG_TYPE, row.id)
            event.dataTransfer.setData('text/plain', row.id)
            onDragStart?.(row.id)
          }
          : undefined,
        onDragEnd: draggable ? () => { onDragEnd?.() } : undefined,
        onClick: () => { onOpen(row.id) },
        // Right-click, ContextMenu and Shift+F10 come from the shared trigger;
        // Enter/Space activate the row on the table surface, not in an inner
        // control, matching the shipped Session row.
        ...getTriggerProps(menuTarget, {
          onKeyDown: (event) => {
            if (event.target !== event.currentTarget || (event.key !== 'Enter' && event.key !== ' ')) return
            if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return
            event.preventDefault()
            onOpen(row.id)
          },
        }, menuOpener),
      }, [
        h('span', { key: 'slot', className: 'wsm-topicSlot' }, [
          status === null
            ? null
            : h(StateDot, { key: 'dot', state: status.state }),
          status === null
            ? null
            : h('span', { key: 'label', className: 'wsm-visuallyHidden' }, status.label),
        ]),
        h('span', { key: 'title', className: 'wsm-topicTitle' }, row.title),
        // The abnormal-termination logo sits in its own cell between the title
        // and the time, so it never shares the 16px status slot and never
        // shifts the title. It is always visible, unlike the hover strip.
        row.interrupted === true
          ? h(InterruptedLogo, { key: 'interrupted', size: 14, label: t('topic.row.interrupted'), hint: t('topic.row.interruptedHint') })
          : null,
        h(TopicTime, { key: 'time', at: row.updatedAt, now, t }),
        // Hover/focus actions strip: the shipped ellipsis menu button for the
        // same session menu target, with the same size and opener contract.
        menuTarget !== undefined && typeof toggleMenu === 'function'
          ? h('span', {
              key: 'actions',
              className: 'wsm-topicSessionActions',
              onClick: (event) => { event.stopPropagation() },
            }, [
              h('button', {
                key: 'menu',
                type: 'button',
                className: 'wsm-topicIconBtn wsm-menuBtn',
                'data-context-menu-trigger': '',
                'aria-label': t('topic.sessionMenuAria', { name: row.title }),
                'aria-haspopup': 'menu',
                'aria-expanded': menuOpen === true,
                onPointerDown: (event) => { event.stopPropagation() },
                onClick: (event) => {
                  event.stopPropagation()
                  event.currentTarget.focus({ preventScroll: true })
                  const rect = event.currentTarget.getBoundingClientRect()
                  toggleMenu(menuOpener, menuTarget, { x: rect.left, y: rect.bottom })
                },
              }, h(IconEllipsisOutlineRegular, { size: 14 })),
            ])
          : null,
        row.archived
          ? h('span', { key: 'archived', className: 'wsm-topicBadge' }, t('topic.row.archived'))
          : null,
        // Same pinned glyph as the shipped row: a filled pin before the hover
        // actions, always visible, with the shipped tooltip label.
        row.pinned === true && row.archived !== true
          ? h('span', {
              key: 'pinned',
              className: 'wsm-topicPin',
              role: 'img',
              'aria-label': t('topic.row.pinned'),
              title: t('topic.row.pinned'),
            }, h(IconPinFillRegular, { size: 14 }))
          : null,
      ])
    }

    /**
     * Group logo with a filled top layer when that group owns executions.
     * The path geometry matches the shipped layers glyph; only its first
     * (top) path changes, leaving the lower layers and the icon footprint
     * untouched. Groups without executions return the shipped icon itself,
     * retaining its symbol sprite and non-scaling stroke exactly.
     */
    function GroupLogo({ size = 16, hasExecution = false }) {
      if (!hasExecution) return h(IconLayersOutlineRegular, { size })
      const paths = [
        'M8.481371 2.304371 a1.159971 1.159971 0 0 0-.962742 0 L2.547971 4.566371 a.580029 .580029 0 0 0 0 1.0614 l4.9764 2.267829 a1.159971 1.159971 0 0 0 .962829 0 l4.9764-2.262 a.580029 .580029 0 0 0 0-1.0614Z',
        'M2.199971 8 a.580029 .580029 0 0 0 .336429 .527829 l4.987971 2.267742 a1.159971 1.159971 0 0 0 .957 0 l4.9764-2.262 A.580029 .580029 0 0 0 13.800029 8',
        'M2.199971 10.899971 a.580029 .580029 0 0 0 .336429 .527829 l4.987971 2.267829 a1.159971 1.159971 0 0 0 .957 0 l4.9764-2.262 A.580029 .580029 0 0 0 13.800029 10.899971',
      ]
      return h('svg', {
        width: size,
        height: size,
        viewBox: '0 0 16 16',
        fill: 'none',
        stroke: 'currentColor',
        strokeWidth: 1,
        strokeLinecap: 'round',
        strokeLinejoin: 'round',
        'aria-hidden': 'true',
        'data-executions': 'true',
      }, paths.map((d, index) => h('path', {
        key: index,
        d,
        fill: index === 0 ? 'currentColor' : 'none',
        vectorEffect: 'non-scaling-stroke',
      })))
    }

    /**
     * One group row inside a Workspace section: folder glyph, name, and its
     * actions. Expanding toggles the group's persisted flag. While any
     * unread Session in the group's subtree is hidden behind its fold, the
     * layer logo carries the subtree's strongest badge at its top-right. When
     * the group owns executions, the logo's top layer is solid and the hover
     * strip carries an execution marker; a single click opens the group's
     * executions submenu. A configured directory that roots its own Git
     * repository carries the same trailing status badge as a Workspace row.
     */
    function TopicGroupRow({
      group, expanded, containsCurrent, indicator, dropActive, dropPosition, dragging,
      onToggle, onNewSession, onDragStart, onDragEnd,
      onDragOverTarget, onDropSession, onDragOverGroup, onDropGroup, onDragLeave,
      getTriggerProps, menuOpener, useOpener,
      executions, executionsDegraded, executionsMenuOpener, onRunExecutions, gitState, t,
    }) {
      const menuOpen = typeof useOpener === 'function'
        ? useOpener(opener => opener === menuOpener)
        : undefined
      // The executions submenu is a separate popup with its own opener id,
      // so the marker's expanded state and the row's pin stay exact.
      const execMenuOpen = typeof useOpener === 'function' && executionsMenuOpener !== undefined
        ? useOpener(opener => opener === executionsMenuOpener)
        : undefined
      const pinned = menuOpen === true || execMenuOpen === true
      const hasExecution = executions !== undefined && executions.length > 0
      const menuTarget = {
        kind: 'workspace-magic.group',
        value: { groupId: group.id, workspaceId: group.workspaceId },
      }
      // Same strip order as the Workspace row (▶ before +): the execution
      // marker comes first and New Session always trails. Only a group that
      // owns executions carries the marker; one click opens the group's
      // executions submenu (never the whole group menu), anchored under the
      // button like the ellipsis. It toggles: a second click on the same
      // marker closes its submenu.
      const actions = [
        executions !== undefined && executions.length > 0 && typeof onRunExecutions === 'function'
          ? h(Tooltip, {
            key: 'executions',
            label: executionsDegraded === true
              ? t('exec.degraded.marker')
              : t('topic.executionsAria', { name: group.name }),
            side: 'bottom', align: 'end', delayMs: 500, portal: true,
          }, h('button', {
            type: 'button',
            className: 'wsm-topicIconBtn wsm-topicExecMarker',
            'data-context-menu-trigger': '',
            'aria-label': executionsDegraded === true
              ? t('exec.degraded.marker')
              : t('topic.executionsAria', { name: group.name }),
            'aria-haspopup': 'menu',
            'aria-expanded': execMenuOpen === true,
            // A version mismatch makes the control inert: the records
            // behind this list are unreadable until the plugin upgrades.
            disabled: executionsDegraded === true,
            onPointerDown: (event) => { event.stopPropagation() },
            onClick: (event) => {
              event.stopPropagation()
              event.currentTarget.focus({ preventScroll: true })
              const rect = event.currentTarget.getBoundingClientRect()
              onRunExecutions({ x: rect.left, y: rect.bottom })
            },
          }, h(IconPlayOutlineRegular, { size: 14 })))
          : null,
        h(Tooltip, { key: 'new', label: t('topic.groupNew', { name: group.name }), side: 'bottom', align: 'end', delayMs: 500, portal: true },
          h('button', {
            type: 'button',
            className: 'wsm-topicIconBtn',
            'aria-label': t('topic.groupNew', { name: group.name }),
            onClick: (event) => { event.stopPropagation(); onNewSession(group) },
          }, h(IconNewChatOutlineRegular, { size: 14 }))),
      ]
      return h('div', {
        className: `wsm-topicGroupRow${pinned ? ' wsm-menuOpen' : ''}`,
        'data-current': containsCurrent ? 'true' : undefined,
        'data-drop-active': dropActive ? 'true' : undefined,
        'data-drop-position': dropPosition,
        'data-dragging': dragging ? 'true' : undefined,
        draggable: true,
        onDragStart: (event) => {
          event.stopPropagation()
          event.dataTransfer.effectAllowed = 'move'
          event.dataTransfer.setData(GROUP_DRAG_TYPE, group.id)
          event.dataTransfer.setData('text/plain', group.id)
          onDragStart?.(group.id)
        },
        onDragEnd: () => { onDragEnd?.() },
        role: 'treeitem',
        'aria-expanded': expanded,
        onClick: onToggle,
        onDragOver: (event) => {
          if (event.dataTransfer?.types?.includes(SESSION_GROUP_DRAG_TYPE)) {
            event.preventDefault()
            event.dataTransfer.dropEffect = 'move'
            onDragOverTarget?.()
          } else if (event.dataTransfer?.types?.includes(GROUP_DRAG_TYPE)) {
            event.preventDefault()
            event.dataTransfer.dropEffect = 'move'
            const rect = event.currentTarget.getBoundingClientRect()
            const position = groupDropPosition(event.clientY - rect.top, rect.height)
            onDragOverGroup?.(position)
          }
        },
        onDragLeave: (event) => {
          if (event.currentTarget.contains(event.relatedTarget)) return
          onDragLeave?.()
        },
        onDrop: (event) => {
          if (event.dataTransfer?.types?.includes(SESSION_GROUP_DRAG_TYPE)) {
            event.preventDefault()
            event.stopPropagation()
            onDropSession(event.dataTransfer.getData(SESSION_GROUP_DRAG_TYPE))
          } else if (event.dataTransfer?.types?.includes(GROUP_DRAG_TYPE)) {
            event.preventDefault()
            event.stopPropagation()
            const rect = event.currentTarget.getBoundingClientRect()
            const position = groupDropPosition(event.clientY - rect.top, rect.height)
            onDropGroup?.(event.dataTransfer.getData(GROUP_DRAG_TYPE), position)
          }
        },
        ...getTriggerProps(menuTarget, undefined, menuOpener),
      }, [
        // Same cells as the Workspace row: a 16px icon slot that swaps to
        // the expand triangle on hover (one icon at a time, so the name
        // never shifts), then the name. The status badge rides inside the
        // icon slot so it shares the logo's hover swap. A compact single arc
        // communicates a running group without the Session loader's nested
        // track-and-rotor effect or the solid badge's pale halo.
        h('span', { key: 'icon', className: 'wsm-topicSlot wsm-topicGroupIcon' },
          [
            h(GroupLogo, {
              key: 'logo',
              size: 14,
              hasExecution,
            }),
            hasExecution
              ? h('span', { key: 'executions-label', className: 'wsm-visuallyHidden' },
                t('topic.groupHasExecutions'))
              : null,
            indicator === null
              ? null
              : [
                h('span', {
                  key: 'badge', className: `wsm-topicGroupBadge${indicator === 'running' ? ' wsm-topicGroupSpinner' : ''}`,
                  'data-state': indicator, 'aria-hidden': 'true',
                }),
                h('span', { key: 'label', className: 'wsm-visuallyHidden' },
                  t(`topic.group${indicator[0].toUpperCase()}${indicator.slice(1)}`)),
              ],
          ]),
        h('span', {
          key: 'chevron', className: 'wsm-topicChevron',
        }, h(IconTriangleRightFillRegular, {
          size: 14,
          className: expanded ? 'wsm-topicArrow wsm-topicArrowOpen' : 'wsm-topicArrow',
        })),
        h('span', { key: 'name', className: 'wsm-topicGroupName' }, group.name),
        h('span', { key: 'actions', className: 'wsm-topicGroupActions' }, actions),
        gitState === undefined
          ? null
          : h('span', {
              key: 'git',
              className: 'wsm-topicGitBadge',
              'data-git-warn': gitState.clean ? undefined : 'true',
              role: 'img',
              'aria-label': gitState.label,
              title: gitState.label,
              'data-git-dirty': gitState.dirty ? 'true' : undefined,
              'data-git-unpushed': gitState.unpushed ? 'true' : undefined,
            }, h(GitRepoLogo, { size: 14 })),
      ])
    }

    /**
     * Locate the shipped browsing region's list seat while the sidebar is
     * wide, mark its root, and remove the marks when the sidebar folds or the
     * topic view unmounts. The header above the seat is never marked, moved,
     * or replicated.
     */
    function useTopicListArea(active) {
      const [target, setTarget] = useState(null)
      useEffect(() => {
        if (!active) {
          setTarget(null)
          return undefined
        }
        let current = null
        let scheduled = 0
        // The list seat is always mounted, wide or rail — only a wide region
        // draws a native list body inside it. Requiring a non-host child keeps
        // the topic tree from showing in the collapsed rail.
        const nativeBody = (area) => [...area.children].some(child => !child.classList.contains('wsm-topicHost'))
        const find = () => {
          const area = document.querySelector('[data-sidebar-list-area]')
          if (area === null || area.closest('[data-sidebar-scrollport]') === null) return null
          return nativeBody(area) ? area : null
        }
        const scan = () => {
          const next = find()
          if (next === current && (next === null || next.isConnected)) return
          if (current !== null) {
            current.removeAttribute('data-wsm-topic')
            current.parentElement?.removeAttribute('data-wsm-topic-root')
          }
          current = next
          if (current !== null) {
            current.setAttribute('data-wsm-topic', 'true')
            current.parentElement?.setAttribute('data-wsm-topic-root', 'true')
          }
          setTarget(current)
        }
        scan()
        // Body-wide childList notices include chat streaming; coalesce them to
        // one scan per frame so a busy transcript never costs a query per tick.
        const schedule = () => {
          if (scheduled !== 0) return
          scheduled = window.requestAnimationFrame(() => {
            scheduled = 0
            scan()
          })
        }
        const observer = new MutationObserver(schedule)
        observer.observe(document.body, { childList: true, subtree: true })
        return () => {
          observer.disconnect()
          if (scheduled !== 0) window.cancelAnimationFrame(scheduled)
          if (current !== null) {
            current.removeAttribute('data-wsm-topic')
            current.parentElement?.removeAttribute('data-wsm-topic-root')
          }
        }
      }, [active])
      return target
    }

    /**
     * Host of the topic tree, mounted in the frame-wide overlay slot so it
     * survives sidebar re-renders, and portaled into the shipped list seat
     * only while topic mode is on. The native header and its three controls
     * are never replaced.
     */
    function TopicHost({ useMode, useOrder, useContextMenu, useSessions, useWorkspaces, useSessionStatus, useMenuFacts, useHostInfo, usePanelInfo, groups, interrupted, actions, notify, onFallback, t }) {
      const mode = useMode(state => state)
      const orderMode = useOrder(state => state)
      const contextMenu = useContextMenu()
      const menuFacts = useMenuFacts(state => state)
      const home = useHostInfo(info => info.home)
      // A central panel (settings, documents, …) takes the main view off the
      // conversation; the shipped browser then clears its row highlight.
      const readPanelInfo = typeof usePanelInfo === 'function' ? usePanelInfo : () => false
      const panelActive = readPanelInfo(info => info.activePanelId !== null)
      const portalAvailable = typeof ReactDOM?.createPortal === 'function'
      // Without a portal the host must not claim the seat: claiming it would
      // hide the native body while nothing replaces it.
      const target = useTopicListArea(mode === 'topic' && portalAvailable)
      // Without a portal there is no way to render the topic tree, so leave
      // topic mode rather than leaving the shipped body hidden behind it.
      useEffect(() => {
        if (mode !== 'topic' || portalAvailable) return undefined
        onFallback?.()
        return undefined
      }, [mode, portalAvailable, onFallback])
      // The switch must never end in silence: while topic mode is selected but
      // the list seat cannot be claimed — the sidebar is folded to its rail, or
      // the shipped list area renders nothing to replace — say so once per
      // selection. A folded rail is transient and keeps the mode; a missing
      // list seat is not, so switch to the shipped WorkSpace view instead.
      useEffect(() => {
        if (mode !== 'topic') return undefined
        const timer = window.setTimeout(() => {
          if (document.querySelector('[data-wsm-topic]') !== null) return
          const area = document.querySelector('[data-sidebar-list-area]')
          // No list seat at all while the sidebar is itself not on screen is
          // a transient boot/fold state, not a broken topic view.
          if (area === null
            && document.querySelector('[data-sidebar-scrollport]') === null) {
            notify(t('notice.topicRail'))
            return
          }
          if (area !== null && area.closest('[data-sidebar-scrollport]') === null) {
            notify(t('notice.topicRail'))
            return
          }
          if (typeof onFallback === 'function') onFallback(undefined, 'notice.topicNoSeat')
          else notify(t('notice.topicNoSeat'))
        }, 1500)
        return () => { window.clearTimeout(timer) }
      }, [mode, target, t, onFallback])
      if (mode !== 'topic' || target === null || !portalAvailable) return null
      // The guard wraps the portal too: a portal that cannot render into the
      // shipped seat must switch back to the native view rather than retire
      // this overlay entry and leave the seat blank.
      return h(TopicGuard, {
        onCrash: (message) => {
          if (typeof onFallback === 'function') onFallback(message)
          else notify(`${t('error.topicCrashed')} — ${message}`)
        },
      }, h(TopicPortal, { target },
        h('div', { className: 'wsm-topicHost' },
          h(TopicView, {
            useSessions,
            useWorkspaces,
            useSessionStatus,
            panelActive,
            orderMode,
            menuFacts,
            home,
            getTriggerProps: contextMenu?.getTriggerProps ?? (() => ({})),
            groups,
            interrupted,
            actions,
            notify,
            t,
          }))),
      )
    }

    /**
     * The topic grouping view. Read through the injected hooks rather than
     * module imports: the seats arrive per render occurrence, so a language
     * switch or reload re-derives them.
     */
    function TopicView(props) {
      const { useSessions, useWorkspaces, useSessionStatus, panelActive, orderMode, menuFacts, home, getTriggerProps, groups, interrupted, actions, notify, t } = props
      const list = useSessions(state => state)
      const workspacesState = useWorkspaces(state => state)
      const statusMap = useSessionStatus(state => state)
      // Defensive shapes: a moved host surface must degrade this view, not crash
      // the slot entry (the runner retires a crashed entry for the page).
      const byId = list?.byId ?? {}
      const workspaceItems = workspacesState?.items ?? []
      const archivedIds = workspacesState?.archivedSessionIds
      // The shipped browser pins Sessions with the Workspaces service's
      // pinnedSessionIds; the topic view reads the same list so pin/unpin in
      // either view keeps both in agreement.
      const pinnedIds = workspacesState?.pinnedSessionIds
      const statusOf = (sessionId) => typeof statusMap?.get === 'function' ? statusMap.get(sessionId) : undefined
      // Subscribe, not just read: group adds, renames, and deletes must
      // re-render this view even when no session moved.
      const groupsState = useSyncExternalStore(
        groups.store.subscribe,
        groups.store.getSnapshot,
      )
      // Version-mismatch degradation: the Host refused execution records a
      // newer release wrote, so every execution button grays out with one
      // shared hint until the plugin is upgraded.
      const executionsDegraded = (groupsState?.executionsDropped ?? 0) > 0
      // Abnormal-termination marks, derived from each Session's log by the
      // Host; this view only mirrors them and keeps the dismissal floors.
      const interruptedMarks = useSyncExternalStore(
        interrupted.store.subscribe,
        interrupted.store.getSnapshot,
      )
      // Displayed relative times can refresh on inspection without advancing
      // the activity clock that controls ordering and automatic folding.
      const [displayNow, setDisplayNow] = useState(() => Date.now())
      const [activityNow, setActivityNow] = useState(() => Date.now())
      /** sessionId → newest committed Session-event time, polled from the Host. */
      const [sessionEventTimes, setSessionEventTimes] = useState({})
      /** sessionId → first local view of an unread delivery; display only. */
      const [sessionViewTimes, setSessionViewTimes] = useState({})
      /**
       * Host-reported Git state per Workspace and per configured group id:
       * `git` marks a repository,
       * `dirty` marks uncommitted work, `unpushed` marks commits not yet
       * pushed. The badge is blue while clean and yellow while either flag is
       * set. Each Set changes by identity only, so an unchanged poll is free.
       */
      const [gitWorkspaces, setGitWorkspaces] = useState(() => ({ git: new Set(), dirty: new Set(), unpushed: new Set(),
        groups: { git: new Set(), dirty: new Set(), unpushed: new Set() } }))
      const sessionActivityCancelledRef = useRef(false)
      const sessionActivityInflightRef = useRef(new Map())
      const sessionDeliveryViewedRef = useRef(new Set())
      /** Timestamp until which a Workspace click keeps the Session order fixed. */
      const [sortHoldUntil, setSortHoldUntil] = useState(0)
      const [collapsed, setCollapsed] = useState(() => new Set())
      /**
       * Browser-local overflow watermarks, one per group (or per workspace's
       * ungrouped list). Like the shipped browser these are not persisted and
       * reset when their owner folds; a missing key means
       * TOPIC_SESSION_WATERMARK_BASE.
       */
      const [sessionWatermarks, setSessionWatermarks] = useState({})
      /**
       * Lists whose inactive Sessions are folded behind "Collapse". A key is
       * the group id or `${workspaceId}:ungrouped`; unlike the overflow
       * watermark this is only changed by the user.
       */
      const [foldedInactive, setFoldedInactive] = useState(() => new Set())
      /** Lists the user explicitly expanded after a "Show less" fold; the scan must not re-fold them. */
      const [manualExpandedInactive, setManualExpandedInactive] = useState(() => new Set())
      /** Session row being dragged, and the drop target group row currently under it. */
      const [draggingSessionId, setDraggingSessionId] = useState(undefined)
      const [dropGroupId, setDropGroupId] = useState(undefined)
      const [dropWorkspaceId, setDropWorkspaceId] = useState(undefined)
      const draggingSessionRef = useRef(undefined)
      /** Group row being dragged, and the group row (with before/inside/after) or Workspace row under it. */
      const [draggingGroupId, setDraggingGroupId] = useState(undefined)
      const [groupDrop, setGroupDrop] = useState(undefined)
      const [groupDropWorkspaceId, setGroupDropWorkspaceId] = useState(undefined)
      const draggingGroupRef = useRef(undefined)
      /** Workspace row being dragged, and the sibling row (with before/after) under it. */
      const [draggingWorkspaceId, setDraggingWorkspaceId] = useState(undefined)
      const [workspaceDrop, setWorkspaceDrop] = useState(undefined)
      const draggingWorkspaceRef = useRef(undefined)
      const setDragging = (id) => {
        draggingSessionRef.current = id
        setDraggingSessionId(id)
      }
      const endDrag = () => {
        draggingSessionRef.current = undefined
        setDraggingSessionId(undefined)
        setDropGroupId(undefined)
        setDropWorkspaceId(undefined)
      }
      const setGroupDragging = (id) => {
        draggingGroupRef.current = id
        setDraggingGroupId(id)
      }
      const endGroupDrag = () => {
        draggingGroupRef.current = undefined
        setDraggingGroupId(undefined)
        setGroupDrop(undefined)
        setGroupDropWorkspaceId(undefined)
      }
      const setWorkspaceDragging = (id) => {
        draggingWorkspaceRef.current = id
        setDraggingWorkspaceId(id)
      }
      const endWorkspaceDrag = () => {
        draggingWorkspaceRef.current = undefined
        setDraggingWorkspaceId(undefined)
        setWorkspaceDrop(undefined)
      }
      /**
       * Drop one group row onto another group row. `before`/`after` reorder it
       * among the target's siblings; `inside` nests it under the target. The
       * Host refuses a move that would cross Workspaces, form a cycle, exceed
       * the depth cap, or collide with a sibling's name, and reports why.
       */
      const dropGroupOntoGroup = (target, position, draggedId) => {
        endGroupDrag()
        if (draggedId === undefined || draggedId === target.id) return
        const dragged = groupsState.groups.find(group => group.id === draggedId)
        if (dragged === undefined || dragged.workspaceId !== target.workspaceId) return
        if (position === 'inside') {
          if (dragged.parentId === target.id) return
          // Moving a group is disruptive enough to deserve a second look;
          // queue the placement and confirm before applying it.
          actions.openDialog({ kind: 'move', groupId: dragged.id, placement: { parentId: target.id }, targetGroupId: target.id })
          if (target.expanded === false) actions.setGroupExpanded(target.id, true)
          return
        }
        actions.openDialog({
          kind: 'move', groupId: dragged.id, targetGroupId: target.id,
          placement: {
            parentId: target.parentId,
            ...(position === 'before' ? { beforeId: target.id } : { afterId: target.id }),
          },
        })
      }
      /** Dropping a group onto a Workspace header moves it to the Workspace's top level. */
      const dropGroupIntoWorkspace = (workspace, draggedId) => {
        endGroupDrag()
        if (draggedId === undefined) return
        const dragged = groupsState.groups.find(group => group.id === draggedId)
        if (dragged === undefined || dragged.workspaceId !== workspace.workspaceId) return
        if (dragged.parentId === undefined) return
        actions.openDialog({ kind: 'move', groupId: dragged.id, placement: { parentId: undefined } })
      }
      /**
       * Drop one Workspace row onto a sibling Workspace row. The Host owns
       * the durable Workspace order, so the plugin only resolves the anchor
       * and calls its `insertBefore`; a different parent is not a valid drop.
       */
      const dropWorkspaceOntoWorkspace = (target, position, draggedId) => {
        endWorkspaceDrag()
        if (draggedId === undefined || draggedId === target.workspaceId) return
        const dragged = workspaceItems.find(entry => entry.workspaceId === draggedId)
        if (dragged === undefined) return
        const parent = tree.parentOf(draggedId)
        if (parent !== tree.parentOf(target.workspaceId)) return
        const siblings = workspaceItems
          .filter(entry => tree.parentOf(entry.workspaceId) === parent)
          .map(entry => entry.workspaceId)
        const resolved = workspaceReorderAnchor(siblings, draggedId, target.workspaceId, position)
        if (resolved === null) return
        actions.reorderWorkspace(draggedId, resolved.anchor)
      }
      /**
       * Move one Session into a group (or back to its Workspace's ungrouped area)
       * after a drag. The Host moves a Session out of its old group atomically;
       * dropping onto the Workspace header removes it from every group in that
       * Workspace.
       */
      const dropSessionIntoGroup = (group, sessionId) => {
        endDrag()
        if (sessionId === undefined || group.workspaceId !== workspaceOfSessionId(sessionId)) return
        if (group.sessionIds.includes(sessionId)) return
        actions.moveSessionToGroup(group, sessionId)
      }
      const dropSessionIntoWorkspace = (workspace, sessionId) => {
        endDrag()
        if (sessionId === undefined || !workspace.sessionIds.includes(sessionId)) return
        actions.removeSessionFromGroups(sessionId)
      }
      const workspaceOfSessionId = (sessionId) => {
        const group = groupsState.groups.find(entry => entry.sessionIds.includes(sessionId))
        return group?.workspaceId ?? workspaceItems.find(workspace => workspace.sessionIds.includes(sessionId))?.workspaceId
      }
      /**
       * Flip one workspace between folded and open. Folding also drops the
       * overflow watermarks and inactive folds of every Workspace nested
       * below it, like the shipped tree's `withinGroupOf` sweep: those rows
       * are hidden with the subtree and return to their base fold on reopen.
       */
      const toggleCollapse = (id) => {
        const willCollapse = !collapsed.has(id)
        const nested = workspaceTree(workspaceItems)
        const subtree = new Set([id])
        for (const workspace of workspaceItems) {
          if (nested.ancestorsOf(workspace.workspaceId).has(id)) subtree.add(workspace.workspaceId)
        }
        // The five-minute guard belongs to the inactive-row fold only: a
        // Workspace is a container and folds regardless of recent Sessions
        // inside it (they are hidden along with the rest of its contents).
        // Clicking a Workspace row must not let a late status/activity update
        // reshuffle the list under the pointer: freeze the current order for
        // thirty seconds after the click.
        const holdUntil = Date.now() + WORKSPACE_CLICK_SORT_HOLD_MS
        setSortHoldUntil(previous => (previous > holdUntil ? previous : holdUntil))
        setCollapsed((previous) => {
          const next = new Set(previous)
          if (next.has(id)) next.delete(id)
          else next.add(id)
          return next
        })
        // Folding only: the folded Workspace plus every Workspace nested
        // below it (by the same folder rule the tree renders by) drops its
        // overflow watermarks and inactive folds. Re-opening keeps the
        // user's "show more".
        if (willCollapse) {
          for (const member of subtree) clearWatermarksForKey(member)
          setFoldedInactive((previous) => {
            const next = new Set()
            for (const key of previous) {
              const owner = [...subtree].find(member => key === `${member}:ungrouped`
                || groupsState.groups.some(group => group.id === key && group.workspaceId === member))
              if (owner !== undefined) continue
              next.add(key)
            }
            return next
          })
          setManualExpandedInactive((previous) => {
            const next = new Set()
            for (const key of previous) {
              const owner = [...subtree].find(member => key === `${member}:ungrouped`
                || groupsState.groups.some(group => group.id === key && group.workspaceId === member))
              if (owner !== undefined) continue
              next.add(key)
            }
            return next
          })
        }
      }
      /** Drop every stored watermark whose group belongs to this workspace. */
      const clearWatermarksForKey = (workspaceId) => {
        setSessionWatermarks((previous) => {
          const next = {}
          for (const [key, value] of Object.entries(previous)) {
            if (key === `${workspaceId}:ungrouped`) continue
            if (groupsState.groups.some(group => group.id === key && group.workspaceId === workspaceId)) continue
            next[key] = value
          }
          return next
        })
      }
      /** Drop the watermarks of one group and every group nested under it. */
      const clearWatermarksForSubtree = (groupId) => {
        const ids = new Set([groupId])
        const visit = (id) => {
          for (const child of childrenOf(id)) {
            if (ids.has(child.id)) continue
            ids.add(child.id)
            visit(child.id)
          }
        }
        visit(groupId)
        setSessionWatermarks((previous) => {
          const next = {}
          for (const [key, value] of Object.entries(previous)) {
            if (!ids.has(key)) next[key] = value
          }
          return next
        })
        setFoldedInactive((previous) => {
          const next = new Set()
          for (const key of previous) {
            if (!ids.has(key)) next.add(key)
          }
          return next
        })
        setManualExpandedInactive((previous) => {
          const next = new Set()
          for (const key of previous) {
            if (!ids.has(key)) next.add(key)
          }
          return next
        })
      }
      // Ask the Host for the newest committed event time of each listed
      // Session: assistant messages, tool calls and subagent activity all move
      // it, unlike the native `updatedAt` which only moves on user prompts.
      // The Host answers immediately for known Sessions and primes cold ones
      // lazily; a deployment without that operation simply keeps the native
      // time (the catch below).
      const liveSessionIds = Object.keys(byId)
      const liveSessionIdsKey = liveSessionIds.join('\n')
      const liveSessionIdsRef = useRef(liveSessionIds)
      liveSessionIdsRef.current = liveSessionIds
      useEffect(() => {
        let cancelled = false
        const refreshSessionActivity = async () => {
          const sessionIds = liveSessionIdsRef.current
          if (sessionIds.length === 0) return
          try {
            const value = await call('sessionActivity', { sessionIds })
            if (cancelled || value === null || typeof value !== 'object') return
            const times = value.times
            if (times === null || typeof times !== 'object') return
            setSessionEventTimes(previous => mergeSessionEventTimes(previous, times))
            setSessionViewTimes(previous => mergeSessionEventTimes(previous, value.viewTimes))
            // The same answer carries the abnormal-termination marks; an
            // older Host without them leaves the known marks untouched.
            if (value.interrupted !== undefined) interrupted.apply(sessionIds, value.interrupted)
          } catch {
            // No Host activity endpoint (older Host) or a transient request
            // failure: recency keeps using the native Session summary time.
          }
        }
        void refreshSessionActivity()
        const timer = window.setInterval(() => { void refreshSessionActivity() }, SESSION_ACTIVITY_POLL_MS)
        return () => {
          cancelled = true
          window.clearInterval(timer)
        }
      }, [liveSessionIdsKey])
      useEffect(() => () => {
        sessionActivityCancelledRef.current = true
      }, [])
      // Ask the Host which Workspaces and group directories root a Git
      // repository, on one slower poll behind the Host cache. A group without
      // a configured directory is never probed. An older Host without this
      // operation simply leaves the existing marks (the catch below).
      const liveWorkspaceIds = useMemo(
        () => workspaceItems.map(workspace => workspace.workspaceId),
        [workspaceItems],
      )
      const liveWorkspaceIdsKey = liveWorkspaceIds.join('\n')
      const liveWorkspaceIdsRef = useRef(liveWorkspaceIds)
      liveWorkspaceIdsRef.current = liveWorkspaceIds
      const liveGroupIds = useMemo(
        () => groupsState.groups
          .filter(group => typeof group.directory === 'string' && group.directory.trim() !== '')
          .map(group => group.id),
        [groupsState.groups],
      )
      const liveGroupIdsKey = liveGroupIds.join('\n')
      const liveGroupIdsRef = useRef(liveGroupIds)
      liveGroupIdsRef.current = liveGroupIds
      useEffect(() => {
        let cancelled = false
        const refreshGitWorkspaces = async () => {
          const workspaceIds = liveWorkspaceIdsRef.current
          const groupIds = liveGroupIdsRef.current
          if (workspaceIds.length === 0 && groupIds.length === 0) return
          try {
            const value = await call('gitWorkspaces', { workspaceIds, groupIds })
            if (cancelled || value === null || typeof value !== 'object') return
            const groups = value.groups
            const next = {
              git: new Set(Array.isArray(value.git) ? value.git : []),
              dirty: new Set(Array.isArray(value.dirty) ? value.dirty : []),
              unpushed: new Set(Array.isArray(value.unpushed) ? value.unpushed : []),
              groups: {
                git: new Set(Array.isArray(groups?.git) ? groups.git : []),
                dirty: new Set(Array.isArray(groups?.dirty) ? groups.dirty : []),
                unpushed: new Set(Array.isArray(groups?.unpushed) ? groups.unpushed : []),
              },
            }
            setGitWorkspaces(previous => {
              // Same membership in all six sets means no state change at all.
              const same = (left, right) => left.size === right.size && [...right].every(id => left.has(id))
              if (same(previous.git, next.git) && same(previous.dirty, next.dirty) && same(previous.unpushed, next.unpushed)
                && same(previous.groups.git, next.groups.git) && same(previous.groups.dirty, next.groups.dirty)
                && same(previous.groups.unpushed, next.groups.unpushed)) {
                return previous
              }
              return next
            })
          } catch {
            // No Host git endpoint (older Host) or a transient failure: every
            // folder keeps its current mark until the next round.
          }
        }
        void refreshGitWorkspaces()
        const timer = window.setInterval(() => { void refreshGitWorkspaces() }, GIT_PROBE_POLL_MS)
        return () => {
          cancelled = true
          window.clearInterval(timer)
        }
      }, [liveWorkspaceIdsKey, liveGroupIdsKey])
      /** Persist the first view of one unread AI delivery, then re-read it. */
      const refreshSessionOnInspect = useCallback(async (sessionId) => {
        if (sessionId === undefined || byId[sessionId]?.blank === true) return
        // Set this synchronously, before the request: native reading
        // acknowledgement clears `unread` and remounts rows before the answer.
        if (sessionDeliveryViewedRef.current.has(sessionId)) return
        sessionDeliveryViewedRef.current.add(sessionId)
        const viewedAt = Date.now()
        setSessionViewTimes(previous => mergeSessionEventTimes(previous, { [sessionId]: viewedAt }))
        setDisplayNow(viewedAt)
        const inflight = sessionActivityInflightRef.current
        if (inflight.has(sessionId)) return inflight.get(sessionId)
        const request = call('sessionActivity', { sessionIds: [sessionId], refresh: true })
          .then((value) => {
            if (sessionActivityCancelledRef.current || value === null || typeof value !== 'object') return
            setSessionEventTimes(previous => mergeSessionEventTimes(previous, value.times))
            setSessionViewTimes(previous => mergeSessionEventTimes(previous, value.viewTimes))
            // Opening the Session resumes it, which stores the repair and
            // starts the next turn; the marks follow that answer at once.
            if (value.interrupted !== undefined) interrupted.apply([sessionId], value.interrupted)
          })
          .catch((error) => {
            console.error('[wsm] 会话交付查看时间刷新失败：', error)
          })
          .finally(() => {
            if (inflight.get(sessionId) === request) inflight.delete(sessionId)
          })
        inflight.set(sessionId, request)
        return request
      }, [byId])
      useEffect(() => {
        const timer = setInterval(() => {
          const current = Date.now()
          setDisplayNow(current)
          setActivityNow(current)
        }, AUTO_FOLD_SCAN_MS)
        return () => { clearInterval(timer) }
      }, [])
      useEffect(() => {
        if (sortHoldUntil === 0) return undefined
        const remaining = sortHoldUntil - Date.now()
        if (remaining <= 0) {
          heldTopicOrders.current.clear()
          setSortHoldUntil(0)
          return undefined
        }
        const timer = window.setTimeout(() => {
          heldTopicOrders.current.clear()
          setSortHoldUntil(0)
          setDisplayNow(Date.now())
          setActivityNow(Date.now())
        }, remaining)
        return () => { window.clearTimeout(timer) }
      }, [sortHoldUntil])
      // Top-level groups of one workspace, document order; nested groups hang
      // off their parent through `childrenOf` instead.
      const sections = useMemo(() => {
        const byWorkspace = new Map()
        for (const group of groupsState.groups) {
          if (group.parentId !== undefined) continue
          const bucket = byWorkspace.get(group.workspaceId)
          if (bucket === undefined) byWorkspace.set(group.workspaceId, [group])
          else bucket.push(group)
        }
        return byWorkspace
      }, [groupsState.groups])
      /** Child groups of one group, in document order. */
      const childrenOf = useMemo(() => {
        const byParent = new Map()
        for (const group of groupsState.groups) {
          const key = group.parentId ?? undefined
          const bucket = byParent.get(key)
          if (bucket === undefined) byParent.set(key, [group])
          else bucket.push(group)
        }
        return parentId => byParent.get(parentId) ?? []
      }, [groupsState.groups])
      /**
       * Session ids of one group's whole subtree: its own rows plus every
       * descendant group's, so a Session running three levels down is found
       * from each ancestor, not only from its own group.
       * A defensive `seen` set keeps a corrupt parent link from looping.
       */
      const subtreeSessionIds = useMemo(() => {
        const cache = new Map()
        const collect = (groupId, seen = new Set()) => {
          if (seen.has(groupId)) return []
          seen.add(groupId)
          const group = groupsState.groups.find(entry => entry.id === groupId)
          const own = group?.sessionIds ?? []
          return [...own, ...childrenOf(groupId).flatMap(child => collect(child.id, seen))]
        }
        return (groupId) => {
          let ids = cache.get(groupId)
          if (ids === undefined) {
            ids = collect(groupId)
            cache.set(groupId, ids)
          }
          return ids
        }
      }, [groupsState.groups, childrenOf])
      // Sessions of each workspace that no group claims. They are listed
      // directly at the workspace's outer level (with no heading of their
      // own), so this view lists every session of the workspace even before
      // any group exists. A session claimed only by a group of a stale
      // (unregistered) workspace still counts as ungrouped here.
      const ungrouped = useMemo(() => {
        const byWorkspace = new Map()
        for (const workspace of workspaceItems) {
          const taken = new Set(
            // Every group of the workspace counts, nested or not: the
            // ungrouped list holds only sessions no level of any tree claims.
            groupsState.groups.flatMap(group => group.workspaceId === workspace.workspaceId
              ? group.sessionIds
              : []),
          )
          const rest = workspace.sessionIds.filter(sessionId =>
            !taken.has(sessionId) && byId[sessionId] !== undefined)
          if (rest.length > 0) byWorkspace.set(workspace.workspaceId, rest)
        }
        return byWorkspace
      }, [groupsState.groups, workspaceItems, byId])
      // The row representing the viewed Session, resolved like the shipped
      // browser: `mainView` retention marks it, a subagent or side Session
      // highlights its nearest ordinary ancestor row instead, and an open
      // central panel leaves no row selected.
      const currentId = useMemo(() => {
        if (panelActive) return undefined
        let session = Object.values(byId).find(row => (row.retainedBy?.mainView ?? 0) > 0)
        const seen = new Set()
        while ((session?.origin === 'subagent' || session?.origin === 'side')
          && session.parentId !== undefined && !seen.has(session.id)) {
          seen.add(session.id)
          const parent = byId[session.parentId]
          if (parent === undefined) break
          session = parent
        }
        return session?.id
      }, [byId, panelActive])
      // The group holding the viewed Session, plus every ancestor group, so
      // each level's layer glyph along its path turns the active blue (even
      // while a collapsed group hides the Session row itself).
      const currentGroupIds = useMemo(() => {
        const ids = new Set()
        if (currentId === undefined) return ids
        const byGroupId = new Map(groupsState.groups.map(group => [group.id, group]))
        let cursor = groupsState.groups.find(group => group.sessionIds.includes(currentId))
        while (cursor !== undefined && !ids.has(cursor.id)) {
          ids.add(cursor.id)
          cursor = cursor.parentId === undefined ? undefined : byGroupId.get(cursor.parentId)
        }
        return ids
      }, [groupsState.groups, currentId])
      // Workspace nesting follows the shipped "Workspace tree" grouping: a
      // Workspace whose folder lies inside another registered Workspace's
      // folder hangs under that Workspace (nearest ancestor wins), so the
      // section order is the shipped list order within each sibling set.
      const tree = useMemo(() => workspaceTree(workspaceItems), [workspaceItems])
      const workspaceById = useMemo(
        () => new Map(workspaceItems.map(workspace => [workspace.workspaceId, workspace])),
        [workspaceItems],
      )
      // Only roots render at the top level; children render inside their
      // parent's section.
      const rootWorkspaceIds = useMemo(
        () => workspaceItems
          .map(workspace => workspace.workspaceId)
          .filter(id => tree.parentOf(id) === undefined),
        [workspaceItems, tree],
      )
      // The Workspace holding the viewed Session plus every Workspace above
      // it, so each level's folder glyph along the path turns the active blue
      // — even while a folded ancestor hides the Session row itself.
      const currentWorkspaceAncestors = useMemo(() => {
        const ids = new Set()
        if (currentId === undefined) return ids
        const owner = workspaceItems.find(workspace => workspace.sessionIds.includes(currentId))
        return owner === undefined ? ids : tree.ancestorsOf(owner.workspaceId)
      }, [workspaceItems, tree, currentId])
      // Ancestors of the viewed Session's Workspace open on their own, like
      // the shipped tree: a Session found through search or a shortcut is
      // never hidden behind a folded parent Workspace.
      useEffect(() => {
        if (currentWorkspaceAncestors.size === 0) return
        setCollapsed((previous) => {
          let changed = false
          const next = new Set()
          for (const id of previous) {
            if (currentWorkspaceAncestors.has(id)) changed = true
            else next.add(id)
          }
          return changed ? next : previous
        })
      }, [currentWorkspaceAncestors])
      const archivedSet = useMemo(
        () => new Set(archivedIds ?? []),
        [archivedIds],
      )
      const pinnedSet = useMemo(
        () => new Set(pinnedIds ?? []),
        [pinnedIds],
      )
      // Keep the currently opened blank Session visible as an untitled draft
      // row while the user composes. The first message turns it into a normal
      // row; switching away before sending removes the draft row immediately.
      const visibleTopicSessionIds = (sessionIds) => sessionIds.filter((sessionId) => {
        const summary = byId[sessionId]
        if (summary === undefined) return false
        return summary.blank !== true || sessionId === currentId
      })
      // Sessions that may never fold away: work still in progress (including
      // a running subagent child), a request waiting for the user, a
      // completion the user has not acknowledged yet, and the viewed Session.
      // Same predicate as the shipped browser's required watermark, applied
      // without its automatic row cap so a deep attention row cannot hide.
      const runningChildCount = (sessionId) => {
        const catalog = list?.projectionsBySession?.[sessionId]?.values?.subagentCatalog
        if (!Array.isArray(catalog)) return 0
        let count = 0
        for (const child of catalog) {
          if (child?.id === undefined) continue
          const childStatus = statusOf(child.id)
          if ((childStatus?.running ?? byId[child.id]?.running) === true) count += 1
        }
        return count
      }
      /** Latest update time: the later of native prompt time and newest session event. */
      const effectiveUpdatedAt = (sessionId) => latestSessionUpdate(
        byId[sessionId]?.updatedAt,
        sessionEventTimes[sessionId],
      )
      const isActiveSession = (sessionId, includeSelection = true) => {
        // The selected Session is active whatever its state is, so it stays
        // visible and outside every inactive fold. Selection alone is not an
        // ordering reason, though — ordering reads the intrinsic activity set,
        // which is derived without this selection shortcut.
        if (includeSelection && sessionId === currentId) return true
        // A Session whose content was updated within the activity window is
        // active regardless of its archived / running / attention state; it
        // only becomes foldable after ACTIVITY_WINDOW_MS without an update.
        // AI replies and other Session events advance `effectiveUpdatedAt`
        // just like user prompts, so the newest update always wins.
        if (recentlyUpdated(effectiveUpdatedAt(sessionId), activityNow)) return true
        if (archivedSet.has(sessionId)) return false
        const status = statusOf(sessionId)
        const running = status?.running ?? byId[sessionId]?.running
        return running === true
          || runningChildCount(sessionId) > 0
          || status?.pendingInteraction !== undefined
          || status?.completionUnread === true
      }
      // Sessions that are working or awaiting the user's view: in "Activity
      // first" order they lead every list, whatever their stored position is.
      const intrinsicActiveSessionIds = useMemo(() => {
        const ids = new Set()
        for (const sessionId of new Set([
          ...Object.keys(byId),
          ...(typeof statusMap?.keys === 'function' ? statusMap.keys() : []),
        ])) {
          if (isActiveSession(sessionId, false)) ids.add(sessionId)
        }
        return ids
      }, [statusMap, byId, list, archivedSet, activityNow, sessionEventTimes])
      const activeSessionIds = useMemo(() => {
        const ids = new Set(intrinsicActiveSessionIds)
        if (currentId !== undefined) ids.add(currentId)
        return ids
      }, [intrinsicActiveSessionIds, currentId])
      // The indicator has its own narrow projection. Activity still controls
      // ordering and folding above, but it never leaks into these lights.
      const sessionIndicators = useMemo(() => {
        const indicators = new Map()
        for (const sessionId of Object.keys(byId)) {
          const status = statusOf(sessionId)
          indicators.set(sessionId, topicSessionIndicator({
            unread: status?.completionUnread === true,
            failed: status?.completionFailed === true,
            critical: byId[sessionId]?.formatStatus === 'migration-required',
            pending: status?.pendingInteraction !== undefined,
            running: (status?.running ?? byId[sessionId]?.running) === true,
          }))
        }
        return indicators
      }, [statusMap, byId])
      const attentionIds = useMemo(() => {
        const ids = new Set(activeSessionIds)
        if (currentId !== undefined) ids.add(currentId)
        return ids
      }, [activeSessionIds, currentId])
      /** Newest-first with a stable tie-break, matching the shipped ordering. */
      const byUpdatedAt = (sessionIds) => [...sessionIds].sort((left, right) => {
        const a = effectiveUpdatedAt(left) ?? 0
        const b = effectiveUpdatedAt(right) ?? 0
        if (a !== b) return b - a
        return left < right ? -1 : left > right ? 1 : 0
      })
      /**
       * Apply the selected ordering to one group's Session list. "Activity
       * first" moves working or waiting-for-view Sessions to the top and
       * keeps every other row in its existing order; "updated" is pure
       * recency, and "manual" keeps the list's stored order. The selected
       * Session is not its own ordering reason: it leads only when it is
       * active apart from being selected, so opening a row never yanks it
       * to the top (it is already guaranteed visible and unfolded).
       */
      const orderTopicSessionsNow = (sessionIds) => {
        const drafts = []
        const pinned = []
        const active = []
        const rest = []
        for (const sessionId of sessionIds) {
          if (byId[sessionId]?.blank === true) drafts.push(sessionId)
          else if (pinnedSet.has(sessionId)) pinned.push(sessionId)
          else if (intrinsicActiveSessionIds.has(sessionId)) active.push(sessionId)
          else rest.push(sessionId)
        }
        if (orderMode === 'manual') return [...drafts, ...sessionIds.filter(id => !drafts.includes(id))]
        if (orderMode === 'updated') return [...drafts, ...byUpdatedAt([...pinned, ...active, ...rest])]
        // Pinned Sessions lead the "activity first" order too, right after
        // drafts, so a pin keeps its session above ordinary activity.
        return [...drafts, ...pinned, ...active, ...rest]
      }
      /**
       * The last order rendered for each list while a Workspace-click hold is
       * active. Reading it keeps rows from jumping when activity updates arrive
       * and recompute the live ordering.
       */
      const heldTopicOrders = useRef(new Map())
      /**
       * Apply the selected ordering to one group's Session list while a
       * Workspace click holds sorting. The held order is refreshed after the
       * hold expires so the list catches up without requiring another click.
       */
      const orderTopicSessions = (sessionIds, key) => {
        const current = orderTopicSessionsNow(sessionIds)
        if (activityNow >= sortHoldUntil) return current
        const held = heldTopicOrders.current.get(key)
        if (held === undefined) {
          heldTopicOrders.current.set(key, current)
          return current
        }
        const byKey = new Map(current.map(sessionId => [sessionId, sessionId]))
        const ordered = held.filter(sessionId => byKey.has(sessionId))
        const seen = new Set(ordered)
        for (const sessionId of current) {
          if (!seen.has(sessionId)) {
            ordered.push(sessionId)
            seen.add(sessionId)
          }
        }
        return ordered
      }
      /**
       * Render one group's Session list the way the shipped browser folds:
       * a watermark starts at five non-blank rows, rises to cover every
       * attention-bearing (and viewed) row, grows by five on each Show more,
       * and offers "Show less" whenever a visible row is not active.
       * Inactive folding is per list — every group's Sessions and every
       * Workspace's ungrouped Sessions keep at least TOPIC_SESSION_FOLD_KEEP
       * real rows of their own, active or not, plus every other active row.
       */
      const foldSessions = (sessionIds, key) => {
        const visibleIds = orderTopicSessions(visibleTopicSessionIds(sessionIds), key)
        const isBlank = (sessionId) => byId[sessionId]?.blank === true
        const required = requiredTopicWatermark(visibleIds, attentionIds, isBlank)
        const baseline = Math.max(TOPIC_SESSION_WATERMARK_BASE, required)
        // "Inactive" means neither working (running, or a running subagent)
        // nor waiting to be viewed (pending confirmation or unread completion).
        const foldsAway = (sessionId) => !activeSessionIds.has(sessionId)
        // Once an inactive Session has been updated more than five minutes
        // ago, the list folds it automatically; the 20-second `now` tick is
        // the scan that applies the expiry. A manual "Show N more" keeps the
        // list expanded until the user folds it again.
        const hasInactive = visibleIds.some(sessionId => !isBlank(sessionId) && foldsAway(sessionId))
        const folded = foldedInactive.has(key)
          || (hasInactive && !manualExpandedInactive.has(key))
        let rows
        let hidden
        let watermark = baseline
        if (folded) {
          // This list's own two-row minimum: its first two real rows stay
          // whatever their state, and every active row survives as well.
          const kept = keptFoldedRows(visibleIds, foldsAway, isBlank)
          rows = []
          hidden = []
          for (const sessionId of visibleIds) {
            if (isBlank(sessionId) || kept.has(sessionId)) rows.push(sessionId)
            else hidden.push(sessionId)
          }
        } else {
          const stored = sessionWatermarks[key] ?? TOPIC_SESSION_WATERMARK_BASE
          watermark = Math.max(TOPIC_SESSION_WATERMARK_BASE, stored, required)
          // Like the shipped browser, raising the watermark for an attention
          // row is monotonic: it does not drop back when the run or reminder
          // ends, so the rows stay in place until Show less or a fold resets it.
          if (required > Math.max(TOPIC_SESSION_WATERMARK_BASE, stored)) {
            setSessionWatermarks(previous => ({
              ...previous,
              [key]: Math.max(previous[key] ?? TOPIC_SESSION_WATERMARK_BASE, required),
            }))
          }
          const split = topicWatermarkRows(visibleIds, watermark, isBlank)
          rows = split.rows
          hidden = split.hidden
        }
        const visibleSessions = rows.flatMap(sessionId => (byId[sessionId] === undefined ? [] : [renderSession(sessionId)]))
        const showsInactive = rows.some(sessionId => !isBlank(sessionId) && foldsAway(sessionId))
        if (!showsInactive && hidden.length === 0) return visibleSessions
        // "Show less" is offered whenever an inactive Session is visible: it
        // folds every inactive row, not just the rows above the base watermark.
        // It is only offered while the list is unfolded: a folded list keeps
        // its own two rows, and those have nothing left to fold.
        // "Show N more sessions" unfolds either the normal overflow or, after
        // "Show less", the inactive rows again; both sit side by side.
        const expanded = !folded && watermark > baseline
        const collapse = () => {
          setSessionWatermarks((previous) => {
            const next = { ...previous }
            delete next[key]
            return next
          })
          setFoldedInactive((previous) => {
            if (previous.has(key)) return previous
            const next = new Set(previous)
            next.add(key)
            return next
          })
          setManualExpandedInactive((previous) => {
            if (!previous.has(key)) return previous
            const next = new Set(previous)
            next.delete(key)
            return next
          })
        }
        const expand = () => {
          if (folded) {
            setFoldedInactive((previous) => {
              const next = new Set(previous)
              next.delete(key)
              return next
            })
            setManualExpandedInactive((previous) => {
              if (previous.has(key)) return previous
              const next = new Set(previous)
              next.add(key)
              return next
            })
            setSessionWatermarks(previous => ({
              ...previous,
              [key]: (hidden.length <= TOPIC_SESSION_WATERMARK_BASE
                ? Number.POSITIVE_INFINITY
                : baseline + TOPIC_SESSION_WATERMARK_STEP),
            }))
            return
          }
          setSessionWatermarks(previous => ({
            ...previous,
            [key]: (hidden.length <= TOPIC_SESSION_WATERMARK_BASE
              ? Number.POSITIVE_INFINITY
              : watermark + TOPIC_SESSION_WATERMARK_STEP),
          }))
        }
        const buttons = []
        if (showsInactive && !folded) {
          buttons.push(h('button', {
            key: 'collapse',
            type: 'button',
            className: 'wsm-topicOverflowButton',
            'aria-expanded': 'true',
            onClick: collapse,
          }, t('topic.sessions.collapse')))
        }
        if (hidden.length > 0) {
          buttons.push(h('button', {
            key: 'expand',
            type: 'button',
            className: 'wsm-topicOverflowButton',
            'aria-expanded': expanded ? 'true' : 'false',
            onClick: expand,
          }, t('topic.sessions.expand', { n: hidden.length })))
        }
        if (buttons.length === 0) return visibleSessions
        return [...visibleSessions, h('div', { key: 'overflow', className: 'wsm-topicOverflowActions' }, buttons)]
      }
      const renderSession = (sessionId) => {
        const summary = byId[sessionId]
        if (summary === undefined) return null
        if (summary.blank === true && sessionId !== currentId) return null
        const status = statusOf(sessionId)
        const row = {
          id: sessionId,
          title: summary.blank === true ? t('topic.draft') : (summary.title || summary.displayTitle),
          blank: summary.blank === true,
          updatedAt: latestSessionUpdate(
            effectiveUpdatedAt(sessionId) ?? summary.updatedAt,
            sessionViewTimes[sessionId],
          ),
          unread: status?.completionUnread === true,
          failed: status?.completionFailed === true,
          critical: summary.formatStatus === 'migration-required',
          pending: status?.pendingInteraction !== undefined,
          running: (status?.running ?? summary?.running) === true,
          archived: archivedSet.has(sessionId),
          pinned: pinnedSet.has(sessionId),
          interrupted: interruptedMarks[sessionId] !== undefined,
        }
        return h(TopicSessionRow, {
          key: sessionId,
          row,
          selected: sessionId === currentId,
          dragging: draggingSessionId === sessionId,
          onDragStart: (id) => { setDragging(id) },
          onDragEnd: endDrag,
          // Archived rows are not openable, exactly like the shipped row: say
          // so instead of silently selecting a hidden Session.
          onOpen: (id) => {
            if (archivedSet.has(id)) {
              if (typeof notify === 'function') notify(t('topic.archivedHint'))
              return
            }
            // The first view of an unread AI delivery performs one real Host
            // read. Native acknowledgement clears `unread`, so ordinary opens,
            // hover and keyboard focus never trigger another forced read.
            if (row.unread) void refreshSessionOnInspect(id)
            actions.openSession(id)
          },
          getTriggerProps,
          toggleMenu: menuFacts.toggleMenu,
          useOpener: menuFacts.useOpener,
          now: displayNow,
          t,
        })
      }

      const renderGroup = (group) => {
        const expanded = group.expanded !== false
        // A folded group summarizes only lights hidden behind its own fold.
        // Expanded groups show their rows and therefore show no group light.
        const indicator = expanded ? null : strongestTopicIndicator(
          subtreeSessionIds(group.id).map(sessionId => sessionIndicators.get(sessionId)),
        )
        return h('div', { key: group.id, role: 'none' }, [
          h(TopicGroupRow, {
            key: 'head', group, expanded,
            containsCurrent: currentGroupIds.has(group.id),
            indicator,
            dropActive: dropGroupId === group.id,
            dropPosition: groupDrop?.id === group.id ? groupDrop.position : undefined,
            dragging: draggingGroupId === group.id,
            onToggle: () => {
              // Folding a group is a container toggle, not the inactive-row
              // fold: it always works, recent Sessions inside included.
              if (expanded) clearWatermarksForSubtree(group.id)
              actions.setGroupExpanded(group.id, !expanded)
            },
            onNewSession: (entry) => { void actions.startSessionInGroup(entry) },
            onDragStart: (id) => { setGroupDragging(id) },
            onDragEnd: endGroupDrag,
            onDragOverTarget: () => {
              if (draggingSessionRef.current !== undefined) setDropGroupId(group.id)
            },
            onDragOverGroup: (position) => {
              if (draggingGroupRef.current === undefined) return
              if (draggingGroupRef.current === group.id) return
              setGroupDrop(current => (current?.id === group.id && current.position === position
                ? current
                : { id: group.id, position }))
              setGroupDropWorkspaceId(undefined)
            },
            onDragLeave: () => {
              setDropGroupId(current => (current === group.id ? undefined : current))
              setGroupDrop(current => (current?.id === group.id ? undefined : current))
            },
            onDropSession: (id) => {
              if (id === undefined || id === '') return
              dropSessionIntoGroup(group, id)
            },
            onDropGroup: (id, position) => {
              if (id === undefined || id === '') return
              dropGroupOntoGroup(group, position, id)
            },
            getTriggerProps,
            menuOpener: `wsm-group-menu:${group.id}`,
            executions: executionsOf(groupsState, group.workspaceId, group.id),
            executionsDegraded,
            executionsMenuOpener: `wsm-group-executions:${group.id}`,
            onRunExecutions: menuFacts.toggleExecutions?.(`wsm-group-executions:${group.id}`, {
              kind: 'workspace-magic.executions',
              value: { groupId: group.id, workspaceId: group.workspaceId },
            }),
            useOpener: menuFacts.useOpener,
            gitState: gitWorkspaces.groups.git.has(group.id)
              ? (() => {
                  const state = {
                    clean: !gitWorkspaces.groups.dirty.has(group.id) && !gitWorkspaces.groups.unpushed.has(group.id),
                    dirty: gitWorkspaces.groups.dirty.has(group.id),
                    unpushed: gitWorkspaces.groups.unpushed.has(group.id),
                  }
                  return { ...state, label: gitBadgeLabel(state, t, 'group') }
                })()
              : undefined,
            t,
          }),
          expanded ? h('div', { key: 'body', className: 'wsm-topicGroupBody', role: 'group' }, [
            // Same-level ordering: subgroups are groups and always sit above
            // the group's own Session rows.
            childrenOf(group.id).length === 0
              ? null
              : h('div', { key: 'subgroups', className: 'wsm-topicSubgroupList', role: 'group' },
                childrenOf(group.id).map(renderGroup)),
            foldSessions(group.sessionIds, group.id),
          ]) : null,
        ])
      }

      /**
       * New Session inside one Workspace through the shipped service. Like
       * the shipped tree's own create, the target Workspace opens first: the
       * hover strip's button is reachable on a folded row, and the new
       * Session's row must not land inside a folded body where nothing
       * appears to have happened.
       */
      const createInWorkspace = (workspaceId) => {
        if (actions.createSessionInWorkspace === undefined) {
          notify(t('error.create'))
          return
        }
        setCollapsed((previous) => {
          if (!previous.has(workspaceId)) return previous
          const next = new Set(previous)
          next.delete(workspaceId)
          return next
        })
        actions.createSessionInWorkspace(workspaceId)
      }

      /**
       * Sessions of one workspace that no group claims, listed directly under
       * that workspace with no heading. The node disappears while there is
       * nothing to list.
       */
      const renderUngrouped = (workspace) => {
        const sessionIds = visibleTopicSessionIds(ungrouped.get(workspace.workspaceId) ?? [])
        if (sessionIds.length === 0) return null
        return h('div', { key: 'ungrouped', role: 'group' },
          foldSessions(sessionIds, `${workspace.workspaceId}:ungrouped`))
      }

      /**
       * One Workspace section, laid out like the shipped "Workspace tree":
       * the header row, then its nested child Workspaces, then its own groups
       * and ungrouped Sessions. `depth` is the nesting level (0 for roots);
       * the whole section shifts right by `depth × 12px` through the
       * `--dsh-workspace-indent` custom property, exactly the shipped
       * browser's metric, so the header, every group row, every Session row
       * and the overflow buttons of a child Workspace all line up under its
       * own folder. Child Workspaces share their parent's fold: a folded
       * parent hides its whole subtree, like the shipped tree.
       */
      const renderWorkspace = (workspace, depth) => {
        const id = workspace.workspaceId
        const isCollapsed = collapsed.has(id)
        const childWorkspaces = tree.childrenOf(id)
        return h('div', {
          key: id, className: 'wsm-topicWorkspace', role: 'none',
          style: { '--dsh-workspace-indent': `${depth * 12}px` },
        }, [
          h(TopicWorkspaceRow, {
            key: 'head',
            workspace,
            collapsed: isCollapsed,
            containsCurrent: workspace.sessionIds.includes(currentId),
            containsCurrentDescendant: currentWorkspaceAncestors.has(id),
            onToggle: () => { toggleCollapse(id) },
            onCreate: () => { createInWorkspace(id) },
            dropActive: dropWorkspaceId === id || groupDropWorkspaceId === id,
            onDragOverTarget: () => {
              if (draggingSessionRef.current !== undefined) {
                setDropWorkspaceId(id)
                setDropGroupId(undefined)
              }
            },
            onDragOverGroup: () => {
              if (draggingGroupRef.current !== undefined && draggingGroupRef.current !== id) {
                setGroupDropWorkspaceId(id)
                setGroupDrop(undefined)
              }
            },
            onDragLeave: () => {
              setDropWorkspaceId(current => (current === id ? undefined : current))
              setGroupDropWorkspaceId(current => (current === id ? undefined : current))
              setWorkspaceDrop(current => (current?.id === id ? undefined : current))
            },
            onDropSession: (sessionId) => {
              if (sessionId === undefined || sessionId === '') return
              dropSessionIntoWorkspace(workspace, sessionId)
            },
            onDropGroup: (groupId) => {
              if (groupId === undefined || groupId === '') return
              dropGroupIntoWorkspace(workspace, groupId)
            },
            dragging: draggingWorkspaceId === id,
            dropPosition: workspaceDrop?.id === id ? workspaceDrop.position : undefined,
            onDragStart: (workspaceId) => { setWorkspaceDragging(workspaceId) },
            onDragEnd: endWorkspaceDrag,
            onDragOverWorkspace: (position) => {
              const draggedId = draggingWorkspaceRef.current
              if (draggedId === undefined || draggedId === id) return
              if (tree.parentOf(draggedId) !== tree.parentOf(id)) return
              setWorkspaceDrop(current => (current?.id === id && current.position === position
                ? current
                : { id, position }))
            },
            onDropWorkspace: (workspaceId, position) => {
              if (workspaceId === undefined || workspaceId === '') return
              dropWorkspaceOntoWorkspace(workspace, position, workspaceId)
            },
            newShortcut: menuFacts.newShortcut,
            home,
            getTriggerProps,
            toggleMenu: menuFacts.toggleMenu,
            useOpener: menuFacts.useOpener,
            useWorkspaceAccess: menuFacts.useWorkspaceAccess,
            executions: executionsOf(groupsState, id, undefined),
            executionsDegraded,
            executionsMenuOpener: `wsm-workspace-executions:${id}`,
            gitState: gitWorkspaces.git.has(id)
              ? (() => {
                  const state = {
                    clean: !gitWorkspaces.dirty.has(id) && !gitWorkspaces.unpushed.has(id),
                    dirty: gitWorkspaces.dirty.has(id),
                    unpushed: gitWorkspaces.unpushed.has(id),
                  }
                  return { ...state, label: gitBadgeLabel(state, t) }
                })()
              : undefined,
            onRunExecutions: menuFacts.toggleExecutions?.(`wsm-workspace-executions:${id}`, {
              kind: 'workspace-magic.executions',
              value: {
                workspaceId: id,
                path: workspace.path,
                displayTitle: workspace.title,
              },
            }),
            t,
          }),
          isCollapsed ? null : h('div', { key: 'body', role: 'group' }, [
            // Nested child Workspaces come first, exactly like the shipped
            // tree: a child Workspace's section sits between its parent's
            // header and the parent's own groups and Sessions.
            ...(childWorkspaces.length === 0 ? [] : childWorkspaces.map(childId =>
              renderWorkspace(workspaceById.get(childId), depth + 1))),
            ...(sections.get(id) ?? []).map(renderGroup),
            renderUngrouped(workspace),
          ]),
        ])
      }

      // Only the body is rendered here. The shipped section header (title,
      // search, view options, add workspace) stays mounted above this host;
      // entering and leaving topic mode never redraws or replaces it. Only
      // root Workspaces render here; nested ones render inside their parent.
      return h('div', { className: 'wsm-topicRoot' },
        rootWorkspaceIds.map(id => renderWorkspace(workspaceById.get(id), 0)))
    }

    return {
      name: 'dsh-workspace-magic',
      inject: ['slots', 'locale', 'contextMenus', 'sessions', 'workspaces', 'uiWorkspace', 'shortcuts', 'remoteAccess'],
      apply(ctx) {
        ctx.effect(() => ctx.locale.register(NS, { zh, en }), 'workspace-magic: dictionaries')
        const t = ctx.locale.bind(NS)
        // A phone's open sidebar is a modal drawer; opening the dock from it
        // closes the drawer through the shell's own toggle so the dock's seat
        // is no longer inert. Without the layout service (tests, minimal
        // hosts) this is a no-op.
        closeSidebarDrawer = () => {
          if (document.querySelector('[data-sidebar-drawer]:not([data-sidebar-collapsed])') === null) return
          ctx.get('layout')?.toggleSidebar?.()
        }
        const groups = createGroupsSource()
        // Abnormal-termination marks live in their own store: the topic view
        // subscribes to it and the Host answers feed it. Without this instance
        // injected into the topic slot, `interrupted.store` is undefined and
        // the whole topic view crashes on first render.
        const interrupted = createInterruptedSource()
        const dialogStore = createStore(null)
        const noticeStore = createStore(null)
        const noticeQueue = []
        let noticeSeq = 0
        let compatAnnounced = false
        let degradedAnnounced = false

        const notify = (text) => {
          const notice = { text, seq: ++noticeSeq }
          if (noticeStore.getSnapshot() === null) noticeStore.set(notice)
          else noticeQueue.push(notice)
        }
        /** Retire the displayed notice and immediately show the next queued one. */
        const dismissNotice = () => {
          noticeStore.set(noticeQueue.shift() ?? null)
        }
        const openDialog = (request) => { dialogStore.set({ ...request, nonce: ++noticeSeq }) }
        const closeDialog = () => { dialogStore.set(null) }
        const closePromptDialog = (sessionId) => {
          const current = dialogStore.getSnapshot()
          if (current?.kind === 'prompt.view' && current.sessionId === sessionId) closeDialog()
        }
        /**
         * The undo history of drag gestures that changed group placement or
         * Session membership. Each entry records only the one group or one
         * Session the gesture moved, in the shape its Host operation needs to
         * put it back atomically. Entries are pushed after the write succeeds,
         * so a rejected drop never consumes an undo step.
         */
        const undoStack = []
        const UNDO_LIMIT = 50
        let undoInFlight = false
        const pushUndo = (entry) => {
          undoStack.push(entry)
          if (undoStack.length > UNDO_LIMIT) undoStack.shift()
        }
        /** Placement of one group before a drag: parent and its nearest sibling. */
        const groupUndoSnapshot = (groupId) => {
          const state = groups.store.getSnapshot()
          const group = (state.groups ?? []).find(entry => entry.id === groupId)
          if (group === undefined) return undefined
          const parentId = group.parentId
          const siblings = (state.groups ?? []).filter(entry => entry.id !== group.id
            && entry.workspaceId === group.workspaceId
            && (entry.parentId ?? undefined) === (parentId ?? undefined))
          // Document order is the sibling order every render follows, so the
          // neighbours are the entries directly before and after this group.
          const index = (state.groups ?? []).findIndex(entry => entry.id === groupId)
          let beforeId
          let afterId
          for (let cursor = index - 1; cursor >= 0; cursor -= 1) {
            const entry = state.groups[cursor]
            if (siblings.includes(entry)) { beforeId = entry.id; break }
          }
          for (let cursor = index + 1; cursor < state.groups.length; cursor += 1) {
            const entry = state.groups[cursor]
            if (siblings.includes(entry)) { afterId = entry.id; break }
          }
          return {
            id: group.id,
            parentId,
            ...(afterId !== undefined ? { afterId } : (beforeId !== undefined ? { beforeId } : {})),
          }
        }
        /** Placement of one Session before a drag: owning group and its row index. */
        const sessionUndoSnapshot = (sessionId) => {
          const owner = (groups.store.getSnapshot().groups ?? [])
            .find(entry => entry.sessionIds.includes(sessionId))
          if (owner === undefined) return { sessionId, groupId: undefined, index: undefined }
          return {
            sessionId,
            groupId: owner.id,
            index: owner.sessionIds.indexOf(sessionId),
          }
        }
        /** Placement of one Workspace before a drag: its following sibling. */
        const workspaceUndoSnapshot = (workspaceId) => {
          const items = workspacesSnapshot()?.items ?? []
          const tree = workspaceTree(items)
          const parent = tree.parentOf(workspaceId)
          const siblings = items
            .filter(entry => tree.parentOf(entry.workspaceId) === parent)
            .map(entry => entry.workspaceId)
          const index = siblings.indexOf(workspaceId)
          if (index === -1) return undefined
          return { workspaceId, beforeId: siblings[index + 1] }
        }
        /** Run the next undo. Returns true when the entry applied. */
        const undoLast = async () => {
          const entry = undoStack.pop()
          if (entry === undefined) return false
          if (undoInFlight) {
            undoStack.push(entry)
            return false
          }
          undoInFlight = true
          try {
            if (entry.kind === 'group') {
              const { kind: _kind, ...payload } = entry
              await mutate('restoreGroupPlacement', payload)
            } else if (entry.kind === 'session') {
              const { kind: _kind, ...payload } = entry
              await mutate('restoreSessionPlacement', payload)
            } else if (entry.kind === 'workspace') {
              const workspaces = ctx.get('workspaces')
              if (workspaces === undefined || typeof workspaces.insertBefore !== 'function') return false
              // The recorded following sibling may have been deleted since
              // the drag; the Workspace still returns to its prior level,
              // appended at the end of the sibling set instead of failing.
              const currentItems = workspacesSnapshot()?.items ?? []
              const anchorExists = entry.beforeId !== undefined
                && currentItems.some(item => item.workspaceId === entry.beforeId)
              await workspaces.insertBefore(entry.workspaceId, anchorExists ? entry.beforeId : undefined)
            } else {
              return false
            }
            notify(t('notice.undone'))
            return true
          } catch (error) {
            undoStack.push(entry)
            const message = error instanceof Error ? error.message : String(error)
            notify(`${t('notice.undoFailed')} — ${message}`)
            return false
          } finally {
            undoInFlight = false
          }
        }

        /*
         * Terminal dock. The Host owns the PTYs; this browser side only
         * mirrors their state and polls the output tail for mounted panes.
         * `xterm` lives in its own lazy chunk so the plugin entry stays small
         * for anyone who never opens the terminal. `launcherFocus` is the
         * hand-off between the two root-scoped surfaces: minimizing while the
         * dock held focus asks the launcher to take focus once it is back.
         */
        const launcherFocus = { pending: false }
        const terminal = createTerminalSource({
          onAutoMinimize: () => {
            const dock = document.querySelector('.wsm-terminalDock')
            if (dock !== null && dock.contains(document.activeElement)) launcherFocus.pending = true
          },
        })
        /**
         * Close one Host terminal and restore focus when its visible tab goes
         * away. Both the tab's own close button and its shared context menu
         * use this operation, so batch actions retain the ordinary close
         * semantics (including neighbour selection and error notices).
         */
        const closeTerminalTab = async (id) => {
          const wasActive = terminal.store.getSnapshot().activeId === id
          const dock = document.querySelector('.wsm-terminalDock')
          try {
            await terminal.close(id)
          } catch (error) {
            const message = error instanceof Error ? error.message : String(error)
            notify(`${t('terminal.closeError')} — ${message}`)
            return false
          }
          if (wasActive && dock?.dataset.open === 'true') {
            window.requestAnimationFrame(() => {
              const selected = dock.querySelector('[role="tab"][aria-selected="true"]')
              const pane = dock.querySelector('.wsm-terminalPane[data-active="true"] textarea')
              const target = pane ?? selected
                ?? dock.querySelector('.wsm-terminalNew:not([disabled])')
                ?? dock.querySelector('.wsm-terminalEmpty button')
                ?? dock
              target?.focus?.({ preventScroll: true })
            })
          }
          return true
        }
        ctx.effect(() => ctx.contextMenus.register({
          id: 'workspace-magic.terminal-tab',
          target: 'workspace-magic.terminal-tab',
          order: 100,
          observe: () => [terminal.store, ctx.locale],
          resolve: ({ id, ids }) => {
            const state = terminal.store.getSnapshot()
            const exists = state.tabs.some(tab => tab.id === id)
            const others = ids.filter(tabId => tabId !== id && state.tabs.some(tab => tab.id === tabId))
            return [
              {
                id: 'close',
                label: t('terminal.closeTab'),
                disabled: !exists,
                run: async () => { await closeTerminalTab(id) },
              },
              {
                id: 'close-others',
                label: t('terminal.closeOtherTabs'),
                disabled: !exists || others.length === 0,
                run: async () => {
                  // The retained tab may have been in the background: reveal
                  // it before removing its siblings, exactly like a tab click.
                  terminal.activate(id)
                  // A process may take its termination grace period to exit;
                  // start every close together instead of accumulating one
                  // such wait per tab.
                  await Promise.all(others.map(closeTerminalTab))
                },
              },
              {
                id: 'close-all',
                label: t('terminal.closeAllTabs'),
                separatorBefore: true,
                run: async () => {
                  await Promise.all(ids.map(closeTerminalTab))
                },
              },
            ]
          },
        }), 'workspace-magic: terminal-tab context menu')
        let terminalChunkPromise
        const loadTerminalChunk = () => {
          terminalChunkPromise ??= Promise.resolve()
            .then(() => require.async('./client.terminal.js'))
            .catch((error) => {
              terminalChunkPromise = undefined
              throw error
            })
          return terminalChunkPromise
        }

        ctx.effect(() => {
          const element = document.createElement('style')
          element.dataset.pluginCss = 'workspace-magic'
          element.textContent = STYLES
          document.head.appendChild(element)
          return () => {
            element.remove()
            // The vendored xterm stylesheet is inserted on first terminal
            // open; an unload must not leave it behind for the next copy.
            document.getElementById('workspace-magic-terminal-css')?.remove()
          }
        }, 'workspace-magic: stylesheet')
        // Stop this browser's pumps when the plugin unloads. Host terminals
        // belong to the Host process and are deliberately left running.
        ctx.effect(() => () => { terminal.dispose() }, 'workspace-magic: terminal pumps')

        // No tree renders the document, so a failed read must at least speak:
        // one notice per failed load, instead of silently missing menu rows.
        groups.setOnError((error) => {
          const message = error?.code === 'route-missing'
            ? t('error.routeMissing')
            : error instanceof Error ? error.message : String(error)
          notify(`${t('error.load')} — ${message}`)
        })
        // The open `>=` version gate admits every future release, so a moved
        // host surface can no longer refuse to load the plugin — it can only
        // degrade one surface afterwards. While the running release differs
        // from the one this build was adapted against, say so once per page:
        // the user learns the plugin is riding in compatibility mode, and the
        // nudge to adapt reaches the developer through them.
        groups.setReady((value) => {
          if (compatAnnounced) return
          compatAnnounced = true
          const running = typeof value?.dshVersion === 'string' ? value.dshVersion : ''
          if (running !== '' && running !== ADAPTED_DSH_VERSION) {
            notify(t('notice.compatMode', { version: running }))
          }
          // A newer plugin release wrote records this build's validators
          // refuse, so the execution lists are quietly incomplete. Say so
          // once per page; the rows keep a disabled execution control with
          // the same hint while the mismatch lasts.
          if ((value?.executionsDropped ?? 0) > 0) {
            notify(t('exec.degraded.notice', {
              n: value.executionsDropped,
              version: value.minReadVersion ?? '',
            }))
          }
        })
        groups.load()
        ctx.on('connection/reset', () => {
          closeDialog()
          // History captured before the reset can no longer match what the
          // other machine holds, so an undo would guess instead of restore.
          undoStack.length = 0
          groups.load()
          if (terminal.store.getSnapshot().open) terminal.open()
        })
        // A Workspace registered while the app runs may point at a directory
        // that already carries a project document (cloned, pulled, or added
        // from another machine). The Host adopts such a document on its next
        // `state` read, so re-read whenever the set of Workspaces changes;
        // only then can the new Workspace's persistence start out on and
        // its groups appear without a reload.
        ctx.effect(() => {
          const list = ctx.get('workspaces')?.list
          if (list === undefined) return () => {}
          let known
          let first = true
          const check = () => {
            const items = list.getSnapshot?.()?.items ?? []
            const ids = items.map(entry => entry.workspaceId).sort().join('\n')
            if (ids === known) return
            known = ids
            // The first pass only records the current set; `load()` above
            // already covers it.
            if (first) { first = false; return }
            groups.load()
          }
          check()
          const unsubscribe = list.subscribe?.(check)
          return () => { unsubscribe?.() }
        }, 'workspace-magic: adopt project documents of new workspaces')

        /** Persist one mutation and publish the returned document. */
        const mutate = async (op, payload) => {
          const value = await call(op, payload)
          groups.publish(value)
        }

        /** Wrap an operation so a failure becomes one notice instead of an unhandled rejection. */
        const report = async (text, run) => {
          try {
            await run()
          } catch (error) {
            const message = error instanceof Error ? error.message : String(error)
            const code = error instanceof Error ? error.code : undefined
            if (code === 'duplicate-name') notify(t('error.duplicate'))
            else if (code === 'too-deep') notify(t('error.tooDeep'))
            else if (code === 'invalid-parent') notify(t('error.invalidParent'))
            else if (code === 'invalid-argument' && message.includes('must not be empty')) notify(t('error.name'))
            else notify(`${text} — ${message}`)
            throw error
          }
        }

        /** Run an operation and ignore its rejection after it was reported. */
        const attempt = (text, run) => { void report(text, run).catch(() => {}) }

        /**
         * Forked Sessions inherit the source Session's group position. The
         * shipped fork places its child only in the native manual order; it
         * knows nothing about this plugin's groups, so without this wrapper the
         * child would drop into the Workspace's ungrouped list. The wrapper
         * chains onto `sessions.fork`'s own `onCreated` (which the Host's
         * `placeFork` also runs through), so both placements happen. Side
         * conversations are excluded: they live under their source in the chat
         * view, never as sidebar rows, so adding them to a group would only
         * clutter the tree. The child also snapshots the group's current
         * assembled prompt like any Session started from the group — a fork
         * re-composes its system prompt from scratch, so without a snapshot it
         * would silently lose the group context its source had.
         */
        const WRAPPED_FORK = Symbol('workspace-magic.fork')
        const wrapForkInheritance = () => {
          const sessions = ctx.sessions
          if (typeof sessions?.fork !== 'function') return
          if (sessions.fork[WRAPPED_FORK] === true) return
          const original = sessions.fork.bind(sessions)
          const wrapped = async (opts = {}) => {
            const sourceId = opts.sessionId
            const state = groups.store.getSnapshot()
            const owner = state.status === 'ready' && typeof sourceId === 'string'
              ? state.groups.find(group => group.sessionIds.includes(sourceId))
              : undefined
            const inherits = owner !== undefined && opts.origin !== 'side'
            if (!inherits) return original(opts)
            const prompt = assemblePrompt(ancestorsOf(owner.id))
            return original({
              ...opts,
              onCreated: (childId) => {
                try { opts.onCreated?.(childId) } catch (error) {
                  console.warn('[wsm] 分叉回调失败：', error)
                }
                attempt(t('error.group'), async () => {
                  await mutate('addSession', {
                    id: owner.id,
                    sessionId: childId,
                    ...(prompt.trim() === '' ? {} : { prompt }),
                  })
                  notify(t('notice.forkedIn', { name: owner.name }))
                })
              },
            })
          }
          wrapped[WRAPPED_FORK] = true
          sessions.fork = wrapped
        }
        wrapForkInheritance()

        /**
         * Concatenate the prompts of one ancestor chain (root first) into the
         * one plain text handed to the Host as a Session's hidden context. A
         * non-empty group directory contributes the fixed leading prompt
         * "请在 <directory> 路径下开展工作"; with nested groups only the
         * nearest directory down the chain is used. Each stored prompt is kept
         * verbatim, blank levels are skipped, and the remaining pieces are
         * separated by a single space. A fixed label introduces the assembled
         * group prompt, including the optional directory prompt. The fixed
         * label follows the user's app language; stored user-authored prompts
         * and the existing directory wording stay unchanged.
         * @param {object[]} chain - ancestor groups in root-to-group order.
         * @returns {string} the assembled prompt; empty when no level speaks.
         */
        function assemblePrompt(chain) {
          let nearestDirectory = ''
          for (let index = chain.length - 1; index >= 0; index -= 1) {
            const directory = chain[index].directory
            if (typeof directory === 'string' && directory.trim() !== '') {
              nearestDirectory = directory.trim()
              break
            }
          }
          const directoryPrompt = nearestDirectory === '' ? '' : `请在 ${nearestDirectory} 路径下开展工作`
          const prompt = [directoryPrompt, ...chain
            .map(entry => (typeof entry.prompt === 'string' ? entry.prompt : ''))]
            .filter(text => text.trim() !== '')
            .join(' ')
          return prompt === '' ? '' : `${t('prompt.projectPrefix')}${prompt}`
        }

        /**
         * The ancestor chain of one group in the current document, root first,
         * then the group itself. Each level keeps its own starter prompt, so
         * this list is the order in which prompts concatenate.
         */
        const ancestorsOf = (groupId) => {
          const state = groups.store.getSnapshot()
          const byId = new Map(state.groups.map(group => [group.id, group]))
          const chain = []
          const seen = new Set()
          let cursor = byId.get(groupId)
          while (cursor !== undefined && !seen.has(cursor.id)) {
            seen.add(cursor.id)
            chain.unshift(cursor)
            cursor = cursor.parentId === undefined ? undefined : byId.get(cursor.parentId)
          }
          return chain
        }

        /**
         * Open a new Session in one group. The chain of prompts — every level
         * of the group's ancestry, outermost first, with the group's own last
         * — is handed to the Host as hidden context for that Session, so the
         * composer stays empty and the prompt never appears in the transcript.
         * Creation and group membership report separately, so a failed write
         * never hides the Session that was already created.
         * @param {object} group - target group.
         */
        const startSessionInGroup = async (group) => {
          const uiWorkspace = ctx.get('uiWorkspace')
          const sessions = ctx.get('sessions')
          if (uiWorkspace === undefined || sessions === undefined) {
            notify(t('error.create'))
            return
          }
          let sessionId
          try {
            // A fresh Session, not another group's reusable blank: the group is
            // the entry point, so its prompt must not be appended to whatever a
            // different group left in an unsent draft.
            sessionId = await sessions.create({ workspaceId: group.workspaceId })
          } catch (error) {
            notify(`${t('error.create')} — ${error instanceof Error ? error.message : String(error)}`)
            return
          }
          // Every level speaks: root-to-group order, joined by a single space
          // into one plain text with nothing added (see `assemblePrompt`). The
          // Host snapshots this text for the Session; later edits to the group
          // do not change it.
          const prompt = assemblePrompt(ancestorsOf(group.id))
          try {
            // Persist the hidden prompt before opening the Session, so the
            // first message can never be sent without it.
            await mutate('addSession', {
              id: group.id,
              sessionId,
              ...(prompt.trim() === '' ? {} : { prompt }),
            })
          } catch (error) {
            uiWorkspace.openSession(sessionId)
            notify(`${t('error.group')} — ${error instanceof Error ? error.message : String(error)}`)
            return
          }
          uiWorkspace.openSession(sessionId)
        }

        /**
         * Run one execution as a new terminal tab. The Host creates the PTY,
         * sets the working directory, and writes the command itself, so no
         * shell-specific "cd … && …" line is composed in the browser. Both
         * modes share this path — a background run just leaves the dock
         * minimized so its errors stay readable in the tab without pulling the
         * page's focus down into the panel.
         */
        const runInTerminalDock = async (execution, background = false) => {
          try {
            // An empty cwd means "the Workspace (project) root". A relative
            // cwd (`./docs`, stored against the Workspace root so a project
            // clone keeps it valid) must become absolute before the Host
            // spawns the shell; an absolute one passes through untouched.
            const root = workspacePath(execution.workspaceId)
            const storedCwd = execution.cwd.trim()
            const cwd = storedCwd === ''
              ? (typeof root === 'string' ? root : '')
              : (isRelativeCwd(storedCwd) && typeof root === 'string'
                ? composeWorkspacePath(root, storedCwd)
                : storedCwd)
            const info = await terminal.create({
              title: execution.name,
              cwd,
              command: execution.command,
              ...(background ? { background: true } : {}),
            })
            if (background) {
              notify(t('exec.startedBackground', { name: execution.name }))
              watchBackgroundRun(execution, info)
            } else {
              terminal.activate(info.id)
              notify(t('exec.started', { name: execution.name }))
            }
          } catch (error) {
            const code = error instanceof Error ? error.code : undefined
            if (code === 'route-missing' || code === 'terminal-unavailable' || code === 'terminal/unavailable') {
              notify(t('exec.error.noTerminal'))
              return
            }
            if (code === 'terminal/limit') {
              notify(t('terminal.limit'))
              return
            }
            const message = error instanceof Error ? error.message : String(error)
            notify(`${t('exec.error')} — ${message}`)
          }
        }

        /**
         * Run one execution silently. The command starts as a real process on
         * the Host, but nothing about it reaches the dock or the page: no tab,
         * no output, no error, no completion notice. One "started" toast is
         * the entire surface; a failure here is silent by design, except for
         * the environment-level cases (no terminal service, too many runs)
         * that mean the command never started at all.
         */
        const runSilent = async (execution) => {
          const root = workspacePath(execution.workspaceId)
          const storedCwd = execution.cwd.trim()
          const cwd = storedCwd === ''
            ? (typeof root === 'string' ? root : '')
            : (isRelativeCwd(storedCwd) && typeof root === 'string'
              ? composeWorkspacePath(root, storedCwd)
              : storedCwd)
          try {
            await call('terminal.runSilent', { cwd, command: execution.command })
            notify(t('exec.startedSilent', { name: execution.name }))
          } catch (error) {
            const code = error instanceof Error ? error.code : undefined
            if (code === 'route-missing' || code === 'terminal-unavailable' || code === 'terminal/unavailable') return
            if (code === 'terminal/limit') notify(t('terminal.limit'))
            // Everything else stays quiet too: a silent run reports nothing.
          }
        }

        /** Pending background runs whose completion still needs a notice. */
        const pendingRuns = new Map()
        ctx.effect(() => () => { pendingRuns.clear() }, 'workspace-magic: background runs')
        /**
         * Announce one background run's outcome. The tab itself shows
         * everything the process printed; this watcher exists so the person is
         * told the run settled even while the dock stays minimized. Settled
         * here means the tab left the dock (closed by hand, the page went
         * away, the Host lost it) or its process exited with a nonzero code —
         * an ordinary exit ends the shell and the tab, which then reports
         * `closed` like any other finished tab.
         */
        const watchBackgroundRun = (execution, run) => {
          if (run === undefined || run?.id === undefined) return
          if (pendingRuns.has(run.id)) return
          const settle = (reason, detail) => {
            if (!pendingRuns.delete(run.id)) return
            unwatch()
            if (reason === 'failed') {
              const message = detail?.error !== undefined ? ` — ${detail.error}` : ''
              notify(t('exec.done.failed', { name: execution.name, detail: message }))
              return
            }
            if (detail?.signal !== null && detail?.signal !== undefined) {
              notify(t('exec.done.failedSignal', { name: execution.name, signal: detail.signal }))
            } else if (typeof detail?.exitCode === 'number' && detail.exitCode !== 0) {
              notify(t('exec.done.failedCode', { name: execution.name, code: detail.exitCode }))
            } else if (reason === 'closed') {
              notify(t('exec.done.cancelled', { name: execution.name }))
            } else {
              notify(t('exec.done.ok', { name: execution.name }))
            }
          }
          const unwatch = terminal.watchExit(run.id, settle)
          // The dock's own pumps are silent while the panel stays minimized,
          // so a plain exit would go unnoticed until the tab is closed; this
          // poll settles the run the moment the process ends. `null` means
          // the tab already left the dock and the exit watcher above spoke.
          const stopPolling = terminal.watchSettled(run.id, (detail) => {
            if (detail === null) return
            if (detail.error !== undefined) {
              settle('failed', detail)
              return
            }
            if (detail.signal !== null && detail.signal !== undefined) {
              settle('signal', detail)
              return
            }
            if (typeof detail.exitCode === 'number' && detail.exitCode !== 0) {
              settle('code', detail)
              return
            }
            settle('exited', detail)
          })
          const stopBoth = () => { stopPolling(); unwatch() }
          pendingRuns.set(run.id, true)
          return stopBoth
        }

        /** Run one execution in its chosen mode. */
        const runExecution = (execution) => {
          if (execution === undefined) return
          // Last line of defense: while unreadable records exist on disk, no
          // execution runs, even if a caller slipped past a disabled button
          // (a stale submenu, a future dialog, an extension point). The
          // record this action received may itself be from an older snapshot.
          if ((groups.store.getSnapshot().executionsDropped ?? 0) > 0) {
            notify(t('exec.degraded.hint', { version: groups.store.getSnapshot().minReadVersion ?? '' }))
            return
          }
          if (execution.mode === 'silent') void runSilent(execution)
          else void runInTerminalDock(execution, execution.mode === 'background')
        }

        const actions = {
          closeDialog,
          closePromptDialog,
          openDialog,
          startSessionInGroup,
          runExecution,
          /**
           * New Session at the Workspace's outer level. Create a fresh Session
           * instead of going through the shipped `uiWorkspace.startSession`:
           * that service reuses the first blank Session of the Workspace, and a
           * blank draft created from a group is still a member of that group
           * (with its hidden prompt snapshot). Reusing it would silently make
           * the Workspace button open a group Session, so this action always
           * mints an ungrouped draft.
           */
          createSessionInWorkspace: async (workspaceId) => {
            const uiWorkspace = ctx.get('uiWorkspace')
            const sessions = ctx.get('sessions')
            if (uiWorkspace === undefined || sessions === undefined) {
              notify(t('error.create'))
              return
            }
            try {
              const sessionId = await sessions.create({ workspaceId })
              uiWorkspace.openSession(sessionId)
            } catch (error) {
              notify(`${t('error.create')} — ${error instanceof Error ? error.message : String(error)}`)
            }
          },
          createGroup: (workspaceId, name, prompt, sessionId, parentId, directory) => attempt(t('error.save'), async () => {
            const value = await call('createGroup', { workspaceId, name, prompt, parentId, directory })
            groups.publish(value)
            const created = (value.groups ?? []).find(group => group.workspaceId === workspaceId
              && (group.parentId ?? undefined) === parentId
              && group.name === name)
            closeDialog()
            notify(t('notice.created', { name: created?.name ?? name }))
            // The group exists at this point; a failed membership write must
            // not read as a failed creation.
            if (sessionId !== undefined && created !== undefined) {
              try {
                await mutate('addSession', { id: created.id, sessionId })
              } catch (error) {
                notify(`${t('error.save')} — ${error instanceof Error ? error.message : String(error)}`)
              }
            }
          }),
          openSession: (sessionId) => { ctx.get('uiWorkspace')?.openSession(sessionId) },
          setGroupExpanded: (id, expanded) => attempt(t('error.save'), async () => {
            await mutate('setExpanded', { id, expanded })
          }),
          editGroup: (id, name, prompt, directory) => attempt(t('error.save'), async () => {
            await mutate('editGroup', { id, name, prompt, directory })
            closeDialog()
            notify(t('notice.edited', { name }))
          }),
          deleteGroup: (id, name) => attempt(t('error.save'), async () => {
            await mutate('deleteGroup', { id })
            closeDialog()
            notify(t('notice.deleted', { name }))
          }),
          /** Drag-and-drop reorders or re-nests a group; the Host validates the move. */
          moveGroup: (id, placement) => attempt(t('error.save'), async () => {
            const before = groupUndoSnapshot(id)
            await mutate('moveGroup', { id, ...placement })
            if (before !== undefined) pushUndo({ kind: 'group', ...before })
          }),
          /** Drag-and-drop reorders Workspaces; the Host owns the durable order. */
          reorderWorkspace: (workspaceId, beforeWorkspaceId) => attempt(t('error.save'), async () => {
            const workspaces = ctx.get('workspaces')
            if (workspaces === undefined || typeof workspaces.insertBefore !== 'function') return
            const before = workspaceUndoSnapshot(workspaceId)
            await workspaces.insertBefore(workspaceId, beforeWorkspaceId)
            if (before !== undefined) pushUndo({ kind: 'workspace', ...before })
          }),
          /** Drag-and-drop takes a Session from its current group into another. */
          moveSessionToGroup: (group, sessionId) => attempt(t('error.save'), async () => {
            const before = sessionUndoSnapshot(sessionId)
            await mutate('addSession', { id: group.id, sessionId })
            pushUndo({ kind: 'session', ...before })
            notify(t('notice.moved', { name: group.name }))
          }),
          /** Dropping a Session onto its Workspace header makes it ungrouped. */
          removeSessionFromGroups: (sessionId) => attempt(t('error.save'), async () => {
            const state = groups.store.getSnapshot()
            const owner = state.groups.find(group => group.sessionIds.includes(sessionId))
            if (owner === undefined) return
            const before = sessionUndoSnapshot(sessionId)
            await mutate('removeSession', { id: owner.id, sessionId })
            pushUndo({ kind: 'session', ...before })
            notify(t('notice.ungrouped'))
          }),
          createExecution: (payload) => attempt(t('exec.error'), async () => {
            const { returnToManage, workspaceTitle, manage, ...fields } = payload
            const value = await call('createExecution', fields)
            groups.publish(value)
            if (returnToManage === true) {
              openDialog({
                kind: 'execution.manage',
                workspaceId: payload.workspaceId,
                groupId: payload.groupId,
                workspaceTitle,
                cwd: fields.cwd,
                ...(manage === undefined ? {} : manage),
              })
            } else {
              closeDialog()
            }
            notify(t('exec.created', { name: payload.name }))
          }),
          editExecution: (id, payload) => attempt(t('exec.error'), async () => {
            const { returnToManage, manage, ...fields } = payload
            const value = await call('editExecution', { id, ...fields })
            groups.publish(value)
            if (returnToManage === true && manage !== undefined) openDialog({ kind: 'execution.manage', ...manage })
            else closeDialog()
            notify(t('exec.edited', { name: fields.name }))
          }),
          deleteExecution: (execution) => attempt(t('exec.error'), async () => {
            const { returnToManage, manage } = execution
            const value = await call('deleteExecution', { id: execution.id })
            groups.publish(value)
            if (returnToManage === true && manage !== undefined) openDialog({ kind: 'execution.manage', ...manage })
            else closeDialog()
            notify(t('exec.deleted', { name: execution.name }))
          }),
        }

        /* ------------------------------------------------------------ view mode */

        /**
         * The region's grouping mode, owned by this plugin because the
         * shipped menu's list is fixed. `topic` is this plugin's own mode;
         * every other value is the shipped browser's own and renders it.
         * The mode also gates this plugin's context-menu rows: the
         * group-creation entries appear only while the topic view is active.
         */
        const readMode = () => {
          try {
            return localStorage.getItem(VIEW_MODE_KEY) === 'workspace' ? 'workspace' : 'topic'
          } catch {
            // Storage can be unavailable (private mode); keep the default view.
            return 'topic'
          }
        }
        const modeStore = createStore(readMode())
        /** Switch grouping mode and remember the explicit choice across reloads. */
        const setMode = (mode) => {
          modeStore.set(mode)
          try {
            localStorage.setItem(VIEW_MODE_KEY, mode === 'topic' ? 'topic' : 'workspace')
          } catch {
            // Storage can be unavailable (private mode); the mode still applies
            // for this page load.
          }
        }
        /**
         * Session ordering inside the topic view. "active" puts sessions that
         * are working or awaiting the user's view above all others; anything
         * else keeps the list's stored order. The shipped browser's own
         * `manual`/`updated` choices stay selectable in the same menu and
         * apply their usual ordering to the topic view too.
         */
        const readOrderMode = () => {
          try {
            const stored = localStorage.getItem(ORDER_MODE_KEY)
            return stored === 'manual' || stored === 'updated' ? stored : 'active'
          } catch {
            // Storage can be unavailable (private mode); keep the default order.
            return 'active'
          }
        }
        const orderStore = createStore(readOrderMode())
        const setOrderMode = (order) => {
          orderStore.set(order)
          try {
            localStorage.setItem(ORDER_MODE_KEY, order)
          } catch {
            // Storage can be unavailable; the order still applies for this page load.
          }
        }
        // ⌘Z on macOS and Ctrl+Z elsewhere reverse the newest drag gesture.
        // Capture phase so the page's own handlers cannot swallow it first;
        // text fields, the terminal screen and native modal dialogs keep
        // their own undo, and the chord is only consumed while history exists.
        ctx.effect(() => {
          const platform = () => groups.store.getSnapshot().platform
            ?? (typeof navigator === 'object' ? navigator?.platform ?? navigator?.userAgent : undefined)
          const onKeyDown = (event) => {
            if (!isUndoShortcut(event, platform())) return
            if (isUndoOwnedByTarget(event.target)) return
            if (undoStack.length === 0 || undoInFlight) return
            event.preventDefault()
            event.stopPropagation()
            void undoLast()
          }
          window.addEventListener('keydown', onKeyDown, true)
          return () => { window.removeEventListener('keydown', onKeyDown, true) }
        }, 'workspace-magic: undo drag shortcut')
        /**
         * The shipped browser owns its own grouping store; switching only the
         * plugin mode would reveal whatever grouping it had before. Its
         * registration handle carries the very instance the browser reads
         * (`create()` is pinned to it), so write "WorkSpace" there too. The
         * store is found by its action, so a renamed persist key keeps the
         * fallback working.
         */
        const selectNativeWorkspaceGrouping = () => {
          try {
            const entries = ctx.slots?.entries?.('sidebar.workspaces') ?? []
            for (const entry of entries) {
              const handle = entry?.store
              if (typeof handle?.create !== 'function') continue
              if (typeof handle?.spec?.actions?.setGroupBy !== 'function') continue
              const instance = handle.create()
              if (typeof instance?.actions?.setGroupBy === 'function') {
                instance.actions.setGroupBy('workspace')
                return true
              }
            }
          } catch (error) {
            console.warn('[wsm] 无法切回原生「按工作区」分组方式：', error)
          }
          return false
        }
        /**
         * Leave the topic view for the shipped browser, landing on the plain
         * "WorkSpace" grouping. Called from the host when the topic tree
         * crashes or has no list seat to render into. The mode change is
         * remembered, so a reload stays on the safe view.
         */
        const fallbackToWorkspace = (detail, notice = 'notice.topicFallback') => {
          if (modeStore.getSnapshot() !== 'topic') return
          selectNativeWorkspaceGrouping()
          setMode('workspace')
          if (typeof detail === 'string') notify(`${t('error.topicCrashed')} — ${detail}`)
          else notify(t(notice))
        }

        /* ---------------------------------------------------------------- menu */

        /** Observables that change what a menu resolves, owned by this plugin. */
        const menuSources = () => {
          const list = ctx.get('sessions')?.list
          // The mode store is what makes the group-creation rows appear and
          // disappear as the grouping mode switches, even mid-menu.
          const sources = [groups.store, ctx.locale, modeStore]
          return list === undefined ? sources : [...sources, list]
        }

        // Creating a group belongs to the topic-grouping view: only there does
        // the Workspace menu gain one row alongside every shipped row (rename,
        // archive-all, delete, reveal). In the shipped grouping modes the
        // group and execution rows resolve to nothing, so the right-click
        // menu is the shipped menu plus the project-persistence status row.
        ctx.effect(() => ctx.contextMenus.register({
          id: 'workspace-magic.groups',
          target: 'workspace',
          order: 150,
          observe: menuSources,
          resolve: ({ workspaceId, path, displayTitle }) => {
            const state = groups.store.getSnapshot()
            // Project persistence is a property of the Workspace, not of the
            // topic view, so its row appears in every grouping mode. The
            // status light and the state word are both fixed at resolve time,
            // from the same snapshot the row's click toggles.
            const projectBacked = state.persistence?.[workspaceId] === true
            const persistRow = {
              id: PERSIST_ROW_ID,
              label: h('span', {
                className: 'wsm-persistLabel',
                'data-on': projectBacked ? 'true' : 'false',
              }, [
                h('span', { key: 'name', className: 'wsm-persistName' }, t('persist.project')),
                h('span', { key: 'state', className: 'wsm-persistState' },
                  t(projectBacked ? 'persist.on' : 'persist.off')),
              ]),
              icon: { key: persistenceIconKey(projectBacked) },
              run: () => { void toggleProjectPersistence(workspaceId, path, !projectBacked) },
            }
            if (modeStore.getSnapshot() !== 'topic') return [persistRow]
            // Workspace-level executions only: group-owned executions belong
            // to their own group's menu and manager, never to the Workspace.
            const executions = (state.executions ?? []).filter(entry => entry.workspaceId === workspaceId
              && entry.groupId === undefined)
            // A version mismatch grays the execution rows out below.
            const executionsDegraded = (state.executionsDropped ?? 0) > 0
            const rows = [
              {
                id: 'new-group',
                label: t('newGroup'),
                icon: { key: 'workspace-magic.new-group' },
                run: () => { openDialog({ kind: 'create', workspaceId }) },
              },
              {
                id: 'new-execution',
                label: t('execMenu.new'),
                icon: { key: 'workspace-magic.run' },
                run: () => { openDialog({ kind: 'execution.create', workspaceId, cwd: '' }) },
              },
            ]
            if (executions.length > 0) {
              rows.push({
                id: 'manage-executions',
                label: t('execMenu.manage'),
                icon: { key: 'workspace-magic.manage' },
                // A version mismatch grays every execution row out: the
                // records behind this list are unreadable until an upgrade.
                disabled: executionsDegraded,
                run: () => { openDialog({ kind: 'execution.manage', workspaceId, workspaceTitle: displayTitle, cwd: path }) },
              })
            }
            if (executions.length > 0) {
              rows.push({
                id: 'run-execution',
                label: t('execMenu.run'),
                icon: { key: 'workspace-magic.run' },
                disabled: executionsDegraded,
                children: executionRunRows(executions, actions),
              })
            }
            rows.push({ ...persistRow, separatorBefore: true })
            return rows
          },
        }), 'workspace-magic: workspace context menu')

        /**
         * Move one Workspace's groups and executions between this machine and
         * its project directory, then publish the Host's answer. A failure is
         * reported and leaves the status row where it was.
         * @param {string} workspaceId - Workspace to switch.
         * @param {string} workspacePath - its directory, the project root.
         * @param {boolean} enabled - whether the records should live in the project.
         */
        const toggleProjectPersistence = async (workspaceId, workspacePath, enabled) => {
          try {
            const value = await call('setPersistence', { workspaceId, path: workspacePath, enabled })
            groups.publish(value)
            notify(t(enabled ? 'persist.enabled' : 'persist.disabled', {
              directory: value.projectDirectory ?? '.dsh/dsh-workspace-magic/',
            }))
          } catch (error) {
            notify(`${t('persist.failed')} — ${error instanceof Error ? error.message : String(error)}${t('persist.retry')}`)
          }
        }

        // Declared before the contribution above so the resolver never sees
        // an uninitialized binding.

        /** Directory of one Workspace, from the Workspace controller snapshot. */
        const workspacesSnapshot = () => ctx.get('workspaces')?.list?.getSnapshot?.()
        const workspacePath = (workspaceId) => workspacesSnapshot()?.items?.find(entry => entry.workspaceId === workspaceId)?.path
        const workspaceTitle = (workspaceId) => workspacesSnapshot()?.items?.find(entry => entry.workspaceId === workspaceId)?.title

        /** Workspace id owning a Session, from the Workspace controller snapshot. */
        const workspaceOfSession = (sessionId) => {
          const snapshot = ctx.get('workspaces')?.list?.getSnapshot()
          return snapshot?.items?.find(workspace => workspace.sessionIds.includes(sessionId))?.workspaceId
        }

        /**
         * A stable selector hook over one observable, for components that run
         * outside the renderer's standard-seat kit (the topic view's portal).
         * `useSyncExternalStore` with a selector gives the same identity-stable
         * read the shipped rows get from their injected hooks.
         */
        const selectorHookOf = (source) => (selector = (value) => value) => useSyncExternalStore(
          source.subscribe,
          () => selector(source.getSnapshot()),
        )

        /**
         * The shipped row facts the topic view's Workspace row renders with,
         * projected once from the same services the shipped browser reads, so
         * its New Session hint, menu-open pinning, access gating, ellipsis
         * button and hover paths all match the default view. The projection
         * recomputes only when one of the sources changes identity.
         */
        const menuFactsSource = (() => {
          const shortcuts = ctx.get('shortcuts')
          const remoteAccess = ctx.get('remoteAccess')
          const sources = [
            ctx.contextMenus.opener,
            ...(shortcuts?.catalog !== undefined ? [shortcuts.catalog] : []),
          ]
          let seen
          let value
          return {
            getSnapshot: () => {
              const current = sources.map(source => source.getSnapshot())
              if (value === undefined || current.some((snap, index) => snap !== seen?.[index])) {
                seen = current
                const catalog = shortcuts?.catalog?.getSnapshot?.() ?? []
                value = {
                  newShortcut: Array.isArray(catalog)
                    ? catalog.find(row => row.id === 'session.new')
                    : undefined,
                  useOpener: selectorHookOf(ctx.contextMenus.opener),
                  /**
                   * The shared ellipsis control, rebuilt on the shipped row
                   * button's exact behavior (`contextMenu.button`, size row):
                   * same opener contract, same anchor point under the button,
                   * same toggle semantics — with `ctx.contextMenus.open` as
                   * the store side.
                   */
                  toggleMenu: (button, target, point) => {
                    if (ctx.contextMenus.opener.getSnapshot() === button) {
                      ctx.contextMenus.close()
                      return
                    }
                    ctx.contextMenus.open(target, point, { opener: button })
                  },
                  /**
                    * The execution marker's toggle, bound to one row's opener
                    * and executions target up front so the row's click handler
                    * only supplies the anchor point. Same toggle semantics as
                    * the ellipsis: a click while this opener's submenu is up
                    * closes it, otherwise the submenu opens under the marker.
                    * Unlike the row's right-click menu this popup lists only
                    * the row's executions (run / manage), never its group rows.
                    */
                  toggleExecutions: (opener, target) => (point) => {
                    if (ctx.contextMenus.opener.getSnapshot() === opener) {
                      ctx.contextMenus.close()
                      return
                    }
                    ctx.contextMenus.open(target, point, { opener })
                  },
                  useWorkspaceAccess: (workspaceId, action) => {
                    const source = remoteAccess?.source?.('workspace', workspaceId, action)
                    return source !== undefined && source.getSnapshot() === true
                  },
                }
              }
              return value
            },
            subscribe: (listener) => {
              const offs = sources.map(source => source.subscribe(listener))
              return () => { for (const off of offs) off() }
            },
          }
        })()

        /** Host facts (the account home) for the topic view's hover paths. Resolved lazily:
         *  the remote service may activate after this plugin's apply, and a one-time
         *  capture would freeze absence for the page's lifetime. */
        const hostInfoSource = (() => {
          return {
            getSnapshot: () => ctx.get('remote')?.$host,
            subscribe: (listener) => ctx.on('connection/reset', listener),
          }
        })()

        // A Session manages its own membership from its row menu: the group it
        // sits in offers "Remove from group", and every other group of the same
        // Workspace is one row away. These rows belong to the topic grouping
        // view alone; the shipped workspace view keeps its native Session menu
        // completely untouched.
        ctx.effect(() => ctx.contextMenus.register({
          id: 'workspace-magic.session-group',
          target: 'session',
          order: 500,
          observe: menuSources,
          resolve: ({ sessionId, displayTitle }) => {
            if (modeStore.getSnapshot() !== 'topic') return []
            const state = groups.store.getSnapshot()
            if (state.status !== 'ready') return []
            const current = state.groups.find(group => group.sessionIds.includes(sessionId))
            const workspaceId = current?.workspaceId ?? workspaceOfSession(sessionId)
            if (workspaceId === undefined) return []
            const rows = []
            if (current !== undefined) {
              rows.push({
                id: 'leave',
                label: t('removeSession'),
                icon: { key: 'workspace-magic.remove-session' },
                run: () => {
                  attempt(t('error.save'), async () => {
                    const before = sessionUndoSnapshot(sessionId)
                    await mutate('removeSession', { id: current.id, sessionId })
                    pushUndo({ kind: 'session', ...before })
                    notify(t('notice.removed', { name: current.name }))
                  })
                },
              })
            }
            // "New group and move in…" belongs to the topic-grouping view as
            // well.
            if (modeStore.getSnapshot() === 'topic') {
              rows.push({
                id: 'new-group',
                label: t('newGroupForSession'),
                icon: { key: 'workspace-magic.new-group' },
                run: () => { openDialog({ kind: 'create', workspaceId, sessionId, suggestion: displayTitle }) },
              })
            }
            if (rows.length === 0) return []
            // The shipped Session menu ends its own groups with Copy ID at 450,
            // so this contribution starts a new visual group.
            return [{ ...rows[0], separatorBefore: true }, ...rows.slice(1)]
          },
        }), 'workspace-magic: session group menu')

        /**
         * "Dismiss abnormal-termination mark" on a Session row. The logo only
         * renders in the topic view (the native row is untouched), so the
         * dismissal row only appears there too: a menu row without its visible
         * mark would be unexplainable.
         */
        ctx.effect(() => ctx.contextMenus.register({
          id: 'workspace-magic.interrupted',
          target: 'session',
          order: 510,
          observe: menuSources,
          resolve: ({ sessionId }) => {
            if (modeStore.getSnapshot() !== 'topic') return []
            const seq = interrupted.seqOf(sessionId)
            if (seq === undefined) return []
            return [{
              id: 'dismiss-interrupted',
              label: t('interrupted.dismiss'),
              icon: { key: 'workspace-magic.interrupted' },
              run: () => {
                attempt(t('interrupted.failed'), async () => {
                  await interrupted.dismiss(sessionId, seq)
                  notify(t('interrupted.dismissed'))
                })
              },
            }]
          },
        }), 'workspace-magic: session interruption menu')

        /**
         * A group row's own right-click menu (topic view only). Group rows are
         * drawn by this plugin, so they own a dedicated target family; every
         * row here operates on the captured group through the same Host
         * operations the rest of the plugin uses.
         */
        ctx.effect(() => ctx.contextMenus.register({
          id: 'workspace-magic.group-actions',
          target: 'workspace-magic.group',
          order: 100,
          observe: menuSources,
          resolve: ({ groupId }) => {
            if (modeStore.getSnapshot() !== 'topic') return []
            const state = groups.store.getSnapshot()
            if (state.status !== 'ready') return []
            const group = state.groups.find(entry => entry.id === groupId)
            if (group === undefined) return []
            // Executions attached directly to this group; nested groups own
            // their own execution menus.
            const executions = (state.executions ?? []).filter(entry => entry.workspaceId === group.workspaceId
              && entry.groupId === group.id)
            // A version mismatch grays the execution rows out below.
            const executionsDegraded = (state.executionsDropped ?? 0) > 0
            const rows = [
              {
                id: 'new-subgroup',
                label: t('groupMenu.newSubgroup'),
                icon: { key: 'workspace-magic.new-group' },
                run: () => { openDialog({ kind: 'create', workspaceId: group.workspaceId, parentId: group.id }) },
              },
              {
                id: 'new-execution',
                label: t('execMenu.new'),
                icon: { key: 'workspace-magic.run' },
                run: () => { openDialog({ kind: 'execution.create', workspaceId: group.workspaceId, groupId: group.id, cwd: '' }) },
              },
              ...(executions.length === 0 ? [] : [
                {
                  id: 'manage-executions',
                  label: t('execMenu.manage'),
                  icon: { key: 'workspace-magic.manage' },
                  // A version mismatch grays every execution row out: the
                  // records behind this list are unreadable until an upgrade.
                  disabled: executionsDegraded,
                  run: () => { openDialog({ kind: 'execution.manage', workspaceId: group.workspaceId, groupId: group.id, cwd: workspacePath(group.workspaceId), workspaceTitle: workspaceTitle(group.workspaceId) }) },
                },
                {
                  id: 'run-execution',
                  label: t('execMenu.run'),
                  icon: { key: 'workspace-magic.run' },
                  disabled: executionsDegraded,
                  children: executionRunRows(executions, actions),
                },
              ]),
              {
                id: 'edit',
                label: t('groupMenu.edit'),
                icon: { key: 'workspace-magic.edit' },
                run: () => { openDialog({ kind: 'edit', groupId: group.id }) },
              },
              {
                id: 'delete',
                label: t('groupMenu.delete'),
                icon: { key: 'workspace-magic.delete' },
                danger: true,
                separatorBefore: true,
                run: () => { openDialog({ kind: 'delete', groupId: group.id }) },
              },
            ]
            return rows
          },
       }), 'workspace-magic: group row context menu')

        /**
         * The execution marker's own menu (topic view only). The marker sits
         * on a Workspace or group row that owns executions, and its single
         * click opens exactly the row's executions — "Manage executions" and
         * the "Run ▸ name" submenu — never the row's other actions (new
         * group, edit, delete), which stay on the right-click menu. Both the
         * Workspace and group targets funnel into this one family, so the
         * marker and the row's right-click menu share one execution list.
         */
        ctx.effect(() => ctx.contextMenus.register({
          id: 'workspace-magic.executions',
          target: 'workspace-magic.executions',
          order: 100,
          observe: menuSources,
          resolve: (target) => {
            if (modeStore.getSnapshot() !== 'topic') return []
            const state = groups.store.getSnapshot()
            if (state.status !== 'ready') return []
            const groupId = target.groupId
            const workspaceId = target.workspaceId
            const executions = executionsOf(state, workspaceId, groupId)
            if (executions.length === 0) return []
            const degraded = (state.executionsDropped ?? 0) > 0
            const scope = groupId === undefined
              ? { workspaceId, cwd: target.path, workspaceTitle: target.displayTitle }
              : {
                workspaceId,
                groupId,
                cwd: workspacePath(workspaceId),
                workspaceTitle: workspaceTitle(workspaceId),
              }
            return [
              // The mismatch hint leads so a user who clicked the grayed
              // marker still learns why the two rows below are inert.
              ...(degraded ? [{
                id: 'degraded-hint',
                label: t('exec.degraded.hint'),
                disabled: true,
              }] : []),
              {
                id: 'manage-executions',
                label: t('execMenu.manage'),
                icon: { key: 'workspace-magic.manage' },
                disabled: degraded,
                run: () => { openDialog({ kind: 'execution.manage', ...scope }) },
              },
              {
                id: 'run-execution',
                label: t('execMenu.run'),
                icon: { key: 'workspace-magic.run' },
                disabled: degraded,
                children: executionRunRows(executions, actions),
              },
            ]
          },
        }), 'workspace-magic: execution marker menu')

        // A persistence row's status light: green while the Workspace's
        // records live in the project, gray while they live on this machine.
        // The row picks the icon key from the current state, and these two
        // registrations paint it with the shared state-dot colors, so it
        // matches the shipped Session row's indicators in every theme.
        const PersistOnIcon = () => h(StateDot, { state: 'done', size: 12 })
        const PersistOffIcon = () => h(StateDot, { state: 'idle', size: 12 })
        const InterruptedMenuIcon = () => h(InterruptedLogo, { size: 12, label: t('topic.row.interrupted') })
        ctx.slots.inject('contextMenu.icon', function* () {
          for (const [key, Icon] of Object.entries({
            'workspace-magic.new-group': IconFolderOpenRegular,
            'workspace-magic.group': IconLayersOutlineRegular,
            'workspace-magic.add-session': IconPlusOutlineRegular,
            'workspace-magic.remove-session': IconCloseOutlineRegular,
            'workspace-magic.edit': IconEditOutlineRegular,
            'workspace-magic.delete': IconTrashOutlineRegular,
            'workspace-magic.run': IconPlayOutlineRegular,
            'workspace-magic.manage': IconSettingsOutlineRegular,
            'workspace-magic.persist-on': PersistOnIcon,
            'workspace-magic.persist-off': PersistOffIcon,
            'workspace-magic.interrupted': InterruptedMenuIcon,
          })) {
            yield ctx.slots.register({ name: 'contextMenu.icon', key }, Icon)
          }
        })

        /* --------------------------------------------------- topic-grouping view */

        /**
         * Add "Topic grouping" to the shipped view-options menu's grouping
         * section. That menu is a data-driven `Menu` rendered by the shipped
         * browser with a fixed grouping list and no extension seat, so the
         * shared `Menu` primitive is wrapped for as long as this plugin is
         * active: only the view-options menu (the one that carries the
         * shipped "Group by" heading) gains the extra row; every other menu
         * and every other shipped grouping row renders unchanged. The wrapped
         * menu never touches the section header or its controls.
         * Every other menu renders exactly as shipped.
         */
        const installTopicGroupingMenu = () => {
          // The shipped browser requires `.../primitives/client`; this plugin          // requires the bare package. Both names normally resolve to one
          // module record, but a providing table can keep two export objects,
          // so patch every reachable one and restore each on unload.
          const targets = [primitives]
          try {
            const clientPrimitives = require('@deepseek-ai/dsh-client-ui-primitives/client')
            if (clientPrimitives && typeof clientPrimitives === 'object'
              && !targets.includes(clientPrimitives)) targets.push(clientPrimitives)
          } catch {
            // Only the bare export is reachable in this composition.
          }
          const restores = []
          for (const target of targets) {
            const previous = target.Menu
            if (typeof previous !== 'function') continue
            // A hot-reloaded copy of this wrapper still carries the base Menu:
            // wrap that base again instead of stacking wrappers and stale closures.
            const original = typeof previous.__workspaceMagicBase === 'function'
              ? previous.__workspaceMagicBase
              : previous
            const groupIds = ['workspace', 'workspace-tree', 'flat']
            const orderIds = ['manual', 'updated']
            const PatchedMenu = (props) => {
              // Subscribe so the selected grouping row follows mode switches
              // that happen outside this menu (the list's own view).
              const mode = useSyncExternalStore(modeStore.subscribe, modeStore.getSnapshot)
              const orderMode = useSyncExternalStore(orderStore.subscribe, orderStore.getSnapshot)
              const items = Array.isArray(props.items) ? props.items : []
              const isViewOptions = items.some(entry => entry.id === 'group-by')
                && items.some(entry => entry.id === 'workspace-tree')
                && items.some(entry => entry.id === 'flat')
              if (!isViewOptions || items.some(entry => entry.id === 'topic')) {
                // Any other menu is left as shipped.
                return h(original, props)
              }
              const topic = {
                id: 'topic',
                label: t('view.topic'),
                icon: h(IconLayersOutlineRegular, {}),
              }
              const flatIndex = items.findIndex(entry => entry.id === 'flat')
              const nextItems = [...items.slice(0, flatIndex + 1), topic, ...items.slice(flatIndex + 1)]
              const updatedIndex = nextItems.findIndex(entry => entry.id === 'updated')
              // Offer "activity first" beside the shipped order rows while
              // the plugin's own view is the one doing the ordering; shipped
              // grouping modes keep their list and menu exactly as shipped.
              if (updatedIndex >= 0 && mode === 'topic') {
                nextItems.splice(updatedIndex + 1, 0, {
                  id: 'active',
                  label: t('order.active'),
                  icon: h(IconPinOutlineRegular, {}),
                })
              }
              const select = (id) => {
                if (id === 'topic') {
                  setMode('topic')
                  props.onClose?.()
                  return
                }
                if (id === 'active') {
                  setOrderMode('active')
                  props.onClose?.()
                  return
                }
                // Order, archive-filter and other view-options rows leave
                // topic mode alone; only a shipped grouping choice exits it.
                if (groupIds.includes(id)) setMode('workspace')
                if (orderIds.includes(id)) setOrderMode(id)
                props.onSelect?.(id)
              }
              // While this plugin's mode is active, mark its row instead of
              // the shipped grouping row underneath (the native groupBy is
              // still whatever it was before topic mode was entered). The
              // order section marks this plugin's "activity first" row while
              // that ordering is on, and the shipped order rows otherwise.
              let selectedIds = Array.isArray(props.selectedIds) ? [...props.selectedIds] : props.selectedIds
              if (Array.isArray(selectedIds)) {
                selectedIds = selectedIds
                  .filter(id => !(mode === 'topic' && orderIds.includes(id) && orderMode === 'active'))
                  .filter(id => id !== 'active')
                  .map(id => (mode === 'topic' && groupIds.includes(id) ? 'topic' : id))
                if (mode === 'topic' && orderMode === 'active') selectedIds.push('active')
              }
              return h(original, {
                ...props,
                items: nextItems,
                selectedIds,
                onSelect: select,
              })
            }
            PatchedMenu.__workspaceMagicBase = original
            try {
              target.Menu = PatchedMenu
            } catch {
              continue
            }
            if (target.Menu === PatchedMenu) {
              restores.push(() => {
                try {
                  if (target.Menu === PatchedMenu) target.Menu = original
                } catch {
                  // A later reload of the primitives module already reset the export.
                }
              })
            }
          }
          return () => {
            for (const restore of restores) restore()
          }
        }
        ctx.effect(installTopicGroupingMenu, 'workspace-magic: view-options grouping item')

        /* ------------------------------------------------------------ surfaces */

        ctx.slots.inject('shell.overlay', function* () {
          yield ctx.slots.register({
            name: 'shell.overlay',
            id: 'workspace-magic.dialog',
            locale: NS,
            inject: () => ({
              hooks: { request: dialogStore, groups: groups.store },
              actions,
              browse: {
                listEntries: async (path, workspaceId) => {
                  const value = await call('listEntries', { path, workspaceId })
                  return {
                    path: value.path,
                    home: value.home,
                    crumbs: value.crumbs ?? [],
                    entries: value.entries ?? [],
                  }
                },
                /** A relative path is taken against that Workspace's root by the Host. */
                directoryList: async (path, workspaceId) => {
                  const value = await call('directoryList', { path, workspaceId })
                  return value.listing
                },
                directoryCreate: async (path, name) => {
                  const value = await call('directoryCreate', { path, name })
                  return value.path
                },
              },
            }),
          }, GroupDialogs)
          yield ctx.slots.register({
            name: 'shell.overlay',
            id: 'workspace-magic.notice',
            locale: NS,
            inject: () => ({ hooks: { notice: noticeStore }, dismiss: dismissNotice }),
          }, Notice)
          yield ctx.slots.register({
            name: 'shell.overlay',
            id: 'workspace-magic.topic',
            order: 5,
            locale: NS,
            inject: () => ({
              hooks: {
                mode: modeStore,
                order: orderStore,
                menuFacts: menuFactsSource,
                hostInfo: hostInfoSource,
              },
              groups,
              interrupted,
              actions,
              notify,
              onFallback: fallbackToWorkspace,
            }),
          }, TopicHost)
          // The terminal launcher owns the chord and the button pinned beside
          // the shipped Workspace search button. It renders even before the
          // first open so the button is present on the initial sidebar; the
          // dock itself is the frame's bottom panel (see below).
          yield ctx.slots.register({
            name: 'shell.overlay',
            id: 'workspace-magic.terminal',
            order: 10,
            locale: NS,
            inject: () => ({
              hooks: { terminal: terminal.store },
              terminal,
              launcherFocus,
            }),
          }, TerminalLauncher)
        })

        // The terminal dock is the application-wide bottom panel: the frame's
        // shell.bottom seat below all three columns, full width, whose height
        // comes straight off the columns. Root-scoped, so it is global — it
        // never remounts on a Session switch or main-panel navigation, and
        // needs no Session; the launcher or the chord brings it back.
        ctx.slots.inject('shell.bottom', function* () {
          yield ctx.slots.register({
            name: 'shell.bottom',
            locale: NS,
            inject: () => ({
              hooks: { terminal: terminal.store },
              terminal,
              loadTerminalChunk,
              closeTab: closeTerminalTab,
              currentWorkspacePath: () => currentSessionWorkspacePath(ctx),
              notify,
              launcherFocus,
            }),
          }, TerminalDock)
        })

        // The host owns this right-aligned seat on the blank-session Hero.
        // No prompt means a null render, so the native row keeps its shape.
        ctx.slots.inject('conversation.hero.options', function* () {
          yield ctx.slots.register({
            name: 'conversation.hero.options',
            id: 'workspace-magic.prompts',
            locale: NS,
            inject: () => ({
              hooks: { groups: groups.store },
              actions,
            }),
          }, PromptViewButton)
        })
      },
    }
  },
})
