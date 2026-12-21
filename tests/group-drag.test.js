import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import vm from 'node:vm'
import { apply } from '../src/index.js'
import { ProjectStore } from '../src/store.js'

// Group rows are draggable in the Magic groups view: dropping onto another
// group's top/bottom edge reorders siblings, dropping into its middle nests
// under it, and dropping onto a Workspace header moves it to that Workspace's
// top level. Exercise the Host operation behind that gesture, and pin the
// browser bundle that wires the gesture to the rows.

const group = (id, workspaceId, parentId) => ({
  id, workspaceId, name: id, prompt: '', sessionIds: [], createdAt: 1,
  ...(parentId === undefined ? {} : { parentId }),
  expanded: true,
})

/** A Host context recording effects and exposing the services the plugin asks for. */
function fakeHost(workspaces) {
  let route
  const ctx = {
    logger: { warn() {}, debug() {} },
    effect: (run) => {
      const dispose = run()
      return dispose ?? (() => {})
    },
    get: (name) => (name === 'workspaceRegistry' ? { list: () => workspaces } : undefined),
    inject: (_names, run) => {
      const scope = {
        logger: { debug() {} },
        effect: (inner) => inner(),
        connection: { fetch: { register: (entry) => { route = entry } } },
        systemPrompt: { getSectionOrder: () => 0, section: () => () => {} },
      }
      run(scope)
    },
  }
  return { ctx, route: () => route }
}

async function post(route, body) {
  const response = await route.fetch(new Request('http://host/api/workspace-magic', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  }))
  return { status: response.status, body: await response.json() }
}

/** One temporary machine whose local document holds the given groups. */
function machine(groups) {
  const root = mkdtempSync(join(tmpdir(), 'wsm-drag-'))
  const home = join(root, 'home')
  mkdirSync(home, { recursive: true })
  const previous = { HOME: process.env.HOME, DSH_HOME: process.env.DSH_HOME }
  process.env.HOME = home
  process.env.DSH_HOME = join(home, '.dsh')
  const localPath = join(home, '.dsh', 'workspace-magic', 'groups.json')
  mkdirSync(join(localPath, '..'), { recursive: true })
  writeFileSync(localPath, JSON.stringify({
    version: 4, groups, sessionPrompts: {}, executions: [],
  }))
  const projectA = join(root, 'a')
  const projectB = join(root, 'b')
  mkdirSync(projectA, { recursive: true })
  mkdirSync(projectB, { recursive: true })
  return {
    root, localPath, projectA, projectB,
    readLocal: () => JSON.parse(readFileSync(localPath, 'utf8')),
    restore: () => {
      for (const [name, value] of Object.entries(previous)) {
        if (value === undefined) delete process.env[name]
        else process.env[name] = value
      }
    },
  }
}

const workspaces = (m) => [
  { id: 'ws-a', path: m.projectA, title: 'a' },
  { id: 'ws-b', path: m.projectB, title: 'b' },
]

test('restoreGroupPlacement puts a moved group back under its old parent, next to its old neighbour', async () => {
  const m = machine([group('a', 'ws-a'), group('b', 'ws-a'), group('c', 'ws-a')])
  try {
    const host = fakeHost(workspaces(m))
    apply(host.ctx)
    // Nest c inside a: a, c-under-a, b. Undo says c used to sit at the top,
    // after b (a's following sibling).
    await post(host.route(), { op: 'moveGroup', id: 'c', parentId: 'a' })
    const result = await post(host.route(), {
      op: 'restoreGroupPlacement', id: 'c', parentId: undefined, afterId: 'b',
    })
    assert.equal(result.body.ok, true)
    const ids = result.body.value.groups.map(entry => entry.id)
    assert.deepEqual(ids, ['a', 'b', 'c'])
    assert.equal(result.body.value.groups.find(entry => entry.id === 'c').parentId, undefined)
  } finally {
    m.restore()
  }
})

test('restoreGroupPlacement falls back to the end of the recorded parent when the anchor is gone', async () => {
  const m = machine([group('a', 'ws-a'), group('b', 'ws-a'), group('c', 'ws-a')])
  try {
    const host = fakeHost(workspaces(m))
    apply(host.ctx)
    await post(host.route(), { op: 'moveGroup', id: 'c', parentId: 'a' })
    // The recorded neighbour b was deleted; the restore still returns c to
    // the top level rather than failing.
    await post(host.route(), { op: 'deleteGroup', id: 'b' })
    const result = await post(host.route(), {
      op: 'restoreGroupPlacement', id: 'c', parentId: undefined, afterId: 'b',
    })
    assert.equal(result.body.ok, true)
    const ids = result.body.value.groups.map(entry => entry.id)
    assert.deepEqual(ids, ['a', 'c'])
    assert.equal(result.body.value.groups.find(entry => entry.id === 'c').parentId, undefined)
  } finally {
    m.restore()
  }
})

