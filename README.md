# @local/dsh-workspace-magic

Workspace session groups with per-group starter prompts for DeepSeek Harness.

Groups ride entirely on the **shipped Workspace browser**: the native tree,
its menus, its hover cards, and its dialogs stay in charge of the sidebar, and
this plugin adds grouping through the seams that browser already declares —
no slot replacement, no redrawn rows.

```
Session right-click menu
  ├─ Remove from group
  ├─ Move to group ▸ Group A / Group B
  └─ New group and move in…

Workspace right-click menu
  ├─ New group
  └─ Manage groups…

View options menu (分组方式)
  ├─ By workspace
  ├─ Workspace tree
  ├─ One list
  └─ Topic groups        (switch the region to this plugin's view)

Topic view (Workspace → Groups → Sessions)
  └─ its ⋯ menu switches back to any shipped grouping mode
```

Starting a Session from a group opens a fresh Session in that Workspace with the
group's prompt already in the composer, so the prompt is visible and editable
before the first send.

## Where it appears

- **Session row menu**: **Remove from group**, **Move to group** (a submenu of
  the Workspace's other groups), and **New group and move in…** (the dialog
  suggests the Session's title as the group name).
- **Workspace row menu**: **New group** and **Manage groups…** — one dialog
  listing the Workspace's groups with new-session, move-in, prompt, rename and
  delete actions per group.
- **View options menu**: **Topic groups** joins the shipped grouping choices
  (**By workspace**, **Workspace tree**, **One list**); picking it switches the
  region to this plugin's Workspace → Groups → Sessions view.
- **Grouped Session row**: a small group glyph after the time label, and
  "Group: {name}" on the row's hover card.
- **Group prompt dialog**: edits the starter prompt; leave it empty and the
  group's new sessions start plain.

Rename, archive, fork, pin, Copy Session ID, drag reordering, content search
and every other shipped row behaviour are untouched — this plugin adds
grouping around them rather than replacing any of them.

## How it works

The plugin contributes only data-driven surfaces: `ctx.contextMenus`
registrations for the two menu targets, two Session-row decoration seats
(`sidebar.session.row.trailing` and `sidebar.session.row.hover`), and the
shared `shell.overlay` surface for its dialogs and notices. The shipped
browser keeps drawing every row. Unloading the plugin withdraws the menu rows,
badges, hover sections and dialogs; the sidebar never moved.

**Topic grouping** is the one deliberate exception: the shipped view-options
menu's grouping list is fixed, so while this plugin is active the shared `Menu`
primitive is wrapped to add "Topic groups" as a fourth grouping row (only the
view-options menu carrying the shipped grouping heading is extended; every
other menu is passed through unchanged). Picking it mounts a shadowing occupant
on the `sidebar.workspaces` slot that renders this plugin's own
Workspace → Groups → Sessions tree with the native primitives; picking any
shipped mode in the topic view's own ⋯ menu withdraws the mount and the shipped
browser returns without a reload. The choice is remembered in browser storage
while the plugin is active.

A failed group read costs no rows — it becomes one toast notice.

## Storage

Groups are plugin application data, kept in `$DSH_HOME/workspace-magic/groups.json`
and written atomically. The browser reads and writes them through an owner-only
`/api/workspace-magic` Fetch route registered on the Connection service, so a
group survives restarts while every Session log stays the sole record of a
conversation.
