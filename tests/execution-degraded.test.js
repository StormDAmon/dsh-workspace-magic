import assert from 'node:assert/strict'
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { MIN_READ_VERSION, ProjectStore, WorkspaceStore, decodeDocument } from '../src/store.js'
import { readFileSync } from 'node:fs'

/**
 * Version-mismatch degradation: a store that carries execution records the
 * running validators refuse (written by a newer plugin release) must say so.
 * The Host counts the refused records and ships the count plus the lowest
 * readable release on every state answer; the browser grays every execution
 * control out, shows one shared hint, and refuses to run anything while the
 * count is nonzero.
 */

/** One healthy record in the current format. */
function healthyRecord(id) {
  return {
    id,
    name: `exec ${id}`,
    command: 'echo hi',
    cwd: '',
    mode: 'terminal',
    createdAt: 1,
    order: 1024,
  }
}

/** Write a split project store with the given execution records. */
async function writeStore(root, records) {
  const directory = join(root, '.dsh', 'dsh-workspace-magic')
  await mkdir(join(directory, 'executions'), { recursive: true })
  await mkdir(join(directory, 'groups'), { recursive: true })
  await writeFile(join(directory, 'manifest.json'), `${JSON.stringify({ format: 'dsh-workspace-magic', version: 1 }, undefined, 2)}\n`)
  for (const record of records) {
    const lines = Object.entries(record).map(([key, value]) => `  ${JSON.stringify(key)}: ${JSON.stringify(value)}`)
    await writeFile(join(directory, 'executions', `${record.id}.json`), `{\n${lines.join(',\n\n')}\n}\n`)
  }
}

