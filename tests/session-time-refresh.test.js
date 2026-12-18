import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import vm from 'node:vm'

// Only the first view of an unread AI delivery records its view timestamp.
// Merely hovering or focusing a row never changes that timestamp.
const client = readFileSync(new URL('../src/client.js', import.meta.url), 'utf8')
const definition = client.match(/^    function TopicSessionRow\(\{[\s\S]*?^    \}$/m)
assert.ok(definition, 'TopicSessionRow remains in the browser bundle')
const relativeDefinition = client.match(/^    function relativeLabel\([\s\S]*?^    \}$/m)
assert.ok(relativeDefinition, 'relativeLabel remains in the browser bundle')
const relativeLabel = vm.runInNewContext(`${relativeDefinition[0]}; relativeLabel`, {
  relativeTime: (at, now) => {
    const minutes = Math.max(0, Math.floor((now - at) / 60_000))
    return minutes === 0 ? { unit: 'now', n: 0 } : { unit: 'minutes', n: minutes }
  },
})
const t = key => key === 'time.now' ? '刚刚' : key

function renderRow() {
  const opened = []
  const h = (type, props, ...children) => ({ type, props: props ?? {}, children })
  const TopicSessionRow = vm.runInNewContext(`${definition[0]}; TopicSessionRow`, {
    h,
    useId: () => 'menu',
    useOpener: () => false,
    topicSessionIndicator: () => null,
    topicSessionStatus: () => null,
    TopicTime: 'TopicTime',
  })
  const vnode = TopicSessionRow({
    row: { id: 's1', title: 'Session', updatedAt: 1_000, unread: true },
    getTriggerProps: (_target, props) => props,
    onOpen: id => opened.push(id),
    t: key => key,
  })
  const keyboard = vnode.props.onKeyDown
  return { vnode, opened, keyboard }
}

test('hover and keyboard focus never refresh; Enter and Space retain normal opening', () => {
  const { vnode, opened, keyboard } = renderRow()
  assert.equal(vnode.props.onPointerEnter, undefined, 'no hover request')
  assert.equal(vnode.props.onFocus, undefined, 'no focus request')
  vnode.props.onClick()
  assert.deepEqual(opened, ['s1'], 'the existing open action remains unchanged')
  for (const key of ['Enter', ' ']) {
    keyboard({ target: 'row', currentTarget: 'row', key, preventDefault() {} })
  }
  assert.deepEqual(opened, ['s1', 's1', 's1'])
})

test('only an unread AI delivery wires its first open to a persisted view-time refresh', () => {
  const at = 1_000_000
  assert.equal(relativeLabel(at, at, t), '刚刚')
  assert.equal(relativeLabel(at, at + 65_000, t), 'time.minutes',
    'the same timestamp renders fresh relative text with the refreshed clock')
  assert.match(client, /if \(row\.unread\) void refreshSessionOnInspect\(id\)\s+actions\.openSession\(id\)/,
    'only the first unread-delivery open starts a real Host refresh')
  assert.doesNotMatch(client, /onInspect|onPointerEnter: \(\) => \{ onInspect|onFocus: \(\) => \{ onInspect/,
    'ordinary inspection, hover and focus are not refresh triggers')
  assert.match(client, /call\('sessionActivity', \{ sessionIds: \[sessionId\], refresh: true \}\)/,
    'the refresh explicitly bypasses the cached activity timestamp')
  assert.match(client, /const viewedAt = Date\.now\(\)/,
    'the first delivery view records the actual view time')
  assert.match(client, /setSessionViewTimes\(previous => mergeSessionEventTimes\(previous, \{ \[sessionId\]: viewedAt \}\)\)/,
    'that timestamp updates only the display-time state immediately')
  assert.doesNotMatch(client, /setSessionEventTimes\(previous => mergeSessionEventTimes\(previous, \{ \[sessionId\]: viewedAt \}\)\)/,
    'a view timestamp can never enter the activity clock')
  assert.match(client, /sessionDeliveryViewedRef\.current\.add\(sessionId\)/,
    'the synchronous guard survives the native unread acknowledgement rerender')
  assert.match(client, /now: displayNow/, 'Session rows receive that display clock')
  assert.match(client, /sessionViewTimes\[sessionId\]/, 'the row reads its separate view time')
  assert.match(client, /mergeSessionEventTimes\(previous, value\.viewTimes\)/,
    'the Host display timestamp is restored independently after a page reload')
  const { vnode } = renderRow()
  const time = vnode.children[0].find(child => child?.type === 'TopicTime')
  assert.equal(time.props.at, 1_000, 'the row timestamp comes from the recorded delivery-view state')
})

test('the delivery refresh cannot advance activity sorting or automatic folding', () => {
  const displayClock = client.indexOf('const [displayNow, setDisplayNow]')
  const activityClock = client.indexOf('const [activityNow, setActivityNow]')
  assert.ok(displayClock >= 0 && activityClock > displayClock, 'the two clocks are separate')
  assert.match(client, /recentlyUpdated\(effectiveUpdatedAt\(sessionId\), activityNow\)/,
    'activity and fold protection use only the activity clock')
  const activity = client.match(/const isActiveSession = \(sessionId, includeSelection = true\) => \{[\s\S]*?\n      \}/)
  assert.ok(activity, 'the real activity predicate remains available')
  assert.doesNotMatch(activity[0], /sessionViewTimes/, 'view time never makes a Session active')
  assert.match(client, /if \(activityNow >= sortHoldUntil\) return current/,
    'the workspace ordering hold uses only the activity clock')
  const inspect = client.match(/const refreshSessionOnInspect = useCallback\(async \(sessionId\) => \{([\s\S]*?)\n      \}, \[byId\]\)/)
  assert.ok(inspect, 'the delivery refresh handler remains available')
  assert.doesNotMatch(inspect[1], /setActivityNow/,
    'delivery refresh never advances the activity/folding clock')
  assert.match(client, /setDisplayNow\(current\)\s+setActivityNow\(current\)/,
    'the regular automatic scan still refreshes both clocks together')
})

test('a real Host refresh merges newer event times and ignores stale or invalid values', () => {
  const source = client.match(/^    function mergeSessionEventTimes\([\s\S]*?^    \}$/m)
  assert.ok(source, 'mergeSessionEventTimes remains in the browser bundle')
  const merge = vm.runInNewContext(`${source[0]}; mergeSessionEventTimes`)
  const previous = { s1: 1_000, s2: 2_000 }
  const next = merge(previous, { s1: 3_000, s2: 1_500, s3: 'not-a-time' })
  assert.deepEqual({ ...next }, { s1: 3_000, s2: 2_000 })
  assert.deepEqual({ ...previous }, { s1: 1_000, s2: 2_000 }, 'state updates are immutable')
  assert.equal(merge(next, { s1: 3_000 }), next, 'an unchanged read avoids a needless render')
})
