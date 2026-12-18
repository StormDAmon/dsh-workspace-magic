import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import vm from 'node:vm'

// The five-minute rule is a row-level guard: it keeps recently updated
// Sessions out of the inactive-row fold ("Show less" and the auto scan).
// Folding a group or Workspace is a container toggle and must stay free of
// that guard. Exercise the predicate and the real toggle handlers without a
// browser DOM.
const client = readFileSync(new URL('../src/client.js', import.meta.url), 'utf8')
const windowDeclaration = client.match(/^    const ACTIVITY_WINDOW_MS = ([^\n]+)$/m)
const definition = client.match(/^    function recentlyUpdated\([\s\S]*?^    \}$/m)
assert.ok(windowDeclaration, 'ACTIVITY_WINDOW_MS is declared')
assert.ok(definition, 'recentlyUpdated remains available in the browser bundle')
const recentlyUpdated = vm.runInNewContext(
  `const ACTIVITY_WINDOW_MS = ${windowDeclaration[1]}; ${definition[0]}; recentlyUpdated`,
)
const WINDOW = 5 * 60_000
const now = 10_000_000

/** Pull one top-level bundle function out by name so it runs in isolation. */
function bundleFunction(name) {
  const definition = client.match(new RegExp(`^    function ${name}\\([\\s\\S]*?^    \\}$`, 'm'))
  assert.ok(definition, `${name} remains available in the browser bundle`)
  return definition[0]
}

test('a Session updated less than five minutes ago cannot fold', () => {
  assert.equal(recentlyUpdated(now, now), true)
  assert.equal(recentlyUpdated(now - WINDOW + 1, now), true)
})

test('the guard expires exactly five minutes after the latest update', () => {
  assert.equal(recentlyUpdated(now - WINDOW, now), false)
  assert.equal(recentlyUpdated(now - WINDOW - 1, now), false)
})

test('a missing update timestamp does not block folding', () => {
  assert.equal(recentlyUpdated(undefined, now), false)
  assert.equal(recentlyUpdated(Number.NaN, now), false)
})

test('archiving does not bypass recent-update protection', () => {
  const recent = client.indexOf('if (recentlyUpdated(effectiveUpdatedAt(sessionId), activityNow)) return true')
  const archived = client.indexOf('if (archivedSet.has(sessionId)) return false', recent - 400)
  assert.ok(recent >= 0 && archived > recent,
    'recency is checked before the archived early return')
})

test('the inactive-row fold still keeps recently updated Sessions', () => {
  assert.match(client,
    /if \(recentlyUpdated\(effectiveUpdatedAt\(sessionId\), activityNow\)\) return true/,
    'inactive row folding uses the shared recent-update guard on the effective time')
  assert.match(client,
    /const effectiveUpdatedAt = \(sessionId\) => latestSessionUpdate\(\s*byId\[sessionId\]\?\.updatedAt,\s*sessionEventTimes\[sessionId\],\s*\)/,
    'the effective time combines the native prompt time with the newest Session event time')
  assert.match(client,
    /const foldsAway = \(sessionId\) => !activeSessionIds\.has\(sessionId\)/,
    'the row fold is driven by the active predicate that includes recency')
  assert.doesNotMatch(client, /recentFoldGuard/,
    'the obsolete "cannot collapse" notice is gone from the browser bundle')
})

test('the 5-minute clock uses the later of the native prompt time and the newest Session event', () => {
  const definition = client.match(/^    function latestSessionUpdate\([\s\S]*?^    \}$/m)
  assert.ok(definition, 'latestSessionUpdate remains available in the browser bundle')
  const latestSessionUpdate = vm.runInNewContext(`${definition[0]}; latestSessionUpdate`)
  const tenMinutesAgo = now - 10 * 60_000
  const oneMinuteAgo = now - 60_000
  assert.equal(latestSessionUpdate(tenMinutesAgo, oneMinuteAgo), oneMinuteAgo,
    'an AI update one minute ago wins over the user prompt ten minutes ago')
  assert.equal(latestSessionUpdate(oneMinuteAgo, tenMinutesAgo), oneMinuteAgo,
    'a newer user prompt still wins over an older Session event')
  assert.equal(latestSessionUpdate(undefined, oneMinuteAgo), oneMinuteAgo)
  assert.equal(latestSessionUpdate(oneMinuteAgo, undefined), oneMinuteAgo)
  assert.equal(latestSessionUpdate(undefined, undefined), undefined)
  assert.equal(latestSessionUpdate(Number.NaN, Number.NaN), undefined)
  assert.equal(recentlyUpdated(latestSessionUpdate(tenMinutesAgo, oneMinuteAgo), now), true,
    'a session whose last AI event was one minute ago stays protected')
  assert.equal(recentlyUpdated(latestSessionUpdate(tenMinutesAgo, tenMinutesAgo), now), false,
    'a session silent for ten minutes is foldable again')
})

