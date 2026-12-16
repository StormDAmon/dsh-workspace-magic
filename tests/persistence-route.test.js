import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { apply } from '../src/index.js'
import { projectStorePath } from '../src/store.js'

// The Host route is where the checkbox meets the disk: `state` reports which
// Workspaces are project-backed, and `setPersistence` moves the records.
// Drive `apply` with a fake Host context and a fake `workspaceRegistry`, then
// post real `Request` objects to the registered fetch route.

const group = (id, workspaceId, sessionIds = []) => ({
  id, workspaceId, name: id, prompt: '', sessionIds, createdAt: 1,
})

/** A Host context recording effects and exposing the services the plugin asks for. */
function fakeHost(workspaces) {
  const effects = []
  let route
  const warnings = []
  const ctx = {
    logger: { warn: (...args) => { warnings.push(args) }, debug() {} },
    effect: (run) => {
      const dispose = run()
      effects.push(dispose)
      return dispose
    },
    get: (name) => (name === 'workspaceRegistry' ? { list: () => workspaces } : undefined),
    inject: (_names, run) => {
      const scope = {
        logger: { debug() {} },
        effect: (inner) => inner(),
        connection: { fetch: { register: (entry) => { route = entry } } },
        systemPrompt: {
          getSectionOrder: () => 0,
          section: () => () => {},
        },
      }
      run(scope)
    },
  }
  return { ctx, route: () => route, warnings, dispose: () => { for (const d of effects) d?.() } }
}

async function post(route, body) {
  const response = await route.fetch(new Request('http://host/api/workspace-magic', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  }))
  return { status: response.status, body: await response.json() }
}

