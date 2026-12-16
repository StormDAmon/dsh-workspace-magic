import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import vm from 'node:vm'

// The browser bundle uses React.createElement instead of JSX and has no Node
// exports. Exercise its pure prompt-assembly function without emulating React
// or a browser DOM.
const client = readFileSync(new URL('../src/client.js', import.meta.url), 'utf8')
const definition = client.match(/^        function assemblePrompt\([\s\S]*?^        \}$/m)
assert.ok(definition, 'assemblePrompt remains available in the browser bundle')
const assemblePrompt = vm.runInNewContext(`${definition[0]}; assemblePrompt`)

test('joins every level with a single space and adds no wording', () => {
  const chain = [
    { id: 'root', name: 'Root', prompt: 'Root rules.' },
    { id: 'middle', parentId: 'root', name: 'Middle', prompt: 'Middle rules.' },
    { id: 'leaf', parentId: 'middle', name: 'Leaf', prompt: 'Leaf rules.' },
  ]
  assert.equal(assemblePrompt(chain), 'Root rules. Middle rules. Leaf rules.')
  // Group names never leak into the text, and nothing wraps the result.
  assert.equal(assemblePrompt(chain).startsWith(' '), false)
  assert.equal(assemblePrompt(chain).endsWith(' '), false)
  assert.equal(assemblePrompt(chain).includes('Root'), true)
  assert.equal(assemblePrompt(chain).includes('Middle rules.'), true)
  assert.equal(assemblePrompt(chain).includes('\n'), false)
})

test('skips blank levels without leaving a gap or doubling the separator', () => {
  const chain = [
    { id: 'root', name: 'Root', prompt: 'Root rules.' },
    { id: 'blank', parentId: 'root', name: 'Blank', prompt: '  \n' },
    { id: 'none', parentId: 'blank', name: 'None', prompt: '' },
    { id: 'missing', parentId: 'none', name: 'Missing' },
    { id: 'leaf', parentId: 'missing', name: 'Leaf', prompt: 'Leaf rules.' },
  ]
  assert.equal(assemblePrompt(chain), 'Root rules. Leaf rules.')
})

test('returns an empty string when no level has a prompt', () => {
  assert.equal(assemblePrompt([]), '')
  assert.equal(assemblePrompt([{ id: 'a', name: 'A', prompt: '' }]), '')
  assert.equal(assemblePrompt([{ id: 'a', name: 'A', prompt: ' \n\t' }]), '')
  assert.equal(assemblePrompt([{ id: 'a', name: 'A' }]), '')
})

test('keeps each stored prompt verbatim, including its own line breaks', () => {
  const chain = [
    { id: 'root', name: 'Root', prompt: 'Line one\nLine two' },
    { id: 'leaf', parentId: 'root', name: 'Leaf', prompt: 'Line three' },
  ]
  assert.equal(assemblePrompt(chain), 'Line one\nLine two Line three')
})

test('adds the fixed directory prompt as a leading prefix', () => {
  const chain = [
    { id: 'root', name: 'Root', prompt: 'Root rules.', directory: '/repo/app' },
    { id: 'leaf', parentId: 'root', name: 'Leaf', prompt: 'Leaf rules.' },
  ]
  assert.equal(assemblePrompt(chain), '请在 /repo/app 路径下开展工作 Root rules. Leaf rules.')
})

test('nested groups use only the nearest non-empty directory', () => {
  const chain = [
    { id: 'root', name: 'Root', prompt: 'Root rules.', directory: '/repo' },
    { id: 'mid', parentId: 'root', name: 'Mid', prompt: 'Mid rules.', directory: '/repo/docs' },
    { id: 'leaf', parentId: 'mid', name: 'Leaf', prompt: 'Leaf rules.', directory: '  ' },
  ]
  assert.equal(assemblePrompt(chain), '请在 /repo/docs 路径下开展工作 Root rules. Mid rules. Leaf rules.')
  assert.equal(assemblePrompt(chain).includes('/repo '), false, 'the outer directory prompt is not repeated')
})

test('a group without a directory or prompt produces no directory wording', () => {
  assert.equal(assemblePrompt([{ id: 'a', name: 'A', prompt: 'Only prompt.' }]), 'Only prompt.')
  assert.equal(assemblePrompt([{ id: 'a', name: 'A', directory: '' }]), '')
})
