# @local/dsh-workspace-magic

Nested workspace session groups, each level with its own starter prompt, for
DeepSeek Harness. Every level's prompt is kept: a session started in a group
receives the prompts of **all** of its ancestor groups, outermost first, as
hidden context for the model — the composer stays empty and the prompt is
never shown in the conversation.

Groups ride entirely on the **shipped Workspace browser**: the native tree,
its menus, its hover cards, and its dialogs stay in charge of the sidebar, and
this plugin adds grouping through the seams that browser already declares —
no slot replacement, no redrawn rows.

```
Session right-click menu (topic-grouping view only)
  ├─ Remove from group
  └─ New group and move in…   (topic-grouping view only)

Workspace right-click menu (topic-grouping view only)
  ├─ New group
  ├─ New execution       (owned by the Workspace; name, command, working directory, run mode)
  ├─ Manage executions…  (only when this Workspace has its own executions)
  └─ Run ▸ <execution>   (only when this Workspace has its own executions)

Group row right-click menu (topic-grouping view only)
  ├─ New subgroup
  ├─ New execution       (scoped to this group)
  ├─ Manage executions…  (only when this group has executions)
  ├─ Run ▸ <execution>   (only when this group has executions)
  ├─ Edit               (name and starter prompt in one dialog)
  └─ Delete group

Executions
  ├─ Name
  ├─ Command            (shell command, or a bat command on Windows)
  ├─ Working directory  (typed, or chosen through the directory picker)
  └─ Run mode           (Sidebar terminal / Background; a background run
                         raises a toast when it finishes)

View options menu (分组方式)
  ├─ By workspace
  ├─ Workspace tree
  ├─ One list
  └─ Topic groups        (default after install; switch only the list body)

Topic view (Workspace → Groups → Subgroups → Sessions, up to 8 levels, with
  every session no group claims listed directly under its workspace;
  the workspace row here mirrors the default view: hover triangle swap,
  New Session button with shortcut hint, the same "…" workspace menu and
  right-click menu, and the same hover card)
  └─ the shipped view-options menu switches back to any shipped grouping mode
```

Starting a Session from a group opens a fresh Session in that Workspace with the
prompts of the group and every ancestor level sent to the model as hidden
context. The prompt is not put in the composer and does not appear as a
conversation message; the prompt is snapshotted when the Session starts, so
later edits to the group do not change it.

## Where it appears

- **Session row menu** (topic-grouping view only): **Remove from group** and
  **New group and move in…** (the dialog suggests the Session's title as the
  group name). Those rows join the complete shipped Session menu — pin/unpin,
  rename, mark read/unread, fork, Copy Session ID and archive/unarchive — so
  right-clicking (or pressing Shift+F10 / the ContextMenu key on) a Session
  row in the topic view opens the same shared menu as the default view. The
  row's hover **…** button opens that same menu, and an open menu pins the
  row's hover fill and hides its time label, like the shipped row. In every
  shipped grouping mode the Session menu and its row stay exactly as shipped.
- **Workspace row menu**: the **topic-grouping view** adds **New group** — one
  dialog that names the group and (optionally) sets its starter prompt. The
  new group is always created at the workspace's top level; there is no parent
  picker. In every shipped grouping mode the workspace right-click
  menu stays exactly as shipped, with no group-creation row.
- **View options menu**: **Topic groups** joins the shipped grouping choices
  (**By workspace**, **Workspace tree**, **One list**); picking it replaces
  only the list body with this plugin's nested group tree view.
  Sessions that no group claims are listed directly at the workspace's outer
  level, with no heading of their own.
  At every level that holds both groups and Sessions, groups come first:
  subgroups sit above their parent group's own Session rows, and top-level
  groups sit above the workspace's ungrouped Sessions.
  The section header — title, search, view options and add-workspace — stays
  exactly as shipped in both modes.
- **Topic workspace row**: the workspace header inside the topic view offers
  the same affordances as the default view's workspace row — the folder-to-
  triangle hover swap, a hover-revealed **New Session** button (native
  shortcut hint, gated by the same `session/create` access, runs the shipped
  `startSession`), the hover-revealed **…** menu button and right-click, both
  opening the same shared workspace menu (this plugin's **New group** plus
  every shipped row), and the native hover card (title, `~`-abbreviated path,
  creation time, copy path). An open menu pins the row's hover fill and hides
  the hover card, exactly like the shipped rows.
- **Group row menu**: inside the topic view a group row's right-click (or
  Shift+F10 / ContextMenu key) opens this plugin's group menu: **New subgroup**
  (the create dialog opens with that group as its parent), **Edit** (one
  dialog for the group name and starter prompt), and
  **Delete group** (a confirmation dialog; its sessions become ungrouped and
  its subgroups move up one level). An open group menu pins the row's hover
  fill and keeps its hover-revealed New Session button visible, like the
  shipped rows.
- **Session folding**: each group's Session list and each Workspace's
  ungrouped list shows the first five conversations by default (blank drafts
  do not count). **Show {n} more sessions** at the end unfolds ten more at a
  time; once everything is visible it becomes **Show less** and returns the
  list to its default height. Running Sessions, Sessions with running
  subagents, Sessions awaiting the user, Sessions with an unacknowledged
  completion, and the currently open Session are never folded away — they
  raise the list's watermark to their position. Folding resets when the
  Workspace or group it belongs to is collapsed.
