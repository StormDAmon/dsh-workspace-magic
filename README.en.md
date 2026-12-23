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
- **Reorder workspaces by dragging**: drag a workspace row to change sibling order, like the shipped sidebar does. Drop it on the top or bottom half of another sibling workspace row to place it before or after that sibling; drops across nesting levels do nothing. Workspace order is persisted by the native workspace service, and a misdrop can be undone with ⌘Z / Ctrl+Z.
- **Nested groups**: each workspace can hold a forest of group trees up to 8 levels deep, with unique names at each level. Groups never cross workspace boundaries.
- **Drag groups**: drag a group row in the Magic groups view. Drop it on the top or bottom edge of another group row to place it before or after that sibling; drop it on the middle of a group row to nest it inside; drop it on a workspace row to move it back to that workspace's top level. The depth cap, duplicate names, cross-workspace moves, and cycles are still rejected.
- **Drag undo**: whether you dragged a workspace, a group, or a session, pressing ⌘Z (macOS) or Ctrl+Z (Windows / Linux) right after the drop reverses the newest drag — the workspace returns to its previous sibling position, the group to its previous parent and position, the session to its previous group and row. Press it again to keep stepping back, up to 50 gestures. ⌘Z / Ctrl+Z inside text fields, the terminal, and native dialogs stays their own undo.
- **Per-level prompts**: starting a session inside a group concatenates the prompts of that group and every ancestor, outermost first, and sends them to the model as hidden context. The composer stays empty, the prompt is not part of the conversation, and it is snapshotted when the session starts.
- **Prompt viewer**: a blank Session with starter prompts shows **Starter prompts** at the right of the preset row above the composer. Its dialog lists the effective snapshot by group level when the group configuration still matches; without prompts, the button stays hidden.
- **Session management**: move sessions in and out from the session menu or by dragging rows onto a group or workspace row. Native rename, pin, fork, Copy Session ID, archive, and the rest of the session menu stay intact.
- **Activity first**: a new **Activity first** ordering is added and is the default after installing the plugin. Sessions that are working (running, or with a running subagent), awaiting review (waiting for your confirmation or carrying an unread completion), or active within the last 5 minutes (counting the newest user prompt, AI reply, tool call or other committed session event) always stay at the top of their list; the other sessions keep their existing order. The currently selected session is not an activity of its own: selection only guarantees visibility (it never folds away), and it leads only when it also meets one of the conditions above, so opening a row never yanks it to the top. The first view of an unread delivery changes only the row's displayed time, never activity or last-updated ordering. Switch back to the native **Manual** or **Last updated** ordering from **View options → Order by**.
- **Executions**: workspace and group menus gain New execution (name, command, working directory, run mode). Foreground and background runs both open a new tab in the global terminal panel at the bottom of the window: foreground expands the panel right away, background keeps it minimized and toasts when the run finishes.
- **Terminal panel**: a global panel at the very bottom of the application, below the sidebar, conversation, and right Sidebar but never under the left sidebar: two stylesheet rules re-shape the frame's own grid so its bottom row starts at the conversation column and the sidebar column spans both rows, so the sidebar's own content keeps showing down to the window floor beside the panel (a collapsed or drawer sidebar means the panel spans the full width), whose tabs each address one terminal owned by the Host process (not retained across Host restarts). The terminal screens keep a fixed black-based palette (dark background, light text) that does not follow the app theme; the panel chrome around them still follows the theme. It is not bound to a Session: it stays as it is across Session switches and main-panel navigation. While it is open everything above it stays usable, merely shorter; drag its top edge (or press ↑ ↓ with the handle focused) to change its height, which is remembered. A terminal icon button immediately left of the sidebar workspace search button never disappears: while the panel is minimized it opens it, and while the panel is open it stays in place as a pressed toggle whose click minimizes again (it carries the tab count and turns red when a tab has failed), and Ctrl/⌘+Shift+M shows or minimizes the panel from anywhere; Minimize only hides the panel and leaves the processes running. Foreground and background runs each open their own tab: foreground expands the panel right away, background keeps it minimized and toasts when the run finishes.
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
- Dragging a workspace row reorders sibling workspaces: dropping on the top or bottom half of another sibling workspace row places it before or after that sibling, marked with a blue line while the dragged row is dimmed. The workspace order is stored by the native workspace service; workspace rows from different nesting levels cannot be swapped.
- A misdropped drag can be undone: press ⌘Z (macOS) or Ctrl+Z (Windows / Linux) after the drop to reverse the latest drag. A group returns to its previous parent and sibling position, a session to its previous group and row. Keep pressing to undo further, up to 50 gestures. ⌘Z / Ctrl+Z inside text fields and the terminal stays their own undo.
- A newly created session first shows an **Untitled** draft row in its group or workspace. Sending the first message makes it permanent; switching away without sending removes the draft row immediately.
- Ungrouped sessions sit directly under their workspace with no heading.
- Group and ungrouped lists show the first 5 sessions by default (blank drafts do not count), and **Show {n} more sessions** unfolds 5 more at a time. Whenever an inactive session is visible in the list — neither working (running, or with a running subagent), nor awaiting review (waiting for your confirmation or carrying an unread completion), nor updated within the last 5 minutes, nor the currently selected session — a **Show less** button appears at the bottom; clicking it folds inactive sessions away, with **Show {n} more sessions** to bring them back. **At least 2 rows remain outside inactive folding across the entire Magic groups view**, not 2 per group: in sidebar display order, the first 2 sessions count whether active or inactive. Every other working, waiting-for-review, recently updated, and currently selected session also remains visible. Blank drafts stay visible without consuming either keep position. A scan runs every 20 seconds: inactive sessions last updated more than 5 minutes ago are folded automatically, without waiting for a click on **Show less**. The five-minute guard measures the session's latest activity time — the later of its native prompt time and its newest committed session event, so AI replies, tool calls and user prompts all count (a prompt 10 minutes ago with an AI update 1 minute ago counts as 1 minute old). It applies only to folding session rows: a session updated within the last 5 minutes stays visible when its list folds inactive rows (including archived ones), and folds normally again once 5 minutes have passed. Folding or expanding a whole group or Workspace is a container toggle and is never blocked by recent sessions inside it; it still hides all of its contents.
- Nesting is limited to 8 levels; a group cannot be moved into its own subtree, and duplicate names at the same level are rejected.
- If the Magic groups view cannot be shown (a render error, or the list area is missing), the plugin switches back to the native **By workspace** view and reports it. The choice persists across reloads.