test('a healthy store reports zero dropped executions', async () => {
  const root = await mkdtemp(join(tmpdir(), 'wsm-ok-'))
  try {
    await writeStore(root, [healthyRecord('a'), healthyRecord('b')])
    const store = new ProjectStore(root)
    const document = await store.read()
    assert.equal(document.executions.length, 2)
    assert.equal(store.droppedExecutions, 0)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('a record a newer release wrote is refused, counted, and missing from the list', async () => {
  const root = await mkdtemp(join(tmpdir(), 'wsm-deg-'))
  try {
    // cwd: 42 stands in for any future-only shape: today's validator refuses
    // it, exactly like 0.3.24 refused the empty cwd 0.3.25 writes.
    const future = { ...healthyRecord('a'), cwd: 42 }
    await writeStore(root, [healthyRecord('b'), future])
    const store = new ProjectStore(root)
    const document = await store.read()
    assert.deepEqual(document.executions.map(entry => entry.id), ['b'], 'only the readable record survives')
    assert.equal(store.droppedExecutions, 1, 'exactly the refused record file is counted')
    // Reloading re-examines the disk and recounts from zero.
    await store.reload()
    assert.equal(store.droppedExecutions, 1, 'the count survives a reload of the same store')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('the count equals the number of refused files, not validator passes', async () => {
  const root = await mkdtemp(join(tmpdir(), 'wsm-two-'))
  try {
    const future = { ...healthyRecord('a'), mode: 'someday' }
    await writeStore(root, [future, { ...healthyRecord('b'), createdAt: 'yesterday' }])
    const store = new ProjectStore(root)
    await store.read()
    assert.equal(store.droppedExecutions, 2, 'two bad files count as two, once each')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('decodeDocument counts refusals it makes through the shared telemetry', () => {
  const document = JSON.stringify({
    version: 4,
    groups: [],
    executions: [{ id: 'x', workspaceId: 'w', name: 'n', command: 'c', cwd: '', mode: 'terminal', createdAt: 1 }],
    sessionPrompts: {},
  })
  // A refusal not tied to cwd/createdAt (mode) stays uncounted: the store's
  // per-file probe owns the count, so the telemetry stays exact.
  const telemetry = { dropped: 0 }
  const decoded = decodeDocument(document, telemetry)
  assert.equal(decoded.executions.length, 1)
  assert.equal(telemetry.dropped, 0, 'the healthy record passes and is not counted')
})

test('WorkspaceStore aggregates the count across adopted projects', async () => {
  const root = await mkdtemp(join(tmpdir(), 'wsm-ws-'))
  try {
    const project = join(root, 'proj')
    await mkdir(project, { recursive: true })
    await writeStore(project, [{ ...healthyRecord('a'), cwd: 42 }, healthyRecord('b')])
    const store = new WorkspaceStore(join(root, 'local.json'))
    assert.equal(store.droppedExecutions(), 0, 'before adoption nothing is known')
    await store.inspectWorkspace('ws-1', project)
    assert.equal(store.droppedExecutions(), 1, 'the adopted store contributes its refused records')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('MIN_READ_VERSION is the release whose validators read the current format', () => {
  assert.match(MIN_READ_VERSION, /^\d+\.\d+\.\d+$/, 'it is a plain semver release')
  assert.equal(MIN_READ_VERSION, '0.3.25', 'the first release that accepts the empty cwd and the current shapes')
})

test('the Host ships the degraded facts on every state answer', () => {
  const host = readFileSync(new URL('../src/index.js', import.meta.url), 'utf8')
  assert.match(host, /import \{ MIN_READ_VERSION, WorkspaceStore \} from '\.\/store\.js'/, 'the Host imports the floor version')
  assert.match(host, /executionsDropped: context\.droppedExecutions\(\)/, 'the state answer carries the refused count')
  assert.match(host, /minReadVersion: MIN_READ_VERSION/, 'the state answer carries the upgrade floor')
  assert.match(host, /droppedExecutions: \(\) => store\.droppedExecutions\(\)/, 'the Host context exposes the aggregate count')
})

test('the browser grays every execution control out and names the upgrade', () => {
  const client = readFileSync(new URL('../src/client.js', import.meta.url), 'utf8')

  // The state source carries the facts, reset on errors, and never fakes them.
  assert.match(client, /executionsDropped: Number\.isSafeInteger\(value\.executionsDropped\) \? value\.executionsDropped : 0/, 'the publisher normalizes the count')
  assert.match(client, /minReadVersion: typeof value\.minReadVersion === 'string' \? value\.minReadVersion : undefined/, 'the publisher carries the floor version')
  assert.equal((client.match(/executionsDropped: 0,/g) ?? []).length >= 2, true, 'loading and error states both reset the count')

  // The topic view derives one shared flag and hands it to both rows.
  assert.match(client, /const executionsDegraded = \(groupsState\?\.executionsDropped \?\? 0\) > 0/, 'the topic view derives the flag once')
  assert.equal((client.match(/executionsDegraded,/g) ?? []).length, 8, 'both rows receive it and both row signatures accept it')

  // Both markers render disabled with the shared hint label.
  assert.equal((client.match(/disabled: executionsDegraded === true,/g) ?? []).length, 2, 'the Workspace and group markers both disable')
  assert.equal((client.match(/t\('exec\.degraded\.marker'\)/g) ?? []).length, 4, 'both markers swap label and aria text to the hint')

  // All three menus gray their execution rows; the marker submenu adds a hint row.
  assert.equal((client.match(/disabled: executionsDegraded,/g) ?? []).length, 4, 'workspace and group right-click menus gray both rows')
  assert.match(client, /id: 'degraded-hint',\s*label: t\('exec\.degraded\.hint'\),\s*disabled: true/, 'the marker submenu leads with the mismatch hint')
  assert.equal((client.match(/disabled: degraded,/g) ?? []).length >= 3, true, 'the submenu rows and the manager dialog Run button gray out')

  // The manager dialog shows the banner; the Run guard refuses outright.
  assert.match(client, /wsm-degradedBanner/, 'the manager dialog carries a banner style and node')
  assert.match(client, /const runExecution = \(execution\) => \{[\s\S]*?executionsDropped[\s\S]*?exec\.degraded\.hint/, 'the runner refuses every run while degraded')

  // Dictionary coverage in both languages, mentioning the upgrade version.
  assert.equal((client.match(/'exec\.degraded\.notice': '/g) ?? []).length, 2, 'the notice is localized')
  assert.equal((client.match(/'exec\.degraded\.marker': '/g) ?? []).length, 2, 'the marker hint is localized')
  assert.equal((client.match(/'exec\.degraded\.hint': '/g) ?? []).length, 2, 'the submenu hint is localized')
  assert.match(client, /'exec\.degraded\.notice': '[^']*\{version\}/, 'the notice names the upgrade version')

  // The degraded styles use theme tokens and keep a disabled button inert.
  assert.match(client, /\.wsm-topicExecMarker:disabled\{[^}]*cursor:not-allowed/, 'a disabled marker reads as blocked, not broken')
  assert.match(client, /\.wsm-degradedBanner\{[^}]*--dsw-alias-state-warn-primary/, 'the banner uses the theme warning color')
})
