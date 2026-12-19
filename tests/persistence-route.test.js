import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { apply } from '../src/index.js'
import { ProjectStore, projectStorePath } from '../src/store.js'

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
    root, home, localPath, projectA, projectB,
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

    assert.deepEqual((await new ProjectStore(m.projectA).read()).groups.map(g => g.id), ['a'])
    const local = JSON.parse(readFileSync(m.localPath, 'utf8'))
    assert.deepEqual(local.groups.map(g => g.id), ['a', 'b'])
    assert.deepEqual(local.groups[0].sessionIds, ['s1'])
    assert.deepEqual(local.sessionPrompts, { s1: 'A prompt' })
    assert.equal(existsSync(join(m.projectA, '.dsh', 'dsh-workspace-magic', 'sessions')), false)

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
    assert.equal(existsSync(join(m.projectA, '.dsh', 'dsh-workspace-magic')), false)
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
    assert.deepEqual(local.groups.map(g => g.id), ['a', 'from-git'])
    assert.deepEqual(local.sessionPrompts, { s1: 'A prompt', s9: 'Shared' })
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

test('a mutation retries project adoption before looking up a group', async () => {
  const m = machine()
  try {
    // Use a Workspace path beneath a plain file to simulate an unreadable
    // project store, then replace it with a valid project record.
    writeFileSync(join(m.projectB, 'marker'), 'not a directory')
    const host = fakeHost(workspaces(m))
    apply(host.ctx)
    const originalWorkspaces = workspaces(m)
    const broken = originalWorkspaces.map(entry => (entry.id === 'ws-b'
      ? { ...entry, path: join(m.projectB, 'marker', 'project') }
      : entry))
    host.ctx.get = name => (name === 'workspaceRegistry' ? { list: () => broken } : undefined)
    const initial = await post(host.route(), { op: 'state' })
    assert.deepEqual(initial.body.value.groups.map(entry => entry.id), ['a', 'b'])
    assert.deepEqual(initial.body.value.persistence, [])

    // Restore the valid Workspace path after its project file is populated.
    // The mutation must retry adoption before looking up the group id.
    const project = projectStorePath(m.projectB)
    mkdirSync(join(project, '..'), { recursive: true })
    writeFileSync(project, JSON.stringify({
      version: 4, groups: [group('project-only', 'ws-b', ['s9'])], sessionPrompts: {}, executions: [],
    }))
    host.ctx.get = name => (name === 'workspaceRegistry' ? { list: () => originalWorkspaces } : undefined)
    // The group is not in the machine-local fallback. Without re-adoption this
    // exact request fails with `group project-only does not exist`.
    const expanded = await post(host.route(), { op: 'setExpanded', id: 'project-only', expanded: true })
    assert.equal(expanded.body.ok, true)
    assert.deepEqual(expanded.body.value.persistence, ['ws-b'])
    assert.equal(expanded.body.value.groups.find(entry => entry.id === 'project-only').expanded, true)
    const saved = await new ProjectStore(m.projectB).read()
    assert.deepEqual(saved.groups[0].sessionIds, [])
    assert.equal(Object.hasOwn(JSON.parse(readFileSync(join(m.projectB, '.dsh', 'dsh-workspace-magic', 'groups', 'project-only.json'), 'utf8')), 'expanded'), false)
    assert.deepEqual(JSON.parse(readFileSync(m.localPath, 'utf8')).groups.find(entry => entry.id === 'project-only').sessionIds, ['s9'])
  } finally {
    m.restore()
  }
})

