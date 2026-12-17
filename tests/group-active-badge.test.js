import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import vm from 'node:vm'

// A folded group shows the strongest unread status in its subtree: critical
// red, error yellow, otherwise unread green. An expanded group shows its
// Session rows and carries no badge. The subtree
// rule is a pure fold over the group document; exercise it without emulating
// React or a browser DOM, and pin the browser bundle so the badge stays
// wired to the row it decorates.
const client = readFileSync(new URL('../src/client.js', import.meta.url), 'utf8')

/** Rebuild the closure the bundle declares, with its captured inputs as parameters. */
const subtreeSource = client.match(/const collect = \(groupId, seen = new Set\(\)\) => \{[\s\S]*?\n        \}\n/g)
assert.ok(subtreeSource, 'the subtree fold remains in the browser bundle')
const prioritySource = client.match(/^    const TOPIC_INDICATOR_PRIORITY = .*$/m)
const strongestSource = client.match(/^    function strongestTopicIndicator\([\s\S]*?^    \}$/m)
assert.ok(prioritySource && strongestSource, 'the group indicator aggregator remains in the browser bundle')
const strongestTopicIndicator = vm.runInNewContext(
  `${prioritySource[0]}; ${strongestSource[0]}; strongestTopicIndicator`,
)

/**
 * @param {Array<{id: string, parentId?: string, sessionIds: string[]}>} groups
 * @returns {(groupId: string) => string[]} the subtree lookup for that document.
 */
function subtreeOf(groups) {
  const byParent = new Map()
  for (const group of groups) {
    const key = group.parentId ?? undefined
    const bucket = byParent.get(key)
    if (bucket === undefined) byParent.set(key, [group])
    else bucket.push(group)
  }
  const childrenOf = parentId => byParent.get(parentId) ?? []
  const groupsState = { groups }
  return vm.runInNewContext(
    `(() => {
     const groupsState = { groups: __groups };
     const childrenOf = __childrenOf;
     ${subtreeSource[0]}
     const cache = new Map()
      return (groupId) => {
       let ids = cache.get(groupId)
       if (ids === undefined) { ids = collect(groupId); cache.set(groupId, ids) }
       return ids
     }})()`,
    { __groups: groups, __childrenOf: childrenOf },
  )
}
/** Cross the vm realm boundary into a host array so deepEqual compares values, not Array prototypes. */
const subtree = (groups, id) => [...subtreeOf(groups)(id)]

const doc = [
  { id: 'root', sessionIds: ['r1'] },
  { id: 'mid', parentId: 'root', sessionIds: ['m1', 'm2'] },
  { id: 'leaf', parentId: 'mid', sessionIds: ['l1'] },
  { id: 'sibling', parentId: 'root', sessionIds: [] },
  { id: 'other', sessionIds: ['o1'] },
]

test('a group subtree includes its own Sessions and every descendant group\'s', () => {
  assert.deepEqual(subtree(doc, 'root'), ['r1', 'm1', 'm2', 'l1'])
  assert.deepEqual(subtree(doc, 'mid'), ['m1', 'm2', 'l1'])
  assert.deepEqual(subtree(doc, 'leaf'), ['l1'])
})

test('a deep unread Session lights a green badge on every ancestor, never on an unrelated group', () => {
  const unread = new Set(['l1'])
  /** The bundle's rule: folded AND an unread Session somewhere below. */
  const lit = (id, expanded) => !expanded && subtree(doc, id).some(sessionId => unread.has(sessionId))
  // Every level folded: the hidden active row lights each ancestor in turn.
  assert.equal(lit('root', false), true, 'a folded root carries its grandchild\'s hidden activity')
  assert.equal(lit('mid', false), true)
  assert.equal(lit('leaf', false), true)
  // Expanded levels show the row themselves, or lead to a child that does,
  // so they owe no hint.
  assert.equal(lit('root', true), false, 'an expanded root shows the path down to the row')
  assert.equal(lit('mid', true), false)
  assert.equal(lit('leaf', true), false, 'an expanded leaf shows the active row itself')
  // Only the level that is actually folded lights.
  assert.equal(lit('root', true) || lit('mid', false), true, 'with only the mid folded, the mid is the lit level')
  assert.equal(lit('sibling', false), false, 'a folded empty sibling stays dark')
  assert.equal(lit('other', false), false, 'another tree stays dark')
})

test('a read or merely active subtree lights nothing, and an unknown group is empty', () => {
  const unread = new Set()
  for (const group of doc) {
    assert.equal(subtree(doc, group.id).some(id => unread.has(id)), false, `${group.id} stays dark`)
  }
  assert.deepEqual(subtree(doc, 'missing'), [])
})

test('a folded group aggregates critical over error over unread, and an expanded group is dark', () => {
  const indicators = new Map([['r1', 'unread'], ['m1', 'failed'], ['m2', null], ['l1', 'critical']])
  const indicator = (id, expanded) => expanded ? null : strongestTopicIndicator(
    subtree(doc, id).map(sessionId => indicators.get(sessionId)),
  )
  assert.equal(indicator('root', false), 'critical')
  assert.equal(indicator('mid', false), 'critical')
  assert.equal(indicator('leaf', false), 'critical')
  assert.equal(indicator('root', true), null)
  assert.equal(strongestTopicIndicator(['unread', null, 'failed']), 'failed')
  assert.equal(strongestTopicIndicator([null, undefined]), null)
})

