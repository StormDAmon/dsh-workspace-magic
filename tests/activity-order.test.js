import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import vm from 'node:vm'

// "Activity first" must treat selection as fold protection only, never as an
// ordering reason: clicking a row keeps every idle row in place, while real
// activity continues to lead whether or not its Session is selected.
// Exercise the real ordering partition without React or a browser DOM.
const client = readFileSync(new URL('../src/client.js', import.meta.url), 'utf8')

test('ordering partitions by activity apart from the selected row', () => {
  const partition = client.match(
    /^      const orderTopicSessionsNow = \(sessionIds\) => \{[\s\S]*?^      \}$/m,
  )
  assert.ok(partition, 'orderTopicSessionsNow remains available in the browser bundle')
  assert.doesNotMatch(partition[0], /activeSessionIds\.has/,
    'the ordering partition must not read the selection-bearing activity set')
  assert.match(partition[0], /intrinsicActiveSessionIds\.has\(sessionId\)/,
    'the ordering partition reads activity independently of selection')
})

test('the ordering activity set ignores only the selection branch', () => {
  const derived = client.match(
    /const intrinsicActiveSessionIds = useMemo\(\(\) => \{[\s\S]*?\}, \[statusMap, byId, list, archivedSet, activityNow, sessionEventTimes\]\)/,
  )
  assert.ok(derived, 'ordering activity is derived independently of currentId')
  assert.match(derived[0], /isActiveSession\(sessionId, false\)/,
    'only the selection shortcut is disabled; every real activity rule remains')
})

test('fold protection still treats the selected row as active', () => {
  // Visibility is a selection guarantee: the fold predicate keeps the full
  // activity set (the selected row included) so an opened row never hides.
  assert.match(client, /const foldsAway = \(sessionId\) => !activeSessionIds\.has\(sessionId\)/,
    'the inactive-row fold keeps the full activity set')
  assert.match(client,
    /const isActiveSession = \(sessionId, includeSelection = true\) => \{[\s\S]*?if \(includeSelection && sessionId === currentId\) return true/,
    'the selected Session stays active for folding and the keep rules')
})

function activityScope({ currentId, sessions = {}, statuses = {}, eventTimes = {} }) {
  const predicate = client.match(
    /^      const isActiveSession = \(sessionId, includeSelection = true\) => \{[\s\S]*?^      \}$/m,
  )[0]
  const intrinsic = client.match(
    /^      const intrinsicActiveSessionIds = useMemo\([\s\S]*?^      \}, \[statusMap, byId, list, archivedSet, activityNow, sessionEventTimes\]\)/m,
  )[0]
  const scope = {
    byId: sessions,
    currentId,
    activityNow: 10_000_000,
    sessionEventTimes: eventTimes,
    archivedSet: new Set(),
    statusMap: new Map(Object.entries(statuses)),
    list: {},
    useMemo: calculate => calculate(),
    statusOf: id => statuses[id],
    runningChildCount: () => 0,
    recentlyUpdated: (at, now) => Number.isFinite(at) && now - at < 300_000,
    effectiveUpdatedAt: id => Math.max(sessions[id]?.updatedAt ?? 0, eventTimes[id] ?? 0),
  }
  const foldDefinition = [
    'const activeSessionIds = new Set(intrinsicActiveSessionIds);',
    'if (currentId !== undefined) activeSessionIds.add(currentId);',
  ].join('\n')
  return vm.runInNewContext(
    `${predicate}\n${intrinsic}\n${foldDefinition}\n({ intrinsicActiveSessionIds, activeSessionIds })`,
    scope,
  )
}

test('switching two idle Sessions A to B to A preserves their stored positions', () => {
  const sessions = { a: { updatedAt: 100 }, b: { updatedAt: 90 } }
  const order = orderScope({ sessions })
  for (const currentId of ['a', 'b', 'a']) {
    const { intrinsicActiveSessionIds, activeSessionIds } = activityScope({ currentId, sessions })
    assert.deepEqual([...intrinsicActiveSessionIds], [], 'idle rows gain no ordering activity')
    assert.deepEqual([...activeSessionIds], [currentId], 'selection still protects the viewed row from folding')
    assert.deepEqual(order(['a', 'b'], intrinsicActiveSessionIds), ['a', 'b'])
  }
})

test('selection never removes real activity from the ordering partition', () => {
  const sessions = { selected: { updatedAt: 9_900_000 }, idle: { updatedAt: 100 } }
  for (const statuses of [
    {},
    { selected: { running: true } },
    { selected: { pendingInteraction: 'approval' } },
    { selected: { completionUnread: true } },
  ]) {
    const { intrinsicActiveSessionIds } = activityScope({ currentId: 'selected', sessions, statuses })
    assert.ok(intrinsicActiveSessionIds.has('selected'),
      `selected Session remains intrinsically active for ${JSON.stringify(statuses.selected ?? { recent: true })}`)
  }
})

function orderScope({ order = 'active', intrinsicActive = [], pinned = [], sessions = {} } = {}) {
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
    intrinsicActiveSessionIds: new Set(intrinsicActive),
    pinnedSet: new Set(pinned),
  }
  const run = vm.runInNewContext(`${byUpdatedAt}\n${definition}\norderTopicSessionsNow`, scope)
  // The VM realm's arrays fail deepStrictEqual's prototype check; copy to host.
  return (sessionIds, activeIds) => {
    if (activeIds !== undefined) scope.intrinsicActiveSessionIds = activeIds
    return [...run(sessionIds)]
  }
}

const talks = {
  sel: { updatedAt: 100 },
  work: { updatedAt: 200 },
  fresh: { updatedAt: 300 },
  idle1: { updatedAt: 40 },
  idle2: { updatedAt: 50 },
}

test('a merely selected Session keeps its natural row position', () => {
  const order = orderScope({ intrinsicActive: ['work', 'fresh'], sessions: talks })
  assert.deepEqual(
    order(['idle1', 'sel', 'work', 'idle2', 'fresh']),
    ['work', 'fresh', 'idle1', 'sel', 'idle2'],
    'active rows lead in their existing order; the selected row stays among the rest',
  )
})

test('a selected Session that is also active still leads', () => {
  const order = orderScope({ intrinsicActive: ['sel', 'work'], sessions: talks })
  assert.deepEqual(
    order(['idle1', 'sel', 'work', 'idle2']),
    ['sel', 'work', 'idle1', 'idle2'],
    'selection adds nothing, but its own activity still hoists it',
  )
})

test('manual and updated orderings keep their existing behavior', () => {
  const manual = orderScope({ order: 'manual', intrinsicActive: ['work'], sessions: talks })
  assert.deepEqual(
    manual(['idle1', 'sel', 'work', 'idle2']),
    ['idle1', 'sel', 'work', 'idle2'],
    'manual keeps the stored order',
  )
  const updated = orderScope({ order: 'updated', intrinsicActive: ['work'], sessions: talks })
  assert.deepEqual(
    updated(['idle1', 'sel', 'work', 'idle2']),
    ['work', 'sel', 'idle2', 'idle1'],
    'updated sorts purely by recency',
  )
})

test('a pinned Session leads the activity order, above unpinned activity', () => {
  const order = orderScope({ intrinsicActive: ['work'], pinned: ['idle1'], sessions: talks })
  assert.deepEqual(
    order(['idle1', 'sel', 'work', 'idle2', 'fresh']),
    ['idle1', 'work', 'sel', 'idle2', 'fresh'],
    'the pinned row leads even while idle; unpinned rows keep their relative order',
  )
})
