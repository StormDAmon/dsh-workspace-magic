import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import vm from 'node:vm'

// Displayed paths keep their right end visible when the box is narrower than
// the value: the wrapper is RTL only to move the ellipsis to the left, while
// the path itself stays in normal LTR reading order inside a bdi isolate.
// Path inputs stay LTR, left aligned while they fit, and right aligned with
// their tail pinned only when the value overflows.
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

const pathInputDefinition = client.match(/^    function PathInput\([\s\S]*?^    \}$/m)
assert.ok(pathInputDefinition, 'PathInput remains in the browser bundle')

/** Run PathInput with minimal hooks around a measurable input element. */
function renderPathInput(node, focused = false) {
  const effects = []
  const cleanups = []
  const timers = []
  const resizeCallbacks = []
  const cancelledTimers = []
  const PathInput = vm.runInNewContext(`${pathInputDefinition[0]}; PathInput`, {
    h,
    useRef: () => ({ current: node }),
    useCallback: callback => callback,
    useLayoutEffect: callback => { effects.push(callback) },
    document: { activeElement: focused ? node : null },
    ResizeObserver: class {
      constructor(callback) { resizeCallbacks.push(callback) }
      observe() {}
      disconnect() {}
    },
    setTimeout: callback => { timers.push(callback); return callback },
    clearTimeout: callback => { cancelledTimers.push(callback) },
  })
  const vnode = PathInput({ value: node.value })
  for (const effect of effects) {
    const cleanup = effect()
    if (typeof cleanup === 'function') cleanups.push(cleanup)
  }
  return { vnode, resizeCallbacks, timers, cancelledTimers, dispose: () => { for (const cleanup of cleanups) cleanup() } }
}

test('path inputs align by actual overflow and preserve editing behavior', () => {
  const rule = cssRule('.wsm-pathField')
  assert.equal(rule.direction, 'ltr')
  assert.equal(rule['text-align'], 'left')
  assert.equal(cssRule(".wsm-pathField[data-overflow='true']:not(:focus)")['text-align'], 'right')
  const placeholderRule = cssRule('.wsm-pathField:placeholder-shown')
  assert.equal(placeholderRule['text-align'], 'left',
    'the placeholder sits left aligned while the field is empty')

  const shortNode = { value: './docs', scrollWidth: 80, clientWidth: 200, scrollLeft: 40, dataset: {} }
  renderPathInput(shortNode)
  assert.equal(shortNode.dataset.overflow, 'false')
  assert.equal(shortNode.scrollLeft, 0, 'a fitting value starts at its left edge')

  const longNode = { value: '/Users/demo/a/very/long/path', scrollWidth: 400, clientWidth: 200, scrollLeft: 0, dataset: {} }
  const longInput = renderPathInput(longNode)
  assert.equal(longNode.dataset.overflow, 'true')
  assert.equal(longNode.scrollLeft, 400, 'an overflowing unfocused value keeps its tail visible')
  assert.equal(longInput.resizeCallbacks.length, 1, 'resizing the input rechecks its alignment')
  longNode.clientWidth = 500
  longNode.scrollWidth = 400
  longInput.resizeCallbacks[0]()
  assert.equal(longNode.dataset.overflow, 'false')
  assert.equal(longNode.scrollLeft, 0, 'widening the input restores left alignment')

  const editingNode = { value: '/Users/demo/a/very/long/path', scrollWidth: 400, clientWidth: 200, scrollLeft: 37, dataset: { overflow: 'true' } }
  const editingInput = renderPathInput(editingNode, true)
  assert.equal(editingNode.dataset.overflow, 'true')
  assert.equal(editingNode.scrollLeft, 37, 'fitting does not move the native caret while editing')
  editingInput.vnode.props.onBlur({})
  assert.equal(editingInput.timers.length, 1)
  editingInput.timers[0]()
  assert.equal(editingNode.scrollLeft, 37, 'a quick refocus wins over the delayed blur fitting')
  editingInput.vnode.props.onBlur({})
  editingInput.dispose()
  assert.equal(editingInput.cancelledTimers.at(-1), editingInput.timers[1],
    'unmount cleans up the observer and pending blur work')
})

test('every path-bearing surface uses the shared path components', () => {
  const pathTextUses = client.match(/h\(PathText,/g) ?? []
  const pathInputUses = client.match(/h\(PathInput,/g) ?? []
  assert.ok(pathTextUses.length >= 6, 'browse dialogs, file paths, hover paths and the execution list use PathText')
  assert.ok(pathInputUses.length >= 3, 'directory and working-directory inputs use PathInput')
  for (const marker of [
    /h\(PathText, \{ key: 'path', as: 'div', className: 'wsm-hint', text: listing\?\.path \?\? value \}\)/,
    /h\(PathText, \{ key: 'path', as: 'div', className: 'wsm-hint', text: listing\?\.path \?\? value\.cwd \}\)/,
    /h\(PathText, \{[\s\S]{0,200}key: 'cwd',[\s\S]{0,200}className: 'wsm-execCwd',[\s\S]{0,200}text: execution\.cwd\.trim\(\) === '' \? t\('exec\.cwd\.workspace'\) : execution\.cwd/,
    /h\(PathText, \{ key: 'path', as: 'div', className: 'wsm-topicHoverPath', text: abbreviateHomePath\(workspace\.path, home\) \}\)/,
    /h\(PathText, \{ key: 'path', as: 'div', className: 'wsm-topicHoverPath'/,
  ]) {
    assert.match(client, marker)
  }
})
