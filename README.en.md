# WorkspaceMagic

[简体中文](README.md) | English

[![GitHub](https://img.shields.io/badge/GitHub-StormDAmon%2Fdsh--workspace--magic-181717?logo=github&logoColor=white)](https://github.com/StormDAmon/dsh-workspace-magic)

Adds nestable **session groups** to the DeepSeek Harness sidebar, with per-level **starter prompts** and workspace- or group-scoped **executions**.

The plugin extends the shipped Workspace browser rather than replacing it: the tree, row menus, hover cards, and dialogs are still provided by DSH, and only the sidebar's list body is swapped for a nested `workspace → group → subgroup → session` view. After installation the **Magic groups** view is the default; the native **View options → Group by** menu can switch back to By workspace, Workspace tree, or One list at any time.

```
View options → Group by
  ├─ By workspace
  ├─ Workspace tree
  ├─ One list
  └─ Magic groups        ← default after install; replaces only the list body

View options → Order by
  ├─ Manual
  ├─ Last updated
  └─ Activity first      ← default after install; working / waiting sessions stay on top

Magic groups view
  Workspace (monorepo root)
  ├─ Child workspace apps/web  ← nested by folder, same rule as the shipped "Workspace tree"
  │  └─ Groups
  ├─ Group A (own starter prompt)
  │  ├─ Subgroup A1      ← up to 8 levels
  │  └─ Sessions
  ├─ Group B
  └─ Ungrouped sessions  ← listed directly under the workspace, no heading
```

## Features

- **Workspaces nested by folder**: in the Magic groups view, workspaces are arranged by the shipped **Workspace tree** rule — a workspace whose folder lies inside another registered workspace's folder hangs under that workspace (nearest ancestor wins), and each level shifts the whole section 12px to the right, the shipped metric. Folding a parent workspace folds its child workspaces with it; the child workspace holding the current session and every workspace above it open on their own, and the folder icons along the path take the active tint like the shipped tree.
- **Nested groups**: each workspace can hold a forest of group trees up to 8 levels deep, with unique names at each level. Groups never cross workspace boundaries.
- **Drag groups**: drag a group row in the Magic groups view. Drop it on the top or bottom edge of another group row to place it before or after that sibling; drop it on the middle of a group row to nest it inside; drop it on a workspace row to move it back to that workspace's top level. The depth cap, duplicate names, cross-workspace moves, and cycles are still rejected.
- **Per-level prompts**: starting a session inside a group concatenates the prompts of that group and every ancestor, outermost first, and sends them to the model as hidden context. The composer stays empty, the prompt is not part of the conversation, and it is snapshotted when the session starts.
- **Prompt viewer**: a blank Session with starter prompts shows **Starter prompts** at the right of the preset row above the composer. Its dialog lists the effective snapshot by group level when the group configuration still matches; without prompts, the button stays hidden.
- **Session management**: move sessions in and out from the session menu or by dragging rows onto a group or workspace row. Native rename, pin, fork, Copy Session ID, archive, and the rest of the session menu stay intact.
- **Activity first**: a new **Activity first** ordering is added and is the default after installing the plugin. Sessions that are working (running, or with a running subagent), awaiting review (waiting for your confirmation or carrying an unread completion), updated within the last 5 minutes, or currently selected always stay at the top of their list; the other sessions keep their existing order. Switch back to the native **Manual** or **Last updated** ordering from **View options → Order by**.
- **Executions**: workspace and group menus gain New execution (name, command, working directory, run mode). Runs execute in a sidebar terminal tab or in the background with a completion toast.
- **Native experience**: search, folding, shortcuts, hover cards, workspace row buttons, and menus are preserved; disabling the plugin restores the sidebar.

## Installation

### Requirements

- DeepSeek Harness Web or Desktop, version `>=0.3.0-rc.1`.
- A working package manager (pnpm in CLI environments) when installing through the DSH plugin manager.

### Through DSH

1. Open **Plugins** in the sidebar.
2. Click **Add plugin**.
3. Enter the package name `dsh-workspace-magic`.
4. Complete the dialog and click **Enable now** when offered.
5. The sidebar opens in Magic groups after installation. If it does not, confirm the plugin is enabled and refresh the page, or pick **Magic groups** under **View options → Group by**.

### Uninstall

Remove the plugin from **Plugins**.

Uninstalling withdraws the menu rows, dialogs, and Magic groups view; the sidebar returns to its shipped state. Stored group data remains on disk (see [Storage](#storage)) and can be deleted manually.

## Quick start

1. Install and enable the plugin; the sidebar opens in Magic groups.
2. **Right-click a workspace → New group**, name it, and optionally set a group directory (typed directly or chosen with **Browse**) and a starter prompt.
3. Hover the group row and click **New session**. The session receives the prompts of that group and all ancestors, with the composer left empty.
4. Put an existing session into a group:
   - right-click the session → **New group and move in…**, or
   - drag the session row onto the group row.
5. Right-click a group row → **Edit** to change its name or prompt, **New subgroup** to nest another level, or **Delete group**. Drag a group row directly to reorder siblings, nest it under another group, or drop it on a workspace row to move it to the top level.
6. Use **View options → Group by** to return to a native grouping mode at any time.

## Usage

### Groups and views

- Magic groups is the default view after installation and replaces only the list body. The section header, search, view options, and add-workspace button stay mounted and unchanged.
- Switching to a native grouping mode restores the native list without a reload and does not add grouping rows to native menus. An explicit native choice is remembered.
- At any level that holds both groups and sessions, groups come first: subgroups precede the group's own sessions, and top-level groups precede the workspace's ungrouped sessions.
- Dragging a group row rearranges the group tree: dropping on the top or bottom edge of another group row places it before or after that sibling (under the same parent), dropping in the middle nests it inside, and dropping on a workspace row moves it to that workspace's top level. Drop edges show a blue line and nesting shows a full-row outline. Sibling order persists; cross-workspace moves, dropping a group into its own subtree, exceeding 8 levels, and duplicate sibling names are rejected with a notice.
- A newly created session first shows an **Untitled** draft row in its group or workspace. Sending the first message makes it permanent; switching away without sending removes the draft row immediately.
- Ungrouped sessions sit directly under their workspace with no heading.
- Group and ungrouped lists show the first 5 sessions by default (blank drafts do not count), and **Show {n} more sessions** unfolds 5 more at a time. Whenever an inactive session is visible in the list — neither working (running, or with a running subagent), nor awaiting review (waiting for your confirmation or carrying an unread completion), nor updated within the last 5 minutes, nor the currently selected session — a **Show less** button appears at the bottom; clicking it folds every inactive session away, leaving only working, waiting-for-review, recently updated, and currently selected sessions, with **Show {n} more sessions** to bring them back. Working, waiting-for-review, recently updated, and currently selected sessions are never folded away. **Folding never empties a list**: when a list has no active session at all, a fold still keeps its first 2 inactive sessions, shows no **Show less** button, and offers only **Show {n} more sessions**, so a group never disappears from the sidebar. A scan runs every 20 seconds: inactive sessions last updated more than 5 minutes ago are folded automatically, without waiting for a click on **Show less**.
- Nesting is limited to 8 levels; a group cannot be moved into its own subtree, and duplicate names at the same level are rejected.
- If the Magic groups view cannot be shown (a render error, or the list area is missing), the plugin switches back to the native **By workspace** view and reports it. The choice persists across reloads.

### Group prompts

- Each group has an optional starter prompt; an empty level contributes nothing while other levels still do.
- Each group also has an optional **group directory** (typed directly, or chosen with **Browse**, which uses the host directory picker or the in-app directory browser). When set, starting a session in that group prepends the fixed prompt `请在 <directory> 路径下开展工作` before the group prompts. When several nested groups set a directory, only the nearest one along the current group's ancestry is used — never all of them.
- Starting a session from a group joins **outermost → current** into one plain text, separated by a single space with no label or explanatory wording, and writes the result into a host-side system prompt segment visible only to the model. It never enters the composer, a conversation message, or the visible update line.
- The prompt is snapshotted at session creation; later edits, moves, or deletion of the group do not change existing sessions.
- When the Session's current group or an ancestor has a prompt or a group directory, the blank Session page shows **Starter prompts**. The read-only dialog labels each level outermost first and preserves line breaks, with the fixed directory prompt leading; an ancestry chain with neither hides the button. It reads the already-loaded group document and requires no extra Host endpoint.
- Moving an existing session into a group adds no prompt. Only sessions started from a group use prompts.

### Managing sessions

- In the Magic groups view, right-clicking a session row (or Shift+F10 / the ContextMenu key) opens the shipped session menu plus **Remove from group** and **New group and move in…**.
- Hovering a row shows the shipped **…** button, which opens the same menu.
- Drag a session row onto a group row in the same workspace to move it there at the top of that group's list. Dropping it on the workspace row removes it from its group. Dragging changes membership only, not session order, and never crosses workspaces.
- A session belongs to one group at a time; moving it elsewhere leaves its previous group.
- Archived session rows cannot be opened in the Magic groups view until they are unarchived.
- Drag reordering of sessions is a native list capability; switch to a native grouping mode to use it.
- **Activity first** under **View options → Order by** moves working (running or with a running subagent), waiting-for-review (waiting for your confirmation or carrying an unread completion), recently updated (within the last 5 minutes), and currently selected sessions to the top of their group or ungrouped list in real time; when that state ends, the session returns to its previous position among the other sessions.
- For 30 seconds after a Workspace row is clicked, the list keeps its current order even if activity status or the 20-second scan changes, so rows do not jump right after the click; after 30 seconds it refreshes to the selected ordering automatically.

### Executions

Workspace and group row menus both offer **New execution**:

- **Name**
- **Command**: a shell command, or a bat command on Windows
- **Working directory**: typed directly or chosen with **Browse**
- **Run mode**:
  - **In the sidebar terminal**: runs `cd <working directory> && <command>` in a right-sidebar terminal tab; a session is opened first if the workspace has none on screen.
  - **In the background**: the host starts a child process, the page polls the run, and a toast reports success or the exit code/signal when it finishes.

Executions belong to the scope that created them: workspace executions appear only in the workspace menu, group executions only in that group's menu. Once a scope has executions, its menu adds **Manage executions** (list, create, edit, delete, run) and a **Run ▸ <name>** submenu that runs immediately on click.

In addition, whenever a workspace row or a group row owns executions, hovering that row reveals an execution icon (▶) in its hover action strip, ordered …, execution, New Session (group rows have no …, so execution, New Session); a row without executions shows none. A single click on that icon opens exactly that row's executions submenu (**Manage executions…** / **Run ▸ <name>**), without the row's other right-click actions; a second click closes it.

An execution can be started multiple times at once; starting it does not disable the menu item or the **Run** button, and each background run polls and reports its own completion.

Deleting a group moves its executions to the workspace's top level instead of deleting them.

### Relationship to native features

- Search, native drag reordering in shipped views, shortcuts, hover cards, inline row buttons, state dots, and relative times are unchanged.
- Native session and workspace menus contain no grouping rows.
- Grouping entries exist only in the Magic groups view’s context menus.

### Keep groups in this project

The Workspace context menu has a checkbox, **Keep groups in this project**, that decides where that Workspace's groups and executions are stored. It is available in every grouping mode and is **unchecked by default**.

- **Checked**: the Workspace's existing groups, prompt snapshots, and execution configs move to `.dsh/dsh-workspace-magic/groups.json` at the Workspace root, and this machine no longer keeps a copy. Later edits are written straight to the project file, so they can be committed with the code.
- **Unchecked**: the project copy moves back to this machine and `.dsh/dsh-workspace-magic/` is deleted from the project (only that directory; other files under `.dsh` are kept).
- **A new Workspace starts from its project**: when a registered Workspace directory already contains `.dsh/dsh-workspace-magic/groups.json` — a cloned repository, for instance — the Workspace starts out checked and uses the project's configuration; a stale local copy of that Workspace is superseded.

A move affects only that Workspace; other Workspaces stay where they are, and the order of groups and executions in the sidebar is unchanged.

## Storage

- Groups, session prompt snapshots, and execution configs live in `$DSH_HOME/workspace-magic/groups.json`, written atomically via a temporary file plus rename and retained across restarts.
- For a Workspace with **Keep groups in this project** checked, they live in `<workspace root>/.dsh/dsh-workspace-magic/groups.json` instead, and the machine document holds nothing for that Workspace; both locations are written the same way.
- When `$DSH_HOME` is unset, `~/.dsh` is used.
- The browser reads and writes through the owner-only `/api/workspace-magic` route; every other principal receives 403.
- Group data stores organization and prompt snapshots; conversation content stays in the session logs.

## Compatibility

- `engines.dsh` is a lower bound, `>=0.3.0-rc.1`, so newer DSH releases are not rejected by the version gate.
- This build is adapted against `0.3.0-rc.2`; when the running version differs, the plugin continues in compatibility mode and warns that features may be incomplete.
- If the host changes or removes referenced list-area structure, menus, or shared components, the plugin degrades where it can: the Magic groups view falls back to native By workspace with a notice and the remaining features keep working. See [docs/COMPATIBILITY.md](docs/COMPATIBILITY.md).

## Known limitations

- Groups must belong to a registered workspace; after a workspace is deleted its groups remain in the data file but are no longer shown.
- Groups cannot share sessions across workspaces.
- Groups exist only in the Magic groups view; native views do not show them.
- Session drag reordering is unavailable in the Magic groups view, though dragging sessions onto groups or workspaces changes membership, and group rows can be dragged to reorder or re-nest.
- A collapsed sidebar cannot show the Magic groups view; widen it first.
- Without `session/create` access, the New session button is hidden as in the shipped UI.

## More documentation

- [docs/DETAIL.md](docs/DETAIL.md): complete behavior details (Chinese)
- [docs/COMPATIBILITY.md](docs/COMPATIBILITY.md): compatibility design, risks, and upgrade checklist

## License

MIT