### Group prompts

- Each group has an optional starter prompt; an empty level contributes nothing while other levels still do.
- Each group also has an optional **group directory** (typed directly, or chosen with **Browse**, which uses the host directory picker or the in-app directory browser). With the directory empty, **Browse** starts at that group's Workspace root; an existing directory still opens where it points. When set, starting a session in that group prepends the fixed prompt `请在 <directory> 路径下开展工作` before the group prompts. When several nested groups set a directory, only the nearest one along the current group's ancestry is used — never all of them.
- **A directory inside the Workspace is saved relative to it.** When the typed or picked path is absolute and lies inside the group's Workspace directory (the root included), it is stored relative to that root — `./docs`, `./apps/web`, and `.` for the root itself, always with `/` as the separator — and **Browse** re-opens right there. A path outside the Workspace, an input that was never absolute, and a Workspace whose path the host cannot learn are all saved exactly as typed. A group kept in the project therefore still points at the same folder after a clone to another machine or path.
- Starting a session from a group joins **outermost → current** into one plain text, separated by a single space, and prefixes the whole result with `Within this project: ` outside Chinese (`本工程内的：` in Chinese), also before the optional directory prompt. It writes the result into a host-side system prompt segment visible only to the model. It never enters the composer, a conversation message, or the visible update line. Only this prefix follows the app language; the directory wording and user-authored group prompts stay verbatim.
- The prompt is snapshotted at session creation; later edits, moves, or deletion of the group do not change existing sessions.
- When the Session's current group or an ancestor has a prompt or a group directory, the blank Session page shows **Starter prompts**. The read-only dialog labels each level outermost first and preserves line breaks, with the fixed directory prompt leading; an ancestry chain with neither hides the button. It reads the already-loaded group document and requires no extra Host endpoint.
- Moving an existing session into a group adds no prompt. Only sessions started from a group use prompts.

### Managing sessions