test('a failed project inspection fences writes instead of saving a stale local fallback', async () => {
  const m = machine()
  try {
    mkdirSync(projectStorePath(m.projectB), { recursive: true })
    const host = fakeHost(workspaces(m))
    apply(host.ctx)
    const initial = await post(host.route(), { op: 'state' })
    assert.equal(initial.body.ok, true, 'reads retain their tolerant fallback')
    const localBefore = readFileSync(m.localPath, 'utf8')
    const expanded = await post(host.route(), { op: 'setExpanded', id: 'b', expanded: true })
    assert.equal(expanded.body.ok, false)
    assert.equal(readFileSync(m.localPath, 'utf8'), localBefore)

    const enabled = await post(host.route(), {
      op: 'setPersistence', workspaceId: 'ws-b', path: m.projectB, enabled: true,
    })
    assert.equal(enabled.body.ok, false)
    assert.equal(existsSync(join(m.projectB, '.dsh', 'dsh-workspace-magic', 'manifest.json')), false)
    assert.equal(readFileSync(m.localPath, 'utf8'), localBefore)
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

test('a directory inside the Workspace is saved relative to it, on create and edit', async () => {
  const m = machine()
  try {
    const host = fakeHost(workspaces(m))
    apply(host.ctx)
    const created = await post(host.route(), {
      op: 'createGroup', workspaceId: 'ws-a', name: 'Inside', directory: `  ${join(m.projectA, 'docs')}  `,
    })
    assert.equal(created.body.ok, true)
    const inside = created.body.value.groups.find(entry => entry.name === 'Inside')
    assert.equal(inside.directory, './docs', 'the Workspace prefix is replaced by ./')

    const root = await post(host.route(), { op: 'createGroup', workspaceId: 'ws-a', name: 'Root', directory: m.projectA })
    assert.equal(root.body.value.groups.find(entry => entry.name === 'Root').directory, '.', 'the root itself is a dot, not "no directory"')

    const outside = await post(host.route(), { op: 'createGroup', workspaceId: 'ws-a', name: 'Outside', directory: join(m.root, 'elsewhere') })
    assert.equal(outside.body.value.groups.find(entry => entry.name === 'Outside').directory, join(m.root, 'elsewhere'), 'a directory outside the Workspace stays absolute')

    const edited = await post(host.route(), {
      op: 'editGroup', id: inside.id, name: 'Inside', prompt: '', directory: join(m.projectA, 'apps', 'web'),
    })
    assert.equal(edited.body.value.groups.find(entry => entry.id === inside.id).directory, './apps/web')

    // The saved document carries the same value the response reported.
    const local = JSON.parse(readFileSync(m.localPath, 'utf8'))
    assert.equal(local.groups.find(entry => entry.id === inside.id).directory, './apps/web')
    assert.equal(local.groups.find(entry => entry.name === 'Root').directory, '.')
  } finally {
    m.restore()
  }
})

test('a project-backed Workspace writes the relative directory into its project record', async () => {
  const m = machine()
  try {
    const host = fakeHost(workspaces(m))
    apply(host.ctx)
    await post(host.route(), { op: 'setPersistence', workspaceId: 'ws-a', path: m.projectA, enabled: true })
    const created = await post(host.route(), {
      op: 'createGroup', workspaceId: 'ws-a', name: 'Docs', directory: join(m.projectA, 'docs'),
    })
    assert.equal(created.body.value.groups.find(entry => entry.name === 'Docs').directory, './docs')
    // The record that travels with the project is machine-independent.
    const saved = await new ProjectStore(m.projectA).read()
    assert.equal(saved.groups.find(entry => entry.name === 'Docs').directory, './docs')
    const records = join(m.projectA, '.dsh', 'dsh-workspace-magic', 'groups')
    const record = readdirSync(records).map(name => readFileSync(join(records, name), 'utf8'))
      .find(text => text.includes('"name": "Docs"'))
    assert.match(record, /"directory": "\.\/docs"/)
  } finally {
    m.restore()
  }
})

test('directoryList takes a relative group directory against its Workspace', async () => {
  const m = machine()
  try {
    mkdirSync(join(m.projectA, 'docs', 'guide'), { recursive: true })
    const host = fakeHost(workspaces(m))
    apply(host.ctx)
    // Re-opening Browse on a saved `./docs` starts inside the Workspace.
    const relative = await post(host.route(), { op: 'directoryList', path: './docs', workspaceId: 'ws-a' })
    assert.equal(relative.body.ok, true)
    assert.equal(relative.body.value.listing.path, join(m.projectA, 'docs'))
    assert.deepEqual(relative.body.value.listing.entries.map(entry => entry.name), ['guide'])
    const root = await post(host.route(), { op: 'directoryList', path: '.', workspaceId: 'ws-a' })
    assert.equal(root.body.value.listing.path, m.projectA)
    // Other Workspaces are not confused with the named one, and an unnamed
    // Workspace leaves the relative path for the lister to refuse as before.
    const other = await post(host.route(), { op: 'directoryList', path: './docs', workspaceId: 'ws-b' })
    assert.equal(other.body.ok, false)
    assert.equal(other.body.code, 'unreadable')
    const unnamed = await post(host.route(), { op: 'directoryList', path: './docs' })
    assert.equal(unnamed.body.ok, false)
    assert.equal(unnamed.body.code, 'unreadable')
    // An absolute path never needs a Workspace.
    const absolute = await post(host.route(), { op: 'directoryList', path: join(m.projectA, 'docs') })
    assert.equal(absolute.body.value.listing.path, join(m.projectA, 'docs'))
  } finally {
    m.restore()
  }
})

test('directoryList spells the picked directory the way a group stores it', async () => {
  const m = machine()
  try {
    mkdirSync(join(m.projectA, 'docs', 'guide'), { recursive: true })
    const host = fakeHost(workspaces(m))
    apply(host.ctx)
    // A child of the Workspace arrives as a forward-slash relative path, so
    // Browse fills the group field with the machine-independent form.
    const inside = await post(host.route(), { op: 'directoryList', workspaceId: 'ws-a' })
    assert.equal(inside.body.value.listing.relativePath, '.')
    const docs = await post(host.route(), { op: 'directoryList', path: './docs', workspaceId: 'ws-a' })
    assert.equal(docs.body.value.listing.relativePath, './docs')
    // Without a named Workspace, or outside the root, the absolute path wins.
    const absolute = await post(host.route(), { op: 'directoryList', path: join(m.projectA, 'docs') })
    assert.equal(absolute.body.value.listing.relativePath, join(m.projectA, 'docs'))
  } finally {
    m.restore()
  }
})

test('directoryList defaults an empty group directory to its Workspace root', async () => {
  const m = machine()
  try {
    mkdirSync(join(m.projectA, 'docs'), { recursive: true })
    mkdirSync(join(m.projectB, 'api'), { recursive: true })
    const host = fakeHost(workspaces(m))
    apply(host.ctx)

    const omitted = await post(host.route(), { op: 'directoryList', workspaceId: 'ws-a' })
    assert.equal(omitted.body.ok, true)
    assert.equal(omitted.body.value.listing.path, m.projectA)
    assert.deepEqual(omitted.body.value.listing.entries.map(entry => entry.name), ['docs'])

    // An input containing only spaces is empty too, and must use the named
    // Workspace rather than the first registered one or the user's home.
    const blank = await post(host.route(), { op: 'directoryList', path: '   ', workspaceId: 'ws-b' })
    assert.equal(blank.body.ok, true)
    assert.equal(blank.body.value.listing.path, m.projectB)
    assert.deepEqual(blank.body.value.listing.entries.map(entry => entry.name), ['api'])

    // Execution editors do not name a Workspace and retain the home default.
    const withoutWorkspace = await post(host.route(), { op: 'directoryList' })
    assert.equal(withoutWorkspace.body.ok, true)
    assert.equal(withoutWorkspace.body.value.listing.path, m.home)
  } finally {
    m.restore()
  }
})

test('listEntries names a Workspace and spells entries its Workspace-relative way', async () => {
  const m = machine()
  try {
    mkdirSync(join(m.projectA, 'docs'), { recursive: true })
    writeFileSync(join(m.projectA, 'docs', 'README.md'), 'hi')
    const host = fakeHost(workspaces(m))
    apply(host.ctx)

    // An omitted path starts at the named Workspace root, a relative one is
    // taken against it, and every answer carries relative spellings.
    const root = await post(host.route(), { op: 'listEntries', workspaceId: 'ws-a' })
    assert.equal(root.body.ok, true)
    assert.equal(root.body.value.path, m.projectA)
    assert.equal(root.body.value.relativePath, '.')

    const level = await post(host.route(), { op: 'listEntries', path: './docs', workspaceId: 'ws-a' })
    assert.equal(level.body.ok, true)
    assert.equal(level.body.value.path, join(m.projectA, 'docs'))
    assert.equal(level.body.value.relativePath, './docs')
    const file = level.body.value.entries.find(entry => entry.name === 'README.md')
    assert.equal(file.relativePath, './docs/README.md')
    // No named Workspace keeps the absolute spelling.
    const outside = await post(host.route(), { op: 'listEntries', path: m.projectA })
    assert.equal(outside.body.ok, true)
    assert.equal(outside.body.value.relativePath, m.projectA)
  } finally {
    m.restore()
  }
})