test('restoreGroupPlacement places the group before the recorded sibling', async () => {
  const m = machine([group('a', 'ws-a'), group('b', 'ws-a')])
  try {
    const host = fakeHost(workspaces(m))
    apply(host.ctx)
    await post(host.route(), { op: 'moveGroup', id: 'b', beforeId: 'a' })
    const result = await post(host.route(), {
      op: 'restoreGroupPlacement', id: 'b', parentId: undefined, beforeId: 'a',
    })
    assert.equal(result.body.ok, true)
    assert.deepEqual(result.body.value.groups.map(entry => entry.id), ['b', 'a'])
  } finally {
    m.restore()
  }
})

test('a recorded parent that has since moved into the subtree climbs to the top level', async () => {
  // Before the gesture: b sat at the top level under parent a. Then the user
  // dragged a inside b's subtree — restoring b under a now would make b its
  // own ancestor, so the undo lands b at the top level instead.
  const m = machine([group('a', 'ws-a'), group('b', 'ws-a'), group('c', 'ws-a')])
  try {
    const host = fakeHost(workspaces(m))
    apply(host.ctx)
    // The gesture: b moves under c. Its undo record names a as the old parent.
    await post(host.route(), { op: 'moveGroup', id: 'b', parentId: 'c' })
    // Since then, a was dragged inside b.
    await post(host.route(), { op: 'moveGroup', id: 'a', parentId: 'b' })
    const result = await post(host.route(), {
      op: 'restoreGroupPlacement', id: 'b', parentId: 'a',
    })
    assert.equal(result.body.ok, true)
    const b = result.body.value.groups.find(entry => entry.id === 'b')
    assert.equal(b.parentId, undefined, 'the cycle-making parent is replaced by the top level')
    assert.equal(result.body.value.groups.find(entry => entry.id === 'a').parentId, 'b',
      'the rest of the tree is untouched')
  } finally {
    m.restore()
  }
})

test('a restore that would exceed the depth cap climbs to the nearest legal level', async () => {
  const chain = [group('l1', 'ws-a')]
  let parent = 'l1'
  for (let level = 2; level <= 8; level += 1) {
    chain.push(group(`l${level}`, 'ws-a', parent))
    parent = `l${level}`
  }
  const m = machine(chain)
  try {
    const host = fakeHost(workspaces(m))
    apply(host.ctx)
    // Before the gesture l1 sat under l2 (legal: the chain was l2…l8, l1,
    // and l1 had no subtree beyond itself... but it held the whole chain
    // below it). The gesture moves l8 to the top level, breaking the chain;
    // undoing that move must not re-nest l8 to depth 8 — wait, the undo
    // target is l8 itself, which is legal. Instead simulate the stale case:
    // l1 was nested inside l2 before l2 became the deepest chain member.
    // Restoring l1 under l2 would push the chain past the cap, so the restore
    // climbs above l2 — but l2 has no recorded parent, so it lands at the top.
    const result = await post(host.route(), {
      op: 'restoreGroupPlacement', id: 'l1', parentId: 'l8',
    })
    assert.equal(result.body.ok, true)
    // l1 under l8 would be level 9; the restore climbs past the unusable
    // parents until the top level, where l1 is legal.
    assert.equal(result.body.value.groups.find(entry => entry.id === 'l1').parentId, undefined)
    for (let level = 2; level <= 8; level += 1) {
      assert.equal(result.body.value.groups.find(entry => entry.id === `l${level}`).parentId,
        `l${level - 1}`, 'the recorded chain below stays as it was')
    }
  } finally {
    m.restore()
  }
})