- In the Magic groups view, right-clicking a session row (or Shift+F10 / the ContextMenu key) opens the shipped session menu plus **Remove from group** and **New group and move in…**.
- Hovering a row shows the shipped **…** button, which opens the same menu.
- Drag a session row onto a group row in the same workspace to move it there at the top of that group's list. Dropping it on the workspace row removes it from its group. Dragging changes membership only, not session order, and never crosses workspaces.
- Pressing ⌘Z / Ctrl+Z after dragging a session undoes it too: the session returns to the group it came from, at the row it occupied there.
- A session belongs to one group at a time; moving it elsewhere leaves its previous group.
- Archived session rows cannot be opened in the Magic groups view until they are unarchived.
- Drag reordering of sessions is a native list capability; switch to a native grouping mode to use it.
- **Activity first** under **View options → Order by** moves working (running or with a running subagent), waiting-for-review (waiting for your confirmation or carrying an unread completion), and sessions active within the last 5 minutes (the newest user prompt, AI reply, tool call or other committed session event) to the top of their group or ungrouped list in real time; when that state ends, the session returns to its previous position among the other sessions. The currently selected session is not one of these states: selection keeps it visible and unfolded only, and does not move it to the top unless it also meets one of the conditions above.
- For 30 seconds after a Workspace row is clicked, the list keeps its current order even if activity status or the 20-second scan changes, so rows do not jump right after the click; after 30 seconds it refreshes to the selected ordering automatically.

### Executions

Workspace and group row menus both offer **New execution**:

- **Name**
- **Command**: a shell command, or a bat command on Windows
- **Working directory**: typed directly or chosen with **Browse**
- **Run mode**:
  - **In the foreground**: opens a new tab in the global terminal panel at the bottom of the window; the host starts the shell in the working directory and writes the command, then the panel is shown. Every run gets a new tab; closing that tab terminates the terminal process.
  - **In the background**: a new tab is opened in the terminal panel the same way, and the host writes the command into it, but the panel stays minimized so the page is not interrupted; the tab's output (errors included) can be read any time the panel is expanded, and a toast reports success or the exit code/signal when the run finishes. Every run opens its own tab; closing it ends that terminal process.
  - **Silent**: the host starts the process and writes the command directly — no terminal panel, no tab, no output and no error reports. Clicking Run shows a single "started" toast; nothing else is reported, whatever the outcome. The process lives with the Host and ends when the Host restarts or the plugin is unloaded.

