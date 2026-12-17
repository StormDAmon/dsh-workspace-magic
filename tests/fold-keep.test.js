import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import vm from 'node:vm'

// The two-row keep is global to the topic tree, not a per-list allowance.
// Exercise the pure rule without emulating React or a browser DOM.
const client = readFileSync(new URL('../src/client.js', import.meta.url), 'utf8')
const definition = client.match(/^    function keptFoldedRows\([\s\S]*?^    \}$/m)
assert.ok(definition, 'keptFoldedRows remains available in the browser bundle')
const constant = client.match(/^    const TOPIC_SESSION_FOLD_KEEP = (\d+)$/m)
assert.ok(constant, 'TOPIC_SESSION_FOLD_KEEP is declared')
const keptFoldedRows = vm.runInNewContext(`const TOPIC_SESSION_FOLD_KEEP = ${constant[1]}; ${definition[0]}; keptFoldedRows`)

const KEEP = Number(constant[1])
const ids = (n) => Array.from({ length: n }, (_, i) => `s${i + 1}`)
/** `foldsAway` is true for an inactive Session: with every Session idle, all rows fold. */
const allInactive = () => true
const budget = () => ({ remaining: KEEP })
const kept = (sessionIds, foldsAway, keep, blank = () => false) => [
  ...keptFoldedRows(sessionIds, foldsAway, blank, keep),
]

test('several all-inactive lists share exactly one global two-row keep', () => {
  assert.equal(KEEP, 2)
  const keep = budget()
  assert.deepEqual(kept(ids(5), allInactive, keep), ['s1', 's2'])
  assert.equal(keep.remaining, 0)
  assert.deepEqual(kept(ids(5).map(id => `other-${id}`), allInactive, keep), [])
})

test('short lists accumulate until the whole tree has two rows', () => {
  const keep = budget()
  assert.deepEqual(kept([], allInactive, keep), [])
  assert.deepEqual(kept(['s1'], allInactive, keep), ['s1'])
  assert.deepEqual(kept(['s2', 's3'], allInactive, keep), ['s2'])
  assert.deepEqual(kept(['s4'], allInactive, keep), [])
})

test('an active Session consumes a global keep position like an inactive one', () => {
  const keep = budget()
  const active = new Set(['s1'])
  assert.deepEqual(kept(['s1', 's2', 's3'], id => !active.has(id), keep), ['s1', 's2'])
  assert.deepEqual(kept(['other1', 'other2'], allInactive, keep), [])
})

test('active rows beyond the global keep still survive in any later list', () => {
  const keep = budget()
  assert.deepEqual(kept(['s1', 's2', 's3'], allInactive, keep), ['s1', 's2'])
  const active = new Set(['other3'])
  assert.deepEqual(
    kept(['other1', 'other2', 'other3', 'other4'], id => !active.has(id), keep),
    ['other3'],
  )
})

test('blank drafts never count as the kept inactive rows and never block the keep', () => {
  const all = ['blank1', 's1', 'blank2', 's2', 's3', 's4']
  const blank = id => id.startsWith('blank')
  const keep = budget()
  assert.deepEqual(kept(all, allInactive, keep, blank), ['s1', 's2'])
  assert.equal(keep.remaining, 0)
})

test('a later list cannot consume a Session already counted in an earlier list', () => {
  const keep = budget()
  assert.deepEqual(kept(['shared', 's2'], allInactive, keep), ['shared', 's2'])
  assert.deepEqual(kept(['shared', 'other'], allInactive, keep), [])
})

test('each render starts a fresh global budget rather than leaking the last one', () => {
  const firstRender = budget()
  assert.deepEqual(kept(['s1', 's2', 's3'], allInactive, firstRender), ['s1', 's2'])
  const secondRender = budget()
  assert.deepEqual(kept(['s1', 's2', 's3'], allInactive, secondRender), ['s1', 's2'])
})

test('the topic view creates one budget per render and passes it to every list', () => {
  assert.match(client,
    /function TopicView\(props\)[\s\S]*const globalFoldKeep = \{ remaining: TOPIC_SESSION_FOLD_KEEP \}[\s\S]*keptFoldedRows\(visibleIds, foldsAway, isBlank, globalFoldKeep\)/,
    'all group and ungrouped lists share the same tree-wide keep budget')
})
