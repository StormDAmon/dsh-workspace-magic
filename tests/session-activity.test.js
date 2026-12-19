import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { apply, createSessionActivityTracker } from '../src/index.js'

// The five-minute clock must follow the newest activity of a Session: a user
// prompt ten minutes ago followed by an AI reply or tool result one minute ago
// must count as one minute old, not ten. The Host tracker folds every
// committed `session/event`; cold Sessions are primed lazily through the
// optional `sessionQuery` service. Drive both without a real DSH runtime.

const NOW = 10_000_000

function fakeTimeline() {
  const times = { reminder: NOW - 10 * 60_000, live: NOW - 60_000 }
  return {
    /** A live Session emits committed events; every event carries its own time. */
    emit(emitter, sessionId, time, type = 'assistant/message') {
      emitter.emit('session/event', { id: sessionId }, { type, time, seq: 1, data: {} })
    },
    async listEvents(sessionId) {
      if (times[sessionId] === undefined) throw new Error(`unknown session ${sessionId}`)
      const events = [
        { type: 'user/message', time: NOW - 10 * 60_000 },
        { type: 'assistant/message', time: times[sessionId] },
      ]
      return events
    },
  }
}

test('a committed AI event advances the latest update time past an old prompt', () => {
  const tracker = createSessionActivityTracker()
  const emitter = new EventEmitter()
  tracker.attach(emitter)
  const timeline = fakeTimeline()
  timeline.emit(emitter, 'reminder', NOW - 60_000)
  assert.equal(tracker.latest('reminder'), NOW - 60_000,
    'an AI reply one minute ago becomes the Session’s latest update')
  assert.equal(tracker.latest('never-seen'), null)
})

test('events only move the clock forward, never backwards', () => {
  const tracker = createSessionActivityTracker()
  const emitter = new EventEmitter()
  tracker.attach(emitter)
  const timeline = fakeTimeline()
  timeline.emit(emitter, 's1', NOW - 30_000)
  timeline.emit(emitter, 's1', NOW - 120_000, 'turn/start')
  assert.equal(tracker.latest('s1'), NOW - 30_000, 'an out-of-order older event does not move it backwards')
})

test('cold or previously existing Sessions are primed once through sessionQuery', async () => {
  const tracker = createSessionActivityTracker()
  let calls = 0
  const listEvents = async (sessionId) => {
    calls += 1
    assert.equal(sessionId, 'cold')
    return [{ type: 'user/message', time: NOW - 10 * 60_000 }, { type: 'assistant/message', time: NOW - 60_000 }]
  }
  tracker.setQuery({ listEvents })
  assert.equal(tracker.latest('cold'), null, 'before priming the cold time is unknown')
  tracker.request('cold')
  assert.equal(tracker.isPending('cold'), true, 'the first query is answered asynchronously')
  await new Promise(resolve => setImmediate(resolve))
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(tracker.latest('cold'), NOW - 60_000, 'the newest cold event supplies the baseline')
  tracker.request('cold')
  tracker.latest('cold')
  assert.equal(calls, 1, 'a primed Session never re-reads its whole history')
})

test('an explicit inspection refresh re-reads a previously cached Session', async () => {
  const tracker = createSessionActivityTracker()
  let latest = NOW - 10 * 60_000
  let calls = 0
  tracker.setQuery({
    listEvents: async () => {
      calls += 1
      return [{ type: 'assistant/message', time: latest }]
    },
  })
  tracker.request('s1')
  await new Promise(resolve => setImmediate(resolve))
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(tracker.latest('s1'), NOW - 10 * 60_000)
  latest = NOW - 60_000
  assert.equal(await tracker.refresh('s1'), NOW - 60_000,
    'inspection refreshes real events without inventing a view-time activity')
  assert.ok(tracker.viewedAt('s1') >= Date.now() - 1_000,
    'the first delivery view is retained independently for row display')
  assert.equal(tracker.latest('s1'), NOW - 60_000,
    'the ordinary poll remains free of the delivery-view timestamp')
  assert.equal(calls, 2, 'the forced refresh bypasses the one-time cold-start cache')
})

test('a forced refresh does not mistake a background cold read for its own read', async () => {
  const tracker = createSessionActivityTracker()
  let calls = 0
  tracker.setQuery({
    listEvents: async () => {
      calls += 1
      return [{ type: 'assistant/message', time: calls === 1 ? NOW - 60_000 : NOW - 15_000 }]
    },
  })
  tracker.request('s1')
  assert.equal(await tracker.refresh('s1'), NOW - 15_000)
  assert.equal(calls, 2)
})