The terminal panel is a panel at the very bottom of the application, below the sidebar, the conversation, and the right Sidebar but never under the left sidebar: two stylesheet rules re-shape the frame's own grid — its bottom row starts at the conversation column instead of spanning under the sidebar, and the sidebar column spans both grid rows — so the sidebar's own content (its list and footer) keeps showing down to the window floor with the panel beside it, with nothing painted in its place. The rules key only on the shell's stable marks (the bottom row's data-shell-bottom and the sidebar outlet's data-slot), never on a module class name; the drawer sidebar already covers the full height and keeps the layout's own rules, and a collapsed sidebar has a zero-width column, so the panel simply spans the full width. It is bound to no Session: Session switches, main-panel navigation, and right-Sidebar changes leave it alone, everything above it stays visible and usable while it is open (merely shorter), and a minimized panel reserves no space at all. The terminal screens keep a fixed black-based palette: the content area uses a dark background (`#101014`) with light text, never following the app's light or dark mode, while the header, tab strip, and the rest of the panel chrome still follow the theme colors. Its top edge is a height handle: drag it to resize (upward grows the panel); with the handle focused, ↑ / ↓ step and Home / End go to the smallest (120px) and the tallest (the window height minus the room the columns keep: a quarter of the window, at least 240px). The height is remembered across reloads; a smaller window merely clamps the panel, and a larger one restores it. One header row holds, from the left: a terminal icon (decorative only — the word "Terminal" is not drawn in the panel header; it stays as the screen-reader name of the panel and its tab strip), the tabs (a state dot, the title, a close button; ← / → / Home / End switch tabs), a New tab button, the active tab's state (nothing is drawn while running — only the tab's state dot shows it; exited with its code / failed to start / connection lost, retrying still appear), and Hide at the far right. Minimize only hides the panel while tabs, scrollback, and their processes keep running (output polling simply pauses). Ctrl/⌘+Shift+M shows or minimizes the panel from anywhere, and Esc minimizes it while focus is on the tab strip, the buttons, or the height handle rather than on the terminal screen; Esc and Tab inside the screen still go to the shell. Closing the active tab moves focus to its neighbour. Reopening asks the host which terminals are still alive, so a reload, a session switch, or minimizing reconnects to the same terminal; the panel is global, so a session switch keeps it open with its tabs untouched and never steals keyboard focus. Terminal processes live only inside the Host: restarting the Host, unloading the plugin, or unloading the subprocess provider that allocates PTYs ends them; nothing is persisted. At most 24 terminals stay open at once (further attempts are refused with a notice), and each retains its most recent ~512K characters of output on the host; when older output has been dropped the pane says so.

On phones (touch screens) it works the same way: while the sidebar drawer is closed the terminal panel button no longer follows the sidebar header off screen — it sits to the left of the conversation header's right-panel control as a 40px touch target; while the drawer is open it slides in beside the sidebar header's search button, and opening the panel from there closes the drawer so its modal mask no longer blocks the panel. Only the selected tab creates an xterm instance and parses output; hidden tabs just track unread output and rebuild from the Host's retained tail when selected, replays go to xterm in 8K slices, and touch devices use an 800-line xterm history without cursor blink, so opening the panel with many tabs does not freeze the phone. Swipe up or down inside the terminal to scroll, tap to focus and raise the system keyboard (the hidden textarea is 16px so iOS does not zoom on focus); the panel's maximum height follows the visual viewport, so it shrinks when the keyboard opens. The header, tabs, and resize handle use larger touch targets on coarse pointers.

Executions belong to the scope that created them: workspace executions appear only in the workspace menu, group executions only in that group's menu. Once a scope has executions, its menu adds **Manage executions** (list, create, edit, delete, run) and a **Run ▸ <name>** submenu that runs immediately on click.

When a group owns executions, the top square of its layers logo becomes solid; the other layers and logos of groups without executions stay outlined, and a child group's executions do not change its parent's logo. In addition, whenever a workspace row or a group row owns executions, hovering that row reveals an execution icon (▶) in its hover action strip, ordered …, execution, New Session (group rows have no …, so execution, New Session); a row without executions shows none. A single click on that icon opens exactly that row's executions submenu (**Manage executions…** / **Run ▸ <name>**), without the row's other right-click actions; a second click closes it.

An execution can be started multiple times at once; starting it does not disable the menu item or the **Run** button, each run owns a terminal tab of its own, and every background run reports its own completion.

Deleting a group moves its executions to the workspace's top level instead of deleting them.

### Relationship to native features

- Search, native drag reordering in shipped views, shortcuts, hover cards, inline row buttons, state dots, and relative times are unchanged.
- Native session and workspace menus contain no grouping rows.
- Grouping entries exist only in the Magic groups view’s context menus.

### Keep groups in this project

The Workspace context menu has a status row, **Keep groups in this project**, that decides where that Workspace's groups and executions are stored. It is available in every grouping mode and is **off by default**: a green light means on, a gray light means off, and the row also spells out "On" or "Off".

- **On (green light)**: the Workspace's existing groups and execution configs move to `.dsh/dsh-workspace-magic/` at the Workspace root. Later shared-config edits are written straight to the project files, so they can be committed with the code. **Session membership, order, prompt snapshots, and group expanded state never participate in project persistence and always stay on the user's machine.**
- **Git-friendly**: the project configuration is not one large JSON document but one record per file — `groups/<id>.json` and `executions/<id>.json`. Inside a record each field sits on its own line with a blank line between fields. When two people add groups or executions, the edits land in different files and Git merges them automatically; changing different fields of the same group (one renames it, another edits its prompt) also lands in different hunks and merges cleanly. Only edits to the same field, or to the same ordering slot, need manual conflict resolution.
- **Off (gray light)**: the project copy moves back to this machine and `.dsh/dsh-workspace-magic/` is deleted from the project (only that directory; other files under `.dsh` are kept).
- **A new Workspace starts from its project**: when a registered Workspace directory already contains `.dsh/dsh-workspace-magic/` — a cloned repository, for instance — the Workspace starts out on (green light) and uses the project's groups and executions; local Session data is preserved. Session data in a legacy `sessions/` directory or single-file `groups.json` is copied to this machine before the project copy is cleaned up.

A move affects only that Workspace; other Workspaces stay where they are, and the order of groups and executions in the sidebar is unchanged.

## Storage

- Groups, session prompt snapshots, and execution configs live in `$DSH_HOME/workspace-magic/groups.json`, written atomically via a temporary file plus rename and retained across restarts.
- For a Workspace with **Keep groups in this project** on (green light), only groups and execution configs live in `<workspace root>/.dsh/dsh-workspace-magic/`. The directory holds one JSON file per shared record: `manifest.json` (format marker), `groups/<group id>.json`, and `executions/<execution id>.json`. Sibling order is the record's `order` field, with the id as a deterministic tie-break. Session membership, order, prompt snapshots, and group expanded state remain in `$DSH_HOME/workspace-magic/groups.json`, never in the project or Git. Inspection automatically removes an `expanded` field from an old project record without changing the local preference.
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
