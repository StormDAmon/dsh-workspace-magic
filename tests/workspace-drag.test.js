import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import vm from 'node:vm'

// Workspace rows are draggable in the Magic groups view, mirroring the shipped
// browser's workspace reorder gesture. Exercise the pure drop/anchor helpers
// without a browser DOM, then pin the bundle wiring and the drop marker CSS.
const client = readFileSync(new URL('../src/client.js', import.meta.url), 'utf8')

function helper(name) {
  const definition = client.match(new RegExp(`^    function ${name}\\([\\s\\S]*?^    \\}$`, 'm'))
  assert.ok(definition, `${name} remains available in the browser bundle`)
  return vm.runInNewContext(`${definition[0]}; ${name}`)
}

test('the drop band splits a Workspace row into before and after halves', () => {
  const workspaceDropPosition = helper('workspaceDropPosition')
  assert.equal(workspaceDropPosition(0, 32), 'before')
  assert.equal(workspaceDropPosition(15.9, 32), 'before')
  assert.equal(workspaceDropPosition(16, 32), 'after')
  assert.equal(workspaceDropPosition(31, 32), 'after')
  assert.equal(workspaceDropPosition(5, 0), 'after', 'a zero-height row never throws')
})

test('the reorder anchor resolves before, after, and unchanged positions', () => {
  const workspaceReorderAnchor = helper('workspaceReorderAnchor')
  const siblings = ['a', 'b', 'c', 'd']
  assert.deepEqual({ ...workspaceReorderAnchor(siblings, 'a', 'c', 'before') }, { anchor: 'c' })
  assert.deepEqual({ ...workspaceReorderAnchor(siblings, 'a', 'c', 'after') }, { anchor: 'd' })
  assert.deepEqual({ ...workspaceReorderAnchor(siblings, 'd', 'a', 'before') }, { anchor: 'a' })
  assert.deepEqual({ ...workspaceReorderAnchor(siblings, 'b', 'd', 'after') }, { anchor: undefined },
    'dropping after the last sibling appends (no anchor)')
  assert.equal(workspaceReorderAnchor(siblings, 'd', 'd', 'after'), null)
  assert.equal(workspaceReorderAnchor(siblings, 'a', 'a', 'before'), null)
  assert.equal(workspaceReorderAnchor(siblings, 'a', 'b', 'before'), null, 'already before b')
  assert.equal(workspaceReorderAnchor(siblings, 'b', 'a', 'after'), null, 'already after a')
  assert.equal(workspaceReorderAnchor(siblings, 'missing', 'b', 'before'), null)
  assert.equal(workspaceReorderAnchor(siblings, 'a', 'missing', 'before'), null)
})

test('the browser bundle wires Workspace rows as drag sources and drop targets', () => {
  assert.match(client, /const WORKSPACE_DRAG_TYPE = 'application\/x-dsh-workspace-magic-workspace'/)
  const row = client.match(/function TopicWorkspaceRow\([\s\S]*?\n    \}\n/m)
  assert.ok(row, 'TopicWorkspaceRow is available')
  assert.match(row[0], /dataTransfer\.setData\(WORKSPACE_DRAG_TYPE, workspace\.workspaceId\)/)
  assert.match(row[0], /useWorkspaceAccess\(workspace\.workspaceId, 'workspace\/insertBefore'\)/,
    'reordering follows the shipped workspace/insertBefore access')
  assert.match(row[0], /dataTransfer\?\.types\?\.includes\(WORKSPACE_DRAG_TYPE\)/)
  assert.match(row[0], /workspaceDropPosition\(event\.clientY - rect\.top, rect\.height\)/)
  assert.match(row[0], /onDropWorkspace\?\.\(\s*event\.dataTransfer\.getData\(WORKSPACE_DRAG_TYPE\)/)
  assert.match(client, /dropWorkspaceOntoWorkspace = \(target, position, draggedId\)/)
  assert.match(client, /if \(parent !== tree\.parentOf\(target\.workspaceId\)\) return/,
    'cross-parent drops are refused before asking the Host')
  assert.match(client, /workspaceReorderAnchor\(siblings, draggedId, target\.workspaceId, position\)/)
  assert.match(client, /actions\.reorderWorkspace\(draggedId, resolved\.anchor\)/)
})

test('a Workspace drop calls the Host insertBefore and records one undo entry', () => {
  assert.match(client, /const before = workspaceUndoSnapshot\(workspaceId\)\s*await workspaces\.insertBefore\(workspaceId, beforeWorkspaceId\)\s*if \(before !== undefined\) pushUndo\(\{ kind: 'workspace', \.\.\.before \}\)/,
    'a Workspace move remembers its following sibling and pushes after the write lands')
  assert.match(client, /workspaceUndoSnapshot = \(workspaceId\) => \{/,
    'the snapshot derives sibling order from the current tree')
  assert.match(client, /entry\.kind === 'workspace'[\s\S]*?workspaces\.insertBefore\(entry\.workspaceId, anchorExists \? entry\.beforeId : undefined\)/,
    'undo re-inserts through the same Host API')
})

test('Workspace drop markers use the shared blue edge lines and dragging opacity', () => {
  for (const rule of [
    ".wsm-topicWorkspaceRow[data-drop-position='before']{box-shadow:inset 0 2px 0 0 var(--dsw-alias-state-business-primary)}",
    ".wsm-topicWorkspaceRow[data-drop-position='after']{box-shadow:inset 0 -2px 0 0 var(--dsw-alias-state-business-primary)}",
    ".wsm-topicWorkspaceRow[data-dragging='true']{opacity:.45}",
  ]) {
    assert.ok(client.includes(rule), `styles include ${rule}`)
  }
  assert.match(client, /'data-drop-position': dropPosition,[\s\S]*?'data-dragging': dragging \? 'true' : undefined,/,
    'the row reflects the drop band and the dragging state')
})
