import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import vm from 'node:vm'

// "Activity first" must treat the selected Session as fold protection only,
// never as an ordering reason: clicking a row keeps every row in place, and
// the selected row leads only when it is active apart from being selected.
// Exercise the real ordering partition without React or a browser DOM.
const client = readFileSync(new URL('../src/client.js', import.meta.url), 'utf8')

test('ordering partitions by activity apart from the selected row', () => {
  const partition = client.match(
    /^      const orderTopicSessionsNow = \(sessionIds\) => \{[\s\S]*?^      \}$/m,
  )
  assert.ok(partition, 'orderTopicSessionsNow remains available in the browser bundle')
  assert.doesNotMatch(partition[0], /activeSessionIds\.has/,
    'the ordering partition must not read the selection-bearing activity set')
  assert.match(partition[0], /otherActiveSessionIds\.has\(sessionId\)/,
    'the ordering partition reads the selection-free activity set')
})

test('the selection-free activity set is the full set minus the selected row', () => {
  const derived = client.match(
    /const otherActiveSessionIds = useMemo\(\(\) => \{[\s\S]*?\}, \[activeSessionIds, currentId\]\)/,
  )
  assert.ok(derived, 'otherActiveSessionIds derives from activeSessionIds')
  assert.match(derived[0], /ids\.delete\(currentId\)/,
    'the selected row is removed from the ordering set')
})

test('fold protection still treats the selected row as active', () => {
  // Visibility is a selection guarantee: the fold predicate keeps the full
  // activity set (the selected row included) so an opened row never hides.
  assert.match(client, /const foldsAway = \(sessionId\) => !activeSessionIds\.has\(sessionId\)/,
    'the inactive-row fold keeps the full activity set')
  assert.match(client,
    /const isActiveSession = \(sessionId\) => \{[\s\S]*?if \(sessionId === currentId\) return true/,
    'the selected Session stays active for folding and the keep rules')
})

function orderScope({ order = 'active', otherActive = [], sessions = {} } = {}) {
  const definition = client.match(
    /^      const orderTopicSessionsNow = \(sessionIds\) => \{[\s\S]*?^      \}$/m,
  )[0]
  const byUpdatedAt = `
    const byUpdatedAt = (sessionIds) => [...sessionIds].sort((left, right) => {
      const a = byId[left]?.updatedAt ?? 0
      const b = byId[right]?.updatedAt ?? 0
      if (a !== b) return b - a
      return left < right ? -1 : left > right ? 1 : 0
    })`
  const scope = {
    byId: sessions,
    orderMode: order,
    otherActiveSessionIds: new Set(otherActive),
  }
  const run = vm.runInNewContext(`${byUpdatedAt}\n${definition}\norderTopicSessionsNow`, scope)
  // The VM realm's arrays fail deepStrictEqual's prototype check; copy to host.
  return sessionIds => [...run(sessionIds)]
}

const talks = {
  sel: { updatedAt: 100 },
  work: { updatedAt: 200 },
  fresh: { updatedAt: 300 },
  idle1: { updatedAt: 40 },
  idle2: { updatedAt: 50 },
}

test('a merely selected Session keeps its natural row position', () => {
  const order = orderScope({ otherActive: ['work', 'fresh'], sessions: talks })
  assert.deepEqual(
    order(['idle1', 'sel', 'work', 'idle2', 'fresh']),
    ['work', 'fresh', 'idle1', 'sel', 'idle2'],
    'active rows lead in their existing order; the selected row stays among the rest',
  )
})

test('a selected Session that is also active still leads', () => {
  const order = orderScope({ otherActive: ['sel', 'work'], sessions: talks })
  assert.deepEqual(
    order(['idle1', 'sel', 'work', 'idle2']),
    ['sel', 'work', 'idle1', 'idle2'],
    'selection adds nothing, but its own activity still hoists it',
  )
})

test('manual and updated orderings keep their existing behavior', () => {
  const manual = orderScope({ order: 'manual', otherActive: ['work'], sessions: talks })
  assert.deepEqual(
    manual(['idle1', 'sel', 'work', 'idle2']),
    ['idle1', 'sel', 'work', 'idle2'],
    'manual keeps the stored order',
  )
  const updated = orderScope({ order: 'updated', otherActive: ['work'], sessions: talks })
  assert.deepEqual(
    updated(['idle1', 'sel', 'work', 'idle2']),
    ['work', 'sel', 'idle2', 'idle1'],
    'updated sorts purely by recency',
  )
})