test('restoreSessionPlacement returns a Session to its old group at its old row', async () => {
  // The shared helper has no sessionIds parameter, so membership needs
  // explicit records.
  const withSessions = (id, sessionIds) => ({ ...group(id, 'ws-a'), sessionIds })
  const m = machine([withSessions('a', ['s1', 's2', 's3']), withSessions('b', [])])
  try {
    const host = fakeHost(workspaces(m))
    apply(host.ctx)
    // Move s2 (row 1 of a) into b, the way a drag does.
    let result = await post(host.route(), { op: 'addSession', id: 'b', sessionId: 's2' })
    assert.equal(result.body.ok, true)
    assert.deepEqual(result.body.value.groups.find(entry => entry.id === 'b').sessionIds, ['s2'])
    assert.deepEqual(result.body.value.groups.find(entry => entry.id === 'a').sessionIds, ['s1', 's3'])
    // Undo: back to a, row 1.
    result = await post(host.route(), {
      op: 'restoreSessionPlacement', sessionId: 's2', groupId: 'a', index: 1,
    })
    assert.equal(result.body.ok, true)
    assert.deepEqual(result.body.value.groups.find(entry => entry.id === 'a').sessionIds, ['s1', 's2', 's3'])
    assert.deepEqual(result.body.value.groups.find(entry => entry.id === 'b').sessionIds, [])
  } finally {
    m.restore()
  }
})

test('restoreSessionPlacement with no recorded group makes the Session ungrouped again', async () => {
  const m = machine([{ ...group('a', 'ws-a'), sessionIds: ['s1'] }])
  try {
    const host = fakeHost(workspaces(m))
    apply(host.ctx)
    // s2 sat outside every group; a drag pulled it into a.
    await post(host.route(), { op: 'addSession', id: 'a', sessionId: 's2' })
    const result = await post(host.route(), {
      op: 'restoreSessionPlacement', sessionId: 's2', groupId: undefined, index: undefined,
    })
    assert.equal(result.body.ok, true)
    assert.deepEqual(result.body.value.groups.find(entry => entry.id === 'a').sessionIds, ['s1'])
  } finally {
    m.restore()
  }
})

test('restoreSessionPlacement refuses a stale group id instead of guessing', async () => {
  const m = machine([{ ...group('a', 'ws-a'), sessionIds: ['s1'] }])
  try {
    const host = fakeHost(workspaces(m))
    apply(host.ctx)
    const result = await post(host.route(), {
      op: 'restoreSessionPlacement', sessionId: 's1', groupId: 'missing', index: 0,
    })
    assert.equal(result.body.ok, false)
    assert.equal(result.body.code, 'not-found')
    assert.deepEqual((await post(host.route(), { op: 'state' })).body.value.groups
      .find(entry => entry.id === 'a').sessionIds, ['s1'], 'the refused undo left membership alone')
  } finally {
    m.restore()
  }
})

