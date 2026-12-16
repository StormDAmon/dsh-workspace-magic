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
 *   dialog, the notice toast, and the
 *   topic-list host.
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
 * `$DSH_HOME/workspace-magic/groups.json` behind the owner-only
 * `/api/workspace-magic` Fetch route. Unloading the plugin withdraws the menu
 * rows, dialogs, and the topic host; the shipped browser returns.
 */

window.__ModuleLoader__.load({
  id: 'dsh-workspace-magic',
  factory: (require) => {
    const React = require('react')
    const {
      useCallback, useEffect, useId, useMemo, useRef, useState, useSyncExternalStore,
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
      IconPinOutlineRegular,
      IconPlayOutlineRegular, IconSettingsOutlineRegular,
      IconPlusOutlineRegular, IconTriangleRightFillRegular,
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
    /**
     * Action id of the Workspace menu's project-persistence row. The wrapped
     * Menu matches on it to draw the row's checked state, so it must stay
     * in step with the row registered under `workspace-magic.groups`.
     */
    const PERSIST_ROW_ID = 'persist-project'
    /** How many times a 404 is retried before it means "no group endpoint". */
    const ROUTE_RETRIES = 4
    /** Backoff between those retries, in milliseconds. */
    const ROUTE_RETRY_DELAYS = [150, 400, 900, 1800]
    /** Session rows visible per group before any row raises its watermark. */
    const TOPIC_SESSION_WATERMARK_BASE = 5
    /** Extra Session rows each "Show more" reveals. */
    const TOPIC_SESSION_WATERMARK_STEP = 5
    /**
     * Inactive Session rows a folded list still shows. Folding hides every
     * inactive row only while active rows remain; a list with no active
     * Session keeps this many most recent rows so it never folds to nothing.
     */
    const TOPIC_SESSION_FOLD_KEEP = 2
    /** A Session whose content was updated this recently always counts as active. */
    const ACTIVITY_WINDOW_MS = 5 * 60_000
    /** How often the view re-checks that activity window and auto-folds inactive rows. */
    const AUTO_FOLD_SCAN_MS = 20_000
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
      'exec.command.placeholder': '填写 shell 指令（Windows 可填 bat 指令），例如：npm run build',
      'exec.cwd': '运行目录',
      'exec.cwd.placeholder': '输入目录路径，或点击浏览选择',
      'exec.browse': '浏览',
      'exec.insertFile': '插入文件',
      'exec.insertFile.title': '选择文件或文件夹',
      'exec.insertFile.confirm': '确定',
      'exec.insertFile.hint': '点击文件选择它，或进入文件夹后点「确定」插入该文件夹路径。',
      'exec.insertFile.selected': '已选择：{path}',
      'exec.insertFile.showHidden': '显示隐藏文件',
      'exec.insertFile.empty': '这个文件夹里没有可插入的文件',
      'exec.insertFile.pathEditTitle': '点击编辑完整路径',
      'exec.insertFile.pathInputAria': '完整路径',
      'exec.insertFile.pathGo': '前往',
      'exec.mode': '运行方式',
      'exec.mode.terminal': '侧边栏终端运行',
      'exec.mode.background': '后台运行',
      'exec.mode.backgroundHint': '后台运行会在服务器上启动进程；运行完成时会弹出一条悬浮通知。',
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
      'exec.started': '已在侧边栏终端运行「{name}」',
      'exec.running': '后台执行「{name}」已开始运行',
      'exec.done.ok': '后台执行「{name}」已完成',
      'exec.done.failedCode': '后台执行「{name}」失败（退出码 {code}）',
      'exec.done.failedSignal': '后台执行「{name}」失败（信号 {signal}）',
      'exec.done.failed': '后台执行「{name}」失败{detail}',
      'exec.error': '执行失败',
      'exec.error.browse': '选择目录失败',
      'exec.error.noSession': '请先打开一个会话，再在侧边栏终端运行',
      'exec.error.noTerminal': '当前环境没有可用的侧边栏终端',
      'exec.error.terminalTab': '未能打开侧边栏终端',
      'exec.error.terminalTimeout': '侧边栏终端启动超时，请重试',
      'exec.browse.title': '选择运行目录',
      'exec.browse.up': '上一级',
      'exec.browse.pick': '选择当前目录',
      'exec.browse.loading': '正在读取目录…',
      'exec.browse.empty': '这个目录下没有子目录',
      'exec.browse.error': '读取目录失败：{message}',
      'name.label': '分组名称',
      'create.title': '新增分组',
      'create.subgroup.title': '新增分组',
      'create.prompt': '分组提示词',
      'create.prompt.placeholder': '例如：请聚焦在XX模块开展工作。',
      'create.prompt.saveHint': '留空表示这个分组新建会话时不带前置提示词。提示词不会显示在输入框里，只随会话发给模型。',
      'directory.label': '分组目录',
      'directory.placeholder': '输入目录路径，或点击右侧「浏览」选择',
      'directory.browse': '浏览',
      'directory.hint': '可留空。设置后，在这个分组新建会话时会自动加上固定前置提示词「请在 目录 路径下开展工作」；上级分组也设置了目录时只取最近的一个。',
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
      'notice.edited': '已保存「{name}」的修改',
      'notice.deleted': '已删除分组「{name}」',
      'edit.title': '修改分组',
      'prompt.label': '分组提示词',
      'delete.title': '删除分组',
      'delete.description': '只删除这个分组，组里的会话变成未分组，子分组上移一层；会话本身和工作区目录都不会被删除。',
      'delete.confirm': '删除',
      'save': '保存',
      'notice.compatMode': 'DeepSeek Harness 已更新到 {version}，本插件以兼容模式运行，功能可能不完整；请通知开发者尽快适配。',
      'view.topic': '神奇分组',
      'order.active': '活动置顶',
      'topic.groupNew': '在「{name}」里新建会话',
      'topic.groupActive': '已折叠，内有活动会话',
      'topic.status.running': '运行中',
      'topic.status.unread': '未读',
      'topic.status.failed': '失败',
      'topic.status.pending': '等待确认',
      'topic.row.archived': '已归档',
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
      'exec.command.placeholder': 'A shell command (or a bat command on Windows), for example: npm run build',
      'exec.cwd': 'Working directory',
      'exec.cwd.placeholder': 'Enter a directory path, or browse to choose one',
      'exec.browse': 'Browse',
      'exec.insertFile': 'Insert file',
      'exec.insertFile.title': 'Choose a file or folder',
      'exec.insertFile.confirm': 'Insert',
      'exec.insertFile.hint': 'Click a file to select it, or open a folder and confirm to insert the folder path.',
      'exec.insertFile.selected': 'Selected: {path}',
      'exec.insertFile.showHidden': 'Show hidden files',
      'exec.insertFile.empty': 'No files or folders to insert here',
      'exec.insertFile.pathEditTitle': 'Click to edit the full path',
      'exec.insertFile.pathInputAria': 'Full path',
      'exec.insertFile.pathGo': 'Go',
      'exec.mode': 'Run mode',
      'exec.mode.terminal': 'In the sidebar terminal',
      'exec.mode.background': 'In the background',
      'exec.mode.backgroundHint': 'Background runs start on the server; a toast notifies you when the run finishes.',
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
      'exec.started': 'Running "{name}" in the sidebar terminal',
      'exec.running': 'Background execution "{name}" started',
      'exec.done.ok': 'Background execution "{name}" finished',
      'exec.done.failedCode': 'Background execution "{name}" failed (exit code {code})',
      'exec.done.failedSignal': 'Background execution "{name}" failed (signal {signal})',
      'exec.done.failed': 'Background execution "{name}" failed{detail}',
      'exec.error': 'Execution failed',
      'exec.error.browse': 'Could not choose a directory',
      'exec.error.noSession': 'Open a session first, then run in the sidebar terminal',
      'exec.error.noTerminal': 'The sidebar terminal is unavailable in this environment',
      'exec.error.terminalTab': 'Could not open the sidebar terminal',
      'exec.error.terminalTimeout': 'The sidebar terminal did not start in time; please retry',
      'exec.browse.title': 'Choose working directory',
      'exec.browse.up': 'Up one level',
      'exec.browse.pick': 'Use this directory',
      'exec.browse.loading': 'Reading directory…',
      'exec.browse.empty': 'No subdirectories here',
      'exec.browse.error': 'Could not read the directory: {message}',
      'name.label': 'Group name',
      'create.title': 'New group',
      'create.subgroup.title': 'New subgroup',
      'create.prompt': 'Group prompt',
      'create.prompt.placeholder': 'For example: focus your work on the XX module.',
      'create.prompt.saveHint': "Leave it empty to start this group's new sessions without a prompt. The prompt never appears in the composer; it is only sent to the model with the session.",
      'directory.label': 'Group directory',
      'directory.placeholder': 'Enter a directory path, or click Browse to choose one',
      'directory.browse': 'Browse',
      'directory.hint': 'Optional. When set, new sessions in this group get the fixed starter prompt "请在 <directory> 路径下开展工作"; when nested groups also set a directory, only the nearest one is used.',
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
      'notice.edited': 'Changes saved for "{name}"',
      'notice.deleted': 'Group "{name}" deleted',
      'edit.title': 'Edit group',
      'prompt.label': 'Group prompt',
      'delete.title': 'Delete group',
      'delete.description': 'Only the group is removed; its sessions become ungrouped and its subgroups move up one level. The sessions themselves and the Workspace directory stay as they are.',
      'delete.confirm': 'Delete',
      'save': 'Save',
      'notice.compatMode': 'DeepSeek Harness has updated to {version}; this plugin runs in compatibility mode and may be incomplete. Please ask the developer to adapt it.',
      'view.topic': 'Magic groups',
      'order.active': 'Activity first',
      'topic.groupNew': 'New session in "{name}"',
      'topic.groupActive': 'Folded with an active session inside',
      'topic.status.running': 'Running',
      'topic.status.unread': 'Unread',
      'topic.status.failed': 'Failed',
      'topic.status.pending': 'Waiting for you',
      'topic.row.archived': 'Archived',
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
      'persist.enabled': 'Groups and executions now live in {directory}',
      'persist.disabled': 'Groups and executions moved back to this machine and the project copy was deleted',
      'persist.failed': 'Could not switch project persistence',
      'persist.retry': '; restart DSH and try again; if it still fails, please report the bug to the developer',
    }

    /**
     * Plugin stylesheet. Only the dialogs and the topic view need rules;
     * colors come from the `--dsw-alias-*` theme tokens.
     */
    const STYLES = `
/* The shared dialog card is 380px wide and clips its body, so widen it and
   let the body scroll on a short viewport. */
.wsm-dialog.wsm-dialog{width:min(520px,100%);max-height:100%}
.wsm-dialogContent{min-height:0;overflow-y:auto;overscroll-behavior:contain;scrollbar-gutter:stable}
.wsm-form{display:flex;flex-direction:column;gap:12px;width:100%;min-width:0}
.wsm-field{display:flex;flex-direction:column;gap:6px;min-width:0}
.wsm-fieldLabel{font-size:13px;line-height:20px;font-weight:500;color:var(--dsw-alias-label-primary)}
.wsm-hint{font-size:12px;line-height:18px;color:var(--dsw-alias-label-tertiary)}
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
.wsm-pathButton{flex:1 1 auto;min-width:0;padding:0;border:0;border-radius:var(--dsw-radius-sm);background:transparent;text-align:left;font:inherit;font-size:12px;line-height:18px;cursor:text}
.wsm-pathButton:hover{text-decoration:underline}
.wsm-pathButton:focus-visible{outline:1px solid var(--dsw-alias-state-business-primary);outline-offset:2px}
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
   absorb the slack so it hugs the edge even after a short badge set, and the
   ellipsis trims the path's tail rather than pushing the actions column. */
.wsm-execCwd{flex:0 1 auto;min-width:0;margin-left:auto;text-align:right;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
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
/* Workspace row: like the shipped rows the folder glyph swaps to the expand
   triangle on hover, the action strip (ellipsis menu, New Session) appears on
   hover, and an open row menu pins both. The triangle turns with the shipped
   150ms ease. The arrow shares the folder's leading cell but stays hidden
   until hover, so the row shows one icon at a time exactly like the shipped
   workspace row. The row selector outranks the shared .wsm-topicSlot rule so
   the arrow stays hidden until hover. */
.wsm-topicChevron{flex:none;display:inline-flex;align-items:center;justify-content:center;width:16px;color:var(--dsw-alias-label-caption)}
.wsm-topicFolder{color:var(--dsw-alias-label-tertiary)}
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
/* Group logo badge: while a FOLDED group has an active Session (running,
   waiting for the user, unread completion, recently updated, or viewed)
   somewhere in its subtree — so the row is hidden behind the fold — a small
   green dot rides the layer logo's top-right corner. An expanded group shows
   its active rows and carries no badge. The icon slot becomes the badge's
   containing block; the badge is drawn with the shared success token so it
   matches the shipped Session row's "done" dot, and sits on a row-colored
   ring so it reads against the logo's strokes. Because it lives inside the
   icon slot, it follows the hover swap and disappears together with the
   logo — the expand triangle never carries it. */
.wsm-topicGroupIcon{position:relative}
.wsm-topicGroupBadge{position:absolute;top:-3px;right:-3px;width:8px;height:8px;border-radius:50%;background:var(--dsw-alias-state-success-primary);box-shadow:0 0 0 1.5px var(--dsw-alias-bg-base);pointer-events:none}
/* Group row: like the workspace row, the group logo swaps to the expand
   triangle on hover — only one icon cell shows at a time. */
.wsm-topicGroupRow .wsm-topicChevron{display:none}
@media (hover:hover){
  .wsm-topicGroupRow:hover .wsm-topicChevron{display:inline-flex}
  .wsm-topicGroupRow:hover .wsm-topicGroupIcon{display:none}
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
.wsm-topicSessionRow{position:relative;display:flex;align-items:center;gap:8px;height:32px;padding:0 6px 0 calc(6px + var(--dsh-workspace-indent, 0px));border-radius:var(--dsw-radius-sm);cursor:pointer;color:var(--dsw-alias-label-primary);user-select:none}
/* A Session row that lives under a group sits one 12px step right of the
   group's own icon slot at every nesting level, so its status slot lands
   under the group's name and the title clears the group logo. Ungrouped
   Sessions stay flush with the Workspace's folder, like the shipped rows. */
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
.wsm-topicHoverPath{font-size:12px;line-height:16px;color:var(--dsw-alias-hovercard-label-secondary);word-break:break-all}
.wsm-topicHoverTime{font-size:12px;line-height:16px;color:var(--dsw-alias-hovercard-label-secondary)}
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
      const store = createStore({ status: 'loading', groups: [], executions: [], persistence: {}, message: '' })
      let inFlight
      let onError
      let onReady
      /** Publish one Host response as the current document. */
      const publish = (value) => {
        store.set({
          status: 'ready',
          groups: value.groups ?? [],
          executions: value.executions ?? [],
          // Workspace id → project-persistence checkbox. Absent means off.
          persistence: value.persistence ?? {},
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
     * The directory field shared by the create and edit group dialogs: a
     * free-text input with a Browse button that opens the same directory
     * browser the execution editor uses.
     */
    function GroupDirectoryField({ id, value, onChange, t, browse, renderFactorySlot }) {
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
          setListing(await browse.directoryList(path))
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
        path === undefined ? startRef.current : path,
      ), [browse])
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
      const acceptDirectory = (path) => {
        onChange(path)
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
          h('div', { key: 'path', className: 'wsm-hint wsm-break' }, listing?.path ?? value),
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
          h('input', {
            key: 'input',
            id,
            className: 'wsm-input',
            type: 'text',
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
            h('div', { key: 'hint', className: 'wsm-hint' }, t('create.prompt.saveHint')),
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
          // The prompt is optional; say so where the field is, not only in docs.
          h('div', { key: 'hint', className: 'wsm-hint' }, t('create.prompt.saveHint')),
        ]),
      ]))
    }


    /* ---------------------------------------------------------- executions */

    /** Run modes offered by the execution editor, in display order. */
    const EXEC_MODES = ['terminal', 'background']

    /** The editor fields of one execution, or blanks for a new one. */
    function executionDraft(execution) {
      return {
        name: execution?.name ?? '',
        command: execution?.command ?? '',
        cwd: execution?.cwd ?? '',
        mode: execution?.mode === 'background' ? 'background' : 'terminal',
      }
    }

    /**
     * Fields shared by every execution dialog: name, command, working
     * directory (typed or picked), and run mode. The Browse button uses the
     * Host's directory picker when the deployment offers one and falls back to
     * an in-app directory listing otherwise.
     */
    function ExecutionFields({ value, onChange, t, browse, submitRef, renderFactorySlot }) {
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
      const insertCommandPath = (path) => {
        const current = value.command
        const selection = commandSelectionRef.current ?? {
          start: current.length,
          end: current.length,
        }
        const start = Math.max(0, Math.min(selection.start, current.length))
        const end = Math.max(start, Math.min(selection.end, current.length))
        onChange({ ...value, command: current.slice(0, start) + path + current.slice(end) })
        setPendingCaret(start + path.length)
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
          const result = await browse.listEntries(path)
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
        const picked = fileSelected ?? fileListing?.path
        if (typeof picked !== 'string' || picked === '') return
        insertCommandPath(picked)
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
          setListing(await browse.directoryList(path))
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
        path === undefined ? browseStartRef.current : path,
      ), [browse])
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
      const acceptDirectory = (path) => {
        onChange({ ...value, cwd: path })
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
              onClick: () => { if (listing !== null) { onChange({ ...value, cwd: listing.path }); setBrowserOpen(false) } },
            }, t('exec.browse.pick')),
          ],
        }, h('div', { className: 'wsm-form' }, [
          h('div', { key: 'path', className: 'wsm-hint wsm-break' }, listing?.path ?? value.cwd),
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
            h('input', {
              key: 'input',
              id: fieldId('cwd'),
              className: 'wsm-input',
              type: 'text',
              value: value.cwd,
              spellCheck: false,
              autoComplete: 'off',
              placeholder: t('exec.cwd.placeholder'),
              'aria-required': 'true',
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
          }, t(mode === 'background' ? 'exec.mode.background' : 'exec.mode.terminal')))),
          value.mode === 'background'
            ? h('div', { key: 'hint', className: 'wsm-hint' }, t('exec.mode.backgroundHint'))
            : null,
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
                h('input', {
                  key: 'input',
                  className: 'wsm-input wsm-mono wsm-pathInput',
                  type: 'text',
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
              : h('button', {
                key: 'path',
                type: 'button',
                className: 'wsm-pathButton wsm-hint wsm-break',
                title: t('exec.insertFile.pathEditTitle'),
                'aria-label': t('exec.insertFile.pathEditTitle'),
                onClick: startEditingFilePath,
              }, fileListing?.path ?? value.cwd),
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
                        insertCommandPath(entry.path)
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
              : h('div', { key: 'selected', className: 'wsm-hint wsm-break' }, t('exec.insertFile.selected', { path: fileSelected })),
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
      const ready = draft.name.trim() !== '' && draft.command.trim() !== '' && draft.cwd.trim() !== ''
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
      })))
    }

    /** Manage a Workspace's own executions, or those of one group. */
    function ExecutionManagerDialog({ request, useGroups, actions, t }) {
      const state = useGroups(current => current)
      const executions = (state.executions ?? []).filter(entry => entry.workspaceId === request.workspaceId
        && (request.groupId === undefined ? entry.groupId === undefined : entry.groupId === request.groupId))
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
                  t(execution.mode === 'background' ? 'exec.mode.background' : 'exec.mode.terminal')),
                execution.groupId === undefined
                  ? null
                  : h('span', { key: 'group', className: 'wsm-execBadge' }, groupPathOf(execution.groupId)),
                h('span', { key: 'cwd', className: 'wsm-execCwd', title: execution.cwd, 'data-align': 'right' }, execution.cwd),
              ]),
              h('div', { key: 'command', className: 'wsm-execCommand', title: execution.command }, execution.command),
            ]),
            h('div', { key: 'actions', className: 'wsm-execActions' }, [
              h(Button, {
                key: 'run',
                variant: 'ghost',
                size: 'sm',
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

    function TopicTime({ at, now, t }) {
      const label = relativeLabel(at, now, t)
      if (label === undefined) return null
      return h('span', { className: 'wsm-topicTime', 'aria-hidden': 'true' }, label)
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
     * Rows a folded list keeps, in list order. Every active row survives the
     * fold; a list with no active row keeps its leading TOPIC_SESSION_FOLD_KEEP
     * inactive rows instead of folding to nothing, so a group whose Sessions
     * are all idle never disappears from the sidebar. Blank drafts are never
     * folded and are passed through untouched.
     */
    function keptFoldedRows(sessionIds, foldsAway, isBlank) {
      const active = sessionIds.filter(sessionId => !isBlank(sessionId) && !foldsAway(sessionId))
      const keepInactive = active.length === 0 ? TOPIC_SESSION_FOLD_KEEP : 0
      const kept = new Set(active)
      for (const sessionId of sessionIds) {
        if (kept.size >= active.length + keepInactive) break
        if (!isBlank(sessionId) && foldsAway(sessionId)) kept.add(sessionId)
      }
      return kept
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
     */
    function TopicWorkspaceRow({
      workspace, collapsed, containsCurrent, containsCurrentDescendant, onToggle, onCreate,
      newShortcut, home, getTriggerProps, toggleMenu, useOpener, useWorkspaceAccess,
      dropActive, onDragOverTarget, onDragLeave, onDropSession,
      onDragOverGroup, onDropGroup,
      executions, executionsMenuOpener, onRunExecutions, t,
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
        role: 'treeitem',
        'aria-expanded': !collapsed,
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
          }
        },
        ...getTriggerProps(menuTarget, undefined, menuOpener),
      }, [
        h('span', { key: 'folder', className: 'wsm-topicSlot wsm-topicFolder' },
          h(IconFolderOpenRegular, { size: 14 })),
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
                label: t('topic.executionsWorkspace', { name: workspace.title }),
                side: 'bottom', align: 'end', delayMs: 500, portal: true,
              }, h('button', {
                type: 'button',
                className: 'wsm-topicIconBtn wsm-topicExecMarker',
                'data-context-menu-trigger': '',
                'aria-label': t('topic.executionsWorkspace', { name: workspace.title }),
                'aria-haspopup': 'menu',
                'aria-expanded': execMenuOpen === true,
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
      ])
      const created = createdLabel(workspace.createdAt, t)
      return h(HoverCard, {
        anchor: ownRow,
        content: h('div', { className: 'wsm-topicHover' }, [
          h('div', { key: 'title', className: 'wsm-topicHoverTitle' }, workspace.title),
          h('div', { key: 'path', className: 'wsm-topicHoverPath' }, abbreviateHomePath(workspace.path, home)),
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
      const status = row.pending
        ? { state: 'warning', label: t('topic.status.pending') }
        : row.running
          ? { state: 'ongoing', label: t('topic.status.running') }
          : row.failed
            ? { state: 'error', label: t('topic.status.failed') }
            : row.unread
              ? { state: 'done', label: t('topic.status.unread') }
              : null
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
      ])
    }

    /**
     * One group row inside a Workspace section: folder glyph, name, and its
     * actions. Expanding toggles the group's persisted flag. While any
     * active Session in the group's subtree is hidden behind its fold, the
     * layer logo carries a small green badge at its top-right corner. When
     * the group owns executions, the hover strip ends with a right-aligned
     * execution marker; a single click opens the group's executions submenu.
     */
    function TopicGroupRow({
      group, expanded, containsCurrent, hasActive, dropActive, dropPosition, dragging,
      onToggle, onNewSession, onDragStart, onDragEnd,
      onDragOverTarget, onDropSession, onDragOverGroup, onDropGroup, onDragLeave,
      getTriggerProps, menuOpener, useOpener,
      executions, executionsMenuOpener, onRunExecutions, t,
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
            label: t('topic.executionsAria', { name: group.name }),
            side: 'bottom', align: 'end', delayMs: 500, portal: true,
          }, h('button', {
            type: 'button',
            className: 'wsm-topicIconBtn wsm-topicExecMarker',
            'data-context-menu-trigger': '',
            'aria-label': t('topic.executionsAria', { name: group.name }),
            'aria-haspopup': 'menu',
            'aria-expanded': execMenuOpen === true,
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
        // never shifts), then the name. The activity badge rides inside the
        // icon slot so it shares the logo's hover swap.
        h('span', { key: 'icon', className: 'wsm-topicSlot wsm-topicGroupIcon' },
          [
            h(IconLayersOutlineRegular, { key: 'logo', size: 14 }),
            hasActive
              ? [
                h('span', { key: 'badge', className: 'wsm-topicGroupBadge', 'aria-hidden': 'true' }),
                h('span', { key: 'label', className: 'wsm-visuallyHidden' }, t('topic.groupActive')),
              ]
              : null,
          ]),
        h('span', {
          key: 'chevron', className: 'wsm-topicChevron',
        }, h(IconTriangleRightFillRegular, {
          size: 14,
          className: expanded ? 'wsm-topicArrow wsm-topicArrowOpen' : 'wsm-topicArrow',
        })),
        h('span', { key: 'name', className: 'wsm-topicGroupName' }, group.name),
        h('span', { key: 'actions', className: 'wsm-topicGroupActions' }, actions),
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
    function TopicHost({ useMode, useOrder, useContextMenu, useSessions, useWorkspaces, useSessionStatus, useMenuFacts, useHostInfo, usePanelInfo, groups, actions, notify, onFallback, t }) {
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
      const { useSessions, useWorkspaces, useSessionStatus, panelActive, orderMode, menuFacts, home, getTriggerProps, groups, actions, notify, t } = props
      const list = useSessions(state => state)
      const workspacesState = useWorkspaces(state => state)
      const statusMap = useSessionStatus(state => state)
      // Defensive shapes: a moved host surface must degrade this view, not crash
      // the slot entry (the runner retires a crashed entry for the page).
      const byId = list?.byId ?? {}
      const workspaceItems = workspacesState?.items ?? []
      const archivedIds = workspacesState?.archivedSessionIds
      const statusOf = (sessionId) => typeof statusMap?.get === 'function' ? statusMap.get(sessionId) : undefined
      // Subscribe, not just read: group adds, renames, and deletes must
      // re-render this view even when no session moved.
      const groupsState = useSyncExternalStore(
        groups.store.subscribe,
        groups.store.getSnapshot,
      )
      const [now, setNow] = useState(() => Date.now())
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
          actions.moveGroup(dragged.id, { parentId: target.id })
          if (target.expanded === false) actions.setGroupExpanded(target.id, true)
          return
        }
        actions.moveGroup(dragged.id, {
          parentId: target.parentId,
          ...(position === 'before' ? { beforeId: target.id } : { afterId: target.id }),
        })
      }
      /** Dropping a group onto a Workspace header moves it to the Workspace's top level. */
      const dropGroupIntoWorkspace = (workspace, draggedId) => {
        endGroupDrag()
        if (draggedId === undefined) return
        const dragged = groupsState.groups.find(group => group.id === draggedId)
        if (dragged === undefined || dragged.workspaceId !== workspace.workspaceId) return
        if (dragged.parentId === undefined) return
        actions.moveGroup(dragged.id, { parentId: undefined })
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
        // Clicking a Workspace row must not let a late status/activity update
        // reshuffle the list under the pointer: freeze the current order for
        // five seconds after the click.
        const holdUntil = Date.now() + WORKSPACE_CLICK_SORT_HOLD_MS
        setSortHoldUntil(previous => (previous > holdUntil ? previous : holdUntil))
        const willCollapse = !collapsed.has(id)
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
          const nested = workspaceTree(workspaceItems)
          const subtree = new Set([id])
          for (const workspace of workspaceItems) {
            if (nested.ancestorsOf(workspace.workspaceId).has(id)) subtree.add(workspace.workspaceId)
          }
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
      useEffect(() => {
        const timer = setInterval(() => { setNow(Date.now()) }, AUTO_FOLD_SCAN_MS)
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
          setNow(Date.now())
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
      const isActiveSession = (sessionId) => {
        // The selected Session is active whatever its state is, so it stays
        // visible and leads its list in "Activity first" order.
        if (sessionId === currentId) return true
        if (archivedSet.has(sessionId)) return false
        // A Session whose content was updated within the activity window is
        // active regardless of its running / attention state; it only becomes
        // foldable after ACTIVITY_WINDOW_MS has passed without an update.
        const updatedAt = byId[sessionId]?.updatedAt
        if (Number.isFinite(updatedAt) && now - updatedAt < ACTIVITY_WINDOW_MS) return true
        const status = statusOf(sessionId)
        const running = status?.running ?? byId[sessionId]?.running
        return running === true
          || runningChildCount(sessionId) > 0
          || status?.pendingInteraction !== undefined
          || status?.completionUnread === true
      }
      // Sessions that are working or awaiting the user's view: in "Activity
      // first" order they lead every list, whatever their stored position is.
      const activeSessionIds = useMemo(() => {
        const ids = new Set()
        for (const sessionId of new Set([
          ...Object.keys(byId),
          ...(typeof statusMap?.keys === 'function' ? statusMap.keys() : []),
        ])) {
          if (isActiveSession(sessionId)) ids.add(sessionId)
        }
        return ids
      }, [statusMap, byId, list, archivedSet, currentId, now])
      const attentionIds = useMemo(() => {
        const ids = new Set(activeSessionIds)
        if (currentId !== undefined) ids.add(currentId)
        return ids
      }, [activeSessionIds, currentId])
      /** Newest-first with a stable tie-break, matching the shipped ordering. */
      const byUpdatedAt = (sessionIds) => [...sessionIds].sort((left, right) => {
        const a = byId[left]?.updatedAt ?? 0
        const b = byId[right]?.updatedAt ?? 0
        if (a !== b) return b - a
        return left < right ? -1 : left > right ? 1 : 0
      })
      /**
       * Apply the selected ordering to one group's Session list. "Activity
       * first" moves working or waiting-for-view Sessions to the top and
       * keeps every other row in its existing order; "updated" is pure
       * recency, and "manual" keeps the list's stored order.
       */
      const orderTopicSessionsNow = (sessionIds) => {
        const drafts = []
        const active = []
        const rest = []
        for (const sessionId of sessionIds) {
          if (byId[sessionId]?.blank === true) drafts.push(sessionId)
          else if (activeSessionIds.has(sessionId)) active.push(sessionId)
          else rest.push(sessionId)
        }
        if (orderMode === 'manual') return [...drafts, ...sessionIds.filter(id => !drafts.includes(id))]
        if (orderMode === 'updated') return [...drafts, ...byUpdatedAt([...active, ...rest])]
        return [...drafts, ...active, ...rest]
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
        if (now >= sortHoldUntil) return current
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
       * "Show less" folds every inactive row, not just the rows above the
       * base watermark — but a list with no active row keeps its
       * TOPIC_SESSION_FOLD_KEEP leading rows instead of folding to nothing,
       * so an all-inactive group never disappears.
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
        // Which rows survive a fold: every active row, or — when there is
        // none — the leading TOPIC_SESSION_FOLD_KEEP inactive rows, so a
        // group without any active Session never folds to an empty body.
        const kept = keptFoldedRows(visibleIds, foldsAway, isBlank)
        let rows
        let hidden
        let watermark = baseline
        if (folded) {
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
        // It is only offered while the list is unfolded: a folded list (no
        // active Session, so only the TOPIC_SESSION_FOLD_KEEP survivors are
        // visible) has nothing left to fold and offers only "Show N more".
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
          updatedAt: summary.updatedAt,
          running: status?.running === true,
          unread: status?.completionUnread === true,
          failed: status?.completionFailed === true,
          pending: status?.pendingInteraction !== undefined,
          archived: archivedSet.has(sessionId),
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
            actions.openSession(id)
          },
          getTriggerProps,
          toggleMenu: menuFacts.toggleMenu,
          useOpener: menuFacts.useOpener,
          now,
          t,
        })
      }

      const renderGroup = (group) => {
        const expanded = group.expanded !== false
        // The badge means "an active Session is hidden behind this fold": it
        // lights only a group that is itself folded AND has an active Session
        // somewhere in its subtree, with the same predicate the fold uses.
        // An expanded group shows its active rows, so it carries no badge;
        // the folded ancestor that hides them is the one that owes the hint.
        const hasActive = !expanded
          && subtreeSessionIds(group.id).some(sessionId => activeSessionIds.has(sessionId))
        return h('div', { key: group.id, role: 'none' }, [
          h(TopicGroupRow, {
            key: 'head', group, expanded,
            containsCurrent: currentGroupIds.has(group.id),
            hasActive,
            dropActive: dropGroupId === group.id,
            dropPosition: groupDrop?.id === group.id ? groupDrop.position : undefined,
            dragging: draggingGroupId === group.id,
            onToggle: () => {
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
            executionsMenuOpener: `wsm-group-executions:${group.id}`,
            onRunExecutions: menuFacts.toggleExecutions?.(`wsm-group-executions:${group.id}`, {
              kind: 'workspace-magic.executions',
              value: { groupId: group.id, workspaceId: group.workspaceId },
            }),
            useOpener: menuFacts.useOpener,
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
            },
            onDropSession: (sessionId) => {
              if (sessionId === undefined || sessionId === '') return
              dropSessionIntoWorkspace(workspace, sessionId)
            },
            onDropGroup: (groupId) => {
              if (groupId === undefined || groupId === '') return
              dropGroupIntoWorkspace(workspace, groupId)
            },
            newShortcut: menuFacts.newShortcut,
            home,
            getTriggerProps,
            toggleMenu: menuFacts.toggleMenu,
            useOpener: menuFacts.useOpener,
            useWorkspaceAccess: menuFacts.useWorkspaceAccess,
            executions: executionsOf(groupsState, id, undefined),
            executionsMenuOpener: `wsm-workspace-executions:${id}`,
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
        const groups = createGroupsSource()
        const dialogStore = createStore(null)
        const noticeStore = createStore(null)
        const noticeQueue = []
        let noticeSeq = 0
        let compatAnnounced = false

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

        ctx.effect(() => {
          const element = document.createElement('style')
          element.dataset.pluginCss = 'workspace-magic'
          element.textContent = STYLES
          document.head.appendChild(element)
          return () => { element.remove() }
        }, 'workspace-magic: stylesheet')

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
        })
        groups.load()
        ctx.on('connection/reset', () => {
          closeDialog()
          groups.load()
        })
        // A Workspace registered while the app runs may point at a directory
        // that already carries a project document (cloned, pulled, or added
        // from another machine). The Host adopts such a document on its next
        // `state` read, so re-read whenever the set of Workspaces changes;
        // only then can the new Workspace's checkbox start out checked and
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
         * Concatenate the prompts of one ancestor chain (root first) into the
         * one plain text handed to the Host as a Session's hidden context. A
         * non-empty group directory contributes the fixed leading prompt
         * "请在 <directory> 路径下开展工作"; with nested groups only the
         * nearest directory down the chain is used. Each stored prompt is kept
         * verbatim, blank levels are skipped, and the remaining pieces are
         * separated by a single space.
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
          return [directoryPrompt, ...chain
            .map(entry => (typeof entry.prompt === 'string' ? entry.prompt : ''))]
            .filter(text => text.trim() !== '')
            .join(' ')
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
         * Resolve one Intent for running an execution in a sidebar terminal:
         * the Session to open, the sidebar service, and the terminal APIs.
         * Every capability is optional so a deployment without the terminal
         * controller degrades to a notice instead of throwing.
         */
        const terminalCapabilities = () => {
          const uiWorkspace = ctx.get('uiWorkspace')
          const sidebarRight = ctx.get('sidebarRight')
          const webTerminals = ctx.get('webTerminals')
          const sessions = ctx.get('sessions')
          return {
            uiWorkspace,
            sidebarRight,
            webTerminals,
            sessions,
            available: uiWorkspace !== undefined && sessions !== undefined
              && sidebarRight !== undefined && webTerminals !== undefined,
          }
        }

        /**
         * Run one execution in the sidebar terminal: open (or reuse) a
         * Session for the execution's Workspace, open a sidebar terminal tab
         * bound to it, and write the shell command once the terminal is
         * ready. The command's full `cd <cwd> && <command>` line is sent so
         * the working directory is exact even though the terminal itself
         * starts in the Session's directory.
         */
        const runInTerminal = async (execution) => {
          const caps = terminalCapabilities()
          if (!caps.available) {
            notify(t('exec.error.noTerminal'))
            return
          }
          const { uiWorkspace, sessions, sidebarRight, webTerminals } = caps
          let sessionId = sidebarRight.mounted?.getSnapshot?.()
          if (sessionId === undefined) {
            try {
              sessionId = await sessions.create({ workspaceId: execution.workspaceId })
              uiWorkspace.openSession(sessionId)
            } catch (error) {
              notify(`${t('exec.error')} — ${error instanceof Error ? error.message : String(error)}`)
              return
            }
          }
          // The right sidebar acts on the Session on screen; wait until the
          // navigation has landed there before opening the terminal page.
          const mountDeadline = Date.now() + 10_000
          while (sidebarRight.mounted?.getSnapshot?.() !== sessionId && Date.now() < mountDeadline) {
            await new Promise(resolve => setTimeout(resolve, 60))
          }
          if (sidebarRight.mounted?.getSnapshot?.() !== sessionId) {
            notify(t('exec.error.terminalTab'))
            return
          }
          const before = new Set((sidebarRight.tabsIn?.(sessionId) ?? []).map(tab => tab.id))
          try {
            // Opening a terminal page in the sidebar: the shipped provider
            // creates it through `sidebar.right.pane.tab` and the terminal
            // model allocates the process from the current Session.
            sidebarRight.openTab('terminal')
          } catch {
            // A sidebar without a registered terminal kind cannot host it.
            notify(t('exec.error.terminalTab'))
            return
          }
          const hostPlatform = groups.store.getSnapshot().platform
            ?? ctx.get('remote')?.$host?.platform
            ?? (typeof navigator !== 'undefined' ? navigator.platform : '')
          const windows = hostPlatform === 'win32' || /^win/i.test(hostPlatform)
          // Wait for the new tab record to appear, then adopt its terminal
          // model (the same key the sidebar provider uses) and write the
          // command line once the terminal is running and writable.
          let terminalTab
          const tabDeadline = Date.now() + 3_000
          while (terminalTab === undefined && Date.now() < tabDeadline) {
            terminalTab = (sidebarRight.tabsIn?.(sessionId) ?? []).find(tab => tab.kind === 'terminal' && !before.has(tab.id))
            if (terminalTab === undefined) await new Promise(resolve => setTimeout(resolve, 40))
          }
          if (terminalTab === undefined) {
            notify(t('exec.error.terminalTab'))
            return
          }
          const view = webTerminals.view(sessionId, terminalTab.id, terminalTab.contentId)
          const deadline = Date.now() + 15_000
          let sent = false
          while (Date.now() < deadline && !sent) {
            const state = view.state.getSnapshot()
            if (state.phase === 'failed' || state.phase === 'closed') break
            if (state.writable && state.info?.state === 'running') {
              const shellName = String(state.info?.shell?.name ?? state.info?.shell?.path ?? '')
              const powershell = /pwsh|powershell/i.test(shellName)
              const command = execution.command.replace(/\r?\n/g, '\r')
              const exact = execution.cwd.replace(/'/g, "'\\''")
              const exactPowerShell = execution.cwd.replace(/'/g, "''")
              let line
              if (windows && powershell) {
                line = `Set-Location -LiteralPath '${exactPowerShell}'; ${command}`
              } else if (windows) {
                line = `cd /d "${execution.cwd}" && ${command}`
              } else {
                line = `cd '${exact}' && ${command}`
              }
              view.write(`${line}\r`)
              sent = true
              break
            }
            await new Promise(resolve => setTimeout(resolve, 80))
          }
          if (!sent) {
            notify(t('exec.error.terminalTimeout'))
            return
          }
          notify(t('exec.started', { name: execution.name }))
        }

        /** Pending background runs whose completion still needs a notice. */
        const pendingRuns = new Map()
        ctx.effect(() => () => { pendingRuns.clear() }, 'workspace-magic: background runs')
        /** Poll one Host run until it settles, then announce completion once. */
        const watchBackgroundRun = (execution, run) => {
          if (run === undefined || run.id === undefined) return
          if (pendingRuns.has(run.id)) return
          notify(t('exec.running', { name: execution.name }))
          let failures = 0
          const poll = async () => {
            while (pendingRuns.has(run.id)) {
              await new Promise(resolve => setTimeout(resolve, 700))
              let latest
              let snapshot
              try {
                const value = await call('executionRun', { runId: run.id })
                latest = value.run
                snapshot = value
                failures = 0
              } catch (error) {
                const code = error instanceof Error ? error.code : undefined
                if (code === 'not-found') {
                  pendingRuns.delete(run.id)
                  notify(t('exec.done.failed', { name: execution.name, detail: '' }))
                  return
                }
                failures += 1
                if (failures >= 60) {
                  pendingRuns.delete(run.id)
                  notify(t('exec.done.failed', { name: execution.name, detail: '' }))
                  return
                }
                continue
              }
              if (latest === undefined || latest.status === 'running') continue
              pendingRuns.delete(run.id)
              if (snapshot !== undefined) groups.publish(snapshot)
              if (latest.status === 'completed') {
                notify(t('exec.done.ok', { name: execution.name }))
              } else if (latest.exitCode !== null && latest.exitCode !== undefined) {
                notify(t('exec.done.failedCode', { name: execution.name, code: latest.exitCode }))
              } else if (latest.signal !== undefined) {
                notify(t('exec.done.failedSignal', { name: execution.name, signal: latest.signal }))
              } else {
                notify(t('exec.done.failed', { name: execution.name, detail: latest.error ? ` — ${latest.error}` : '' }))
              }
            }
          }
          pendingRuns.set(run.id, true)
          void poll()
        }

        /** Run one execution in its chosen mode. */
        const runExecution = (execution) => {
          if (execution === undefined) return
          if (execution.mode !== 'background') {
            void runInTerminal(execution)
            return
          }
          attempt(t('exec.error'), async () => {
            const value = await call('runExecution', { id: execution.id })
            groups.publish(value)
            watchBackgroundRun(execution, value.run)
          })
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
            await mutate('moveGroup', { id, ...placement })
          }),
          /** Drag-and-drop takes a Session from its current group into another. */
          moveSessionToGroup: (group, sessionId) => attempt(t('error.save'), async () => {
            await mutate('addSession', { id: group.id, sessionId })
            notify(t('notice.moved', { name: group.name }))
          }),
          /** Dropping a Session onto its Workspace header makes it ungrouped. */
          removeSessionFromGroups: (sessionId) => attempt(t('error.save'), async () => {
            const state = groups.store.getSnapshot()
            const owner = state.groups.find(group => group.sessionIds.includes(sessionId))
            if (owner === undefined) return
            await mutate('removeSession', { id: owner.id, sessionId })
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
        // menu is the shipped menu plus the project-persistence toggle.
        // `persistRowWorkspaceId` is declared first so the resolver below
        // never sees an uninitialized binding.
        let persistRowWorkspaceId
        ctx.effect(() => ctx.contextMenus.register({
          id: 'workspace-magic.groups',
          target: 'workspace',
          order: 150,
          observe: menuSources,
          resolve: ({ workspaceId, path, displayTitle }) => {
            const state = groups.store.getSnapshot()
            // Project persistence is a property of the Workspace, not of the
            // topic view, so its row appears in every grouping mode. It
            // resolves first so the wrapped Menu learns the Workspace before
            // the rows below are built.
            const projectBacked = state.persistence?.[workspaceId] === true
            persistRowWorkspaceId = workspaceId
            const persistRow = {
              id: PERSIST_ROW_ID,
              label: t('persist.project'),
              icon: { key: 'workspace-magic.persist' },
              run: () => { void toggleProjectPersistence(workspaceId, path, !projectBacked) },
            }
            if (modeStore.getSnapshot() !== 'topic') return [persistRow]
            // Workspace-level executions only: group-owned executions belong
            // to their own group's menu and manager, never to the Workspace.
            const executions = (state.executions ?? []).filter(entry => entry.workspaceId === workspaceId
              && entry.groupId === undefined)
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
                run: () => { openDialog({ kind: 'execution.create', workspaceId, cwd: path }) },
              },
            ]
            if (executions.length > 0) {
              rows.push({
                id: 'manage-executions',
                label: t('execMenu.manage'),
                icon: { key: 'workspace-magic.manage' },
                run: () => { openDialog({ kind: 'execution.manage', workspaceId, workspaceTitle: displayTitle, cwd: path }) },
              })
            }
            if (executions.length > 0) {
              rows.push({
                id: 'run-execution',
                label: t('execMenu.run'),
                icon: { key: 'workspace-magic.run' },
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
         * reported and leaves the checkbox where it was.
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
                    await mutate('removeSession', { id: current.id, sessionId })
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
                run: () => { openDialog({ kind: 'execution.create', workspaceId: group.workspaceId, groupId: group.id, cwd: workspacePath(group.workspaceId) }) },
              },
              ...(executions.length === 0 ? [] : [
                {
                  id: 'manage-executions',
                  label: t('execMenu.manage'),
                  icon: { key: 'workspace-magic.manage' },
                  run: () => { openDialog({ kind: 'execution.manage', workspaceId: group.workspaceId, groupId: group.id, cwd: workspacePath(group.workspaceId), workspaceTitle: workspaceTitle(group.workspaceId) }) },
                },
                {
                  id: 'run-execution',
                  label: t('execMenu.run'),
                  icon: { key: 'workspace-magic.run' },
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
            const scope = groupId === undefined
              ? { workspaceId, cwd: target.path, workspaceTitle: target.displayTitle }
              : {
                workspaceId,
                groupId,
                cwd: workspacePath(workspaceId),
                workspaceTitle: workspaceTitle(workspaceId),
              }
            return [
              {
                id: 'manage-executions',
                label: t('execMenu.manage'),
                icon: { key: 'workspace-magic.manage' },
                run: () => { openDialog({ kind: 'execution.manage', ...scope }) },
              },
              {
                id: 'run-execution',
                label: t('execMenu.run'),
                icon: { key: 'workspace-magic.run' },
                children: executionRunRows(executions, actions),
              },
            ]
          },
        }), 'workspace-magic: execution marker menu')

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
            'workspace-magic.persist': IconLayersOutlineRegular,
          })) {
            yield ctx.slots.register({ name: 'contextMenu.icon', key }, Icon)
          }
        })

        /* --------------------------------------------------- topic-grouping view */

        /**
         * Draw the Workspace context menu's project-persistence row as a
         * checked or unchecked toggle. A data action cannot carry a checked
         * state, so this reuses the Menu's own trailing check — the same mark
         * the view-options menu uses for its current row — driven through
         * `selectedIds`. The row is matched by its action id's last segment,
         * which this plugin owns, so an upstream change to how the menu
         * encodes provider ids leaves the mark intact.
         * @param {object} props - props on their way to the shipped `Menu`.
         * @returns {object} the same props, with the row's check requested.
         */
        const drawPersistenceCheck = (props) => {
          const rows = Array.isArray(props.items) ? props.items : []
          const row = rows.find(entry => typeof entry?.id === 'string'
            && entry.id.slice(entry.id.lastIndexOf('/') + 1) === PERSIST_ROW_ID)
          if (row === undefined) return props
          const checked = persistRowWorkspaceId !== undefined
            && groups.store.getSnapshot().persistence?.[persistRowWorkspaceId] === true
          if (!checked) return props
          const selectedIds = Array.isArray(props.selectedIds) ? [...props.selectedIds] : []
          if (!selectedIds.includes(row.id)) selectedIds.push(row.id)
          return { ...props, selectedIds }
        }

        /**
         * Add "Topic grouping" to the shipped view-options menu's grouping
         * section. That menu is a data-driven `Menu` rendered by the shipped
         * browser with a fixed grouping list and no extension seat, so the
         * shared `Menu` primitive is wrapped for as long as this plugin is
         * active: only the view-options menu (the one that carries the
         * shipped "Group by" heading) gains the extra row; every other menu
         * and every other shipped grouping row renders unchanged. The wrapped
         * menu never touches the section header or its controls.
         * The one thing any other menu may gain is the checked state of this
         * plugin's own project-persistence row (see
         * {@link drawPersistenceCheck}); nothing else about them changes.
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
                // Any other menu is left as shipped, except that the
                // Workspace context menu's project-persistence row gets its
                // checked state drawn here.
                return h(original, drawPersistenceCheck(props))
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
                listEntries: async (path) => {
                  const value = await call('listEntries', { path })
                  return {
                    path: value.path,
                    home: value.home,
                    crumbs: value.crumbs ?? [],
                    entries: value.entries ?? [],
                  }
                },
                directoryList: async (path) => {
                  const value = await call('directoryList', { path })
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
              actions,
              notify,
              onFallback: fallbackToWorkspace,
            }),
          }, TopicHost)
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
