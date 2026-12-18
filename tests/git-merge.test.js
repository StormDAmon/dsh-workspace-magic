import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { cpSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { ProjectStore, projectRecordPath, projectStoreDirectory } from '../src/store.js'

// Project persistence is meant to be committed. Two people editing the same
// Workspace must be able to let Git merge their branches without conflicts, so
// the store keeps one record per file, one field per line separated by a blank
// line, and sibling order as an explicit token. These tests simulate two
// branches and run Git's own three-way merge over the files they changed.

const group = (id, workspaceId, extra = {}) => ({
  id, workspaceId, name: id, prompt: '', directory: '', sessionIds: [], createdAt: 1, expanded: true,
  ...extra,
})

/** Write one document into a fresh project store. */
async function writeDocument(workspacePath, document) {
  await new ProjectStore(workspacePath).replace(document)
}

/** Copy a directory tree, standing in for a branch checkout. */
function branch(source, target) {
  cpSync(source, target, { recursive: true })
}

/** Files under one directory, relative path → text, for minimal-diff checks. */
function tree(directory) {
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

/** Whether `git merge-file` can be executed here. */
function hasGitMergeFile() {
  try {
    execFileSync('git', ['--version'], { stdio: 'ignore' })
    return true
  } catch {
    return false
  }
}

/** Git three-way merge three texts; returns { clean, text }. */
function mergeFile(base, left, right) {
  const directory = mkdtempSync(join(tmpdir(), 'wsm-merge-file-'))
  const paths = [join(directory, 'base'), join(directory, 'left'), join(directory, 'right')]
  writeFileSync(paths[0], base)
  writeFileSync(paths[1], left)
  writeFileSync(paths[2], right)
  try {
    const text = execFileSync('git', ['merge-file', '-p', paths[1], paths[0], paths[2]], { encoding: 'utf8' })
    return { clean: true, text }
  } catch (error) {
    if (error?.status === 1) return { clean: false, text: String(error.stdout ?? '') }
    throw error
  }
}

/** Read the record at one path as JSON. */
function readRecord(workspacePath, kind, id) {
  return JSON.parse(readFileSync(projectRecordPath(workspacePath, kind, id), 'utf8'))
}

/** A base project with one group, one execution, and one Session. */
async function seed(root, tag) {
  const workspace = join(root, tag)
  await writeDocument(workspace, {
    version: 4,
    groups: [group('g1', 'ws-1', { name: 'Original', prompt: 'original prompt', sessionIds: ['s-base'] })],
    executions: [{
      id: 'e1', workspaceId: 'ws-1', name: 'Build', command: 'npm run build', cwd: '/repo', mode: 'background', createdAt: 1,
    }],
    sessionPrompts: { 's-base': 'Base prompt' },
  })
  return workspace
}

test('two people editing different fields of one group merge without conflicts', async (t) => {
  if (!hasGitMergeFile()) return t.skip('git is not available')
  const root = mkdtempSync(join(tmpdir(), 'wsm-git-merge-'))
  const base = await seed(root, 'base')
  const left = join(root, 'left')
  const right = join(root, 'right')
  branch(base, left)
  branch(base, right)

  // Branch A renames the group; branch B rewrites its prompt. Both edits touch
  // the same record file but different fields.
  const baseDocument = await new ProjectStore(base).read()
  await new ProjectStore(left).replace({
    ...baseDocument,
    groups: baseDocument.groups.map(entry => (entry.id === 'g1' ? { ...entry, name: 'Renamed' } : entry)),
  })
  await new ProjectStore(right).replace({
    ...baseDocument,
    groups: baseDocument.groups.map(entry => (entry.id === 'g1' ? { ...entry, prompt: 'rewritten prompt' } : entry)),
  })

  assert.deepEqual(
    Object.keys(tree(projectStoreDirectory(left))).sort(),
    Object.keys(tree(projectStoreDirectory(base))).sort(),
    'a field edit adds and removes no files',
  )
  assert.equal(
    readFileSync(projectRecordPath(left, 'groups', 'g1'), 'utf8'),
    readFileSync(projectRecordPath(base, 'groups', 'g1'), 'utf8').replace('"Original"', '"Renamed"'),
    'only the edited field changed in the group file',
  )

  const merged = mergeFile(
    readFileSync(projectRecordPath(base, 'groups', 'g1'), 'utf8'),
    readFileSync(projectRecordPath(left, 'groups', 'g1'), 'utf8'),
    readFileSync(projectRecordPath(right, 'groups', 'g1'), 'utf8'),
  )
  assert.equal(merged.clean, true, 'different fields of the same record are separate merge hunks')
  assert.doesNotMatch(merged.text, /^<<<<<<<|^=======|^>>>>>>>/m)
  const record = JSON.parse(merged.text)
  assert.equal(record.name, 'Renamed')
  assert.equal(record.prompt, 'rewritten prompt')
  assert.equal(record.order, 1024, 'ordering is untouched by a field edit')
})

test('Sessions never become project records or Git merge inputs', async (t) => {
  if (!hasGitMergeFile()) return t.skip('git is not available')
  const root = mkdtempSync(join(tmpdir(), 'wsm-git-sessions-'))
  const base = await seed(root, 'base')
  const left = join(root, 'left')
  const right = join(root, 'right')
  branch(base, left)
  branch(base, right)
  const baseDocument = await new ProjectStore(base).read()

  // Both branches try to add a Session at the top of g1. ProjectStore strips
  // membership and prompts, so no private Session data reaches the project.
  await new ProjectStore(left).replace({
    ...baseDocument,
    groups: baseDocument.groups.map(entry => (entry.id === 'g1' ? { ...entry, sessionIds: ['s-left', ...entry.sessionIds] } : entry)),
  })
  await new ProjectStore(right).replace({
    ...baseDocument,
    groups: baseDocument.groups.map(entry => (entry.id === 'g1' ? { ...entry, sessionIds: ['s-right', ...entry.sessionIds] } : entry)),
  })

  const groupFile = readFileSync(projectRecordPath(base, 'groups', 'g1'), 'utf8')
  assert.equal(readFileSync(projectRecordPath(left, 'groups', 'g1'), 'utf8'), groupFile,
    'adding a Session does not rewrite the group record')
  assert.equal(readFileSync(projectRecordPath(right, 'groups', 'g1'), 'utf8'), groupFile)

  assert.deepEqual(tree(projectStoreDirectory(left)), tree(projectStoreDirectory(base)))
  assert.deepEqual(tree(projectStoreDirectory(right)), tree(projectStoreDirectory(base)))
  for (const workspace of [base, left, right]) {
    const document = await new ProjectStore(workspace).read()
    assert.deepEqual(document.groups[0].sessionIds, [])
    assert.deepEqual(document.sessionPrompts, {})
    assert.deepEqual(Object.keys(tree(projectStoreDirectory(workspace))).sort(), [
      'executions/e1.json', 'groups/g1.json', 'manifest.json',
    ])
  }
})

test('group expanded state never becomes a project record', async () => {
  const root = mkdtempSync(join(tmpdir(), 'wsm-expanded-local-'))
  const workspace = await seed(root, 'workspace')
  const store = new ProjectStore(workspace)
  const document = await store.read()
  const before = tree(projectStoreDirectory(workspace))
  await store.replace({
    ...document,
    groups: document.groups.map(entry => ({ ...entry, expanded: false })),
  })
  assert.deepEqual(tree(projectStoreDirectory(workspace)), before)
  assert.equal(Object.hasOwn(readRecord(workspace, 'groups', 'g1'), 'expanded'), false)

  // A record written by the previous version loses the field on its next save.
  const path = projectRecordPath(workspace, 'groups', 'g1')
  writeFileSync(path, readFileSync(path, 'utf8').replace('  "order":', '  "expanded": true,\n\n  "order":'))
  const legacy = new ProjectStore(workspace)
  await legacy.replace(await legacy.read())
  assert.equal(Object.hasOwn(readRecord(workspace, 'groups', 'g1'), 'expanded'), false)
})

test('a new group on each branch adds separate files that merge without conflicts', async (t) => {
  if (!hasGitMergeFile()) return t.skip('git is not available')
  const root = mkdtempSync(join(tmpdir(), 'wsm-git-groups-'))
  const base = await seed(root, 'base')
  const left = join(root, 'left')
  const right = join(root, 'right')
  branch(base, left)
  branch(base, right)

  const leftDocument = await new ProjectStore(left).read()
  const rightDocument = await new ProjectStore(right).read()
  await new ProjectStore(left).replace({
    ...leftDocument,
    groups: [...leftDocument.groups, group('g-left', 'ws-1', { name: 'Left group' })],
  })
  await new ProjectStore(right).replace({
    ...rightDocument,
    groups: [...rightDocument.groups, group('g-right', 'ws-1', { name: 'Right group' })],
  })

  // Both new groups are their own files; nothing existing was rewritten, so
  // Git sees two unrelated additions and merges them cleanly.
  const baseTree = tree(projectStoreDirectory(base))
  const leftTree = tree(projectStoreDirectory(left))
  const rightTree = tree(projectStoreDirectory(right))
  const changedLeft = Object.keys(leftTree).filter(name => leftTree[name] !== baseTree[name])
  const changedRight = Object.keys(rightTree).filter(name => rightTree[name] !== baseTree[name])
  assert.deepEqual(changedLeft.sort(), ['groups/g-left.json'])
  assert.deepEqual(changedRight.sort(), ['groups/g-right.json'])

  // Both branches assigned the same token after the only existing group. The
  // merged store still loads both; same-token siblings order by id.
  const merged = join(root, 'merged')
  branch(base, merged)
  cpSync(projectRecordPath(left, 'groups', 'g-left'), projectRecordPath(merged, 'groups', 'g-left'))
  cpSync(projectRecordPath(right, 'groups', 'g-right'), projectRecordPath(merged, 'groups', 'g-right'))
  const document = await new ProjectStore(merged).read()
  assert.deepEqual(document.groups.map(entry => entry.id), ['g1', 'g-left', 'g-right'])
})

test('editing one group does not rewrite any other record file', async () => {
  const root = mkdtempSync(join(tmpdir(), 'wsm-minimal-diff-'))
  const workspace = await seed(root, 'workspace')
  const before = tree(projectStoreDirectory(workspace))

  const document = await new ProjectStore(workspace).read()
  await new ProjectStore(workspace).replace({
    ...document,
    groups: document.groups.map(entry => (entry.id === 'g1' ? { ...entry, prompt: 'New prompt' } : entry)),
  })
  const after = tree(projectStoreDirectory(workspace))

  assert.deepEqual(Object.keys(after).sort(), Object.keys(before).sort())
  assert.deepEqual(
    Object.keys(after).filter(name => after[name] !== before[name]),
    ['groups/g1.json'],
  )
})

test('moving a group rewrites only one record and leaves the rest byte-identical', async () => {
  const root = mkdtempSync(join(tmpdir(), 'wsm-order-'))
  const workspace = join(root, 'workspace')
  await writeDocument(workspace, {
    version: 4,
    groups: [
      group('g1', 'ws-1', { name: 'One' }),
      group('g2', 'ws-1', { name: 'Two' }),
      group('g3', 'ws-1', { name: 'Three' }),
    ],
    executions: [],
    sessionPrompts: {},
  })
  const before = tree(projectStoreDirectory(workspace))

  // Move g3 between g1 and g2 (the UI's moveGroup result). One record takes a
  // new order token; the others stay byte-identical, so a reorder produces a
  // one-file diff rather than rewriting every sibling.
  const document = await new ProjectStore(workspace).read()
  await new ProjectStore(workspace).replace({
    ...document,
    groups: [document.groups[0], document.groups[2], document.groups[1]],
  })
  const after = tree(projectStoreDirectory(workspace))
  const changed = Object.keys(after).filter(name => after[name] !== before[name])
  assert.equal(changed.length, 1, 'a reorder touches one record, not the whole sibling set')
  assert.match(changed[0], /^groups\/g[123]\.json$/)

  const loaded = await new ProjectStore(workspace).read()
  assert.deepEqual(loaded.groups.map(entry => entry.id), ['g1', 'g3', 'g2'])
})

test('a record file puts one field per line with blank-line separation between fields', async () => {
  const root = mkdtempSync(join(tmpdir(), 'wsm-format-'))
  const workspace = await seed(root, 'workspace')
  const text = readFileSync(projectRecordPath(workspace, 'groups', 'g1'), 'utf8')
  assert.deepEqual(JSON.parse(text).id, 'g1')
  const lines = text.split('\n')
  assert.equal(lines[0], '{')
  assert.equal(lines[lines.length - 2], '}')
  // Fields sit on their own line, separated by a blank line, so Git's
  // three-line context around two different fields does not overlap. The
  // execution's command and cwd are adjacent fields in key order, which is the
  // tightest case.
  const executionText = readFileSync(projectRecordPath(workspace, 'executions', 'e1'), 'utf8')
  const keys = Object.keys(JSON.parse(executionText))
  const commandIndex = keys.indexOf('command')
  assert.equal(keys[commandIndex + 1], 'cwd')
  assert.match(executionText, /"command": "npm run build",\n\n {2}"cwd": "\/repo"/)
})
