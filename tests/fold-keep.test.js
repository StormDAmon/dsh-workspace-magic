import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import vm from 'node:vm'

// The two-row keep belongs to every list on its own — each group's Sessions
// and each Workspace's ungrouped Sessions — never to the topic tree as a
// whole. Exercise the pure rule and the real list renderer without React or
// a browser DOM.
const client = readFileSync(new URL('../src/client.js', import.meta.url), 'utf8')

/** Pull one top-level bundle function out by name so it runs in isolation. */
function bundleFunction(name) {
  const definition = client.match(new RegExp(`^    function ${name}\\([\\s\\S]*?^    \\}$`, 'm'))
  assert.ok(definition, `${name} remains available in the browser bundle`)
  return definition[0]
}
function bundleConstant(name) {
  const match = client.match(new RegExp(`^    const ${name} = (\\d+)$`, 'm'))
  assert.ok(match, `${name} is declared`)
  return Number(match[1])
}

const KEEP = bundleConstant('TOPIC_SESSION_FOLD_KEEP')
const BASE = bundleConstant('TOPIC_SESSION_WATERMARK_BASE')
const STEP = bundleConstant('TOPIC_SESSION_WATERMARK_STEP')
const keptFoldedRows = vm.runInNewContext(
  `const TOPIC_SESSION_FOLD_KEEP = ${KEEP}; ${bundleFunction('keptFoldedRows')}; keptFoldedRows`,
)

const ids = (n, prefix = 's') => Array.from({ length: n }, (_, i) => `${prefix}${i + 1}`)
/** `foldsAway` is true for an inactive Session: with every Session idle, all rows fold. */
const allInactive = () => true
const kept = (sessionIds, foldsAway = allInactive, blank = () => false) =>
  [...keptFoldedRows(sessionIds, foldsAway, blank)]

test('every all-inactive list keeps its own first two rows', () => {
  assert.equal(KEEP, 2)
  assert.deepEqual(kept(ids(5, 'a')), ['a1', 'a2'])
  assert.deepEqual(kept(ids(5, 'b')), ['b1', 'b2'])
  assert.deepEqual(kept(ids(5, 'c')), ['c1', 'c2'])
})

test('a short list neither borrows nor lends keep positions', () => {
  assert.deepEqual(kept([]), [])
  assert.deepEqual(kept(['only']), ['only'])
  assert.deepEqual(kept(ids(5, 'next')), ['next1', 'next2'])
})

test('an active Session takes one of the two positions like an inactive one', () => {
  const active = new Set(['s1'])
  assert.deepEqual(kept(['s1', 's2', 's3'], id => !active.has(id)), ['s1', 's2'])
})

test('active rows beyond the two positions still survive the fold', () => {
  const active = new Set(['s3'])
  assert.deepEqual(kept(['s1', 's2', 's3', 's4'], id => !active.has(id)), ['s1', 's2', 's3'])
})

test('blank drafts stay outside the keep and never spend a position', () => {
  const blank = id => id.startsWith('blank')
  assert.deepEqual(kept(['blank1', 's1', 'blank2', 's2', 's3', 's4'], allInactive, blank), ['s1', 's2'])
  assert.deepEqual(kept(['blank1', 'blank2'], allInactive, blank), [])
})

test('every call starts with a full budget — nothing carries over between calls', () => {
  assert.deepEqual(kept(ids(5)), ['s1', 's2'])
  assert.deepEqual(kept(ids(5)), ['s1', 's2'])
})

test('the topic view shares no keep budget between lists', () => {
  assert.doesNotMatch(client, /globalFoldKeep/, 'no tree-wide keep budget remains')
  const renderer = client.match(/^      const foldSessions = \(sessionIds, key\) => \{[\s\S]*?^      \}$/m)
  assert.ok(renderer, 'foldSessions remains available in the browser bundle')
  assert.match(renderer[0], /keptFoldedRows\(visibleIds, foldsAway, isBlank\)/,
    'the fold consults the per-list keep with no shared budget')
  // Both kinds of list go through the same renderer, so both keep two rows.
  assert.match(client, /foldSessions\(group\.sessionIds, group\.id\)/,
    'group Session lists use the per-list fold')
  assert.match(client, /foldSessions\(sessionIds, `\$\{workspace\.workspaceId\}:ungrouped`\)/,
    'ungrouped Session lists use the per-list fold')
})

/**
 * Run the real `foldSessions` renderer with plain stand-ins for the React
 * state it reads, so the per-list keep is checked where it is applied.
 */
