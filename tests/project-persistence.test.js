import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, readdirSync, writeFileSync, mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { ProjectStore, WorkspaceStore, projectStorePath } from '../src/store.js'

// Shared group and execution configuration moves between the machine and a
// split Git-friendly project store. Session membership and prompt snapshots
// are private and always remain in the machine document.

const group = (id, workspaceId, sessionIds = [], parentId) => ({
  id, workspaceId, name: id, prompt: '', sessionIds, createdAt: 1,
  ...(parentId === undefined ? {} : { parentId }),
})
const execution = (id, workspaceId, groupId) => ({
  id, workspaceId, name: id, command: 'echo', cwd: '/tmp', mode: 'background', createdAt: 1,
  ...(groupId === undefined ? {} : { groupId }),
})

function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'wsm-persist-'))
  const localPath = join(root, 'home', 'workspace-magic', 'groups.json')
  const projectA = join(root, 'projects', 'a')
  const projectB = join(root, 'projects', 'b')
  mkdirSync(projectA, { recursive: true })
  mkdirSync(projectB, { recursive: true })
  const writeLocal = (document) => {
    mkdirSync(join(localPath, '..'), { recursive: true })
    writeFileSync(localPath, JSON.stringify(document))
  }
  const readJson = path => JSON.parse(readFileSync(path, 'utf8'))
  return { root, localPath, projectA, projectB, writeLocal, readJson }
}

/** Read one Workspace's project store through the same decoder the Host uses. */
async function readProject(workspacePath) {
  return new ProjectStore(workspacePath).read()
}

/** Every file under one directory, relative to it, for "nothing changed" checks. */
function treeOf(directory) {
  const files = {}
  const walk = (current, prefix) => {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const relative = prefix === '' ? entry.name : `${prefix}/${entry.name}`
      const path = join(current, entry.name)
      if (entry.isDirectory()) walk(path, relative)
      else files[relative] = readFileSync(path, 'utf8')
    }
  }
  walk(directory, '')
  return files
}

const twoWorkspaces = {
  version: 4,
  groups: [group('a-root', 'ws-a', ['s-a1']), group('a-child', 'ws-a', ['s-a2'], 'a-root'), group('b-root', 'ws-b', ['s-b1'])],
  sessionPrompts: { 's-a2': 'A prompt', 's-b1': 'B prompt' },
  executions: [execution('a-exec', 'ws-a'), execution('a-group-exec', 'ws-a', 'a-root'), execution('b-exec', 'ws-b')],
}

test('a default Workspace stays on this machine and no project folder appears', async () => {
  const f = fixture()
  f.writeLocal(twoWorkspaces)
  const store = new WorkspaceStore(f.localPath)
  await store.inspectWorkspace('ws-a', f.projectA)
  assert.deepEqual(store.projectWorkspaces(), [])
  assert.equal(existsSync(join(f.projectA, '.dsh')), false)
  const document = await store.read()
  assert.deepEqual(document.groups.map(entry => entry.id), ['a-root', 'a-child', 'b-root'])
  assert.deepEqual(document.executions.map(entry => entry.id), ['a-exec', 'a-group-exec', 'b-exec'])
})