test('a corrupt parent link that closes a loop terminates instead of hanging', () => {
  const loop = [
    { id: 'a', parentId: 'b', sessionIds: ['a1'] },
    { id: 'b', parentId: 'a', sessionIds: ['b1'] },
  ]
  assert.deepEqual(subtree(loop, 'a'), ['a1', 'b1'])
  assert.deepEqual(subtree(loop, 'b'), ['b1', 'a1'])
})

test('the browser bundle wires the badge to the row and decorates the logo slot', () => {
  assert.match(client, /const indicator = expanded \? null : strongestTopicIndicator\(\s*subtreeSessionIds\(group\.id\)\.map\(sessionId => sessionIndicators\.get\(sessionId\)\),/,
    'renderGroup aggregates only unread statuses, never the activity set')
  assert.match(client, /h\(TopicGroupRow, \{\s*key: 'head', group, expanded,[\s\S]{0,200}\bindicator,/,
    'TopicGroupRow receives the aggregated indicator')
  // Both the running arc and filled status dots sit inside the icon slot.
  const iconSlot = client.match(/h\('span', \{ key: 'icon', className: 'wsm-topicSlot wsm-topicGroupIcon' \},\s*\[[\s\S]*?\n\s*\]\),/)
  assert.ok(iconSlot, 'the group icon slot is available')
  assert.match(iconSlot[0], /className: `wsm-topicGroupBadge\$\{indicator === 'running' \? ' wsm-topicGroupSpinner' : ''\}`/,
    'the badge is rendered inside the icon slot so it shares the hover swap')
  assert.match(client, /\.wsm-topicGroupIcon\{position:relative\}/,
    'the icon slot is the badge\'s containing block')
  assert.match(client, /\.wsm-topicGroupBadge\[data-state='unread'\]\{[^}]*var\(--dsw-alias-state-success-primary\)/,
    'unread paints with the shared success (green) token')
  assert.match(client, /\.wsm-topicGroupBadge\[data-state='failed'\]\{[^}]*var\(--dsw-alias-state-warn-primary\)/,
    'error paints with the shared warning (yellow) token')
  assert.match(client, /\.wsm-topicGroupBadge\[data-state='critical'\]\{[^}]*var\(--dsw-alias-state-error-primary\)/,
    'critical paints with the shared error (red) token')
  for (const key of ['groupUnread', 'groupFailed', 'groupCritical', 'groupRunning']) {
    assert.equal((client.match(new RegExp(`'topic\\.${key}': '`, 'g')) ?? []).length, 2,
      `both dictionaries name ${key}`)
  }
})

test('a folded running group wears a single arc without a pale halo or nested inner animation', () => {
  // `running` is a real aggregated indicator (lowest priority), so the row
  // must draw something for it. Before this it rendered the plain badge with
  // data-state="running": no fill rule exists for that state, so the badge
  // showed only its bg-base halo — a white, static circle on the logo.
  assert.match(client, /^    const TOPIC_INDICATOR_PRIORITY = \{ running: 1, /m,
    'running is the weakest aggregated indicator')
  assert.match(client, /className: `wsm-topicGroupBadge\$\{indicator === 'running' \? ' wsm-topicGroupSpinner' : ''\}`,\s*'data-state': indicator, 'aria-hidden': 'true'/,
    'the running badge uses the compact spinner variant and keeps its accessible state')
  assert.match(client,
    /\.wsm-topicGroupBadge\.wsm-topicGroupSpinner\{[^}]*position:absolute;top:-4px;right:-4px[^}]*width:10px;height:10px[^}]*border-top-color:var\(--dsw-alias-label-tertiary\);border-right-color:var\(--dsw-alias-label-tertiary\)[^}]*box-shadow:none;animation:wsm-topic-group-spin 1\.2s linear infinite\}/,
    'a compact single arc replaces the nested track and rotor and paints no halo')
  assert.match(client, /@keyframes wsm-topic-group-spin\{to\{transform:rotate\(360deg\)\}\}/,
    'the complete arc turns around its own centre')
  assert.match(client, /@media \(prefers-reduced-motion:reduce\)\{\.wsm-topicGroupBadge\.wsm-topicGroupSpinner\{animation:none\}\}/,
    'reduced-motion preferences suspend the group animation')
  assert.match(client,
    /h\(StateDot, \{ key: 'dot', state: status\.state \}\)/,
    'the Session rows keep the shipped ongoing StateDot animation unchanged')
  // The group glyph is decorative and aria-hidden just like the solid dots;
  // the localized hidden label carries the meaning for assistive technology.
  assert.match(client,
    /indicator === null\s*\?\s*null\s*:\s*\[[\s\S]{0,900}t\(`topic\.group\$\{indicator\[0\]\.toUpperCase\(\)\}\$\{indicator\.slice\(1\)\}`\)/,
    'every indicator, running included, still gets its hidden localized label')
})
