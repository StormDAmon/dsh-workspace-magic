import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import vm from 'node:vm'

// The abnormal-termination logo is a derived, per-Session fact: it renders in
// its own fixed cell, disappears when the Host stops reporting the mark, and
// never leaks into the status light. Exercise the real merge and the source
// without React or a browser DOM, then pin the bundle wiring.
const client = readFileSync(new URL('../src/client.js', import.meta.url), 'utf8')

const mergeDefinition = client.match(/^    function mergeInterruptedMarks\([\s\S]*?^    \}$/m)
assert.ok(mergeDefinition, 'mergeInterruptedMarks remains available in the browser bundle')
const mergeInterruptedMarks = vm.runInNewContext(`${mergeDefinition[0]}; mergeInterruptedMarks`)

test('the merge answers authoritatively for the Sessions it covers', () => {
  const previous = { s1: 5, s2: 7, other: 3 }
  const next = mergeInterruptedMarks(previous, ['s1', 's2'], { s1: 5 }, {})
  assert.deepEqual({ ...next }, { s1: 5, other: 3 },
    'a Session the Host no longer reports loses its mark; uncovered ids keep theirs')
  assert.deepEqual({ ...previous }, { s1: 5, s2: 7, other: 3 }, 'state updates are immutable')
  const cleared = mergeInterruptedMarks(next, ['s1', 'other'], {}, {})
  assert.deepEqual({ ...cleared }, {}, 'an empty answer clears every covered mark')
})

test('an acknowledgement floors the mark; a later interruption shows again', () => {
  const previous = { s1: 20 }
  const floored = mergeInterruptedMarks(previous, ['s1'], { s1: 20 }, { s1: 20 })
  assert.deepEqual({ ...floored }, {}, 'the acknowledged boundary stays silent')
  assert.deepEqual(mergeInterruptedMarks(floored, ['s1'], { s1: 9 }, { s1: 20 }), floored,
    'an older answer cannot resurrect the dismissed mark')
  const later = mergeInterruptedMarks(floored, ['s1'], { s1: 30 }, { s1: 20 })
  assert.deepEqual({ ...later }, { s1: 30 }, 'a later cut-off carries a higher seq and marks again')
})

test('an unchanged answer avoids a needless render; invalid answers are ignored', () => {
  const previous = { s1: 5 }
  assert.equal(mergeInterruptedMarks(previous, ['s1'], { s1: 5 }, {}), previous)
  assert.equal(mergeInterruptedMarks(previous, ['s1'], 'not-a-table', {}), previous)
  assert.equal(mergeInterruptedMarks(previous, ['s1'], undefined, undefined), previous,
    'an older Host without the marks field leaves the table untouched')
  // A garbled seq makes the Host's answer authoritative-but-empty for that
  // Session: the mark is dropped, not kept, and an invalid seq never adds one.
  const weird = mergeInterruptedMarks(previous, ['s1'], { s1: 'x' }, {})
  assert.deepEqual({ ...weird }, {}, 'a Session without a valid seq loses its mark')
  const unknown = mergeInterruptedMarks(previous, ['s2'], { s2: -1, s3: 1.5 }, {})
  assert.deepEqual({ ...unknown }, { s1: 5 }, 'invalid seqs are ignored and never added')
})

/** Rebuild `createInterruptedSource` with a controllable Host call. */
function sourceWithCalls(calls) {
  const definition = client.match(/^    function createInterruptedSource\(\) \{[\s\S]*?^    \}$/m)
  assert.ok(definition, 'createInterruptedSource remains available in the browser bundle')
  return vm.runInNewContext(
    `const createStore = (initial) => { let value = initial; const listeners = new Set(); return {
       getSnapshot: () => value, subscribe(l) { listeners.add(l); return () => listeners.delete(l) },
       set(next) { value = next; for (const l of [...listeners]) l() } } };
     const mergeInterruptedMarks = __merge;
     let callIndex = -1;
     const call = async (op, payload) => {
       callIndex += 1
       const answer = calls[callIndex]
       if (answer === undefined) throw new Error('unexpected Host call')
       return answer(op, payload)
     };
     ${definition[0]}; createInterruptedSource`,
    { calls, __merge: mergeInterruptedMarks },
  )()
}