test('turning persistence on shares only that Workspace, never its Sessions', async () => {
  const f = fixture()
  f.writeLocal(twoWorkspaces)
  const store = new WorkspaceStore(f.localPath)
  await store.setPersistence('ws-a', f.projectA, true)

  const project = await readProject(f.projectA)
  assert.deepEqual(project.groups.map(entry => entry.id), ['a-root', 'a-child'])
  assert.deepEqual(project.executions.map(entry => entry.id), ['a-exec', 'a-group-exec'])
  assert.deepEqual(project.sessionPrompts, {})
  assert.deepEqual(project.groups.map(entry => entry.sessionIds), [[], []])
  assert.equal(project.groups[1].parentId, 'a-root', 'nesting survives the move')
  assert.equal(existsSync(projectStorePath(f.projectA)), false, 'the single legacy file is not written')
  assert.equal(existsSync(join(f.projectA, '.dsh', 'dsh-workspace-magic', 'manifest.json')), true)
  assert.equal(existsSync(join(f.projectA, '.dsh', 'dsh-workspace-magic', 'groups', 'a-root.json')), true)
  assert.equal(existsSync(join(f.projectA, '.dsh', 'dsh-workspace-magic', 'sessions')), false)

  const local = f.readJson(f.localPath)
  assert.deepEqual(local.groups.map(entry => entry.id), ['a-root', 'a-child', 'b-root'])
  assert.deepEqual(local.groups[1].sessionIds, ['s-a2'])
  assert.deepEqual(local.executions.map(entry => entry.id), ['a-exec', 'a-group-exec', 'b-exec'])
  assert.deepEqual(local.sessionPrompts, { 's-a2': 'A prompt', 's-b1': 'B prompt' })
  assert.deepEqual(store.projectWorkspaces(), ['ws-a'])

  // The logical document still shows everything.
  const document = await store.read()
  assert.equal(document.groups.length, 3)
  assert.equal(document.executions.length, 3)
  assert.deepEqual(document.sessionPrompts, { 's-a2': 'A prompt', 's-b1': 'B prompt' })
})

test('shared edits land in the project while Session edits stay on this machine', async () => {
  const f = fixture()
  f.writeLocal(twoWorkspaces)
  const store = new WorkspaceStore(f.localPath)
  await store.setPersistence('ws-a', f.projectA, true)
  const localBefore = f.readJson(f.localPath)

  await store.write(document => ({
    ...document,
    groups: document.groups.map(entry => (entry.id === 'a-root' ? { ...entry, name: 'Renamed', sessionIds: ['s-new', ...entry.sessionIds] } : entry)),
    executions: [...document.executions, execution('a-new', 'ws-a')],
    sessionPrompts: { ...document.sessionPrompts, 's-new': 'New prompt' },
  }))
  // And an edit to the other Workspace must not touch the project file.
  await store.write(document => ({
    ...document,
    groups: document.groups.map(entry => (entry.id === 'b-root' ? { ...entry, name: 'Other' } : entry)),
  }))

  const project = await readProject(f.projectA)
  assert.equal(project.groups[0].name, 'Renamed')
  assert.deepEqual(project.groups[0].sessionIds, [])
  assert.deepEqual(project.executions.map(entry => entry.id), ['a-exec', 'a-group-exec', 'a-new'])
  assert.deepEqual(project.sessionPrompts, {})

  const local = f.readJson(f.localPath)
  assert.equal(local.groups.find(entry => entry.id === 'b-root').name, 'Other')
  assert.deepEqual(local.groups.find(entry => entry.id === 'a-root').sessionIds, ['s-new', 's-a1'])
  assert.equal(local.sessionPrompts['s-new'], 'New prompt')
  assert.deepEqual(local.executions.map(entry => entry.id), ['a-exec', 'a-group-exec', 'b-exec', 'a-new'])
  assert.equal(localBefore.groups[0].id, 'a-root')
})

test('group expanded state stays local and never rewrites the project', async () => {
  const f = fixture()
  f.writeLocal(twoWorkspaces)
  const store = new WorkspaceStore(f.localPath)
  await store.setPersistence('ws-a', f.projectA, true)
  const before = treeOf(join(f.projectA, '.dsh', 'dsh-workspace-magic'))

  await store.write(document => ({
    ...document,
    groups: document.groups.map(entry => (entry.id === 'a-root' ? { ...entry, expanded: false } : entry)),
  }))

  assert.deepEqual(treeOf(join(f.projectA, '.dsh', 'dsh-workspace-magic')), before)
  assert.equal(f.readJson(f.localPath).groups.find(entry => entry.id === 'a-root').expanded, false)
  const projectFile = join(f.projectA, '.dsh', 'dsh-workspace-magic', 'groups', 'a-root.json')
  assert.equal(Object.hasOwn(f.readJson(projectFile), 'expanded'), false)
  assert.equal((await store.read()).groups.find(entry => entry.id === 'a-root').expanded, false)

  await store.setPersistence('ws-a', f.projectA, false)
  assert.equal(f.readJson(f.localPath).groups.find(entry => entry.id === 'a-root').expanded, false)
  await store.setPersistence('ws-a', f.projectA, true)
  assert.equal((await store.read()).groups.find(entry => entry.id === 'a-root').expanded, false)
})