function foldScope({ folded = [], expanded = [], active = [], watermarks = {} } = {}) {
  const foldedInactive = new Set(folded)
  const manualExpandedInactive = new Set(expanded)
  const sessionWatermarks = { ...watermarks }
  const calls = []
  const applySet = (set, updater) => {
    const next = updater(new Set(set))
    set.clear()
    for (const value of next) set.add(value)
    return next
  }
  const scope = {
    TOPIC_SESSION_WATERMARK_BASE: BASE,
    TOPIC_SESSION_WATERMARK_STEP: STEP,
    activeSessionIds: new Set(active),
    attentionIds: new Set(active),
    foldedInactive,
    manualExpandedInactive,
    sessionWatermarks,
    orderTopicSessions: sessionIds => sessionIds,
    visibleTopicSessionIds: sessionIds => sessionIds,
    // Every id names a non-blank Session with a rendered row.
    byId: new Proxy({}, { get: (_, key) => (typeof key === 'string' ? {} : undefined) }),
    renderSession: sessionId => ({ session: sessionId }),
    h: (tag, props, ...children) => ({ tag, ...props, children }),
    t: (key, params) => (params === undefined ? key : `${key}:${params.n}`),
    setFoldedInactive: updater => calls.push(['foldedInactive', [...applySet(foldedInactive, updater)]]),
    setManualExpandedInactive: updater => calls.push(['manualExpandedInactive', [...applySet(manualExpandedInactive, updater)]]),
    setSessionWatermarks: (updater) => {
      const next = updater({ ...sessionWatermarks })
      for (const key of Object.keys(sessionWatermarks)) delete sessionWatermarks[key]
      Object.assign(sessionWatermarks, next)
      calls.push(['sessionWatermarks', { ...next }])
    },
  }
  const foldSessions = vm.runInNewContext(
    `${bundleFunction('requiredTopicWatermark')}\n${bundleFunction('topicWatermarkRows')}\n`
    + `${bundleFunction('keptFoldedRows')}\nconst TOPIC_SESSION_FOLD_KEEP = ${KEEP};\n`
    + `${client.match(/^      const foldSessions = \(sessionIds, key\) => \{[\s\S]*?^      \}$/m)[0]}\nfoldSessions`,
    scope,
  )
  return { foldSessions, calls, foldedInactive, manualExpandedInactive, sessionWatermarks }
}

// The renderer runs in another realm, so copy its arrays into this one
// before comparing: deepStrictEqual also checks the array prototype.
const visibleRows = result => Array.from(result).filter(node => node.session !== undefined).map(node => node.session)
const overflow = (result) => {
  const node = result.find(child => child?.className === 'wsm-topicOverflowActions')
  return node === undefined ? [] : Array.from(node.children[0])
}
const buttonLabels = result => overflow(result).map(button => button.children[0])

test('after "Show less" every group and the ungrouped list each keep two rows', () => {
  const { foldSessions } = foldScope({ folded: ['g1', 'g2', 'w:ungrouped'] })
  const groupA = foldSessions(ids(4, 'a'), 'g1')
  const groupB = foldSessions(ids(4, 'b'), 'g2')
  const ungrouped = foldSessions(ids(3, 'u'), 'w:ungrouped')
  assert.deepEqual(visibleRows(groupA), ['a1', 'a2'])
  assert.deepEqual(buttonLabels(groupA), ['topic.sessions.expand:2'])
  assert.deepEqual(visibleRows(groupB), ['b1', 'b2'])
  assert.deepEqual(buttonLabels(groupB), ['topic.sessions.expand:2'])
  assert.deepEqual(visibleRows(ungrouped), ['u1', 'u2'])
  assert.deepEqual(buttonLabels(ungrouped), ['topic.sessions.expand:1'])
})

test('the auto scan folds every list to two rows on its own', () => {
  const { foldSessions } = foldScope()
  for (const key of ['g1', 'g2', 'w:ungrouped']) {
    const result = foldSessions(ids(6, key), key)
    assert.deepEqual(visibleRows(result), [`${key}1`, `${key}2`], `${key} keeps its own two rows`)
    assert.deepEqual(buttonLabels(result), ['topic.sessions.expand:4'])
  }
})

test('a folded list keeps every active row besides its own two', () => {
  const { foldSessions } = foldScope({ folded: ['g1'], active: ['a4'] })
  const result = foldSessions(ids(6, 'a'), 'g1')
  assert.deepEqual(visibleRows(result), ['a1', 'a2', 'a4'])
  assert.deepEqual(buttonLabels(result), ['topic.sessions.expand:3'])
})

test('a list whose rows are all active shows no overflow buttons', () => {
  const { foldSessions } = foldScope({ folded: ['g1'], active: ids(3, 'a') })
  const result = foldSessions(ids(3, 'a'), 'g1')
  assert.deepEqual(visibleRows(result), ['a1', 'a2', 'a3'])
  assert.deepEqual(overflow(result), [])
})

test('a folded list with no more than two rows renders no empty overflow row', () => {
  const { foldSessions } = foldScope({ folded: ['g1'] })
  const result = foldSessions(ids(2, 'a'), 'g1')
  assert.deepEqual(visibleRows(result), ['a1', 'a2'])
  assert.equal(result.length, 2, 'only the two Session rows come back')
})

test('"Show less" folds only the list it belongs to', () => {
  const { foldSessions, calls, foldedInactive } = foldScope({ expanded: ['g1', 'g2'] })
  const first = foldSessions(ids(6, 'a'), 'g1')
  assert.deepEqual(visibleRows(first), ['a1', 'a2', 'a3', 'a4', 'a5'], 'an unfolded list shows its watermark rows')
  assert.deepEqual(buttonLabels(first), ['topic.sessions.collapse', 'topic.sessions.expand:1'])
  const collapse = overflow(first).find(button => button.key === 'collapse')
  collapse.onClick()
  assert.deepEqual(calls.map(([kind]) => kind), ['sessionWatermarks', 'foldedInactive', 'manualExpandedInactive'])
  assert.deepEqual([...foldedInactive], ['g1'], 'only the clicked list is marked folded')
  assert.deepEqual(visibleRows(foldSessions(ids(6, 'b'), 'g2')), ['b1', 'b2', 'b3', 'b4', 'b5'],
    'the sibling list is untouched')
})
