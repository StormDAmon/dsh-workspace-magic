import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { EventEmitter } from 'node:events'
import { apply, createInterruptedTracker } from '../src/index.js'
import {
  DismissedStore,
  decodeDismissed,
  disposeObservation,
  emptyDismissed,
  foldTurnBoundary,
} from '../src/interrupted.js'

// The abnormal-termination mark is derived from the Session log: the newest
// turn boundary answers whether the log was cut off, a later turn supersedes
// it, and the user's acknowledgement silences exactly one interruption.
// Exercise the real fold, the durable acknowledgement store, the tracker and
// the Host route without a DSH runtime.

const NOW = 10_000_000

const start = (seq, turn = 1) => ({ type: 'turn/start', seq, time: NOW, data: { turn } })
const end = (seq, reason, turn = 1) => ({ type: 'turn/end', seq, time: NOW, data: { turn, reason: { kind: reason } } })
const message = seq => ({ type: 'assistant/message', seq, time: NOW, data: {} })

test('foldTurnBoundary answers the newest boundary and ignores everything else', () => {
  assert.equal(foldTurnBoundary([]), undefined, 'an empty log has no boundary')
  assert.equal(foldTurnBoundary(undefined), undefined)
  assert.equal(foldTurnBoundary([message(0), message(1)]), undefined, 'a log without turns has no boundary')
  assert.deepEqual(foldTurnBoundary([start(0), message(1)]), { seq: 0, interrupted: false },
    'an open turn is working, never a mark')
  assert.deepEqual(foldTurnBoundary([start(0), end(5, 'completed')]), { seq: 5, interrupted: false })
  assert.deepEqual(foldTurnBoundary([start(0), end(5, 'aborted', 1), { seq: 5, data: { reason: { kind: 'user' } } }]),
    { seq: 5, interrupted: false }, 'a user stop is not interrupted')
  assert.deepEqual(foldTurnBoundary([start(0), end(5, 'interrupted')]), { seq: 5, interrupted: true })
  assert.deepEqual(foldTurnBoundary([start(0), end(5, 'interrupted'), start(6), message(7)]),
    { seq: 6, interrupted: false }, 'a newer turn supersedes an older interruption')
  assert.deepEqual(foldTurnBoundary([{ type: 'turn/start', seq: 2, time: NOW, data: {} }]),
    { seq: 2, interrupted: false }, 'a lightweight record without its data is not interrupted')
  assert.equal(foldTurnBoundary([{ type: 'turn/end', data: { reason: { kind: 'interrupted' } } }]), undefined,
    'an event without a seq cannot be a boundary')
})

test('the dismissal store decodes untrusted documents and keeps only safe entries', () => {
  assert.deepEqual(decodeDismissed('not json'), emptyDismissed())
  assert.deepEqual(decodeDismissed('{}'), emptyDismissed())
  assert.deepEqual(decodeDismissed('{"dismissed":{"s1":5,"":9,"s2":-1,"s3":1.5,"s4":"x"}}'),
    { version: 1, dismissed: { s1: 5 } })
})

test('the dismissal store persists an atomic acknowledgement and only moves forward', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'wsm-interrupted-'))
  const path = join(directory, 'nested', 'interrupted.json')
  const store = new DismissedStore(path)
  assert.equal(store.isDismissed('s1', 5), false, 'an unread store dismisses nothing')
  await store.dismiss('s1', 5)
  assert.equal(store.isDismissed('s1', 5), true, 'the acknowledgement covers its boundary')
  assert.equal(store.isDismissed('s1', 3), true, 'it covers every older boundary too')
  assert.equal(store.isDismissed('s1', 6), false, 'a newer interruption marks again')
  await store.dismiss('s1', 4)
  assert.equal(store.isDismissed('s1', 6), false, 'an older acknowledgement never moves back')
  assert.equal(store.isDismissed('s2', 5), false)
  const reloaded = new DismissedStore(path)
  assert.deepEqual(await reloaded.read(), { version: 1, dismissed: { s1: 5 } },
    'the document is atomic (temp file + rename) and reloads intact')
  assert.match(readFileSync(path, 'utf8'), /"version": 1/)
})

