import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { WorkspaceStore, projectStorePath } from '../src/store.js'

// A Workspace is stored in exactly one place: the machine document, or
// `<workspace>/.dsh/dsh-workspace-magic/groups.json` once the user turns on
// project persistence. Exercise the moves on real temporary directories.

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

test('turning persistence on moves only that Workspace into its project', async () => {
  const f = fixture()
  f.writeLocal(twoWorkspaces)
  const store = new WorkspaceStore(f.localPath)
  await store.setPersistence('ws-a', f.projectA, true)

  const project = f.readJson(projectStorePath(f.projectA))
  assert.deepEqual(project.groups.map(entry => entry.id), ['a-root', 'a-child'])
  assert.deepEqual(project.executions.map(entry => entry.id), ['a-exec', 'a-group-exec'])
  assert.deepEqual(project.sessionPrompts, { 's-a2': 'A prompt' })
  assert.equal(project.groups[1].parentId, 'a-root', 'nesting survives the move')

  const local = f.readJson(f.localPath)
  assert.deepEqual(local.groups.map(entry => entry.id), ['b-root'])
  assert.deepEqual(local.executions.map(entry => entry.id), ['b-exec'])
  assert.deepEqual(local.sessionPrompts, { 's-b1': 'B prompt' })
  assert.deepEqual(store.projectWorkspaces(), ['ws-a'])

  // The logical document still shows everything.
  const document = await store.read()
  assert.equal(document.groups.length, 3)
  assert.equal(document.executions.length, 3)
  assert.deepEqual(document.sessionPrompts, { 's-a2': 'A prompt', 's-b1': 'B prompt' })
})

test('edits after enabling land in the project file only', async () => {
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

  const project = f.readJson(projectStorePath(f.projectA))
  assert.equal(project.groups[0].name, 'Renamed')
  assert.deepEqual(project.groups[0].sessionIds, ['s-new', 's-a1'])
  assert.deepEqual(project.executions.map(entry => entry.id), ['a-exec', 'a-group-exec', 'a-new'])
  assert.equal(project.sessionPrompts['s-new'], 'New prompt')

  const local = f.readJson(f.localPath)
  assert.equal(local.groups[0].name, 'Other')
  assert.equal(local.groups[0].id, 'b-root')
  assert.equal(local.sessionPrompts['s-new'], undefined, 'the project Workspace\'s new snapshot stays out of the machine document')
  assert.deepEqual(local.executions.map(entry => entry.id), ['b-exec'])
  assert.equal(localBefore.groups[0].id, 'b-root')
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

test('a Workspace added on a directory that already carries a project document starts checked', async () => {
  const f = fixture()
  // A colleague's or a previous machine's file, written under their Workspace id.
  const stale = join(f.projectA, '.dsh', 'dsh-workspace-magic', 'groups.json')
  mkdirSync(join(f.projectA, '.dsh', 'dsh-workspace-magic'), { recursive: true })
  writeFileSync(stale, JSON.stringify({
    version: 4,
    groups: [group('from-project', 'ws-elsewhere', ['s-shared'])],
    sessionPrompts: { 's-shared': 'Project prompt' },
    executions: [execution('from-project', 'ws-elsewhere')],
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
  // The superseded local copy is gone from this machine.
  const local = f.readJson(f.localPath)
  assert.deepEqual(local.groups, [])
  // The project file itself is left as written until something changes.
  assert.deepEqual(f.readJson(stale).groups.map(entry => entry.workspaceId), ['ws-elsewhere'])

  await store.write(document2 => ({
    ...document2,
    groups: document2.groups.map(entry => ({ ...entry, name: 'Edited' })),
  }))
  assert.equal(f.readJson(stale).groups[0].name, 'Edited')
  assert.equal(f.readJson(stale).groups[0].workspaceId, 'ws-a', 'the first write rebinds the file to this Workspace')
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
  assert.deepEqual(f.readJson(f.localPath).groups, [])
  assert.deepEqual(f.readJson(f.localPath).sessionPrompts, {})

  await store.setPersistence('ws-a', f.projectA, false)
  assert.deepEqual(store.projectWorkspaces(), ['ws-b'])
  assert.deepEqual(f.readJson(f.localPath).groups.map(entry => entry.id), ['a-root', 'a-child'])
  assert.deepEqual(f.readJson(projectStorePath(f.projectB)).groups.map(entry => entry.id), ['b-root'])
  const document = await store.read()
  assert.equal(document.groups.length, 3)
})

test('re-enabling an already enabled Workspace changes nothing', async () => {
  const f = fixture()
  f.writeLocal(twoWorkspaces)
  const store = new WorkspaceStore(f.localPath)
  await store.setPersistence('ws-a', f.projectA, true)
  const before = readFileSync(projectStorePath(f.projectA), 'utf8')
  await store.setPersistence('ws-a', f.projectA, true)
  await store.setPersistence('ws-b', f.projectB, false)
  assert.equal(readFileSync(projectStorePath(f.projectA), 'utf8'), before)
})

test('a prompt snapshot follows its Workspace after the Session left every group', async () => {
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
  const project = f.readJson(projectStorePath(f.projectA))
  assert.deepEqual(project.sessionPrompts, { 's-a2': 'A prompt' })
  assert.deepEqual(f.readJson(f.localPath).sessionPrompts, { 's-b1': 'B prompt' })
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
  assert.deepEqual(store.snapshot().sessionPrompts, { 's-b1': 'B prompt' })
})
