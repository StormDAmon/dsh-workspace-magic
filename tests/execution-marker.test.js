import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import vm from 'node:vm'

// A Workspace or group row that owns at least one execution carries the
// shared play glyph in its hover strip, between the ellipsis and New Session
// (order …, ▶, +); a single click opens exactly that row's executions submenu.
// The scope rule ("this row's own
// executions, never a child's") is a pure function in the browser bundle;
// exercise it without emulating React or a browser DOM, and pin the bundle so
// the marker stays wired to the rows and its submenu stays a separate menu.
const client = readFileSync(new URL('../src/client.js', import.meta.url), 'utf8')

/** Pull one top-level bundle function out by name so it runs in isolation. */
function bundleFunction(name) {
  const definition = client.match(new RegExp(`^    function ${name}\\([\\s\\S]*?^    \\}$`, 'm'))
  assert.ok(definition, `${name} remains available in the browser bundle`)
  return definition[0]
}

const scope = vm.runInNewContext(`${bundleFunction('executionsOf')}\n${bundleFunction('hasExecutions')}\n({ executionsOf, hasExecutions })`)

/** A document with executions at every scope: Workspace-level, a group, a nested group, another Workspace. */
const state = {
  executions: [
    { id: 'w1', workspaceId: 'ws-a', name: 'build' },
    { id: 'g1', workspaceId: 'ws-a', groupId: 'root', name: 'test' },
    { id: 'g2', workspaceId: 'ws-a', groupId: 'leaf', name: 'lint' },
    { id: 'w2', workspaceId: 'ws-b', name: 'deploy' },
  ],
}

test('a Workspace row lists only its own Workspace-level executions, never its groups\'', () => {
  assert.deepEqual(scope.executionsOf(state, 'ws-a', undefined).map(e => e.id), ['w1'])
  assert.deepEqual(scope.executionsOf(state, 'ws-b', undefined).map(e => e.id), ['w2'])
})

test('a group row lists exactly its own executions, never a nested subgroup\'s or a sibling\'s', () => {
  assert.deepEqual(scope.executionsOf(state, 'ws-a', 'root').map(e => e.id), ['g1'])
  assert.deepEqual(scope.executionsOf(state, 'ws-a', 'leaf').map(e => e.id), ['g2'])
  assert.deepEqual(scope.executionsOf(state, 'ws-a', 'other'), [])
})

test('a Workspace-level execution never lights a group row, and a group execution never lights the Workspace row', () => {
  // A Workspace's own execution belongs to its row alone.
  assert.equal(scope.hasExecutions(state, 'ws-a', 'other'), false, 'a sibling group owns no execution even though its Workspace does')
  // A group's execution does not bubble up to the Workspace row.
  assert.equal(scope.hasExecutions({ executions: [state.executions[1]] }, 'ws-a', undefined), false)
})

test('hasExecutions mirrors a nonempty scope and tolerates a missing or empty document', () => {
  assert.equal(scope.hasExecutions(state, 'ws-a', undefined), true)
  assert.equal(scope.hasExecutions(state, 'ws-a', 'leaf'), true)
  assert.equal(scope.hasExecutions(state, 'ws-a', 'other'), false)
  assert.equal(scope.hasExecutions(state, 'ws-missing', undefined), false)
  assert.equal(scope.hasExecutions({}, 'ws-a', undefined), false, 'a document without an executions field is empty')
  assert.equal(scope.hasExecutions(undefined, 'ws-a', undefined), false, 'a not-yet-loaded state is empty')
  assert.deepEqual(scope.executionsOf({ executions: [] }, 'ws-a', undefined), [])
})

test('a row without executions owes no marker, a row with one does', () => {
  const owed = (workspaceId, groupId) => scope.hasExecutions(state, workspaceId, groupId)
  assert.equal(owed('ws-a', undefined), true, 'the Workspace row carries the marker')
  assert.equal(owed('ws-a', 'root'), true, 'a group with an execution carries the marker')
  assert.equal(owed('ws-a', 'other'), false, 'a group without executions carries none')
  assert.equal(owed('ws-c', undefined), false, 'an empty Workspace carries none')
})