test('local expanded state wins over an old project value on adoption and reload', async () => {
  const f = fixture()
  f.writeLocal({
    ...twoWorkspaces,
    groups: twoWorkspaces.groups.map(entry => (entry.id === 'a-root' ? { ...entry, expanded: false } : entry)),
  })
  await new ProjectStore(f.projectA).replace({
    version: 4,
    groups: [{ ...group('a-root', 'ws-old'), expanded: true }],
    sessionPrompts: {},
    executions: [],
  })
  const store = new WorkspaceStore(f.localPath)
  await store.inspectWorkspace('ws-a', f.projectA)
  assert.equal((await store.read()).groups.find(entry => entry.id === 'a-root').expanded, false)
  const projectFile = join(f.projectA, '.dsh', 'dsh-workspace-magic', 'groups', 'a-root.json')
  assert.equal(Object.hasOwn(f.readJson(projectFile), 'expanded'), false,
    'inspection heals the old field without waiting for another edit')
  await store.inspectWorkspace('ws-a', f.projectA)
  assert.equal((await store.read()).groups.find(entry => entry.id === 'a-root').expanded, false)
})

test('turning persistence off moves the records back and deletes the project copy', async () => {
  const f = fixture()
  f.writeLocal(twoWorkspaces)
  const store = new WorkspaceStore(f.localPath)
  await store.setPersistence('ws-a', f.projectA, true)
  await store.write(document => ({
    ...document,
    groups: [...document.groups, group('a-later', 'ws-a')],
  }))

  await store.setPersistence('ws-a', f.projectA, false)

  assert.deepEqual(store.projectWorkspaces(), [])
  assert.equal(existsSync(projectStorePath(f.projectA)), false, 'the project file is removed')
  assert.equal(existsSync(join(f.projectA, '.dsh', 'dsh-workspace-magic')), false, 'the split project store is removed')
  assert.equal(existsSync(join(f.projectA, '.dsh')), false, 'empty .dsh directories are removed')
  const local = f.readJson(f.localPath)
  assert.deepEqual(local.groups.map(entry => entry.id).sort(), ['a-child', 'a-later', 'a-root', 'b-root'])
  assert.deepEqual(local.executions.map(entry => entry.id).sort(), ['a-exec', 'a-group-exec', 'b-exec'])
  assert.deepEqual(local.sessionPrompts, { 's-a2': 'A prompt', 's-b1': 'B prompt' })
  const document = await store.read()
  assert.equal(document.groups.length, 4)
})

test('unchecking keeps other folders the project owns', async () => {
  const f = fixture()
  f.writeLocal(twoWorkspaces)
  mkdirSync(join(f.projectA, '.dsh'), { recursive: true })
  writeFileSync(join(f.projectA, '.dsh', 'other.json'), '{}')
  const store = new WorkspaceStore(f.localPath)
  await store.setPersistence('ws-a', f.projectA, true)
  await store.setPersistence('ws-a', f.projectA, false)
  assert.equal(existsSync(join(f.projectA, '.dsh', 'other.json')), true)
  assert.equal(existsSync(join(f.projectA, '.dsh')), true)
})

