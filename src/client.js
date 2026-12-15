/**
 * Browser half of `@local/dsh-workspace-magic` — composition A.
 *
 * Adds a **group level to sessions without replacing the shipped Workspace
 * browser**. The shipped tree draws Workspace → Sessions and offers no seat
 * between them, so this plugin works through the seams the shipped browser
 * already declares:
 *
 * - **Context menus** (`ctx.contextMenus`): the Workspace menu gains
 *   "New group" and "Manage groups"; a Session menu gains "Remove from
 *   group", "Move to group", and "New group and move in…". Menus are
 *   data-driven contributions, so they render inside the shipped popup.
 * - **`sidebar.session.row.trailing`**: a grouped Session row carries a small
 *   group glyph after its time label.
 * - **`sidebar.session.row.hover`**: the row's hover card names the group.
 * - **`shell.overlay`**: the shared dialog surface hosts the group dialogs
 *   (manage, prompt, rename, create, delete, move-in) and the notice toast.
 * - **`sidebar.workspaces` (shadowed)**: the shipped view-options menu's
 *   grouping section is fixed, so the plugin adds "Topic grouping" as a
 *   fourth grouping mode there (its shipped `Menu` constructor is extended
 *   while active). Picking it mounts a priority-shadowing occupant on the
 *   same single slot that renders this plugin's own Workspace → Groups →
 *   Sessions tree; picking any shipped mode withdraws it and the shipped
 *   browser returns untouched.
 *
 * Storage and Host transport are unchanged: groups live in
 * `$DSH_HOME/workspace-magic/groups.json` behind the owner-only
 * `/api/workspace-magic` Fetch route. Unloading the plugin withdraws the menu
 * rows, badges, hover sections, dialogs, and the shadow view; the shipped
 * browser returns.
 */