/** One temporary machine with two Workspace directories and a local document. */
function machine() {
  const root = mkdtempSync(join(tmpdir(), 'wsm-route-'))
  const home = join(root, 'home')
  mkdirSync(home, { recursive: true })
  // `dshHome()` prefers DSH_HOME and falls back to HOME. Set both, so the
  // test never reads — or tries to write — the real profile's groups.
  const previous = { HOME: process.env.HOME, DSH_HOME: process.env.DSH_HOME }
  process.env.HOME = home
  process.env.DSH_HOME = join(home, '.dsh')
  const localPath = join(home, '.dsh', 'workspace-magic', 'groups.json')
  mkdirSync(join(localPath, '..'), { recursive: true })
  writeFileSync(localPath, JSON.stringify({
    version: 4,
    groups: [group('a', 'ws-a', ['s1']), group('b', 'ws-b')],
    sessionPrompts: { s1: 'A prompt' },
    executions: [],
  }))
  const projectA = join(root, 'a')
  mkdirSync(projectA, { recursive: true })
  const projectB = join(root, 'b')
  mkdirSync(projectB, { recursive: true })
  return {
    root, localPath, projectA, projectB,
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

test('state reports no project-backed Workspace until one is switched on', async () => {
  const m = machine()
  try {
    const host = fakeHost(workspaces(m))
    apply(host.ctx)
    const { body } = await post(host.route(), { op: 'state' })
    assert.equal(body.ok, true)
    assert.deepEqual(body.value.persistence, [])
    assert.equal(body.value.projectDirectory, '.dsh/dsh-workspace-magic/')
    assert.deepEqual(body.value.groups.map(entry => entry.id), ['a', 'b'])
    assert.equal(existsSync(join(m.projectA, '.dsh')), false, 'reading state never creates a project folder')
  } finally {
    m.restore()
  }
})

test('checking the box moves only that Workspace and the next state agrees', async () => {
  const m = machine()
  try {
    const host = fakeHost(workspaces(m))
    apply(host.ctx)
    const on = await post(host.route(), { op: 'setPersistence', workspaceId: 'ws-a', path: m.projectA, enabled: true })
    assert.equal(on.body.ok, true)
    assert.deepEqual(on.body.value.persistence, ['ws-a'])
    // The response carries the full document, so the browser publishes it directly.
    assert.deepEqual(on.body.value.groups.map(entry => entry.id), ['a', 'b'])

    assert.deepEqual(JSON.parse(readFileSync(projectStorePath(m.projectA), 'utf8')).groups.map(g => g.id), ['a'])
    const local = JSON.parse(readFileSync(m.localPath, 'utf8'))
    assert.deepEqual(local.groups.map(g => g.id), ['b'])
    assert.deepEqual(local.sessionPrompts, {})

    const state = await post(host.route(), { op: 'state' })
    assert.deepEqual(state.body.value.persistence, ['ws-a'])
  } finally {
    m.restore()
  }
})

test('unchecking moves the records back and removes the project document', async () => {
  const m = machine()
  try {
    const host = fakeHost(workspaces(m))
    apply(host.ctx)
    await post(host.route(), { op: 'setPersistence', workspaceId: 'ws-a', path: m.projectA, enabled: true })
    const off = await post(host.route(), { op: 'setPersistence', workspaceId: 'ws-a', path: m.projectA, enabled: false })
    assert.equal(off.body.ok, true)
    assert.deepEqual(off.body.value.persistence, [])
    assert.equal(existsSync(projectStorePath(m.projectA)), false)
    assert.equal(existsSync(join(m.projectA, '.dsh')), false)
    const local = JSON.parse(readFileSync(m.localPath, 'utf8'))
    assert.deepEqual(local.groups.map(g => g.id).sort(), ['a', 'b'])
    assert.deepEqual(local.sessionPrompts, { s1: 'A prompt' })
  } finally {
    m.restore()
  }
})

test('a Workspace whose directory carries a project document is adopted by the next state read', async () => {
  const m = machine()
  try {
    // The project was cloned with its groups, written under another Workspace id.
    mkdirSync(join(m.projectB, '.dsh', 'dsh-workspace-magic'), { recursive: true })
    writeFileSync(projectStorePath(m.projectB), JSON.stringify({
      version: 4, groups: [group('from-git', 'ws-old', ['s9'])], sessionPrompts: { s9: 'Shared' }, executions: [],
    }))
    const host = fakeHost(workspaces(m))
    apply(host.ctx)
    const { body } = await post(host.route(), { op: 'state' })
    assert.deepEqual(body.value.persistence, ['ws-b'])
    const fromProject = body.value.groups.find(entry => entry.id === 'from-git')
    assert.equal(fromProject.workspaceId, 'ws-b', 'records are rebound to the registered Workspace')
    // The project document wins: the stale local copy of the same Workspace
    // is superseded, while every other Workspace is untouched.
    assert.deepEqual(body.value.groups.map(entry => entry.id), ['a', 'from-git'])
    const local = JSON.parse(readFileSync(m.localPath, 'utf8'))
    assert.deepEqual(local.groups.map(g => g.id), ['a'])
  } finally {
    m.restore()
  }
})

test('an unreadable project document is logged and never hides other groups', async () => {
  const m = machine()
  try {
    // A directory where the file belongs cannot be read as a document.
    mkdirSync(projectStorePath(m.projectB), { recursive: true })
    const host = fakeHost(workspaces(m))
    apply(host.ctx)
    const { body } = await post(host.route(), { op: 'state' })
    assert.equal(body.ok, true)
    assert.deepEqual(body.value.persistence, [])
    assert.deepEqual(body.value.groups.map(entry => entry.id), ['a', 'b'])
    assert.equal(host.warnings.length, 1)
    assert.match(String(host.warnings[0][0]), /project document/)
  } finally {
    m.restore()
  }
})

test('setPersistence rejects a malformed request without touching disk', async () => {
  const m = machine()
  try {
    const host = fakeHost(workspaces(m))
    apply(host.ctx)
    const before = readFileSync(m.localPath, 'utf8')
    for (const body of [
      { op: 'setPersistence', workspaceId: 'ws-a', path: m.projectA },
      { op: 'setPersistence', workspaceId: 'ws-a', path: m.projectA, enabled: 'yes' },
      { op: 'setPersistence', workspaceId: 'ws-a', path: '', enabled: true },
      { op: 'setPersistence', path: m.projectA, enabled: true },
    ]) {
      const result = await post(host.route(), body)
      assert.equal(result.status, 400)
      assert.equal(result.body.ok, false)
      assert.equal(result.body.code, 'invalid-argument')
    }
    assert.equal(readFileSync(m.localPath, 'utf8'), before)
    assert.equal(existsSync(join(m.projectA, '.dsh')), false)
  } finally {
    m.restore()
  }
})

test('every mutation answer keeps the persistence table, so the checkbox survives edits', async () => {
  const m = machine()
  try {
    const host = fakeHost(workspaces(m))
    apply(host.ctx)
    await post(host.route(), { op: 'setPersistence', workspaceId: 'ws-a', path: m.projectA, enabled: true })
    // The browser republishes whatever a mutation returns. If this answer
    // lacked the table, the menu's checkbox would fall back to unchecked.
    const created = await post(host.route(), {
      op: 'createExecution', workspaceId: 'ws-a', name: 'build', command: 'npm run build', cwd: '/x', mode: 'background',
    })
    assert.equal(created.body.ok, true)
    assert.deepEqual(created.body.value.persistence, ['ws-a'])
    assert.equal(created.body.value.projectDirectory, '.dsh/dsh-workspace-magic/')
    const grouped = await post(host.route(), { op: 'createGroup', workspaceId: 'ws-a', name: 'API' })
    assert.deepEqual(grouped.body.value.persistence, ['ws-a'])
  } finally {
    m.restore()
  }
})

test('a group directory is optional, persisted on create and edit, and can be cleared', async () => {
  const m = machine()
  try {
    const host = fakeHost(workspaces(m))
    apply(host.ctx)
    const created = await post(host.route(), {
      op: 'createGroup', workspaceId: 'ws-a', name: 'Docs', directory: '  /repo/docs  ',
    })
    assert.equal(created.body.ok, true)
    const withDirectory = created.body.value.groups.find(entry => entry.name === 'Docs')
    assert.equal(withDirectory.directory, '/repo/docs')

    const plain = await post(host.route(), {
      op: 'createGroup', workspaceId: 'ws-a', name: 'Plain',
    })
    assert.equal(plain.body.value.groups.find(entry => entry.name === 'Plain').directory, '')

    const edited = await post(host.route(), {
      op: 'editGroup', id: withDirectory.id, name: 'Docs', prompt: '', directory: '/repo/app',
    })
    assert.equal(edited.body.value.groups.find(entry => entry.id === withDirectory.id).directory, '/repo/app')

    const cleared = await post(host.route(), {
      op: 'editGroup', id: withDirectory.id, name: 'Docs', prompt: '', directory: '',
    })
    assert.equal(cleared.body.value.groups.find(entry => entry.id === withDirectory.id).directory, '')
  } finally {
    m.restore()
  }
})