test('a project is adopted without moving its legacy Sessions back into Git', async () => {
  const f = fixture()
  // An old split store carried Session membership and prompts in the project.
  await new ProjectStore(f.projectA).replace({
    version: 4,
    groups: [group('from-project', 'ws-elsewhere')],
    sessionPrompts: {},
    executions: [execution('from-project', 'ws-elsewhere')],
  })
  mkdirSync(join(f.projectA, '.dsh', 'dsh-workspace-magic', 'sessions'), { recursive: true })
  writeFileSync(join(f.projectA, '.dsh', 'dsh-workspace-magic', 'sessions', 's-shared.json'), JSON.stringify({
    id: 's-shared', groupId: 'from-project', order: 1024, prompt: 'Project prompt',
  }))
  // This machine still remembers an outdated copy of the same directory.
  f.writeLocal({
    version: 4,
    groups: [group('stale-local', 'ws-a')],
    sessionPrompts: {},
    executions: [],
  })
  const store = new WorkspaceStore(f.localPath)

  assert.equal(await store.inspectWorkspace('ws-a', f.projectA), true)
  assert.deepEqual(store.projectWorkspaces(), ['ws-a'])
  const document = await store.read()
  assert.deepEqual(document.groups.map(entry => [entry.id, entry.workspaceId]), [['from-project', 'ws-a']])
  assert.deepEqual(document.executions.map(entry => [entry.id, entry.workspaceId]), [['from-project', 'ws-a']])
  assert.deepEqual(document.sessionPrompts, { 's-shared': 'Project prompt' })
  assert.deepEqual(document.groups[0].sessionIds, ['s-shared'])
  assert.equal(existsSync(join(f.projectA, '.dsh', 'dsh-workspace-magic', 'sessions')), false)
  // The superseded local copy is gone from this machine.
  const local = f.readJson(f.localPath)
  assert.deepEqual(local.groups.map(entry => entry.id), ['from-project'])
  assert.deepEqual(local.sessionPrompts, { 's-shared': 'Project prompt' })
  // The project file itself is left as written until something changes.
  assert.equal(readFileSync(join(f.projectA, '.dsh', 'dsh-workspace-magic', 'groups', 'from-project.json'), 'utf8')
    .includes('ws-elsewhere'), false)

  await store.write(document2 => ({
    ...document2,
    groups: document2.groups.map(entry => ({ ...entry, name: 'Edited' })),
  }))
  assert.equal(f.readJson(join(f.projectA, '.dsh', 'dsh-workspace-magic', 'groups', 'from-project.json')).name, 'Edited')
  const documentAgain = await store.read()
  assert.equal(documentAgain.groups[0].workspaceId, 'ws-a', 'the read rebinds the file to this Workspace')
})

test('a legacy single-file project migrates immediately and recovers Sessions locally', async () => {
  const f = fixture()
  const legacy = join(f.projectA, '.dsh', 'dsh-workspace-magic', 'groups.json')
  mkdirSync(join(f.projectA, '.dsh', 'dsh-workspace-magic'), { recursive: true })
  writeFileSync(legacy, JSON.stringify({
    version: 4,
    groups: [group('from-legacy', 'ws-elsewhere', ['s-legacy'])],
    sessionPrompts: { 's-legacy': 'Legacy prompt' },
    executions: [execution('legacy-exec', 'ws-elsewhere')],
  }))
  const store = new WorkspaceStore(f.localPath)
  assert.equal(await store.inspectWorkspace('ws-a', f.projectA), true)
  assert.deepEqual((await store.read()).groups.map(entry => entry.id), ['from-legacy'])
  assert.deepEqual((await store.read()).groups[0].sessionIds, ['s-legacy'])
  assert.deepEqual((await store.read()).sessionPrompts, { 's-legacy': 'Legacy prompt' })
  assert.equal(existsSync(legacy), false, 'the legacy file is removed on adoption')

  await store.write(document => ({
    ...document,
    groups: document.groups.map(entry => ({ ...entry, name: 'Migrated' })),
  }))
  const project = await readProject(f.projectA)
  assert.equal(project.groups[0].name, 'Migrated')
  assert.deepEqual(project.sessionPrompts, {})
  assert.deepEqual(project.executions.map(entry => entry.id), ['legacy-exec'])
})

