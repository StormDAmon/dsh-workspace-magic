import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import vm from 'node:vm'

// Displayed paths keep their right end visible when the box is narrower than
// the value: the wrapper is RTL only to move the ellipsis to the left, while
// the path itself stays in normal LTR reading order inside a bdi isolate.
// Path inputs stay LTR, right aligned, and pin their scroll position to the
// end whenever they are not being edited.
const client = readFileSync(new URL('../src/client.js', import.meta.url), 'utf8')

/** Read one single-line CSS rule without emulating a browser DOM. */
function cssRule(selector) {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const match = client.match(new RegExp(`${escaped}\\{([^}]*)\\}`))
  assert.ok(match, `${selector} remains in the stylesheet`)
  return Object.fromEntries(match[1].split(';').map(declaration => declaration.split(':')))
}

const pathTextDefinition = client.match(/^    function PathText\([\s\S]*?^    \}$/m)
assert.ok(pathTextDefinition, 'PathText remains in the browser bundle')
const h = (type, props, ...children) => ({ type, props, children })
const PathText = vm.runInNewContext(`${pathTextDefinition[0]}; PathText`, { h })

test('path text clips the left side and keeps the tail visible', () => {
  const rule = cssRule('.wsm-pathText')
  assert.equal(rule.overflow, 'hidden')
  assert.equal(rule['white-space'], 'nowrap')
  assert.equal(rule['text-overflow'], 'ellipsis')
  assert.equal(rule.direction, 'rtl', 'the ellipsis sits on the left')
  assert.equal(rule['text-align'], 'right')
  const isolate = cssRule('.wsm-pathText>bdi')
  assert.equal(isolate.direction, 'ltr', 'the path itself keeps normal reading order')
  assert.equal(isolate['unicode-bidi'], 'isolate', 'bidi text around the path cannot reorder it')
})

test('PathText renders every path inside an LTR bdi and falls back to a full-path title', () => {
  const vnode = PathText({ className: 'wsm-hint', text: '/Users/demo/a very long path/file.txt' })
  assert.equal(vnode.type, 'span')
  assert.equal(vnode.props.className, 'wsm-hint wsm-pathText')
  assert.equal(vnode.props.title, '/Users/demo/a very long path/file.txt')
  const bdi = vnode.children[0]
  assert.equal(bdi.type, 'bdi')
  assert.equal(bdi.props.dir, 'ltr')
  assert.equal(bdi.children[0], '/Users/demo/a very long path/file.txt')

  const button = PathText({ as: 'button', text: '~/short', title: 'Edit path' })
  assert.equal(button.type, 'button')
  assert.equal(button.props.className, 'wsm-pathText')
  assert.equal(button.props.title, 'Edit path')
})

test('path inputs stay LTR and right aligned, and pin the tail after editing', () => {
  const rule = cssRule('.wsm-pathField')
  assert.equal(rule.direction, 'ltr')
  assert.equal(rule['text-align'], 'right')
  const placeholderRule = cssRule('.wsm-pathField:placeholder-shown')
  assert.equal(placeholderRule['text-align'], 'left',
    'the placeholder sits left aligned while the field is empty')
  assert.match(client, /if \(node !== null && document\.activeElement !== node\) node\.scrollLeft = node\.scrollWidth/,
    'an unfocused path input shows the tail when its value changes')
  assert.match(client, /const pinEndAfterBlur = \(\) => \{[\s\S]*?setTimeout\(pinEnd, 0\)/,
    'the tail is pinned after the browser settles the blur event')
})

test('every path-bearing surface uses the shared path components', () => {
  const pathTextUses = client.match(/h\(PathText,/g) ?? []
  const pathInputUses = client.match(/h\(PathInput,/g) ?? []
  assert.ok(pathTextUses.length >= 6, 'browse dialogs, file paths, hover paths and the execution list use PathText')
  assert.ok(pathInputUses.length >= 3, 'directory and working-directory inputs use PathInput')
  for (const marker of [
    /h\(PathText, \{ key: 'path', as: 'div', className: 'wsm-hint', text: listing\?\.path \?\? value \}\)/,
    /h\(PathText, \{ key: 'path', as: 'div', className: 'wsm-hint', text: listing\?\.path \?\? value\.cwd \}\)/,
    /h\(PathText, \{ key: 'cwd', className: 'wsm-execCwd', text: execution\.cwd/,
    /h\(PathText, \{ key: 'path', as: 'div', className: 'wsm-topicHoverPath', text: abbreviateHomePath\(workspace\.path, home\) \}\)/,
    /h\(PathText, \{ key: 'path', as: 'div', className: 'wsm-topicHoverPath'/,
  ]) {
    assert.match(client, marker)
  }
})