- **Unsent Sessions stay out of the list**: a Session created by New Session,
  New Session in a group, or New group and move in… is a draft until its first
  message is sent. It gets no row (and takes no fold slot) while it is still
  blank, so clicking the button never adds a row by itself and switching focus
  away from an unsent draft leaves nothing behind. The row appears once the
  Session is established.
- **Drag a Session row onto a group row** (topic view): the Session moves into
  that group (leaving its previous one, placed at the top of the target list);
  the hovered group row is highlighted as the drop target. Dropping a Session
  row onto its Workspace header removes it from its group and returns it to
  the Workspace's ungrouped list. Drops only work inside the Session's own
  Workspace.
- **Executions**: a Workspace row's right-click menu and a group row's
  right-click menu both offer **New execution** — one dialog with a name, a
  shell command (on Windows a bat command also works), a working directory
  (typed directly, or filled by the **Browse** button through the Host
  directory picker / in-app directory browser), and a run mode (**Sidebar
  terminal** or **Background**). Executions belong to exactly the scope they
  were created from: a Workspace's own executions appear only in the
  Workspace menu and manager, while group executions appear only in their
  group's menu and manager. Once a scope has its own executions, its menu also
  offers **Manage executions** (a dialog listing them with Run, Edit, Delete
  and New execution actions) and **Run** — a submenu listing every execution
  of that scope; clicking one runs it immediately.
  - **Sidebar terminal**: the command runs in a terminal tab on the right
    sidebar (`cd <working directory> && <command>` in the shell), so its
    output and interactivity stay visible. A Session is opened for the
    execution's Workspace when none is on screen.
  - **Background**: the Host starts the command as a child process in the
    working directory and keeps its exit status and bounded output. The page
    polls the run and, when it finishes, raises a floating toast with the name
    and the exit code/signal.
  - Executions are stored in the same `groups.json` document (`executions`),
    so they survive restarts; deleting a group moves its executions back to
    the Workspace's top level (Workspace-owned) instead of deleting them.
- **Group prompt**: every group carries its own starter prompt; a group
  whose prompt stays empty contributes nothing while the other levels still
  do. The prompt is set in the create dialog and can be changed later from the
  group row's right-click menu (**Edit**, together with the group name). A
  prompt is only used for Sessions started from the group (or with **New group
  and move in…**); moving an existing Session into a group does not add it.

Rename, archive, fork, pin, Copy Session ID, drag reordering, content search
and every other shipped row behaviour are untouched — this plugin adds
grouping around them rather than replacing any of them.

Starting a Session in a group — or moving an existing Session into one —
places it at the **top** of that group's Session list; the Sessions already
in the group keep their relative order.

## How it works

Outside topic mode the plugin adds nothing to the shipped Session rows: no
row decoration and no Session or Workspace menu rows. Its only contributions
there are the shared `shell.overlay` surface for its dialogs and notices and
the "Topic groups" row in the view-options menu. The shipped browser keeps
drawing every row. Unloading the plugin withdraws the menu rows, dialogs and
the topic host; the sidebar never moved.

**Topic grouping** is the one deliberate exception: the shipped view-options
menu's grouping list is fixed, so while this plugin is active the shared `Menu`
  primitive is wrapped to add "Topic groups" as a fourth grouping row (only the
  view-options menu carrying the shipped grouping heading is extended; every
  other menu is passed through unchanged). Topic groups is the default view when
  the plugin is installed: until the user explicitly picks a shipped grouping
  row, the list body opens as this plugin's Workspace → Groups → Sessions tree.
  Picking Topic groups does not replace the
  shipped browser: the section header, search control, view-options menu and
  add-workspace button remain mounted and untouched, and only the native list
  body is hidden while this plugin's Workspace → Groups → Sessions tree is
  portaled into the same list seat. Picking any shipped grouping row restores
  the native body without a reload. An explicit choice is remembered in browser
  storage while the plugin is active.

If the topic view cannot be shown — its render crashes, no session list area is
found to replace, or `react-dom`'s portal is unavailable — the plugin switches
back to the shipped **By workspace** grouping (both its own mode and the native
browser's grouping) and says so in a toast. The switch is remembered, so a
reload stays on the safe view. A folded sidebar is not treated as a failure; it
keeps the topic mode and only asks you to widen the sidebar.

A failed group read costs no rows — it becomes one toast notice.

## Storage

Groups are plugin application data, kept in `$DSH_HOME/workspace-magic/groups.json`
and written atomically. Each record may name a parent group, so a Workspace
holds a forest of group trees (at most 8 levels; nesting must stay inside one
Workspace and can never form a cycle — the Host refuses such writes, and a
corrupt document decodes with broken links detached). The browser reads and
writes them through an owner-only `/api/workspace-magic` Fetch route registered
on the Connection service, so a group survives restarts while every Session log
stays the sole record of a conversation. The same document keeps
`sessionPrompts`: the prompt text snapshotted for each Session started from a
group, keyed by Session id. A Session started from a group keeps its snapshot
even if the group is later edited, moved, or deleted; moving an existing
Session into a group adds no prompt.