test('a Workspace without a project document is unchecked, and a missing directory is tolerated', async () => {
  const f = fixture()
  f.writeLocal(twoWorkspaces)
  const store = new WorkspaceStore(f.localPath)
  assert.equal(await store.inspectWorkspace('ws-a', f.projectA), false)
  assert.equal(await store.inspectWorkspace('ws-b', join(f.root, 'gone')), false)
  assert.equal(await store.inspectWorkspace('ws-c', undefined), false)
  assert.deepEqual(store.projectWorkspaces(), [])
})

test('a corrupt project file is reported instead of silently replacing its data', async () => {
  const f = fixture()
  f.writeLocal(twoWorkspaces)
  mkdirSync(join(f.projectA, '.dsh', 'dsh-workspace-magic'), { recursive: true })
  // A directory where the file belongs makes the read fail for a reason other than ENOENT.
  mkdirSync(projectStorePath(f.projectA))
  const store = new WorkspaceStore(f.localPath)
  await assert.rejects(store.inspectWorkspace('ws-a', f.projectA))
  assert.deepEqual(store.projectWorkspaces(), [], 'nothing was adopted')
  const document = await store.read()
  assert.equal(document.groups.length, 3, 'local data is untouched')
})

test('several Workspaces can be project-backed at once and move independently', async () => {
  const f = fixture()
  f.writeLocal(twoWorkspaces)
  const store = new WorkspaceStore(f.localPath)
  await store.setPersistence('ws-a', f.projectA, true)
  await store.setPersistence('ws-b', f.projectB, true)
  assert.deepEqual(store.projectWorkspaces(), ['ws-a', 'ws-b'])
  assert.deepEqual(f.readJson(f.localPath).groups.map(entry => entry.id), ['a-root', 'a-child', 'b-root'])
  assert.deepEqual(f.readJson(f.localPath).sessionPrompts, { 's-a2': 'A prompt', 's-b1': 'B prompt' })

  await store.setPersistence('ws-a', f.projectA, false)
  assert.deepEqual(store.projectWorkspaces(), ['ws-b'])
  assert.deepEqual(f.readJson(f.localPath).groups.map(entry => entry.id), ['a-root', 'a-child', 'b-root'])
  assert.deepEqual((await readProject(f.projectB)).groups.map(entry => entry.id), ['b-root'])
  const document = await store.read()
  assert.equal(document.groups.length, 3)
})

test('re-enabling an already enabled Workspace changes nothing', async () => {
  const f = fixture()
  f.writeLocal(twoWorkspaces)
  const store = new WorkspaceStore(f.localPath)
  await store.setPersistence('ws-a', f.projectA, true)
  const before = treeOf(join(f.projectA, '.dsh', 'dsh-workspace-magic'))
  await store.setPersistence('ws-a', f.projectA, true)
  await store.setPersistence('ws-b', f.projectB, false)
  assert.deepEqual(treeOf(join(f.projectA, '.dsh', 'dsh-workspace-magic')), before)
})

test('a prompt snapshot stays local after its Session left every group', async () => {
  const f = fixture()
  f.writeLocal(twoWorkspaces)
  const store = new WorkspaceStore(f.localPath)
  const document = await store.read()
  // Remove s-a2 from its group; the snapshot must stay for the Session's life.
  await store.write(current => ({
    ...current,
    groups: current.groups.map(entry => (entry.id === 'a-child' ? { ...entry, sessionIds: [] } : entry)),
  }))
  await store.setPersistence('ws-a', f.projectA, true)
  const project = await readProject(f.projectA)
  assert.deepEqual(project.sessionPrompts, {})
  assert.deepEqual(f.readJson(f.localPath).sessionPrompts, { 's-a2': 'A prompt', 's-b1': 'B prompt' })
  assert.equal(document.groups.length, 3)
})