test('the observation lease is released even when the fold above it throws', () => {
  let released = 0
  const lease = { events: [], [Symbol.dispose]: () => { released += 1 } }
  disposeObservation(lease)
  assert.equal(released, 1)
  disposeObservation({ dispose: () => { released += 1 } })
  assert.equal(released, 2)
  disposeObservation(undefined)
  disposeObservation({})
  disposeObservation({ [Symbol.dispose]: () => { throw new Error('refuses') } })
  assert.equal(released, 2, 'a refusing lease costs nothing')
})

/** A fake query service answering complete logs from memory. */
function fakeQuery(logs) {
  let observations = 0
  return {
    get observations() { return observations },
    async observeSession(sessionId) {
      observations += 1
      const events = logs[sessionId]
      if (events === undefined) throw new Error(`unknown session ${sessionId}`)
      return { source: 'prepared', persistedEventCount: events.length, events }
    },
  }
}

test('the tracker marks a cut-off Session from a cold read and clears it on a live boundary', async () => {
  const tracker = createInterruptedTracker()
  const emitter = new EventEmitter()
  tracker.attach(emitter)
  const logs = {
    cut: [start(0), message(1), end(5, 'interrupted'), message(6)],
    healthy: [start(0), end(5, 'completed')],
  }
  tracker.setQuery(fakeQuery(logs))
  assert.equal(tracker.marks(['cut', 'healthy']).cut, undefined, 'before the read nothing is marked')
  tracker.request('cut')
  tracker.request('healthy')
  await new Promise(resolve => setImmediate(resolve))
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(tracker.marks(['cut', 'healthy']).cut, 5, 'the repaired boundary carries the mark')
  assert.equal(tracker.marks(['cut', 'healthy']).healthy, undefined, 'a completed boundary never marks')
  // Continuing the Session appends its own turn/start; the mark clears at once.
  emitter.emit('session/event', { id: 'cut' }, start(7, 2))
  assert.equal(tracker.marks(['cut']).cut, undefined, 'a new turn supersedes the interruption')
})

test('a live aborted-by-user or disposed boundary never marks a Session', async () => {
  const tracker = createInterruptedTracker()
  const emitter = new EventEmitter()
  tracker.attach(emitter)
  emitter.emit('session/event', { id: 's1' }, start(0))
  emitter.emit('session/event', { id: 's1' }, end(5, 'aborted', 1))
  assert.deepEqual(tracker.marks(['s1']), {})
  emitter.emit('session/event', { id: 's2' }, end(9, 'interrupted'))
  assert.deepEqual(tracker.marks(['s2']), { s2: 9 },
    'a committed interrupted boundary is authoritative even without a read')
  assert.equal(tracker.isPending('s1'), false,
    'a Session with a known boundary starts no read')
  tracker.setQuery(fakeQuery({}))
  tracker.request('s3')
  assert.equal(tracker.isPending('s3'), true, 'the unknown state starts one read')
})

test('a dismissed interruption stops marking until a later cut-off', async () => {
  const dismissed = new DismissedStore(join(mkdtempSync(join(tmpdir(), 'wsm-interrupted-')), 'interrupted.json'))
  await dismissed.dismiss('s1', 5)
  const tracker = createInterruptedTracker(dismissed)
  tracker.setQuery(fakeQuery({ s1: [start(0), end(5, 'interrupted')] }))
  tracker.request('s1')
  await new Promise(resolve => setImmediate(resolve))
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(tracker.marks(['s1']), {}, 'the acknowledged interruption stays silent')
  // A later cut-off carries a higher boundary and marks again.
  tracker.note('s1', { seq: 20, interrupted: true })
  assert.deepEqual(tracker.marks(['s1']), { s1: 20 })
})

test('a late cold read never overrides a newer live boundary', async () => {
  const tracker = createInterruptedTracker()
  const emitter = new EventEmitter()
  tracker.attach(emitter)
  tracker.setQuery(fakeQuery({ s1: [start(0), end(5, 'interrupted')] }))
  tracker.request('s1')
  emitter.emit('session/event', { id: 's1' }, start(7, 2))
  await new Promise(resolve => setImmediate(resolve))
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(tracker.marks(['s1']), {}, 'the newer turn start wins over the older read')
})

test('a failed read is non-fatal and never invents a mark', async () => {
  const tracker = createInterruptedTracker()
  tracker.setQuery({ observeSession: async () => { throw new Error('unreadable') } })
  tracker.request('broken')
  await new Promise(resolve => setImmediate(resolve))
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(tracker.marks(['broken']), {})
  tracker.request('broken')
  assert.equal(tracker.isPending('broken'), false, 'the failed read is not retried')
})

