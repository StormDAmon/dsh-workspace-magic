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
// The browser binds its dictionary before calling the pure assembler. Supply
// the same two languages here so the fixed prefix follows the app locale.
function assembleInLanguage(chain, language) {
  const dictionaries = {
    zh: { 'prompt.projectPrefix': '本工程内的：' },
    en: { 'prompt.projectPrefix': 'Within this project: ' },
  }
  const t = key => dictionaries[language][key]
  return vm.runInNewContext(`${definition[0]}; assemblePrompt`, { t })(chain)
}
const assemblePrompt = chain => assembleInLanguage(chain, 'zh')

test('joins every level after the fixed label with single spaces', () => {
  const chain = [
    { id: 'root', name: 'Root', prompt: 'Root rules.' },
    { id: 'middle', parentId: 'root', name: 'Middle', prompt: 'Middle rules.' },
    { id: 'leaf', parentId: 'middle', name: 'Leaf', prompt: 'Leaf rules.' },
  ]
  assert.equal(assemblePrompt(chain), '本工程内的：Root rules. Middle rules. Leaf rules.')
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
  assert.equal(assemblePrompt(chain), '本工程内的：Root rules. Leaf rules.')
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
  assert.equal(assemblePrompt(chain), '本工程内的：Line one\nLine two Line three')
})

test('puts the fixed label before the directory prompt', () => {
  const chain = [
    { id: 'root', name: 'Root', prompt: 'Root rules.', directory: '/repo/app' },
    { id: 'leaf', parentId: 'root', name: 'Leaf', prompt: 'Leaf rules.' },
  ]
  assert.equal(assemblePrompt(chain), '本工程内的：请在 /repo/app 路径下开展工作 Root rules. Leaf rules.')
})

test('nested groups use only the nearest non-empty directory', () => {
  const chain = [
    { id: 'root', name: 'Root', prompt: 'Root rules.', directory: '/repo' },
    { id: 'mid', parentId: 'root', name: 'Mid', prompt: 'Mid rules.', directory: '/repo/docs' },
    { id: 'leaf', parentId: 'mid', name: 'Leaf', prompt: 'Leaf rules.', directory: '  ' },
  ]
  assert.equal(assemblePrompt(chain), '本工程内的：请在 /repo/docs 路径下开展工作 Root rules. Mid rules. Leaf rules.')
  assert.equal(assemblePrompt(chain).includes('/repo '), false, 'the outer directory prompt is not repeated')
})

test('a group without a directory or prompt produces no directory wording', () => {
  assert.equal(assemblePrompt([{ id: 'a', name: 'A', prompt: 'Only prompt.' }]), '本工程内的：Only prompt.')
  assert.equal(assemblePrompt([{ id: 'a', name: 'A', directory: '/repo/app' }]), '本工程内的：请在 /repo/app 路径下开展工作')
  assert.equal(assemblePrompt([{ id: 'a', name: 'A', directory: '' }]), '')
})

test('translates only the fixed prefix outside a Chinese locale', () => {
  const chain = [
    { id: 'root', name: 'Root', prompt: '遵守项目规范', directory: '/repo' },
    { id: 'leaf', parentId: 'root', name: 'Leaf', prompt: 'Add tests.' },
  ]
  assert.equal(assembleInLanguage(chain, 'en'), 'Within this project: 请在 /repo 路径下开展工作 遵守项目规范 Add tests.')
  assert.equal(assembleInLanguage([{ id: 'a', name: 'A', directory: '' }], 'en'), '')
})

test('the browser dictionaries carry both localized prompt labels', () => {
  assert.match(client, /'prompt\.projectPrefix': '本工程内的：'/)
  assert.match(client, /'prompt\.projectPrefix': 'Within this project: '/)
  assert.equal(client.includes("'prompt.directory'"), false)
})