test('warmSync exposes local data before any await, then projects join after inspection', async () => {
  const f = fixture()
  f.writeLocal(twoWorkspaces)
  mkdirSync(join(f.projectA, '.dsh', 'dsh-workspace-magic'), { recursive: true })
  writeFileSync(projectStorePath(f.projectA), JSON.stringify({
    version: 4, groups: [group('p', 'ws-old')], sessionPrompts: {}, executions: [],
  }))
  const store = new WorkspaceStore(f.localPath)
  store.warmSync()
  assert.deepEqual(store.snapshot().sessionPrompts, { 's-a2': 'A prompt', 's-b1': 'B prompt' })
  await store.inspectWorkspace('ws-a', f.projectA)
  assert.deepEqual(store.snapshot().groups.map(entry => entry.id), ['b-root', 'p'])
  assert.deepEqual(store.snapshot().sessionPrompts, { 's-a2': 'A prompt', 's-b1': 'B prompt' })
})

test('Session membership, order, and snapshots survive repeated persistence switches unchanged', async () => {
  const f = fixture()
  f.writeLocal(twoWorkspaces)
  const store = new WorkspaceStore(f.localPath)
  await store.setPersistence('ws-a', f.projectA, true)
  const beforeProject = treeOf(join(f.projectA, '.dsh', 'dsh-workspace-magic'))
  await store.write(document => ({
    ...document,
    groups: document.groups.map(entry => (entry.id === 'a-root'
      ? { ...entry, sessionIds: ['s-new', ...entry.sessionIds] }
      : entry)),
    sessionPrompts: { ...document.sessionPrompts, 's-new': 'Private prompt', orphan: 'Orphan prompt' },
  }))
  assert.deepEqual(treeOf(join(f.projectA, '.dsh', 'dsh-workspace-magic')), beforeProject,
    'a Session-only mutation does not rewrite shared project records')
  const local = f.readJson(f.localPath)
  assert.deepEqual(local.groups.find(entry => entry.id === 'a-root').sessionIds, ['s-new', 's-a1'])
  assert.equal(local.sessionPrompts.orphan, 'Orphan prompt')
  await store.setPersistence('ws-a', f.projectA, false)
  assert.deepEqual(f.readJson(f.localPath), local)
  await store.setPersistence('ws-a', f.projectA, true)
  assert.deepEqual(f.readJson(f.localPath), local)
  assert.deepEqual((await store.read()).sessionPrompts, local.sessionPrompts)
})

test('adopting project groups preserves machine Session state and recovers only missing legacy records', async () => {
  const f = fixture()
  f.writeLocal({
    version: 4,
    groups: [group('shared', 'ws-a', ['local-first', 'both']), group('stale-only', 'ws-a', ['removed-group'])],
    sessionPrompts: { both: 'Machine wins', local: 'Local only', 'removed-group': 'Keep orphan' },
    executions: [],
  })
  await new ProjectStore(f.projectA).replace({
    version: 4,
    groups: [group('shared', 'old-workspace')],
    sessionPrompts: {},
    executions: [],
  })
  const sessions = join(f.projectA, '.dsh', 'dsh-workspace-magic', 'sessions')
  mkdirSync(sessions, { recursive: true })
  for (const [id, prompt] of [['both', 'Project loses'], ['legacy-first', 'Recovered']]) {
    writeFileSync(join(sessions, `${id}.json`), JSON.stringify({ id, groupId: 'shared', order: 1024, prompt }))
  }
  writeFileSync(join(sessions, 'removed-group.json'), JSON.stringify({
    id: 'removed-group', groupId: 'stale-only', order: 1024, prompt: 'Do not overwrite',
  }))
  const store = new WorkspaceStore(f.localPath)
  await store.inspectWorkspace('ws-a', f.projectA)
  const document = await store.read()
  assert.deepEqual(document.groups.map(entry => entry.id), ['shared'])
  assert.deepEqual(document.groups[0].sessionIds, ['local-first', 'both', 'legacy-first'])
  assert.deepEqual(document.sessionPrompts, {
    both: 'Machine wins', local: 'Local only', 'removed-group': 'Keep orphan', 'legacy-first': 'Recovered',
  })
  const local = f.readJson(f.localPath)
  assert.equal(local.groups.length, 1)
  assert.deepEqual(local.sessionPrompts, document.sessionPrompts)
  assert.equal(existsSync(join(f.projectA, '.dsh', 'dsh-workspace-magic', 'sessions')), false)
  assert.equal(existsSync(projectStorePath(f.projectA)), false)
})