test('the source persists the acknowledgement before dropping the mark', async () => {
  const writes = []
  const source = sourceWithCalls([
    (op, payload) => { writes.push([op, payload]); return { sessionId: payload.sessionId, seq: payload.seq } },
    (op, payload) => { writes.push([op, payload]); return { sessionId: payload.sessionId, seq: payload.seq } },
  ])
  source.apply(['s1', 's2'], { s1: 5, s2: 7 })
  assert.deepEqual({ ...source.store.getSnapshot() }, { s1: 5, s2: 7 })
  assert.equal(source.isMarked('s1'), true)
  assert.equal(source.seqOf('s1'), 5)
  assert.equal(source.seqOf('unknown'), undefined)
  await source.dismiss('s1', 5)
  assert.equal(writes.length, 1, 'the Host acknowledgement is written before the mark is dropped')
  assert.equal(writes[0][0], 'dismissInterrupted')
  assert.equal(writes[0][1].sessionId, 's1')
  assert.equal(writes[0][1].seq, 5)
  assert.deepEqual({ ...source.store.getSnapshot() }, { s2: 7 }, 'only the dismissed mark is dropped')
  await source.dismiss('s1', 4)
  assert.equal(writes.length, 2, 'a lower dismissal still writes (the Host floors it)')
  assert.deepEqual({ ...source.store.getSnapshot() }, { s2: 7 })
  // A poll answer that still carries the dismissed boundary cannot flicker it back.
  source.apply(['s1'], { s1: 5 })
  assert.deepEqual({ ...source.store.getSnapshot() }, { s2: 7 }, 'the acknowledgement floor survives polls')
  source.apply(['s1'], { s1: 30 })
  assert.deepEqual({ ...source.store.getSnapshot() }, { s1: 30, s2: 7 },
    'a later interruption marks again')
})

test('the bundle wires the logo, its cell, and the dismissal menu row', () => {
  // The logo renders in its own keyed cell between the title and the time.
  assert.match(client, /row\.interrupted === true\s*\?\s*h\(InterruptedLogo, \{ key: 'interrupted'[\s\S]*?t\('topic\.row\.interrupted'\), hint: t\('topic\.row\.interruptedHint'\) \}\)\s*:\s*null,\s*h\(TopicTime,/,
    'the logo sits between the title and the time, with its localized hint')
  // Its cell never shares the 16px status slot.
  assert.match(client, /\.wsm-topicInterrupted\{flex:none;width:16px;height:16px;[^}]*color:var\(--dsw-alias-state-error-primary\)\}/,
    'the logo cell is fixed and paints with the shared error (red) token')
  assert.match(client, /className: 'wsm-topicInterrupted',\s*role: 'img',\s*'aria-label': label,/,
    'the logo carries an accessible label')
  // The mark rides on the poll and the per-Session refresh, never the activity clock.
  assert.match(client, /if \(value\.interrupted !== undefined\) interrupted\.apply\(sessionIds, value\.interrupted\)/,
    'every poll applies the Host mark answer')
  assert.match(client, /const interruptedMarks = useSyncExternalStore\(\s*interrupted\.store\.subscribe,\s*interrupted\.store\.getSnapshot,\s*\)/,
    'the view subscribes to the marks')
  assert.match(client, /interrupted: interruptedMarks\[sessionId\] !== undefined,/,
    'the row reads its own mark')
  assert.doesNotMatch(client, /interrupted.*TOPIC_INDICATOR_PRIORITY/,
    'the logo is separate from the status light priority table')
  // The dismissal menu row and its icon registration exist.
  assert.match(client, /id: 'workspace-magic\.interrupted',\s*target: 'session',\s*order: 510,/,
    'the dismissal menu targets Session rows after the group rows')
  assert.match(client, /label: t\('interrupted\.dismiss'\),\s*icon: \{ key: 'workspace-magic\.interrupted' \},/,
    'the menu row carries the localized label and icon key')
  assert.match(client, /'workspace-magic\.interrupted': InterruptedMenuIcon,/,
    'the menu icon is registered in the one icon loop')
  for (const key of ['topic.row.interrupted', 'topic.row.interruptedHint', 'interrupted.dismiss', 'interrupted.dismissed', 'interrupted.failed']) {
    assert.equal((client.match(new RegExp(`'${key}': '`, 'g')) ?? []).length, 2,
      `both dictionaries name ${key}`)
  }
  // The topic host receives the source and the poll feeds it.
  assert.match(client, /const interrupted = createInterruptedSource\(\)/,
    'the client owns one interrupted source')
  assert.match(client, /groups,\s*interrupted,\s*actions,\s*notify,\s*onFallback: fallbackToWorkspace,/,
    'the topic host receives the source')
})