test('the browser polls the Host event activity and applies it to the row clock', () => {
  assert.match(client, /const SESSION_ACTIVITY_POLL_MS = 5_000/,
    'the view polls new Session activity on a short interval')
  assert.match(client, /call\('sessionActivity', \{ sessionIds \}\)/,
    'the view asks the Host route for the latest committed event times')
  assert.match(client, /const \[sessionEventTimes, setSessionEventTimes\] = useState\(\{\}\)/,
    'the view keeps the Host event times in state')
  assert.match(client, /updatedAt: latestSessionUpdate\(\s*effectiveUpdatedAt\(sessionId\) \?\? summary\.updatedAt,\s*sessionViewTimes\[sessionId\],\s*\)/,
    'session rows render the effective update time')
  assert.match(client, /const a = effectiveUpdatedAt\(left\) \?\? 0/,
    'the "updated" ordering uses the effective update time')
})

test('collapsing a group is never refused because a Session inside is recent', () => {
  const handler = client.match(/h\(TopicGroupRow, \{[\s\S]*?onToggle: (\(\) => \{[\s\S]*?\n            \}),/)
  assert.ok(handler, 'renderGroup declares an inline onToggle handler')
  const calls = []
  const scope = {
    expanded: true,
    group: { id: 'g1', sessionIds: ['s1'] },
    actions: { setGroupExpanded: (id, value) => calls.push(['setGroupExpanded', id, value]) },
    clearWatermarksForSubtree: id => calls.push(['clearWatermarksForSubtree', id]),
    byId: { s1: { updatedAt: now - 60_000 } },
    now,
    notify: text => calls.push(['notify', text]),
    t: key => key,
  }
  scope.notify = text => calls.push(['notify', text])
  const toggle = vm.runInNewContext(`(${handler[1]})`, scope)
  toggle()
  assert.deepEqual(calls, [
    ['clearWatermarksForSubtree', 'g1'],
    ['setGroupExpanded', 'g1', false],
  ], 'a recent Session in the group does not block or replace the collapse')
})

test('collapsing a Workspace or a parent Workspace is never blocked by recent Sessions', () => {
  const collapsed = new Set()
  const calls = []
  const items = [
    { workspaceId: 'parent', path: '/repo', title: 'repo', sessionIds: [] },
    { workspaceId: 'child', path: '/repo/app', title: 'app', sessionIds: ['s1'] },
  ]
  const scope = {
    collapsed,
    workspaceItems: items,
    workspaceTree: vm.runInNewContext(
      `${bundleFunction('folderPath')}\n${bundleFunction('owningParentFolder')}\n${bundleFunction('workspaceTree')}\nworkspaceTree`,
    ),
    groupsState: { groups: [] },
    setSortHoldUntil: fn => fn(0),
    setCollapsed: fn => { for (const next of [fn(new Set(collapsed))]) { collapsed.clear(); for (const id of next) collapsed.add(id) } },
    setFoldedInactive: fn => fn(new Set()),
    setManualExpandedInactive: fn => fn(new Set()),
    clearWatermarksForKey: id => calls.push(['clearWatermarksForKey', id]),
    WORKSPACE_CLICK_SORT_HOLD_MS: 30_000,
    Date: { now: () => 1_000_000 },
    byId: { s1: { updatedAt: now - 60_000 } },
    now,
    notify: text => calls.push(['notify', text]),
    t: key => key,
  }
  const toggleCollapse = vm.runInNewContext(
    `${client.match(/^      const toggleCollapse = \(id\) => \{[\s\S]*?^      \}$/m)[0]}; toggleCollapse`,
    scope,
  )
  toggleCollapse('child')
  assert.equal(collapsed.has('child'), true, 'the Workspace holding a recent Session folds')
  toggleCollapse('parent')
  assert.equal(collapsed.has('parent'), true, 'a parent Workspace with a recent nested Session folds')
  assert.equal(calls.some(([kind]) => kind === 'notify'), false, 'no refusal notice is shown')
  toggleCollapse('child')
  toggleCollapse('parent')
  assert.equal(collapsed.size, 0, 'both Workspaces expand again')
})