test('a failed history read is non-fatal and does not invent a timestamp', async () => {
  const tracker = createSessionActivityTracker()
  tracker.setQuery({ listEvents: async () => { throw new Error('unreadable') } })
  tracker.request('broken')
  await new Promise(resolve => setImmediate(resolve))
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(tracker.latest('broken'), null)
  assert.equal(tracker.isPending('broken'), false)
})

test('without sessionQuery the tracker still follows live events and reports unknown cold times', async () => {
  const tracker = createSessionActivityTracker()
  const emitter = new EventEmitter()
  tracker.attach(emitter)
  tracker.request('cold')
  assert.equal(tracker.latest('cold'), null)
  fakeTimeline().emit(emitter, 'cold', NOW - 15_000)
  assert.equal(tracker.latest('cold'), NOW - 15_000)
})

test('disposed Sessions are forgotten; a disposed id can be learned again', async () => {
  const tracker = createSessionActivityTracker()
  const emitter = new EventEmitter()
  tracker.attach(emitter)
  fakeTimeline().emit(emitter, 'live', NOW - 15_000)
  emitter.emit('session/disposed', { id: 'live' })
  assert.equal(tracker.latest('live'), null)
  tracker.setQuery(fakeTimeline())
  tracker.request('live')
  await new Promise(resolve => setImmediate(resolve))
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(tracker.latest('live'), NOW - 60_000)
})

test('the Host serves sessionActivity without touching the group document', async () => {
  const root = mkdtempSync(join(tmpdir(), 'wsm-activity-'))
  const home = join(root, 'home')
  mkdirSync(home, { recursive: true })
  const previous = { HOME: process.env.HOME, DSH_HOME: process.env.DSH_HOME }
  process.env.HOME = home
  process.env.DSH_HOME = join(home, '.dsh')
  try {
    let route
    const handlers = {}
    let queryService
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
    let coldReads = 0
    queryService = {
      listEvents: async (sessionId) => {
        coldReads += 1
        return [{ type: 'assistant/message', time: coldReads === 1 ? NOW - 60_000 : NOW - 15_000 }]
      },
    }
    apply(ctx)
    assert.ok(route, 'the Host route is registered')
    assert.ok(Array.isArray(handlers['session/event']) && handlers['session/event'].length > 0,
      'the Host subscribes to committed Session events')
    for (const handler of handlers['session/event']) {
      handler({ id: 'live' }, { type: 'assistant/message', time: NOW - 30_000 })
    }
    const post = async (body) => {
      const response = await route.fetch(new Request('http://host/api/workspace-magic', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      }))
      return response.json()
    }
    const live = await post({ op: 'sessionActivity', sessionIds: ['live', 'cold'] })
    assert.equal(live.ok, true)
    assert.equal(live.value.times.live, NOW - 30_000, 'the live event time is returned immediately')
    assert.equal(live.value.times.cold, undefined, 'the cold Session is answered while its history primes')
    assert.equal(live.value.pending, true, 'the cold Session is reported as pending')
    await new Promise(resolve => setImmediate(resolve))
    await new Promise(resolve => setImmediate(resolve))
    const cold = await post({ op: 'sessionActivity', sessionIds: ['live', 'cold'] })
    assert.equal(cold.value.times.cold, NOW - 60_000, 'the primed cold baseline is served on the next query')
    assert.equal(cold.value.pending, false)
    assert.deepEqual(Object.keys(cold.value).sort(), ['interrupted', 'interruptedPending', 'pending', 'times', 'viewTimes'],
      'the answer carries separated timestamps and turn marks, never the group document')
    const refreshed = await post({ op: 'sessionActivity', sessionIds: ['cold'], refresh: true })
    assert.equal(refreshed.ok, true)
    assert.equal(refreshed.value.times.cold, NOW - 15_000,
      'the forced refresh returns only real committed-event activity')
    assert.ok(refreshed.value.viewTimes.cold >= Date.now() - 1_000,
      'the independent view time is returned for display')
    assert.equal(coldReads, 2, 'refresh bypasses the cold-start cache')
    const polled = await post({ op: 'sessionActivity', sessionIds: ['cold'] })
    assert.equal(polled.value.times.cold, NOW - 15_000,
      'the next poll cannot reintroduce the view time into activity')
    assert.equal(polled.value.viewTimes.cold, refreshed.value.viewTimes.cold,
      'the first delivery-view display timestamp remains stable')
  } finally {
    for (const [name, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[name]
      else process.env[name] = value
    }
  }
})
