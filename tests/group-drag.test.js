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
  assert.match(client, /actions\.moveGroup\(dragged\.id, \{ parentId: target\.id \}\)/)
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