test('the browser bundle captures one undo entry per gesture and binds the chord', () => {
  const client = readFileSync(new URL('../src/client.js', import.meta.url), 'utf8')
  // Snapshots are taken before the write, entries pushed only after it lands.
  assert.match(client, /const before = groupUndoSnapshot\(id\)\s*await mutate\('moveGroup', \{ id, \.\.\.placement \}\)\s*if \(before !== undefined\) pushUndo\(\{ kind: 'group', \.\.\.before \}\)/,
    'a group move remembers where its group came from')
  assert.match(client, /const before = sessionUndoSnapshot\(sessionId\)\s*await mutate\('addSession', \{ id: group\.id, sessionId \}\)\s*pushUndo\(\{ kind: 'session', \.\.\.before \}\)/,
    'a session move remembers its old group and row')
  assert.match(client, /await mutate\('restoreGroupPlacement', payload\)/)
  assert.match(client, /await mutate\('restoreSessionPlacement', payload\)/)
  // The chord: ⌘Z on macOS, Ctrl+Z elsewhere; capture phase; skips fields.
  assert.match(client, /function isUndoShortcut\(event, platform\) \{[\s\S]*?const mac = platform === 'darwin' \|\| \/Mac\|iPhone\|iPad\|iPod\/i\.test\(platform \?\? ''\)[\s\S]*?return key === 'z' \|\| event\.code === 'KeyZ'/,
    'the chord is platform-aware')
  assert.match(client, /window\.addEventListener\('keydown', onKeyDown, true\)/)
  assert.match(client, /if \(isUndoOwnedByTarget\(event\.target\)\) return/)
  assert.match(client, /if \(undoStack\.length === 0 \|\| undoInFlight\) return/)
  assert.match(client, /undoStack\.length = 0/, 'a connection reset clears history')
})

test('dropping on a sibling edge reorders groups and persists the new order', async () => {
  const m = machine([
    group('a', 'ws-a'), group('b', 'ws-a'), group('c', 'ws-a'),
    group('x', 'ws-b'),
  ])
  try {
    const host = fakeHost(workspaces(m))
    apply(host.ctx)
    // Move c before a: c, a, b, x.
    let result = await post(host.route(), { op: 'moveGroup', id: 'c', beforeId: 'a' })
    assert.equal(result.body.ok, true)
    assert.deepEqual(result.body.value.groups.map(entry => entry.id), ['c', 'a', 'b', 'x'])
    // Move c after b: a, b, c, x.
    result = await post(host.route(), { op: 'moveGroup', id: 'c', afterId: 'b', parentId: undefined })
    assert.equal(result.body.ok, true)
    assert.deepEqual(result.body.value.groups.map(entry => entry.id), ['a', 'b', 'c', 'x'])
    assert.deepEqual(m.readLocal().groups.map(entry => entry.id), ['a', 'b', 'c', 'x'],
      'the order lands on disk, not only in the response')
    // A fresh read keeps the reordered document.
    result = await post(host.route(), { op: 'state' })
    assert.deepEqual(result.body.value.groups.map(entry => entry.id), ['a', 'b', 'c', 'x'])
  } finally {
    m.restore()
  }
})

test('dropping into a group nests it, and dropping onto a Workspace moves it to the top level', async () => {
  const m = machine([group('a', 'ws-a'), group('b', 'ws-a'), group('c', 'ws-a')])
  try {
    const host = fakeHost(workspaces(m))
    apply(host.ctx)
    // Nest c inside b: c moves to the end of b's children.
    let result = await post(host.route(), { op: 'moveGroup', id: 'c', parentId: 'b' })
    assert.equal(result.body.ok, true)
    let c = result.body.value.groups.find(entry => entry.id === 'c')
    assert.equal(c.parentId, 'b')
    // Nest a inside b before c: the anchor orders b's children.
    result = await post(host.route(), { op: 'moveGroup', id: 'a', parentId: 'b', beforeId: 'c' })
    assert.equal(result.body.ok, true)
    const ids = result.body.value.groups.map(entry => entry.id)
    assert.ok(ids.indexOf('a') < ids.indexOf('c'), 'a lands before c inside b')
    assert.equal(result.body.value.groups.find(entry => entry.id === 'a').parentId, 'b')
    // Drop a onto the Workspace header: top level again.
    result = await post(host.route(), { op: 'moveGroup', id: 'a', parentId: undefined })
    assert.equal(result.body.ok, true)
    assert.equal(result.body.value.groups.find(entry => entry.id === 'a').parentId, undefined)
  } finally {
    m.restore()
  }
})

test('a reorder inside one Workspace survives turning project persistence on', async () => {
  const m = machine([group('a', 'ws-a'), group('b', 'ws-a'), group('x', 'ws-b')])
  try {
    const host = fakeHost(workspaces(m))
    apply(host.ctx)
    await post(host.route(), { op: 'moveGroup', id: 'b', beforeId: 'a' })
    const on = await post(host.route(), { op: 'setPersistence', workspaceId: 'ws-a', path: m.projectA, enabled: true })
    assert.equal(on.body.ok, true)
    assert.deepEqual(on.body.value.groups.map(entry => entry.id), ['b', 'a', 'x'])
    assert.deepEqual(m.readLocal().groups.map(entry => entry.id), ['b', 'a', 'x'])
    const project = await new ProjectStore(m.projectA).read()
    assert.deepEqual(project.groups.map(entry => entry.id), ['b', 'a'])
  } finally {
    m.restore()
  }
})

test('illegal group drops are refused with their stable codes', async () => {
  const m = machine([
    group('a', 'ws-a'), group('a1', 'ws-a', 'a'), group('a2', 'ws-a', 'a'),
    group('a11', 'ws-a', 'a1'), group('b', 'ws-b'),
  ])
  try {
    const host = fakeHost(workspaces(m))
    apply(host.ctx)
    // Cross-Workspace anchor.
    let result = await post(host.route(), { op: 'moveGroup', id: 'a', afterId: 'b' })
    assert.equal(result.body.ok, false)
    assert.equal(result.body.code, 'invalid-parent')
    // Anchor that is not a sibling under the target parent.
    result = await post(host.route(), { op: 'moveGroup', id: 'a', parentId: undefined, beforeId: 'a1', afterId: undefined })
    assert.equal(result.body.ok, false)
    assert.equal(result.body.code, 'invalid-parent')
    // Moving a group under itself or its descendant.
    result = await post(host.route(), { op: 'moveGroup', id: 'a', parentId: 'a1' })
    assert.equal(result.body.ok, false)
    assert.equal(result.body.code, 'invalid-parent')
    result = await post(host.route(), { op: 'moveGroup', id: 'a', parentId: 'a11' })
    assert.equal(result.body.ok, false)
    assert.equal(result.body.code, 'invalid-parent')
    // Both anchors at once.
    result = await post(host.route(), { op: 'moveGroup', id: 'a', beforeId: 'a1', afterId: 'a2' })
    assert.equal(result.body.ok, false)
    assert.equal(result.body.code, 'invalid-argument')
    // Depth cap: a chain of 8 levels cannot grow past it.
    const deep = [group('l1', 'ws-a')]
    let parent = 'l1'
    for (let level = 2; level <= 8; level += 1) {
      deep.push(group(`l${level}`, 'ws-a', parent))
      parent = `l${level}`
    }
    const m2 = machine(deep)
    try {
      const host2 = fakeHost(workspaces(m2))
      apply(host2.ctx)
      result = await post(host2.route(), { op: 'moveGroup', id: 'l1', parentId: 'l8' })
      assert.equal(result.body.ok, false)
      assert.equal(result.body.code, 'too-deep')
      // The deepest chain is untouched by the refused move.
      assert.equal(m2.readLocal().groups.find(entry => entry.id === 'l1').parentId, undefined)
    } finally {
      m2.restore()
    }
  } finally {
    m.restore()
  }
})

test('default drop without an anchor appends after the new siblings', async () => {
  const m = machine([group('a', 'ws-a'), group('b', 'ws-a'), group('c', 'ws-a')])
  try {
    const host = fakeHost(workspaces(m))
    apply(host.ctx)
    const result = await post(host.route(), { op: 'moveGroup', id: 'a' })
    assert.equal(result.body.ok, true)
    assert.deepEqual(result.body.value.groups.map(entry => entry.id), ['b', 'c', 'a'])
  } finally {
    m.restore()
  }
})

test('the browser bundle wires group rows as drag sources and drop targets', () => {
  const client = readFileSync(new URL('../src/client.js', import.meta.url), 'utf8')
  assert.match(client, /const GROUP_DRAG_TYPE = 'application\/x-dsh-workspace-magic-group'/)
  const row = client.match(/function TopicGroupRow\([\s\S]*?\n    \}\n/m)
  assert.ok(row, 'TopicGroupRow is available')
  assert.match(row[0], /draggable: true/)
  assert.match(row[0], /dataTransfer\.setData\(GROUP_DRAG_TYPE, group\.id\)/)
  assert.match(row[0], /dataTransfer\?\.types\?\.includes\(GROUP_DRAG_TYPE\)/)
  assert.match(row[0], /groupDropPosition\(event\.clientY - rect\.top, rect\.height\)/)
  assert.match(row[0], /onDropGroup\?\.\(event\.dataTransfer\.getData\(GROUP_DRAG_TYPE\), position\)/)
  assert.match(client, /dropGroupOntoGroup = \(target, position, draggedId\)/)
  assert.match(client, /actions\.openDialog\(\{ kind: 'move', groupId: dragged\.id, placement: \{ parentId: target\.id \}/)
  assert.match(client, /drag-and-drop reorders or re-nests a group/i)
  assert.match(client, /await mutate\('moveGroup', \{ id, \.\.\.placement \}\)/)
  // Workspace rows accept a group drop too.
  const workspaceRow = client.match(/function TopicWorkspaceRow\([\s\S]*?\n    \}\n/m)
  assert.ok(workspaceRow, 'TopicWorkspaceRow is available')
  assert.match(workspaceRow[0], /dataTransfer\?\.types\?\.includes\(GROUP_DRAG_TYPE\)/)
  assert.match(workspaceRow[0], /onDropGroup\?\.\(event\.dataTransfer\.getData\(GROUP_DRAG_TYPE\)\)/)
})

test('the drop position splits a row into before, inside, and after bands', () => {
  const client = readFileSync(new URL('../src/client.js', import.meta.url), 'utf8')
  const definition = client.match(/^    function groupDropPosition\([\s\S]*?^    \}$/m)
  assert.ok(definition, 'groupDropPosition remains available in the browser bundle')
  const groupDropPosition = vm.runInNewContext(`${definition[0]}; groupDropPosition`)
  assert.equal(groupDropPosition(0, 32), 'before')
  assert.equal(groupDropPosition(7.9, 32), 'before')
  assert.equal(groupDropPosition(8, 32), 'inside')
  assert.equal(groupDropPosition(16, 32), 'inside')
  assert.equal(groupDropPosition(23.9, 32), 'inside')
  assert.equal(groupDropPosition(24.1, 32), 'after')
  assert.equal(groupDropPosition(31, 32), 'after')
  assert.equal(groupDropPosition(5, 0), 'after', 'a zero-height row never throws')
})
