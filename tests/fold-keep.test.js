import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import vm from 'node:vm'

// A folded group list used to hide every inactive Session, so a group with
// no running / awaiting / recently updated / selected Session collapsed to
// nothing. The keep-rule is a pure function in the browser bundle; exercise
// it without emulating React or a browser DOM.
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
const kept = (sessionIds, foldsAway, blank = () => false) => [...keptFoldedRows(sessionIds, foldsAway, blank)]

test('a list with no active Session keeps the leading rows instead of folding to nothing', () => {
  const all = ids(10)
  assert.equal(KEEP, 2)
  assert.deepEqual(kept(all, allInactive), ['s1', 's2'])
})

test('a list with no active Session and only a few rows keeps all of them', () => {
  assert.deepEqual(kept([], allInactive), [])
  assert.deepEqual(kept(['s1'], allInactive), ['s1'])
  assert.deepEqual(kept(['s1', 's2'], allInactive), ['s1', 's2'])
  assert.deepEqual(kept(['s1', 's2', 's3'], allInactive), ['s1', 's2'])
})

test('a list with an active Session keeps exactly the active rows and folds every inactive one', () => {
  const all = ids(10)
  const active = new Set(['s3', 's8'])
  assert.deepEqual(kept(all, id => !active.has(id)), ['s3', 's8'])
})

test('kept rows follow the list order, not the active order', () => {
  const all = ids(6)
  const active = new Set(['s5', 's2'])
  assert.deepEqual(kept(all, id => !active.has(id)), ['s2', 's5'])
})

test('blank drafts never count as the kept inactive rows and never block the keep', () => {
  const all = ['blank1', 's1', 'blank2', 's2', 's3', 's4']
  const blank = id => id.startsWith('blank')
  // Two blanks plus two real inactive rows survive; the blanks do not use up
  // the keep quota, so the two most recent real rows are still shown.
  assert.deepEqual(kept(all, allInactive, blank), ['s1', 's2'])
})

test('a blank draft alone is not an active row: inactive siblings are still kept', () => {
  const all = ['blank', 's1', 's2', 's3']
  const blank = id => id === 'blank'
  assert.deepEqual(kept(all, allInactive, blank), ['s1', 's2'])
})

test('an active Session wins over the keep rule: no inactive row is kept beside it', () => {
  const all = ids(10)
  const active = new Set(['s7'])
  assert.deepEqual(kept(all, id => !active.has(id)), ['s7'])
})