window.__ModuleLoader__.load({
  id: '@local/dsh-workspace-magic',
  factory: (require) => {
    const React = require('react')
    const {
      useCallback, useEffect, useId, useMemo, useRef, useState, useSyncExternalStore,
    } = React
    const h = React.createElement
    const primitives = require('@deepseek-ai/dsh-client-ui-primitives')
    const {
      Button,
      HoverCard,
      IconChevronDownOutlineRegular,
      IconChevronRightOutlineRegular,
      IconCloseOutlineRegular, IconEditOutlineRegular, IconEllipsisOutlineRegular, IconFolderOpenRegular,
      IconLayersOutlineRegular, IconListPenOutlineRegular, IconNewChatOutlineRegular,
      IconPlusOutlineRegular, IconTrashOutlineRegular,
      Menu, Modal, StateDot, Toast, Tooltip, relativeTime,
    } = primitives

    /** Dictionary namespace owned by this plugin. */
    const NS = 'workspaceMagic'
    /** Host route serving group operations. */
    const ROUTE = 'api/workspace-magic'
    /** Browser-local flag that keeps the "Topic grouping" choice across reloads. */
    const VIEW_MODE_KEY = 'workspaceMagic.viewMode'
    /** How many times a 404 is retried before it means "no group endpoint". */
    const ROUTE_RETRIES = 4
    /** Backoff between those retries, in milliseconds. */
    const ROUTE_RETRY_DELAYS = [150, 400, 900, 1800]

    const zh = {
      'error.load': '读取分组失败',
      'error.routeMissing': '宿主没有注册分组接口，分组暂不可用',
      'newGroup': '新增分组',
      'newSession': '新建会话',
      'editPrompt': '修改分组提示词',
      'rename': '重命名分组',
      'delete': '删除分组',
      'addSession': '移入会话',
      'removeSession': '移出分组',
      'moveSession': '移入分组',
      'newGroupForSession': '新增分组并移入…',
      'manage.menu': '分组管理…',
      'manage.title': '分组管理',
      'manage.empty': '这个工作区还没有分组。',
      'hover.group': '分组：{name}',
      'prompt.title': '修改分组提示词',
      'prompt.description': '在这个分组里新建会话时，这段文字会预先填入输入框；发送前仍可修改。',
      'prompt.label': '分组提示词',
      'prompt.placeholder': '例如：请聚焦在XX模块开展工作。',
      'prompt.saveHint': '留空表示这个分组新建会话时不带前置提示词。',
      'rename.title': '重命名分组',
      'name.label': '分组名称',
      'create.title': '新增分组',
      'delete.title': '删除分组',
      'delete.description': '只删除这个分组，组里的会话变成未分组；会话本身和工作区目录都不会被删除。',
      'assign.title': '移入会话',
      'assign.description': '选择这个工作区里的会话加入当前分组。',
      'assign.empty': '这个工作区里没有可加入的会话。',
      'cancel': '取消',
      'save': '保存',
      'create': '新增',
      'delete.confirm': '删除',
      'close': '关闭',
      'error.save': '保存失败',
      'error.create': '新建会话失败',
      'error.group': '会话已创建，但加入分组失败',
      'error.promptSkipped': '会话已创建，但输入框不可用，提示词没有填入',
      'error.duplicate': '这个工作区里已有同名分组',
      'error.name': '名称不能为空',
      'notice.created': '已新增分组「{name}」',
      'notice.deleted': '已删除分组「{name}」',
      'notice.promptSaved': '已保存「{name}」的提示词',
      'notice.moved': '已把会话移入「{name}」',
      'notice.removed': '已把会话移出「{name}」',
      'notice.newSession': '已在「{name}」新建会话',
      'view.menu': '视图分组',
      'view.topic': '课题分组',
      'view.topic.hint': '按插件分组显示会话；工作区仍是第一层',
      'view.workspace': '按工作区',
      'view.workspaceTree': '按工作区树',
      'view.flat': '单列表',
      'view.newGroup': '新增分组',
      'view.manage': '分组管理…',
      'view.ungrouped': '未分组',
      'view.empty': '这个工作区还没有会话。',
      'view.groupEmpty': '分组里还没有会话。',
      'topic.title': '课题分组',
      'topic.newSession': '在此工作区新建会话',
      'topic.groupNew': '在「{name}」里新建会话',
      'topic.status.running': '运行中',
      'topic.status.unread': '未读',
      'topic.status.failed': '失败',
      'topic.status.pending': '等待确认',
      'topic.status.idle': '空闲',
      'topic.row.pinned': '已置顶',
      'topic.row.archived': '已归档',
      'topic.copy': '复制',
      'topic.copied': '已复制',
    }

    const en = {
      'error.load': 'Could not read groups',
      'error.routeMissing': 'The Host did not register the group endpoint, so groups are unavailable',
      'newGroup': 'New group',
      'newSession': 'New session',
      'editPrompt': 'Edit group prompt',
      'rename': 'Rename group',
      'delete': 'Delete group',
      'addSession': 'Move session in',
      'removeSession': 'Remove from group',
      'moveSession': 'Move to group',
      'newGroupForSession': 'New group and move in…',
      'manage.menu': 'Manage groups…',
      'manage.title': 'Manage groups',
      'manage.empty': 'This Workspace has no group yet.',
      'hover.group': 'Group: {name}',
      'prompt.title': 'Edit group prompt',
      'prompt.description': 'A session started in this group opens with this text already in the composer; it stays editable before sending.',
      'prompt.label': 'Group prompt',
      'prompt.placeholder': 'For example: focus your work on the XX module.',
      'prompt.saveHint': "Leave it empty to start this group's new sessions without a prompt.",
      'rename.title': 'Rename group',
      'name.label': 'Group name',
      'create.title': 'New group',
      'delete.title': 'Delete group',
      'delete.description': 'Only the group is removed; its sessions become ungrouped. The sessions themselves and the Workspace directory stay as they are.',
      'assign.title': 'Move session in',
      'assign.description': 'Pick a session of this Workspace to add to the group.',
      'assign.empty': 'This Workspace has no session to add.',
      'cancel': 'Cancel',
      'save': 'Save',
      'create': 'Create',
      'delete.confirm': 'Delete',
      'close': 'Close',
      'error.save': 'Could not save',
      'error.create': 'Could not start the session',
      'error.group': 'The session started, but adding it to the group failed',
      'error.promptSkipped': 'The session started, but the composer was unavailable so the prompt was not filled in',
      'error.duplicate': 'This Workspace already has a group with that name',
      'error.name': 'A name is required',
      'notice.created': 'Group "{name}" added',
      'notice.deleted': 'Group "{name}" deleted',
      'notice.promptSaved': 'Prompt saved for "{name}"',
      'notice.moved': 'Session moved into "{name}"',
      'notice.removed': 'Session removed from "{name}"',
      'notice.newSession': 'New session started in "{name}"',
      'view.menu': 'Grouping',
      'view.topic': 'Topic groups',
      'view.topic.hint': 'Show sessions by plugin groups; Workspaces stay the first level',
      'view.workspace': 'By workspace',
      'view.workspaceTree': 'Workspace tree',
      'view.flat': 'One list',
      'view.newGroup': 'New group',
      'view.manage': 'Manage groups…',
      'view.ungrouped': 'Ungrouped',
      'view.empty': 'This Workspace has no session yet.',
      'view.groupEmpty': 'This group has no session yet.',
      'topic.title': 'Topic groups',
      'topic.newSession': 'New session in this workspace',
      'topic.groupNew': 'New session in "{name}"',
      'topic.status.running': 'Running',
      'topic.status.unread': 'Unread',
      'topic.status.failed': 'Failed',
      'topic.status.pending': 'Waiting for you',
      'topic.status.idle': 'Idle',
      'topic.row.pinned': 'Pinned',
      'topic.row.archived': 'Archived',
      'topic.copy': 'Copy',
      'topic.copied': 'Copied',
    }

    /**
     * Plugin stylesheet. Only the dialogs, the row badge, and the hover
     * section need rules; colors come from the `--dsw-alias-*` theme tokens.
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
.wsm-confirmName{font-size:14px;line-height:22px;color:var(--dsw-alias-label-primary);overflow-wrap:anywhere}
.wsm-pickRow{display:flex;align-items:center;gap:8px;min-height:32px;padding:0 8px;border:0;border-radius:var(--dsw-radius-sm);background:transparent;color:var(--dsw-alias-label-primary);text-align:left;font:inherit;font-size:13px;line-height:20px;cursor:pointer}
@media (hover:hover){.wsm-pickRow:hover{background:var(--dsw-alias-interactive-bg-hover)}}
.wsm-pickTitle{flex:1 1 auto;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.wsm-pickList{display:flex;flex-direction:column;gap:2px;border:0.5px solid var(--dsw-alias-border-l2);border-radius:var(--dsw-radius-md);padding:4px}
/* Group management list inside the manage dialog. */
.wsm-manageList{display:flex;flex-direction:column;gap:2px;border:0.5px solid var(--dsw-alias-border-l2);border-radius:var(--dsw-radius-md);padding:4px}
.wsm-manageRow{display:flex;flex-direction:column;gap:4px;padding:6px 8px;border-radius:var(--dsw-radius-sm)}
.wsm-manageTitle{display:flex;align-items:center;gap:6px;min-width:0;font-size:13px;line-height:20px;color:var(--dsw-alias-label-primary)}
.wsm-manageName{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.wsm-manageCount{flex:none;font-size:12px;line-height:20px;color:var(--dsw-alias-label-tertiary)}
.wsm-manageActions{display:flex;flex-wrap:wrap;gap:4px}
.wsm-manageAction{border:none;border-radius:var(--dsw-radius-sm);background:transparent;color:var(--dsw-alias-label-secondary);font:inherit;font-size:12px;line-height:18px;padding:2px 8px;cursor:pointer}
@media (hover:hover){.wsm-manageAction:hover{background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary)}}
.wsm-manageAction.wsm-danger{color:var(--dsw-alias-state-error-primary)}
/* The trailing group glyph on a grouped Session row, and the hover-card line. */
.wsm-trailingBadge{flex:none;display:inline-flex;align-items:center;margin-inline-start:2px;color:var(--dsw-alias-label-tertiary)}
.wsm-hoverMeta{display:flex;align-items:center;gap:6px;font-size:12px;line-height:18px;color:var(--dsw-alias-hovercard-label-tertiary)}
/* Topic grouping view: the shadow occupant's own tree. Row metrics follow
   the shipped sidebar rows (32px rows, 16px leading cell) so the two views
   feel like one surface. */
.wsm-topicRoot{display:flex;flex-direction:column;min-height:0;flex:1;color:var(--dsw-alias-label-primary);font-size:13px}
.wsm-topicScroller{flex:1 1 auto;min-height:0;overflow-y:auto;overscroll-behavior:contain;padding:0 8px 12px}
.wsm-topicHeader{display:flex;align-items:center;gap:4px;height:32px;padding:0 4px;margin-bottom:2px;flex:none}
.wsm-topicHeaderTitle{font-size:12px;line-height:16px;color:var(--dsw-alias-label-tertiary);min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.wsm-topicWorkspace{margin-top:10px}
.wsm-topicWorkspace:first-child{margin-top:2px}
.wsm-topicWorkspaceRow{display:flex;align-items:center;gap:6px;height:32px;padding:0 6px;border-radius:var(--dsw-radius-sm);cursor:pointer;color:var(--dsw-alias-label-secondary);user-select:none}
@media (hover:hover){.wsm-topicWorkspaceRow:hover{background:var(--dsw-alias-interactive-bg-hover)}}
.wsm-topicWorkspaceRow[data-current='true']{color:var(--dsw-alias-label-primary)}
.wsm-topicChevron{flex:none;display:inline-flex;width:16px;color:var(--dsw-alias-label-caption)}
.wsm-topicWorkspaceName{flex:1 1 auto;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-weight:500}
.wsm-topicGroupRow{display:flex;align-items:center;gap:6px;height:30px;padding:0 6px 0 22px;border-radius:var(--dsw-radius-sm);cursor:pointer;color:var(--dsw-alias-label-secondary);user-select:none}
@media (hover:hover){.wsm-topicGroupRow:hover{background:var(--dsw-alias-interactive-bg-hover)}}
.wsm-topicGroupName{flex:1 1 auto;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.wsm-topicCount{flex:none;font-size:12px;color:var(--dsw-alias-label-tertiary)}
.wsm-topicGroupActions{flex:none;display:inline-flex;gap:2px}
.wsm-topicIconBtn{border:none;border-radius:var(--dsw-radius-xs);background:transparent;color:var(--dsw-alias-label-tertiary);width:24px;height:24px;padding:0;display:inline-flex;align-items:center;justify-content:center;cursor:pointer}
@media (hover:hover){.wsm-topicIconBtn:hover{color:var(--dsw-alias-label-primary);background:var(--dsw-alias-interactive-bg-hover)}}
.wsm-topicSessionRow{position:relative;display:flex;align-items:center;gap:8px;height:32px;padding:0 6px;border-radius:var(--dsw-radius-sm);cursor:pointer;color:var(--dsw-alias-label-primary);user-select:none}
@media (hover:hover){.wsm-topicSessionRow:hover{background:var(--dsw-alias-interactive-bg-hover)}}
.wsm-topicSessionRow[data-selected='true']{background:var(--dsw-alias-interactive-bg-selected)}
.wsm-topicSessionRow[data-archived='true']{color:var(--dsw-alias-label-tertiary)}
.wsm-topicSlot{flex:none;width:16px;display:inline-flex;align-items:center;justify-content:center}
.wsm-visuallyHidden{position:absolute;width:1px;height:1px;margin:-1px;padding:0;overflow:hidden;clip:rect(0 0 0 0);white-space:nowrap;border:0}
.wsm-topicTitle{flex:1 1 auto;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.wsm-topicTime{flex:none;font-size:12px;line-height:16px;color:var(--dsw-alias-label-tertiary)}
.wsm-topicPin{flex:none;color:var(--dsw-alias-label-tertiary);display:inline-flex}
.wsm-topicBadge{flex:none;display:inline-flex;align-items:center;gap:3px;max-width:96px;color:var(--dsw-alias-label-tertiary)}
.wsm-topicBadgeName{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:11px;line-height:16px}
.wsm-topicEmpty{padding:10px 6px;font-size:12px;line-height:18px;color:var(--dsw-alias-label-tertiary)}
.wsm-topicHover{display:flex;flex-direction:column;gap:8px;max-width:320px}
.wsm-topicHoverTitle{color:var(--dsw-alias-hovercard-label-primary);overflow-wrap:anywhere;font-size:14px;line-height:20px}
.wsm-topicHoverMeta{display:flex;align-items:center;gap:6px;font-size:12px;line-height:18px;color:var(--dsw-alias-hovercard-label-tertiary)}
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

    /** The group document plus its one-shot load. Load failures surface once through `onError`. */
    function createGroupsSource() {
      const store = createStore({ status: 'loading', groups: [], message: '' })
      let inFlight
      let onError
      const load = () => {
        inFlight ??= call('state')
          .then((value) => { store.set({ status: 'ready', groups: value.groups ?? [], message: '' }) })
          .catch((error) => {
            const message = error?.code === 'route-missing'
              ? null
              : error instanceof Error ? error.message : String(error)
            store.set({
              status: 'error',
              groups: [],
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
        /** Install the failure reporter before the first `load()`. */
        setOnError: (report) => { onError = report },
      }
    }

    /* --------------------------------------------------------------- dialogs */

    /** One dialog at a time: manage, prompt, rename, create, delete, or move-in. */
    function GroupDialogs({ useRequest, useGroups, useWorkspaces, useSessions, actions, t }) {
      const request = useRequest(value => value)
      const groupsState = useGroups(state => state)
      const workspaces = useWorkspaces(state => state)
      const sessions = useSessions(state => state)
      const [name, setName] = useState('')
      const [prompt, setPrompt] = useState('')
      const nonce = request?.nonce

      useEffect(() => {
        if (request === null || request === undefined) return
        const group = request.groupId === undefined
          ? undefined
          : groupsState.groups.find(entry => entry.id === request.groupId)
        // A new request resets both fields; later edits are the user's.
        // eslint-disable-next-line react-hooks/exhaustive-deps
        if (request.kind === 'prompt') { setName(''); setPrompt(group?.prompt ?? '') }
        else if (request.kind === 'rename') { setName(group?.name ?? ''); setPrompt('') }
        else { setName(request.suggestion === undefined ? '' : request.suggestion.trim()); setPrompt('') }
      }, [nonce])

      if (request === null || request === undefined) return null
      const group = request.groupId === undefined
        ? undefined
        : groupsState.groups.find(entry => entry.id === request.groupId)
      if (request.kind !== 'create' && request.kind !== 'assign' && request.kind !== 'manage' && group === undefined) return null
      const workspace = workspaces.items.find(entry => entry.workspaceId === (request.workspaceId ?? group?.workspaceId))

      // The Modal owns the footer row's layout (right-aligned, 8px gap), so the
      // buttons are returned as a fragment rather than a wrapper of our own.
      // A destructive dialog focuses Cancel, like the host's own warning dialogs.
      const footer = (label, onConfirm, variant, disabled = false, extraClass, focusCancel = false) => [
        h(Button, {
          key: 'cancel',
          variant: 'outline',
          ...(focusCancel ? { 'data-modal-autofocus': '' } : {}),
          onClick: actions.closeDialog,
        }, t('cancel')),
        h(Button, { key: 'ok', variant, className: extraClass, disabled, onClick: onConfirm }, label),
      ]

      /**
       * The group-name field, shared by Create and Rename. Enter submits, but not
       * while an IME is composing (the keypress that closes a Chinese candidate
       * list must not also confirm the dialog).
       */
      const nameField = ({ autoFocus, invalid, onSubmit }) => [
        h('label', { key: 'label', className: 'wsm-fieldLabel', htmlFor: 'wsm-name-field' }, t('name.label')),
        h('input', {
          key: 'input',
          id: 'wsm-name-field',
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

      if (request.kind === 'manage') {
        // Every verb a group folder row used to offer, one level deep: the
        // submenu-style actions render as plain rows inside this dialog.
        const list = groupsState.groups.filter(entry => entry.workspaceId === request.workspaceId)
        const groupActions = (entry) => [
          h('button', {
            key: 'new', type: 'button', className: 'wsm-manageAction',
            onClick: () => { void actions.startSessionInGroup(entry) },
          }, t('newSession')),
          h('button', {
            key: 'assign', type: 'button', className: 'wsm-manageAction',
            onClick: () => { actions.openDialog({ kind: 'assign', groupId: entry.id }) },
          }, t('addSession')),
          h('button', {
            key: 'prompt', type: 'button', className: 'wsm-manageAction',
            onClick: () => { actions.openDialog({ kind: 'prompt', groupId: entry.id }) },
          }, t('editPrompt')),
          h('button', {
            key: 'rename', type: 'button', className: 'wsm-manageAction',
            onClick: () => { actions.openDialog({ kind: 'rename', groupId: entry.id }) },
          }, t('rename')),
          h('button', {
            key: 'delete', type: 'button', className: 'wsm-manageAction wsm-danger',
            onClick: () => { actions.openDialog({ kind: 'delete', groupId: entry.id }) },
          }, t('delete')),
        ]
        return h(Modal, {
          open: true,
          title: t('manage.title'),
          closeLabel: t('close'),
          onClose: actions.closeDialog,
          className: 'wsm-dialog',
          contentClassName: 'wsm-dialogContent',
          footer: h(Button, {
            key: 'close', variant: 'outline', 'data-modal-autofocus': '', onClick: actions.closeDialog,
          }, t('close')),
        }, h('div', { className: 'wsm-form' }, list.length === 0
          ? h('div', { key: 'empty', className: 'wsm-hint' }, t('manage.empty'))
          : h('div', { key: 'list', className: 'wsm-manageList' }, list.map(entry => h('div', {
            key: entry.id, className: 'wsm-manageRow',
          }, [
            h('div', { key: 'title', className: 'wsm-manageTitle' }, [
              h(IconLayersOutlineRegular, { key: 'icon', size: 12 }),
              h('span', { key: 'name', className: 'wsm-manageName' }, entry.name),
              h('span', { key: 'count', className: 'wsm-manageCount' }, `${entry.sessionIds.length}`),
            ]),
            h('div', { key: 'actions', className: 'wsm-manageActions' }, groupActions(entry)),
          ])))))
      }

      if (request.kind === 'prompt') {
        return h(Modal, {
          open: true,
          title: t('prompt.title'),
          description: t('prompt.description'),
          closeLabel: t('close'),
          onClose: actions.closeDialog,
          className: 'wsm-dialog',
          contentClassName: 'wsm-dialogContent',
          footer: footer(t('save'), () => { void actions.setPrompt(group.id, prompt, group.name) }, 'primary'),
        }, h('div', { className: 'wsm-form' }, [
          h('div', { key: 'field', className: 'wsm-field' }, [
            h('label', { key: 'label', className: 'wsm-fieldLabel', htmlFor: 'wsm-prompt-field' }, t('prompt.label')),
            h('textarea', {
              key: 'input',
              id: 'wsm-prompt-field',
              className: 'wsm-textarea',
              value: prompt,
              rows: 4,
              placeholder: t('prompt.placeholder'),
              'data-modal-autofocus': '',
              spellCheck: false,
              onChange: (event) => { setPrompt(event.target.value) },
            }),
          ]),
          h('div', { key: 'hint', className: 'wsm-hint' }, t('prompt.saveHint')),
        ]))
      }

      if (request.kind === 'create') {
        const blank = name.trim() === ''
        // Blocked instead of auto-suffixed: a silently renamed group is harder
        // to find again than one the user renames while the dialog is open.
        const duplicate = !blank && groupsState.groups.some(entry => entry.workspaceId === request.workspaceId
          && entry.name.toLocaleLowerCase() === name.trim().toLocaleLowerCase())
        const submit = () => {
          if (blank || duplicate) return
          void actions.createGroup(request.workspaceId, name.trim(), prompt, request.sessionId)
        }
        return h(Modal, {
          open: true,
          title: t('create.title'),
          closeLabel: t('close'),
          onClose: actions.closeDialog,
          className: 'wsm-dialog',
          contentClassName: 'wsm-dialogContent',
          footer: footer(t('create'), submit, 'primary', blank || duplicate),
        }, h('div', { className: 'wsm-form' }, [
          h('div', { key: 'name', className: 'wsm-field' }, [
            ...nameField({ autoFocus: true, invalid: duplicate, onSubmit: submit }),
          ]),
          h('div', { key: 'prompt', className: 'wsm-field' }, [
            h('label', { key: 'label', className: 'wsm-fieldLabel', htmlFor: 'wsm-create-prompt' }, t('prompt.label')),
            h('textarea', {
              key: 'input',
              id: 'wsm-create-prompt',
              className: 'wsm-textarea',
              value: prompt,
              rows: 4,
              placeholder: t('prompt.placeholder'),
              spellCheck: false,
              onChange: (event) => { setPrompt(event.target.value) },
            }),
            // The prompt is optional; say so where the field is, not only in docs.
            h('div', { key: 'hint', className: 'wsm-hint' }, t('prompt.saveHint')),
          ]),
        ]))
      }

      if (request.kind === 'rename') {
        const blank = name.trim() === ''
        const duplicate = !blank && groupsState.groups.some(entry => entry.id !== group.id
          && entry.workspaceId === group.workspaceId
          && entry.name.toLocaleLowerCase() === name.trim().toLocaleLowerCase())
        const submit = () => {
          if (blank || duplicate) return
          void actions.renameGroup(group.id, name.trim())
        }
        return h(Modal, {
          open: true,
          title: t('rename.title'),
          closeLabel: t('close'),
          onClose: actions.closeDialog,
          className: 'wsm-dialog',
          contentClassName: 'wsm-dialogContent',
          footer: footer(t('save'), submit, 'primary', blank || duplicate),
        }, h('div', { className: 'wsm-form' }, h('div', { className: 'wsm-field' },
          nameField({ autoFocus: true, invalid: duplicate, onSubmit: submit }))))
      }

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
          footer: footer(t('delete.confirm'), () => { void actions.deleteGroup(group.id, group.name) }, 'outline', false, 'wsm-dangerButton', true),
        }, h('div', { className: 'wsm-form' }, h('div', { className: 'wsm-confirmName' }, group.name)))
      }

      const taken = new Set(groupsState.groups.flatMap(entry => entry.sessionIds))
      const archived = new Set(workspaces.archivedSessionIds ?? [])
      // The candidate pool is the owning Workspace's own Sessions; a group never
      // spans Workspaces because a Session's cwd belongs to exactly one.
      const candidates = (workspace?.sessionIds ?? []).filter((sessionId) => {
        const summary = sessions.byId[sessionId]
        if (summary === undefined || summary.blank) return false
        if (archived.has(sessionId) || taken.has(sessionId)) return false
        return true
      })
      return h(Modal, {
        open: true,
        title: t('assign.title'),
        description: t('assign.description'),
        closeLabel: t('close'),
        onClose: actions.closeDialog,
        className: 'wsm-dialog',
        contentClassName: 'wsm-dialogContent',
      }, h('div', { className: 'wsm-form' },
        candidates.length === 0
          ? h('div', { className: 'wsm-hint' }, t('assign.empty'))
          : h('div', { className: 'wsm-pickList' }, candidates.map(sessionId => h('button', {
            key: sessionId,
            type: 'button',
            className: 'wsm-pickRow',
            onClick: () => { void actions.addSession(group.id, sessionId, group.name) },
          }, h('span', { key: 'title', className: 'wsm-pickTitle' },
            sessions.byId[sessionId]?.displayTitle ?? sessionId))))))
    }

    /** The frame-wide transient notice. */
    function Notice({ useNotice, dismiss }) {
      const notice = useNotice(value => value)
      if (notice === null || notice === undefined) return null
      return h(Toast, { key: notice.seq, text: notice.text, onDone: dismiss })
    }

    /* ------------------------------------------------------ topic view */

    /** Relative timestamp like the shipped rows' time label. */
    function TopicTime({ at, now }) {
      if (!at) return null
      return h('span', { className: 'wsm-topicTime', 'aria-hidden': 'true' }, relativeTime(at, now))
    }

    /**
     * One Session row inside the topic view. The row uses the shared context
     * menu (`getTriggerProps` with a session target), so right-click still
     * offers this plugin's group rows and the shipped session actions.
     */
    function TopicSessionRow({ row, selected, onOpen, getTriggerProps, now, t }) {
      const status = row.pending
        ? { state: 'warning', label: t('topic.status.pending') }
        : row.running
          ? { state: 'ongoing', label: t('topic.status.running') }
          : row.failed
            ? { state: 'error', label: t('topic.status.failed') }
            : row.unread
              ? { state: 'done', label: t('topic.status.unread') }
              : null
      return h('div', {
        className: 'wsm-topicSessionRow',
        'data-selected': selected ? 'true' : undefined,
        'data-archived': row.archived ? 'true' : undefined,
        role: 'treeitem',
        'aria-selected': selected,
        tabIndex: 0,
        onClick: () => { onOpen(row.id) },
        ...getTriggerProps(row.blank
          ? undefined
          : { kind: 'session', value: { sessionId: row.id, displayTitle: row.title } }),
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
        h(TopicTime, { key: 'time', at: row.updatedAt, now }),
        row.archived
          ? h('span', { key: 'archived', className: 'wsm-topicBadge' }, t('topic.row.archived'))
          : null,
      ])
    }

    /**
     * One group row inside a Workspace section: folder glyph, name, count,
     * and its actions. Expanding toggles the group's persisted flag.
     */
    function TopicGroupRow({ group, expanded, onToggle, onNewSession, onManage, t }) {
      const actions = [
        h(Tooltip, { key: 'new', label: t('topic.groupNew', { name: group.name }), side: 'bottom', delayMs: 500, portal },
          h('button', {
            type: 'button',
            className: 'wsm-topicIconBtn',
            'aria-label': t('topic.groupNew', { name: group.name }),
            onClick: (event) => { event.stopPropagation(); onNewSession(group) },
          }, h(IconNewChatOutlineRegular, { size: 14 }))),
        h(Tooltip, { key: 'manage', label: t('view.manage'), side: 'bottom', delayMs: 500, portal },
          h('button', {
            type: 'button',
            className: 'wsm-topicIconBtn',
            'aria-label': t('view.manage'),
            onClick: (event) => { event.stopPropagation(); onManage(group) },
          }, h(IconEllipsisOutlineRegular, { size: 14 }))),
      ]
      return h('div', {
        className: 'wsm-topicGroupRow',
        role: 'treeitem',
        'aria-expanded': expanded,
        onClick: onToggle,
      }, [
        h('span', {
          key: 'chevron', className: 'wsm-topicChevron',
        }, expanded
          ? h(IconChevronDownOutlineRegular, { size: 12 })
          : h(IconChevronRightOutlineRegular, { size: 12 })),
        h(IconLayersOutlineRegular, { key: 'icon', size: 14 }),
        h('span', { key: 'name', className: 'wsm-topicGroupName' }, group.name),
        h('span', { key: 'count', className: 'wsm-topicCount' }, `${group.sessionIds.length}`),
        h('span', { key: 'actions', className: 'wsm-topicGroupActions' }, actions),
      ])
    }

    /**
     * The topic grouping view. Read through the injected hooks rather than
     * module imports: the seats arrive per render occurrence, so a language
     * switch or reload re-derives them.
     */
    function TopicView(props) {
      const { wide, useSessions, useWorkspaces, useSessionStatus, useSectionScroller, getTriggerProps, groups, actions, onModePick, t } = props
      const list = useSessions(state => state)
      const workspacesState = useWorkspaces(state => state)
      const statusMap = useSessionStatus(state => state)
      // Subscribe, not just read: group adds, renames, and deletes must
      // re-render this view even when no session moved.
      const groupsState = useSyncExternalStore(
        groups.store.subscribe,
        groups.store.getSnapshot,
      )
      const [now, setNow] = useState(() => Date.now())
      const [menuOpen, setMenuOpen] = useState(false)
      const [collapsed, setCollapsed] = useState(() => new Set())
      useEffect(() => {
        const timer = setInterval(() => { setNow(Date.now()) }, 30_000)
        return () => { clearInterval(timer) }
      }, [])
      // Groups of one workspace, document order (the document keeps creation order).
      const sections = useMemo(() => {
        const byWorkspace = new Map()
        for (const group of groupsState.groups) {
          const bucket = byWorkspace.get(group.workspaceId)
          if (bucket === undefined) byWorkspace.set(group.workspaceId, [group])
          else bucket.push(group)
        }
        return byWorkspace
      }, [groupsState.groups])
      const { bindScrollerRef } = useSectionScroller()
      const currentId = useMemo(() => {
        for (const row of Object.values(list.byId)) {
          if ((row.retainedBy?.mainView ?? 0) > 0) return row.id
        }
        return undefined
      }, [list.byId])
      const archivedSet = useMemo(
        () => new Set(workspacesState.archivedSessionIds ?? []),
        [workspacesState.archivedSessionIds],
      )
      if (!wide) return null

      const renderSession = (sessionId) => {
        const summary = list.byId[sessionId]
        if (summary === undefined) return null
        const status = statusMap.get(sessionId)
        const row = {
          id: sessionId,
          title: summary.title || summary.displayTitle,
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
          onOpen: actions.openSession,
          getTriggerProps,
          now,
          t,
        })
      }

      const renderGroup = (group) => {
        const expanded = group.expanded !== false
        return h('div', { key: group.id, role: 'none' }, [
          h(TopicGroupRow, {
            key: 'head', group, expanded,
            onToggle: () => { actions.setGroupExpanded(group.id, !expanded) },
            onNewSession: (entry) => { void actions.startSessionInGroup(entry) },
            onManage: (entry) => { actions.openDialog({ kind: 'manage', workspaceId: entry.workspaceId }) },
            t,
          }),
          expanded ? h('div', { key: 'body', role: 'group' },
            group.sessionIds.length === 0
              ? h('div', { className: 'wsm-topicEmpty' }, t('view.groupEmpty'))
              : group.sessionIds.map(renderSession)) : null,
        ])
      }

      const viewItems = [
        { type: 'label', id: 'group-by', text: t('view.menu') },
        { id: 'topic', label: t('view.topic') },
        { id: 'workspace', label: t('view.workspace') },
        { id: 'workspace-tree', label: t('view.workspaceTree') },
        { id: 'flat', label: t('view.flat') },
      ]

      return h('div', { className: 'wsm-topicRoot' },
        h('div', { key: 'head', className: 'wsm-topicHeader' }, [
          h('span', { key: 'title', className: 'wsm-topicHeaderTitle' }, t('topic.title')),
          h(Menu, {
            key: 'menu',
            open: menuOpen,
            onClose: () => { setMenuOpen(false) },
            items: viewItems,
            selectedIds: ['topic'],
            onSelect: (id) => {
              setMenuOpen(false)
              if (id === 'topic') return
              onModePick(id)
            },
            align: 'end',
            dense: true,
            anchor: h(Tooltip, { label: t('view.menu'), side: 'bottom', delayMs: 500, portal },
              h('button', {
                type: 'button',
                className: 'wsm-topicIconBtn',
                'aria-label': t('view.menu'),
                onClick: () => { setMenuOpen(open => !open) },
              }, h(IconEllipsisOutlineRegular, { size: 14 }))),
          }),
        ]),
        h('div', { key: 'body', className: 'wsm-topicScroller', ref: bindScrollerRef },
          workspacesState.items.map(workspace => h('div', {
            key: workspace.workspaceId, className: 'wsm-topicWorkspace', role: 'none',
          }, [
            h('div', {
              key: 'head',
              className: 'wsm-topicWorkspaceRow',
              'data-current': workspace.sessionIds.includes(currentId) ? 'true' : undefined,
              onClick: () => {
                setCollapsed((previous) => {
                  const next = new Set(previous)
                  if (next.has(workspace.workspaceId)) next.delete(workspace.workspaceId)
                  else next.add(workspace.workspaceId)
                  return next
                })
              },
            }, [
              h('span', { key: 'chevron', className: 'wsm-topicChevron' },
                collapsed.has(workspace.workspaceId)
                  ? h(IconChevronRightOutlineRegular, { size: 12 })
                  : h(IconChevronDownOutlineRegular, { size: 12 })),
              h(IconFolderOpenRegular, { key: 'icon', size: 14 }),
              h('span', { key: 'name', className: 'wsm-topicWorkspaceName' }, workspace.title),
            ]),
            collapsed.has(workspace.workspaceId) ? null : h('div', { key: 'groups', role: 'group' },
              (sections.get(workspace.workspaceId) ?? []).map(renderGroup)),
          ]))),
      )
    }

    /* -------------------------------------------------------- row decoration */

    /**
     * The trailing group glyph on a grouped Session row. The shipped row renders
     * this seat after its time label and hides it while hovered; the hover card
     * names the group, so the glyph stays a quiet mark.
     */
    function GroupTrailingBadge({ sessionId, useGroups, t }) {
      const groupsState = useGroups(state => state)
      const group = groupsState.groups.find(entry => entry.sessionIds.includes(sessionId))
      if (group === undefined) return null
      return h('span', {
        className: 'wsm-trailingBadge',
        role: 'img',
        'aria-label': t('hover.group', { name: group.name }),
      }, h(IconLayersOutlineRegular, { size: 12 }))
    }

    /** The hover-card section naming a grouped Session's group. */
    function GroupHoverSection({ sessionId, useGroups, t }) {
      const groupsState = useGroups(state => state)
      const group = groupsState.groups.find(entry => entry.sessionIds.includes(sessionId))
      if (group === undefined) return null
      return h('div', { className: 'wsm-hoverMeta' }, [
        h(IconLayersOutlineRegular, { key: 'icon', size: 12 }),
        h('span', { key: 'text' }, t('hover.group', { name: group.name })),
      ])
    }

    return {
      name: '@local/dsh-workspace-magic',
      inject: ['slots', 'locale', 'contextMenus', 'sessions', 'workspaces', 'uiWorkspace'],
      apply(ctx) {
        ctx.effect(() => ctx.locale.register(NS, { zh, en }), 'workspace-magic: dictionaries')
        const t = ctx.locale.bind(NS)
        const groups = createGroupsSource()
        const dialogStore = createStore(null)
        const noticeStore = createStore(null)
        let noticeSeq = 0

        const notify = (text) => { noticeStore.set({ text, seq: ++noticeSeq }) }
        const openDialog = (request) => { dialogStore.set({ ...request, nonce: ++noticeSeq }) }
        const closeDialog = () => { dialogStore.set(null) }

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
        groups.load()
        ctx.on('connection/reset', () => {
          closeDialog()
          groups.load()
        })

        /** Persist one mutation and publish the returned document. */
        const mutate = async (op, payload) => {
          const value = await call(op, payload)
          groups.store.set({ status: 'ready', groups: value.groups ?? [], message: '' })
        }

        /** Wrap an operation so a failure becomes one notice instead of an unhandled rejection. */
        const report = async (text, run) => {
          try {
            await run()
          } catch (error) {
            const message = error instanceof Error ? error.message : String(error)
            const code = error instanceof Error ? error.code : undefined
            if (code === 'duplicate-name') notify(t('error.duplicate'))
            else if (code === 'invalid-argument' && message.includes('must not be empty')) notify(t('error.name'))
            else notify(`${text} — ${message}`)
            throw error
          }
        }

        /** Run an operation and ignore its rejection after it was reported. */
        const attempt = (text, run) => { void report(text, run).catch(() => {}) }

        /**
         * Open a new Session in one group and prefill its composer with the
         * group prompt. Creation and group membership report separately, so a
         * failed write never hides the Session that was already created.
         * @param {object} group - target group.
         */
        const startSessionInGroup = async (group) => {
          const uiWorkspace = ctx.get('uiWorkspace')
          const sessions = ctx.get('sessions')
          const conversation = ctx.get('conversation')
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
          uiWorkspace.openSession(sessionId)
          const prompt = typeof group.prompt === 'string' ? group.prompt : ''
          if (prompt.trim() !== '') {
            if (conversation === undefined) {
              notify(t('error.promptSkipped'))
            } else {
              try {
                await sessions.using(sessionId, { source: 'workspaceOperation' }, (reference) => {
                  conversation.input.requestDraftInitialization(reference.binding, {
                    prompt,
                    whenDraftExists: 'replace',
                  })
                })
              } catch (error) {
                notify(`${t('error.promptSkipped')} — ${error instanceof Error ? error.message : String(error)}`)
              }
            }
          }
          try {
            await mutate('addSession', { id: group.id, sessionId })
            notify(t('notice.newSession', { name: group.name }))
          } catch (error) {
            notify(`${t('error.group')} — ${error instanceof Error ? error.message : String(error)}`)
          }
        }

        const actions = {
          closeDialog,
          openDialog,
          startSessionInGroup,
          createGroup: (workspaceId, name, prompt, sessionId) => attempt(t('error.save'), async () => {
            const value = await call('createGroup', { workspaceId, name, prompt })
            groups.store.set({ status: 'ready', groups: value.groups ?? [], message: '' })
            const created = (value.groups ?? []).find(group => group.workspaceId === workspaceId && group.name === name)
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
          renameGroup: (id, name) => attempt(t('error.save'), async () => {
            await mutate('renameGroup', { id, name })
            closeDialog()
          }),
          deleteGroup: (id, name) => attempt(t('error.save'), async () => {
            await mutate('deleteGroup', { id })
            closeDialog()
            notify(t('notice.deleted', { name }))
          }),
          setPrompt: (id, prompt, name) => attempt(t('error.save'), async () => {
            await mutate('setPrompt', { id, prompt })
            closeDialog()
            notify(t('notice.promptSaved', { name }))
          }),
          addSession: (id, sessionId, name) => attempt(t('error.save'), async () => {
            await mutate('addSession', { id, sessionId })
            closeDialog()
            notify(t('notice.moved', { name }))
          }),
        }

        /* ---------------------------------------------------------------- menu */

        /** Observables that change what a menu resolves, owned by this plugin. */
        const menuSources = () => {
          const list = ctx.get('sessions')?.list
          return list === undefined ? [groups.store, ctx.locale] : [groups.store, ctx.locale, list]
        }

        // Creating and managing groups belong where the groups live, so the
        // Workspace menu gains two rows and keeps every shipped row (rename,
        // archive-all, delete, reveal).
        ctx.effect(() => ctx.contextMenus.register({
          id: 'workspace-magic.groups',
          target: 'workspace',
          order: 150,
          observe: menuSources,
          resolve: ({ workspaceId }) => [
            {
              id: 'new-group',
              label: t('newGroup'),
              icon: { key: 'workspace-magic.new-group' },
              run: () => { openDialog({ kind: 'create', workspaceId }) },
            },
            {
              id: 'manage-groups',
              label: t('manage.menu'),
              icon: { key: 'workspace-magic.group' },
              run: () => { openDialog({ kind: 'manage', workspaceId }) },
            },
          ],
        }), 'workspace-magic: workspace context menu')

        /** Workspace id owning a Session, from the Workspace controller snapshot. */
        const workspaceOfSession = (sessionId) => {
          const snapshot = ctx.get('workspaces')?.list?.getSnapshot()
          return snapshot?.items?.find(workspace => workspace.sessionIds.includes(sessionId))?.workspaceId
        }

        // A Session manages its own membership from its row menu: the group it
        // sits in offers "Remove from group", and every other group of the same
        // Workspace is one row away.
        ctx.effect(() => ctx.contextMenus.register({
          id: 'workspace-magic.session-group',
          target: 'session',
          order: 500,
          observe: menuSources,
          resolve: ({ sessionId, displayTitle }) => {
            const state = groups.store.getSnapshot()
            if (state.status !== 'ready') return []
            const current = state.groups.find(group => group.sessionIds.includes(sessionId))
            const workspaceId = current?.workspaceId ?? workspaceOfSession(sessionId)
            if (workspaceId === undefined) return []
            const siblings = state.groups
              .filter(group => group.workspaceId === workspaceId && group.id !== current?.id)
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
            const moveIn = (group) => {
              attempt(t('error.save'), async () => {
                await mutate('addSession', { id: group.id, sessionId })
                notify(t('notice.moved', { name: group.name }))
              })
            }
            if (siblings.length > 1) {
              rows.push({
                id: 'move',
                label: t('moveSession'),
                icon: { key: 'workspace-magic.group' },
                children: siblings.map(group => ({
                  id: `to-${encodeURIComponent(group.id)}`,
                  label: group.name,
                  icon: { key: 'workspace-magic.group' },
                  run: () => { moveIn(group) },
                })),
              })
            } else if (siblings.length === 1) {
              const [only] = siblings
              rows.push({
                id: 'move',
                label: t('moveSession'),
                icon: { key: 'workspace-magic.group' },
                run: () => { moveIn(only) },
              })
            }
            rows.push({
              id: 'new-group',
              label: t('newGroupForSession'),
              icon: { key: 'workspace-magic.new-group' },
              run: () => { openDialog({ kind: 'create', workspaceId, sessionId, suggestion: displayTitle }) },
            })
            // The shipped Session menu ends its own groups with Copy ID at 450,
            // so this contribution starts a new visual group.
            return [{ ...rows[0], separatorBefore: true }, ...rows.slice(1)]
          },
        }), 'workspace-magic: session group menu')

        ctx.slots.inject('contextMenu.icon', function* () {
          for (const [key, Icon] of Object.entries({
            'workspace-magic.new-group': IconFolderOpenRegular,
            'workspace-magic.group': IconLayersOutlineRegular,
            'workspace-magic.add-session': IconPlusOutlineRegular,
            'workspace-magic.prompt': IconEditOutlineRegular,
            'workspace-magic.rename': IconListPenOutlineRegular,
            'workspace-magic.delete': IconTrashOutlineRegular,
            'workspace-magic.remove-session': IconCloseOutlineRegular,
          })) {
            yield ctx.slots.register({ name: 'contextMenu.icon', key }, Icon)
          }
        })

        /* ---------------------------------------------------- shipped-row seats */

        // The shipped Session row renders a group glyph after its time label and
        // names the group on its hover card; both read the same group document.
        ctx.slots.inject('sidebar.session.row.trailing', function* () {
          yield ctx.slots.register({
            name: 'sidebar.session.row.trailing',
            id: 'group-badge',
            order: 50,
            locale: NS,
            inject: () => ({ hooks: { groups: groups.store } }),
          }, GroupTrailingBadge)
        })
        ctx.slots.inject('sidebar.session.row.hover', function* () {
          yield ctx.slots.register({
            name: 'sidebar.session.row.hover',
            id: 'group-hover',
            order: 50,
            locale: NS,
            inject: () => ({ hooks: { groups: groups.store } }),
          }, GroupHoverSection)
        })

        /* --------------------------------------------------- topic-grouping view */

        /**
         * The region's grouping mode, owned by this plugin because the
         * shipped menu's list is fixed. `topic` is this plugin's own mode;
         * every other value is the shipped browser's own and renders it.
         */
        const readMode = () => {
          try {
            return localStorage.getItem(VIEW_MODE_KEY) === 'topic' ? 'topic' : 'workspace'
          } catch {
            return 'workspace'
          }
        }
        const modeStore = createStore(readMode())
        /** Switch grouping mode and remember a plugin mode across reloads. */
        const setMode = (mode) => {
          modeStore.set(mode)
          try {
            if (mode === 'topic') localStorage.setItem(VIEW_MODE_KEY, 'topic')
            else localStorage.removeItem(VIEW_MODE_KEY)
          } catch {
            // Storage can be unavailable (private mode); the mode still applies
            // for this page load.
          }
        }

        /**
         * Add "Topic grouping" to the shipped view-options menu's grouping
         * section. That menu is a data-driven `Menu` rendered by the shipped
         * browser with a fixed grouping list and no extension seat, so the
         * shared `Menu` primitive is wrapped for as long as this plugin is
         * active: only the view-options menu (the one that carries the
         * shipped "Group by" heading) gains the extra row; every other menu
         * and every other shipped grouping row renders unchanged.
         */
        const installTopicGroupingMenu = () => {
          // The shipped browser requires `.../primitives/client`; this plugin
          // requires the bare package. Both names normally resolve to one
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
            const PatchedMenu = (props) => {
              const items = Array.isArray(props.items) ? props.items : []
              const isViewOptions = items.some(entry => entry.id === 'group-by')
                && items.some(entry => entry.id === 'workspace-tree')
                && items.some(entry => entry.id === 'flat')
              if (!isViewOptions || items.some(entry => entry.id === 'topic')) {
                return h(original, props)
              }
              const topic = {
                id: 'topic',
                label: t('view.topic'),
                icon: h(IconLayersOutlineRegular, {}),
              }
              const flatIndex = items.findIndex(entry => entry.id === 'flat')
              const nextItems = [...items.slice(0, flatIndex + 1), topic, ...items.slice(flatIndex + 1)]
              const select = (id) => {
                if (id === 'topic') setMode('topic')
                props.onSelect?.(id)
              }
              return h(original, {
                ...props,
                items: nextItems,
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

        /** Component rendering the region in topic mode. */
        function TopicViewEntry(standard) {
          const sectionScroller = standard.useSectionScroller()
          const contextMenu = standard.useContextMenu()
          return h(TopicView, {
            wide: standard.wide,
            useSessions: standard.useSessions,
            useWorkspaces: standard.useWorkspaces,
            useSessionStatus: standard.useSessionStatus,
            getTriggerProps: contextMenu.getTriggerProps,
            useSectionScroller: () => sectionScroller,
            groups,
            actions: {
              openSession: (sessionId) => { ctx.get('uiWorkspace')?.openSession(sessionId) },
              setGroupExpanded: (id, expanded) => {
                attempt(t('error.save'), async () => { await mutate('setExpanded', { id, expanded }) })
              },
              startSessionInGroup,
              openDialog,
            },
            onModePick: (mode) => { setMode(mode) },
            t,
          })
        }

        // Register the shadow occupant only while topic mode is on, and only
        // while the sidebar's declaration is live. `slots.inject` waits for
        // the `sidebar.workspaces` declaration (and re-runs on remount);
        // inside it, the mode store decides whether the registration exists.
        // Flipping the mode away withdraws the entry, and the single slot
        // falls back to the shipped browser with no reload.
        ctx.effect(() => ctx.slots.inject('sidebar.workspaces', () => {
          let registration
          const mount = (mode) => {
            if (mode !== 'topic' || registration !== undefined) return
            // The browser-half guard assigns each plugin registration a
            // priority lower (renders ahead) than every shipped entry, so
            // this one wins the single cell until it is withdrawn.
            registration = ctx.slots.register({ name: 'sidebar.workspaces' }, TopicViewEntry)
          }
          const unmount = () => {
            registration?.()
            registration = undefined
          }
          mount(modeStore.getSnapshot())
          const unsubscribe = modeStore.subscribe(() => {
            if (modeStore.getSnapshot() === 'topic') mount('topic')
            else unmount()
          })
          return () => {
            unsubscribe()
            unmount()
          }
        }), 'workspace-magic: topic view shadow')

        /* ------------------------------------------------------------ surfaces */

        ctx.slots.inject('shell.overlay', function* () {
          yield ctx.slots.register({
            name: 'shell.overlay',
            id: 'workspace-magic.dialog',
            locale: NS,
            inject: () => ({ hooks: { request: dialogStore, groups: groups.store }, actions }),
          }, GroupDialogs)
          yield ctx.slots.register({
            name: 'shell.overlay',
            id: 'workspace-magic.notice',
            locale: NS,
            inject: () => ({ hooks: { notice: noticeStore }, dismiss: () => { noticeStore.set(null) } }),
          }, Notice)
        })
      },
    }
  },
})