test('without sessionQuery the tracker still follows live boundaries', () => {
  const tracker = createInterruptedTracker()
  const emitter = new EventEmitter()
  tracker.attach(emitter)
  tracker.request('cold')
  assert.deepEqual(tracker.marks(['cold']), {}, 'no query service answers nothing')
  emitter.emit('session/event', { id: 'cold' }, end(4, 'interrupted'))
  assert.deepEqual(tracker.marks(['cold']), { cold: 4 })
})

test('a disposed Session is forgotten and asked again when it returns', async () => {
  const query = fakeQuery({ s1: [start(0), end(5, 'interrupted')] })
  const tracker = createInterruptedTracker()
  const emitter = new EventEmitter()
  tracker.attach(emitter)
  tracker.setQuery(query)
  tracker.request('s1')
  await new Promise(resolve => setImmediate(resolve))
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(tracker.marks(['s1']), { s1: 5 })
  emitter.emit('session/disposed', { id: 's1' })
  assert.deepEqual(tracker.marks(['s1']), {}, 'the gone Session answers nothing')
  tracker.request('s1')
  await new Promise(resolve => setImmediate(resolve))
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(tracker.marks(['s1']), { s1: 5 }, 'the returning Session is read once more')
  assert.equal(query.observations, 2)
})

test('the Host serves marks and dismissals without touching the group document', async () => {
  const root = mkdtempSync(join(tmpdir(), 'wsm-interrupted-route-'))
  const home = join(root, 'home')
  const previous = { HOME: process.env.HOME, DSH_HOME: process.env.DSH_HOME }
  process.env.HOME = home
  process.env.DSH_HOME = join(home, '.dsh')
  try {
    let route
    const ctx = {
      logger: { warn() {}, debug() {} },
      effect: (run) => { const dispose = run(); return typeof dispose === 'function' ? dispose : () => {} },
      on: (name, handler) => { (handlers[name] ??= []).push(handler); return () => {} },
      get: () => undefined,
      inject: (names, run) => {
        const scope = {
          logger: { debug() {} },
          effect: (inner) => inner(),
          connection: { fetch: { register: (entry) => { route = entry } } },
          systemPrompt: { getSectionOrder: () => 0, section: () => () => {} },
        }
        if (names.includes('sessionQuery')) scope.sessionQuery = queryService
        run(scope)
      },
    }
    const handlers = {}
    const logs = {
      cut: [start(0), end(9, 'interrupted')],
      fine: [start(0), end(9, 'completed')],
    }
    const queryService = fakeQuery(logs)
    apply(ctx)
    assert.ok(route, 'the Host route is registered')
    const post = async (body) => {
      const response = await route.fetch(new Request('http://host/api/workspace-magic', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      }))
      return response.json()
    }
    const first = await post({ op: 'sessionActivity', sessionIds: ['cut', 'fine'] })
    assert.equal(first.ok, true)
    assert.equal(first.value.interruptedPending, true, 'the cold reads are pending')
    assert.deepEqual(first.value.interrupted, {}, 'nothing is marked before a read answers')
    await new Promise(resolve => setImmediate(resolve))
    await new Promise(resolve => setImmediate(resolve))
    const second = await post({ op: 'sessionActivity', sessionIds: ['cut', 'fine'] })
    assert.deepEqual(second.value.interrupted, { cut: 9 }, 'the cut-off Session carries the mark')
    assert.equal(second.value.interruptedPending, false)
    const refused = await post({ op: 'dismissInterrupted', sessionId: 'cut' })
    assert.equal(refused.ok, false, 'a dismissal without its boundary seq is refused')
    const dismissed = await post({ op: 'dismissInterrupted', sessionId: 'cut', seq: 9 })
    assert.equal(dismissed.ok, true, 'the acknowledgement is stored machine-locally')
    const after = await post({ op: 'sessionActivity', sessionIds: ['cut', 'fine'] })
    assert.deepEqual(after.value.interrupted, {}, 'the dismissed Session no longer marks')
    const later = await post({ op: 'dismissInterrupted', sessionId: 'cut', seq: 100 })
    assert.equal(later.ok, true, 'a later boundary dismisses forward again')
    const groups = await post({ op: 'state' })
    assert.equal(groups.ok, true)
    assert.ok(!('interrupted' in groups.value),
      'the group answer stays free of interruption data')
  } finally {
    for (const [name, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[name]
      else process.env[name] = value
    }
  }
})