test('invalid legacy JSON is not treated as an empty project and erased', async () => {
  const f = fixture()
  f.writeLocal(twoWorkspaces)
  const legacy = projectStorePath(f.projectA)
  mkdirSync(join(legacy, '..'), { recursive: true })
  writeFileSync(legacy, '{broken')
  const store = new WorkspaceStore(f.localPath)
  await assert.rejects(store.inspectWorkspace('ws-a', f.projectA))
  assert.equal(readFileSync(legacy, 'utf8'), '{broken')
  assert.deepEqual(f.readJson(f.localPath), twoWorkspaces)
})

test('a restored sessions folder is self-healed on every later inspection', async () => {
  const f = fixture()
  f.writeLocal(twoWorkspaces)
  const store = new WorkspaceStore(f.localPath)
  await store.setPersistence('ws-a', f.projectA, true)
  const sessions = join(f.projectA, '.dsh', 'dsh-workspace-magic', 'sessions')
  mkdirSync(sessions, { recursive: true })
  writeFileSync(join(sessions, 'restored.json'), JSON.stringify({
    id: 'restored', groupId: 'a-root', order: 1, prompt: 'Recovered after restore',
  }))
  const localBefore = f.readJson(f.localPath)
  assert.equal(await store.inspectWorkspace('ws-a', f.projectA), true)
  assert.equal(existsSync(sessions), false)
  const local = f.readJson(f.localPath)
  assert.equal(local.sessionPrompts.restored, 'Recovered after restore')
  assert.deepEqual(local.groups.find(entry => entry.id === 'a-root').sessionIds,
    [...localBefore.groups.find(entry => entry.id === 'a-root').sessionIds, 'restored'])
  assert.deepEqual(local.sessionPrompts['s-a2'], 'A prompt', 'existing local Session data is preserved')
})

test('a mixed split and legacy store recovers legacy Sessions before deleting the old file', async () => {
  const f = fixture()
  f.writeLocal(twoWorkspaces)
  await new ProjectStore(f.projectA).replace({
    version: 4,
    groups: [group('from-project', 'ws-old')],
    sessionPrompts: {},
    executions: [],
  })
  const legacy = projectStorePath(f.projectA)
  writeFileSync(legacy, JSON.stringify({
    version: 4,
    groups: [group('from-project', 'ws-old', ['legacy-session'])],
    sessionPrompts: { 'legacy-session': 'Legacy prompt', orphan: 'Orphan prompt' },
    executions: [],
  }))
  const store = new WorkspaceStore(f.localPath)
  await store.inspectWorkspace('ws-a', f.projectA)
  const document = await store.read()
  assert.deepEqual(document.groups.find(entry => entry.id === 'from-project').sessionIds, ['legacy-session'])
  assert.equal(document.sessionPrompts['legacy-session'], 'Legacy prompt')
  assert.equal(document.sessionPrompts.orphan, 'Orphan prompt')
  assert.equal(existsSync(legacy), false)
  const local = f.readJson(f.localPath)
  assert.equal(local.sessionPrompts['legacy-session'], 'Legacy prompt')
  await store.write(current => ({
    ...current,
    groups: current.groups.map(entry => (entry.id === 'from-project' ? { ...entry, name: 'Renamed' } : entry)),
  }))
  assert.equal(f.readJson(f.localPath).sessionPrompts['legacy-session'], 'Legacy prompt')
})
