import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'

// Sibling group and Session rows must agree on BOTH leading edges. Checking
// only the icon padding is insufficient: a different flex gap would still
// leave their names two pixels apart.
const client = readFileSync(new URL('../src/client.js', import.meta.url), 'utf8')

/** Read a single-line CSS rule without emulating a browser DOM. */
function cssRule(selector) {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const match = client.match(new RegExp(`${escaped}\\{([^}]*)\\}`))
  assert.ok(match, `${selector} remains in the topic stylesheet`)
  return Object.fromEntries(match[1].split(';').map(declaration => declaration.split(':')))
}

test('sibling group and Session rows align their logos and names', () => {
  const group = cssRule('.wsm-topicGroupRow')
  const session = cssRule('.wsm-topicSessionRow')
  const leading = 'calc(18px + var(--dsh-workspace-indent, 0px))'

  assert.equal(group.padding, `0 6px 0 ${leading}`)
  assert.equal(session.padding, `0 6px 0 ${leading}`,
    'the status/logo cells start at the same left edge')
  assert.equal(group.gap, '6px')
  assert.equal(session.gap, '6px',
    'the title/name cells also start at the same left edge')
  assert.equal(cssRule('.wsm-topicSlot').width, '16px',
    'both rows use the shared icon cell width')
})

test('a group\'s direct Sessions match its subgroup children without flattening either', () => {
  const group = cssRule('.wsm-topicGroupRow')
  const nestedSession = cssRule('.wsm-topicGroupBody>.wsm-topicSessionRow')
  const subgroupStep = cssRule('.wsm-topicSubgroupList')['margin-left']
  const groupIndent = Number(group.padding.match(/0 6px 0 calc\((\d+)px/)[1])
  const nestedIndent = Number(nestedSession['padding-left'].match(/calc\((\d+)px/)[1])

  assert.equal(subgroupStep, '12px')
  assert.equal(nestedIndent, groupIndent + Number.parseInt(subgroupStep, 10),
    'direct Sessions and subgroups share the same 12px child-level step')
  assert.equal(cssRule('.wsm-topicSessionRow').gap, cssRule('.wsm-topicGroupRow').gap,
    'their matching flex gaps keep the names aligned after the icon cells')
})
