import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import vm from 'node:vm'

// Topic lights are reading reminders, not live activity indicators. Exercise
// the real pure selectors without a React or browser DOM, then pin their
// wiring and colors in the Client bundle.
const client = readFileSync(new URL('../src/client.js', import.meta.url), 'utf8')
const definition = client.match(/^    function topicSessionIndicator\([\s\S]*?^    \}$/m)
const statusDefinition = client.match(/^    function topicSessionStatus\([\s\S]*?^    \}$/m)
assert.ok(definition && statusDefinition, 'the Session indicator selectors remain in the browser bundle')
const topicSessionIndicator = vm.runInNewContext(`${definition[0]}; topicSessionIndicator`)
const topicSessionStatus = vm.runInNewContext(`${statusDefinition[0]}; topicSessionStatus`)
/** Cross the vm realm boundary before strict object comparison. */
const statusOf = indicator => {
  const status = topicSessionStatus(indicator, key => key)
  return status === null ? null : { ...status }
}
test('an unread completion is green', () => {
  const indicator = topicSessionIndicator({ unread: true, failed: false })
  assert.equal(indicator, 'unread')
  assert.deepEqual(statusOf(indicator), { state: 'done', label: 'topic.status.unread' })
})

test('an unread execution error is yellow', () => {
  const indicator = topicSessionIndicator({ unread: true, failed: true })
  assert.equal(indicator, 'failed')
  assert.deepEqual(statusOf(indicator), { state: 'warning', label: 'topic.status.failed' })
})

test('a Session awaiting the user\'s decision is yellow', () => {
  const indicator = topicSessionIndicator({ pending: true })
  assert.equal(indicator, 'pending')
  assert.deepEqual(statusOf(indicator), { state: 'warning', label: 'topic.status.pending' })
})

test('pending outranks every attention state except critical', () => {
  for (const [row, expected] of [
    [{ running: true, pending: true }, 'pending'],
    [{ unread: true, pending: true }, 'pending'],
    [{ unread: true, failed: true, pending: true }, 'pending'],
    [{ unread: true, failed: true, pending: true, critical: true }, 'critical'],
  ]) {
    assert.equal(topicSessionIndicator(row), expected)
  }
})

test('a critical Session is red and outranks ordinary unread and error states', () => {
  const indicator = topicSessionIndicator({ unread: true, failed: true, critical: true })
  assert.equal(indicator, 'critical')
  assert.deepEqual(statusOf(indicator), { state: 'error', label: 'topic.status.critical' })
})

test('a running Session with no attention state shows the spinning ongoing glyph', () => {
  const indicator = topicSessionIndicator({ running: true })
  assert.equal(indicator, 'running')
  assert.deepEqual(statusOf(indicator), { state: 'ongoing', label: 'topic.status.running' })
})

test('attention states outrank running', () => {
  for (const [row, expected] of [
    [{ running: true, unread: true }, 'unread'],
    [{ running: true, unread: true, failed: true }, 'failed'],
    [{ running: true, critical: true }, 'critical'],
    [{ running: true, unread: true, critical: true }, 'critical'],
  ]) {
    assert.equal(topicSessionIndicator(row), expected)
  }
})

test('read idle Sessions have no light, including legacy failed flags', () => {
  for (const row of [
    {},
    { unread: false, failed: false },
    { running: false },
    { pending: false },
    { unread: false, failed: true },
  ]) {
    assert.equal(topicSessionIndicator(row), null)
    assert.equal(topicSessionStatus(topicSessionIndicator(row), key => key), null)
  }
})

test('the row and the folded-group projection share the same reading-state selector', () => {
  assert.match(client, /const status = topicSessionStatus\(topicSessionIndicator\(row\), t\)/)
  assert.match(client, /indicators\.set\(sessionId, topicSessionIndicator\(\{[\s\S]*?unread: status\?\.completionUnread === true,[\s\S]*?failed: status\?\.completionFailed === true,[\s\S]*?critical: byId\[sessionId\]\?\.formatStatus === 'migration-required',[\s\S]*?pending: status\?\.pendingInteraction !== undefined,[\s\S]*?running: \(status\?\.running \?\? byId\[sessionId\]\?\.running\) === true/)
  assert.match(client, /critical: summary\.formatStatus === 'migration-required',[\s\S]*?pending: status\?\.pendingInteraction !== undefined,[\s\S]*?running: \(status\?\.running \?\? summary\?\.running\) === true/,
    'the row passes its pending interaction to the same selector')
})

test('Session and group lights use accessible bilingual status labels', () => {
  for (const key of ['status.unread', 'status.failed', 'status.pending', 'status.critical', 'status.running']) {
    assert.equal((client.match(new RegExp(`'topic\\.${key}': '`, 'g')) ?? []).length, 2)
  }
  assert.match(client, /h\(StateDot, \{ key: 'dot', state: status\.state \}\)/)
  assert.match(client, /'data-state': indicator, 'aria-hidden': 'true'/)
})
