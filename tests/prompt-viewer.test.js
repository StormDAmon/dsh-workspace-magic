import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import vm from 'node:vm'

// The browser bundle uses React.createElement instead of JSX and has no Node
// exports. Exercise its pure prompt-selection function without emulating React
// or a browser DOM.
const client = readFileSync(new URL('../src/client.js', import.meta.url), 'utf8')
const definition = client.match(/^    function promptEntries\([\s\S]*?^    \}$/m)
assert.ok(definition, 'promptEntries remains available in the browser bundle')
const promptEntries = vm.runInNewContext(`${definition[0]}; promptEntries`)

test('shows only prompts in the current Session ancestry from the loaded group document', () => {
  const groups = [
    { id: 'root', name: 'Root', prompt: 'Root rules', sessionIds: [] },
    { id: 'leaf', parentId: 'root', name: 'Leaf', prompt: 'Leaf rules', sessionIds: ['s1'] },
    { id: 'empty', parentId: 'root', name: 'Empty', prompt: ' \n', sessionIds: ['s2'] },
    { id: 'empty-root', name: 'Empty root', prompt: '', sessionIds: [] },
    { id: 'all-empty', parentId: 'empty-root', name: 'Empty leaf', prompt: ' \n', sessionIds: ['s3'] },
    { id: 'unrelated', name: 'Other', prompt: 'Other rules', sessionIds: [] },
  ]
  assert.deepEqual(JSON.parse(JSON.stringify(promptEntries(groups, 's1'))), [
    { name: 'Root', text: 'Root rules' },
    { name: 'Leaf', text: 'Leaf rules' },
  ])
  assert.deepEqual(JSON.parse(JSON.stringify(promptEntries(groups, 's2'))), [
    { name: 'Root', text: 'Root rules' },
  ])
  assert.equal(promptEntries(groups, 's3').length, 0)
  assert.equal(promptEntries(groups, 'ordinary-session').length, 0)
  assert.equal(promptEntries(groups, undefined).length, 0)
  assert.equal(promptEntries([], 's1').length, 0)
  assert.equal(promptEntries([
    { id: 'empty', name: 'Empty', prompt: '', sessionIds: ['s1'] },
  ], 's1').length, 0)
})

test('lists every nonblank group prompt from the outermost to the leaf', () => {
  const groups = [
    { id: 'leaf', parentId: 'empty', name: 'Leaf', prompt: 'Leaf rules\nKeep both lines.', sessionIds: ['s1'] },
    { id: 'root', name: 'Root', prompt: 'Root rules', sessionIds: [] },
    { id: 'empty', parentId: 'root', name: 'Empty', prompt: '  \n', sessionIds: [] },
  ]
  assert.deepEqual(
    JSON.parse(JSON.stringify(promptEntries(groups, 's1'))),
    [
      { name: 'Root', text: 'Root rules' },
      { name: 'Leaf', text: 'Leaf rules\nKeep both lines.' },
    ],
  )
})

test('shows the current group configuration without an extra Host read', () => {
  const groups = [
    { id: 'root', name: 'Renamed', prompt: 'New rules', sessionIds: ['s1'] },
  ]
  assert.deepEqual(
    JSON.parse(JSON.stringify(promptEntries(groups, 's1'))),
    [{ name: 'Renamed', text: 'New rules' }],
  )
})

test('follows current membership and ignores unrelated prompts', () => {
  const groups = [
    { id: 'other', name: 'Other', prompt: 'Other rules', sessionIds: ['s1'] },
  ]
  assert.deepEqual(
    JSON.parse(JSON.stringify(promptEntries(groups, 's1'))),
    [{ name: 'Other', text: 'Other rules' }],
  )
  assert.equal(promptEntries([], 's1').length, 0)
})

test('shows the nearest non-empty directory prompt and lists it first', () => {
  const groups = [
    { id: 'root', name: 'Root', prompt: 'Root rules', directory: '/repo', sessionIds: [] },
    { id: 'mid', name: 'Mid', prompt: 'Mid rules', directory: ' /repo/docs ', sessionIds: ['s1'], parentId: 'root' },
    { id: 'leaf', name: 'Leaf', prompt: '', directory: '   ', sessionIds: [], parentId: 'mid' },
    { id: 'none', name: 'None', prompt: '', sessionIds: [] },
  ]
  assert.deepEqual(JSON.parse(JSON.stringify(promptEntries(groups, 's1'))), [
    { name: 'Mid', text: '请在 /repo/docs 路径下开展工作' },
    { name: 'Root', text: 'Root rules' },
    { name: 'Mid', text: 'Mid rules' },
  ])
  assert.equal(promptEntries(groups, 's1').some(entry => entry.text.includes('/repo 路径')), false)
})