test('a group logo fills only its top layer when its own scope owns executions', () => {
  const source = bundleFunction('GroupLogo')
  const NativeIcon = () => null
  const h = (type, props, children) => ({ type, props, children })
  const render = (hasExecution) => vm.runInNewContext(`(${source})`, {
    h, IconLayersOutlineRegular: NativeIcon,
  })({ size: 14, hasExecution })
  const plain = render(false)
  const configured = render(true)
  assert.equal(plain.type, NativeIcon, 'an unconfigured group keeps the shipped icon itself')
  assert.equal(plain.props.size, 14)
  assert.equal(plain.children, undefined)
  assert.equal(configured.props['data-executions'], 'true')
  assert.equal(configured.props.width, 14)
  assert.equal(configured.props.height, 14)
  assert.deepEqual(Array.from(configured.children, path => path.props.fill), ['currentColor', 'none', 'none'])
  assert.deepEqual(
    Array.from(configured.children, path => path.props.vectorEffect),
    ['non-scaling-stroke', 'non-scaling-stroke', 'non-scaling-stroke'],
    'the configured logo preserves the native stroke at every size',
  )
  assert.match(client, /const hasExecution = executions !== undefined && executions\.length > 0/,
    'the group computes its own execution state once')
  assert.match(client, /h\(GroupLogo, \{\s*key: 'logo',\s*size: 14,\s*hasExecution,/,
    'each group logo reads the same own-scope execution list as its marker')
  assert.match(client, /executions: executionsOf\(groupsState, group\.workspaceId, group\.id\)/,
    'a child group\'s execution never fills its parent\'s logo')
  assert.match(client, /key: 'executions-label', className: 'wsm-visuallyHidden'[\s\S]{0,100}t\('topic\.groupHasExecutions'\)/,
    'the visual execution state also has an accessible text label')
  assert.equal((client.match(/'topic\.groupHasExecutions': '/g) ?? []).length, 2,
    'the execution state label is localized in both languages')
})

test('a parent with executions only in its child keeps the native outline logo', () => {
  const childOnly = { executions: [{ id: 'child', workspaceId: 'ws-a', groupId: 'leaf' }] }
  assert.deepEqual(scope.executionsOf(childOnly, 'ws-a', 'root'), [])
  assert.equal(scope.hasExecutions(childOnly, 'ws-a', 'root'), false)
  assert.equal(scope.hasExecutions(childOnly, 'ws-a', 'leaf'), true)
  const NativeIcon = () => null
  const h = (type, props, children) => ({ type, props, children })
  const GroupLogo = vm.runInNewContext(`(${bundleFunction('GroupLogo')})`, {
    h, IconLayersOutlineRegular: NativeIcon,
  })
  const parentLogo = GroupLogo({ size: 14, hasExecution: scope.hasExecutions(childOnly, 'ws-a', 'root') })
  assert.equal(parentLogo.type, NativeIcon)
  assert.equal(parentLogo.children, undefined)
})

test('the browser bundle wires the marker into both rows inside the hover strip, before New Session', () => {
  // Both rows receive the scoped list, their own submenu opener and the toggle.
  assert.match(client, /executions: executionsOf\(groupsState, group\.workspaceId, group\.id\)/,
    'the group row is scoped to its own executions')
  assert.match(client, /executions: executionsOf\(groupsState, id, undefined\)/,
    'the Workspace row is scoped to its Workspace-level executions')
  assert.match(client, /executionsMenuOpener: `wsm-group-executions:\$\{group\.id\}`/,
    'each group row has its own executions opener')
  assert.match(client, /executionsMenuOpener: `wsm-workspace-executions:\$\{id\}`/,
    'each Workspace row has its own executions opener')
  // The marker is gated on a nonempty list, so an empty row never renders it.
  assert.match(client, /executions !== undefined && executions\.length > 0 && typeof onRunExecutions === 'function'/g,
    'both rows render the marker only when they own executions')
  assert.equal((client.match(/executions !== undefined && executions\.length > 0 && typeof onRunExecutions === 'function'/g) ?? []).length, 2,
    'both the Workspace and the group row gate the marker')
  // The marker rides the shared play glyph and the marker class.
  assert.match(client, /className: 'wsm-topicIconBtn wsm-topicExecMarker'/g, 'the marker uses the icon-button geometry plus its own class')
  assert.equal((client.match(/className: 'wsm-topicIconBtn wsm-topicExecMarker'/g) ?? []).length, 2, 'both rows draw it')
  assert.match(client, /wsm-topicExecMarker'[\s\S]{0,900}IconPlayOutlineRegular/g, 'the marker draws the shared play glyph')
  // Strip order is …, ▶, + in both rows: the marker sits between the ellipsis
  // and New Session, so the button that starts a Session always trails.
  const workspaceRow = client.match(/function TopicWorkspaceRow\([\s\S]*?\n    \}\n/m)
  const groupRow = client.match(/function TopicGroupRow\([\s\S]*?\n    \}\n/m)
  assert.ok(workspaceRow, 'TopicWorkspaceRow is available')
  assert.ok(groupRow, 'TopicGroupRow is available')
  const offsets = (source, keys) => keys.map((key) => source.indexOf(`key: '${key}'`))
  const workspaceOrder = offsets(workspaceRow[0], ['menu', 'executions', 'create'])
  const groupOrder = offsets(groupRow[0], ['executions', 'new'])
  assert.ok(workspaceOrder.every((index) => index >= 0), 'the Workspace strip draws the ellipsis, the marker and New Session')
  assert.ok(groupOrder.every((index) => index >= 0), 'the group strip draws the marker and New Session')
  assert.ok(workspaceOrder[0] < workspaceOrder[1] && workspaceOrder[1] < workspaceOrder[2],
    'the Workspace strip orders …, ▶, +')
  assert.ok(groupOrder[0] < groupOrder[1], 'the group strip orders ▶, + (its menu is right-click only)')
  // Either open menu pins the row, not only the right-click one.
  assert.match(client, /const pinned = menuOpen === true \|\| execMenuOpen === true/g, 'both rows compute a shared pin')
  assert.equal((client.match(/const pinned = menuOpen === true \|\| execMenuOpen === true/g) ?? []).length, 2)
  assert.match(client, /className: `wsm-topicGroupRow\$\{pinned \? ' wsm-menuOpen' : ''\}`/, 'the group row pins on either menu')
  assert.match(client, /className: `wsm-topicWorkspaceRow\$\{pinned \? ' wsm-menuOpen' : ''\}`/, 'the Workspace row pins on either menu')
  // The marker reports its own submenu's state, not the right-click menu's.
  assert.match(client, /'aria-expanded': execMenuOpen === true/g, 'the marker reflects its own submenu')
  assert.equal((client.match(/'aria-expanded': execMenuOpen === true/g) ?? []).length, 2)
})

test('the marker is a plain strip button with the shared tight footprint and is revealed only on hover', () => {
  // Every strip button shares the shipped row-button footprint (24px target on a
  // 16px margin box) and the strips keep one small gap, so the marker sits as
  // close to its neighbours as the ellipsis does.
  assert.match(client, /\.wsm-topicRowActions \.wsm-topicIconBtn,\.wsm-topicGroupActions \.wsm-topicIconBtn\{margin:-4px\}/,
    'every strip button, the marker included, takes the ellipsis footprint')
  assert.match(client, /\.wsm-topicRowActions\{flex:none;display:none;align-items:center;gap:4px;margin-left:1px\}/,
    'the Workspace strip keeps one small gap')
  assert.match(client, /\.wsm-topicGroupActions\{flex:none;display:none;align-items:center;gap:4px\}/,
    'the group strip keeps the same small gap')
  assert.doesNotMatch(client, /\.wsm-topicExecMarker\{margin-left:auto/, 'the marker is no longer styled as the trailing button')
  // Hover reveal comes from the strips the marker lives in; those rules stay in place.
  assert.match(client, /\.wsm-topicWorkspaceRow:hover \.wsm-topicRowActions,\.wsm-topicWorkspaceRow\.wsm-menuOpen \.wsm-topicRowActions\{display:inline-flex\}/,
    'the Workspace strip is hover-revealed and pinned while a menu is open')
  assert.match(client, /\.wsm-topicGroupRow:hover \.wsm-topicGroupActions\{display:inline-flex\}/,
    'the group strip is hover-revealed')
  assert.match(client, /\.wsm-topicGroupRow\.wsm-menuOpen \.wsm-topicGroupActions\{display:inline-flex\}/,
    'the group strip is pinned while a menu is open')
  assert.match(client, /@media \(hover:none\)\{\.wsm-topicGroupRow \.wsm-topicGroupActions\{display:inline-flex\}\}/,
    'touch devices keep the group strip, and so the marker, visible')
})

test('a single click opens the executions submenu through the shared context menu and toggles closed', () => {
  // The marker stops the row's own click (toggle fold / open) from firing.
  assert.match(client, /className: 'wsm-topicIconBtn wsm-topicExecMarker'[\s\S]{0,800}event\.stopPropagation\(\)\n\s*event\.currentTarget\.focus\(\{ preventScroll: true \}\)/g,
    'the marker click never bubbles to the row')
  // The toggle is pre-bound to one opener and one target, and closes on a repeat.
  assert.match(client, /toggleExecutions: \(opener, target\) => \(point\) => \{[\s\S]{0,200}ctx\.contextMenus\.opener\.getSnapshot\(\) === opener\) \{\s*ctx\.contextMenus\.close\(\)/,
    'a click while this opener\'s submenu is up closes it')
  assert.match(client, /ctx\.contextMenus\.open\(target, point, \{ opener \}\)/, 'otherwise the submenu opens anchored under the marker')
  assert.match(client, /onRunExecutions: menuFacts\.toggleExecutions\?\.\(`wsm-group-executions:\$\{group\.id\}`/,
    'the group marker binds its own opener')
  assert.match(client, /onRunExecutions: menuFacts\.toggleExecutions\?\.\(`wsm-workspace-executions:\$\{id\}`/,
    'the Workspace marker binds its own opener')
  // The marker is a context-menu trigger, so the outside-pointer guard leaves
  // a click on it alone and the click's toggle decides open vs. close.
  assert.match(client, /wsm-topicExecMarker',\s*'data-context-menu-trigger': ''/g, 'the marker declares itself a trigger')
})

test('the executions submenu lists only run / manage rows, never the row\'s group actions', () => {
  const registration = client.match(/id: 'workspace-magic\.executions',\s*target: 'workspace-magic\.executions'[\s\S]*?\}\), 'workspace-magic: execution marker menu'\)/)
  assert.ok(registration, 'the executions submenu is registered as its own target family')
  const body = registration[0]
  // Topic view only, and empty (never a dead marker) when the row owns nothing.
  assert.match(body, /modeStore\.getSnapshot\(\) !== 'topic'\) return \[\]/, 'the submenu belongs to the topic view alone')
  assert.match(body, /if \(executions\.length === 0\) return \[\]/, 'an empty scope resolves to no rows')
  // Scope matches the marker's own scope rule exactly.
  assert.match(body, /executionsOf\(state, workspaceId, groupId\)/, 'the submenu uses the same scope as the marker')
  // Only the two execution rows; no new-group / edit / delete.
  assert.match(body, /id: 'manage-executions'/, 'manage executions is offered')
  assert.match(body, /id: 'run-execution'/, 'the run submenu is offered')
  assert.doesNotMatch(body, /id: 'new-subgroup'|id: 'edit'|id: 'delete'|id: 'new-group'/, 'no group-management rows leak into the marker menu')
  // Running a child row goes through the shared runner, via the icon-less
  // child-row helper shared by all three menus (pinned in its own test below).
  assert.match(body, /children: executionRunRows\(executions, actions\)/, 'a run row triggers the execution')
  assert.match(bundleFunction('executionRunRows'), /run: \(\) => \{ actions\.runExecution\(execution\) \}/,
    'the shared child rows run through the shared runner')
  // Both target shapes (Workspace and group) resolve through this one family.
  assert.match(client, /kind: 'workspace-magic\.executions',\s*value: \{ groupId: group\.id, workspaceId: group\.workspaceId \}/,
    'the group marker opens the executions family')
  assert.match(client, /kind: 'workspace-magic\.executions',\s*value: \{\s*workspaceId: id,\s*path: workspace\.path,\s*displayTitle: workspace\.title,/,
    'the Workspace marker opens the executions family')
})

test('the marker has dictionary labels in both languages', () => {
  assert.match(client, /'topic\.executionsAria': '/, 'the marker has an aria label in zh')
  assert.equal((client.match(/'topic\.executionsAria': '/g) ?? []).length, 2, 'both dictionaries name the marker label')
  assert.match(client, /'topic\.executionsWorkspace': '/, 'the Workspace marker has its own label in zh')
  assert.equal((client.match(/'topic\.executionsWorkspace': '/g) ?? []).length, 2, 'both dictionaries name the Workspace label')
  // The Workspace label carries the name; the group label carries the name.
  assert.match(client, /t\('topic\.executionsWorkspace', \{ name: workspace\.title \}\)/g, 'the Workspace marker names its Workspace')
  assert.match(client, /t\('topic\.executionsAria', \{ name: group\.name \}\)/g, 'the group marker names its group')
})

test('the "Run ▸" submenu lists executions as plain names with no per-row icon', () => {
  // The play glyph belongs to the parent "Run ▸" row alone; repeating it on
  // every child was a column of identical logos. With no icon on any child,
  // the shipped submenu panel drops its icon column and the names start flush left.
  const build = vm.runInNewContext(`(${bundleFunction('executionRunRows')})`)
  const rows = build(
    [{ id: 'a b', name: 'build' }, { id: 'c', name: 'test' }],
    { runExecution() { throw new Error('not invoked while building rows') } },
  )
  assert.deepEqual(rows.map(row => row.label), ['build', 'test'], 'one row per execution, named after it')
  assert.deepEqual(rows.map(row => row.id), ['run-a%20b', 'run-c'], 'the row id stays unique per execution')
  for (const row of rows) {
    assert.equal('icon' in row, false, 'a child row carries no icon field at all')
    assert.equal(typeof row.run, 'function', 'a child row still runs its execution')
  }
  // Running a child still goes through the shared runner, with its own execution.
  const ran = []
  build([{ id: 'x', name: 'deploy' }], { runExecution: execution => { ran.push(execution) } })[0].run()
  assert.deepEqual(ran, [{ id: 'x', name: 'deploy' }], 'the row runs the execution it was built from')
  // All three menus (Workspace right-click, group right-click, marker submenu)
  // build their children through the same helper, so none grows a stray icon.
  assert.equal((client.match(/children: executionRunRows\(executions, actions\)/g) ?? []).length, 3,
    'every "Run ▸" submenu shares the icon-less child rows')
  assert.doesNotMatch(client, /label: execution\.name,\s*icon: \{ key: 'workspace-magic\.run' \}/,
    'no execution child row pins the play glyph any more')
  // The parent row keeps its glyph: it is the one icon that labels the section.
  assert.match(client, /id: 'run-execution',\s*label: t\('execMenu\.run'\),\s*icon: \{ key: 'workspace-magic\.run' \},[\s\S]{0,200}children: executionRunRows/,
    'the parent "Run ▸" row still carries the play glyph')
})
